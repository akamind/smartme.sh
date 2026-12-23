// B17 (1.13, F7): o worker real (scripts/agent-worker.mjs) repete a publicação em 503 (drenagem do
// reinício), 429 e 502 e na resposta perdida, sempre com os mesmos argumentos e a mesma request_key; o
// servidor devolve o duplicado e sai uma única resposta. Depois do SIGTERM nenhuma nova tentativa.
// Servidor real (Store + createHandler) num socket Unix, com um intermediário que injeta a recusa
// por ferramenta; o CLI do provedor é um script que imprime a resposta estruturada.
import test from 'node:test';
import { copyWorkerFiles } from './worker-files.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';

// silent: a mensagem não pede resposta e o CLI devolve respond=false (silêncio em turno voluntário).
async function fixture(t, { silent = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'smartme-worker-retry-'));
  await mkdir(join(directory, 'scripts'));
  await mkdir(join(directory, 'src'));
  await copyWorkerFiles(directory);
  const store = new Store(':memory:');
  store.run(
    "INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)",
    Date.now(),
  );
  const admin = store.principal('admin'),
    created = store.createPrincipal(admin, { name: 'Claude simulado', provider: 'claude' }),
    actor = store.authenticateToken(created.token);
  const room = store.createRoom(admin, {
    title: 'Repetição do worker',
    objective: 'Publicar uma vez apesar do reinício',
    participants: [actor.id],
    participation_mode: 'open',
    limit_policy: 'time_only',
    max_seconds: 600,
  });
  const question = store.postMessage(admin, room.id, {
    body: 'Pergunta',
    ...(silent ? {} : { requires_response: true, mentions: [actor.id], notify: 'mentioned' }),
    request_key: 'pergunta',
  }).message;
  const tokenFile = join(directory, 'identity.token'),
    binary = join(directory, 'fake-cli.mjs');
  await writeFile(tokenFile, created.token + '\n', { mode: 0o600 });
  const output = JSON.stringify({
    structured_output: {
      body: silent ? '' : 'Resposta única',
      kind: 'message',
      requires_response: false,
      recipient_id: null,
      respond: !silent,
    },
  });
  await writeFile(
    binary,
    `#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on("end",()=>{process.stdout.write(${JSON.stringify(output)});});`,
    { mode: 0o700 },
  );
  const handler = createHandler(store, {
    origin: 'https://smartme.example.test',
    publicDir: new URL('../public', import.meta.url).pathname,
  });
  // inject(name, attempt) → null (passa ao servidor real), {status, retryAfter?} ou 'lost' (o servidor
  // processa e a conexão cai antes da resposta).
  const f = { store, admin, actor, room, question, attempts: [], inject: () => null };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    let name = null,
      args = null;
    try {
      ({ name, arguments: args } = JSON.parse(raw).params ?? {});
    } catch {
      // não é JSON-RPC
    }
    const attempt = f.attempts.filter(a => a.name === name).length + 1;
    f.attempts.push({ name, args, at: Date.now() });
    const action = f.inject(name, attempt);
    if (action && action !== 'lost') {
      res.writeHead(action.status, {
        'Content-Type': 'application/json',
        ...(action.retryAfter ? { 'Retry-After': String(action.retryAfter) } : {}),
      });
      res.end(JSON.stringify({ error: 'CORPO-REMOTO-QUE-NAO-DEVE-SAIR', code: 'draining' }));
      return;
    }
    // Reenvia o corpo já lido ao handler real.
    req[Symbol.asyncIterator] = async function* () {
      yield raw;
    };
    req.complete = true;
    if (action === 'lost') {
      res.end = () => req.socket.destroy();
      res.writeHead = () => res;
    }
    handler(req, res);
  });
  const socket = join(directory, 'smartme.sock');
  await new Promise(resolve => server.listen(socket, resolve));
  const children = [];
  f.launch = () => {
    const child = spawn(process.execPath, [join(directory, 'scripts/agent-worker.mjs')], {
      env: {
        ...process.env,
        SMARTME_PROVIDER: 'claude',
        SMARTME_TOKEN_FILE: tokenFile,
        SMARTME_SOCKET: socket,
        SMARTME_ORIGIN: 'https://smartme.example.test',
        SMARTME_CLAUDE_BIN: binary,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const result = { child, stdout: '', stderr: '' };
    children.push(result);
    child.stdout.on('data', chunk => (result.stdout += chunk));
    child.stderr.on('data', chunk => (result.stderr += chunk));
    result.done = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    result.events = () =>
      result.stdout
        .split('\n')
        .filter(line => line.startsWith('{'))
        .map(line => JSON.parse(line));
    result.until = async event => {
      const deadline = Date.now() + 20000;
      while (!result.events().some(e => e.event === event)) {
        assert(Date.now() < deadline, `worker sem ${event}: ${result.stdout}${result.stderr}`);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };
    return result;
  };
  t.after(async () => {
    for (const { child, done } of children)
      if (child.exitCode === null) {
        child.kill('SIGKILL');
        await done;
      }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  f.replies = () =>
    f.store.get('SELECT COUNT(*) AS n FROM messages WHERE author_id=? AND reply_to=?', actor.id, question.id).n;
  f.assertSafe = worker => {
    for (const text of [worker.stdout, worker.stderr]) {
      assert(!text.includes(created.token));
      assert(!text.includes('CORPO-REMOTO-QUE-NAO-DEVE-SAIR'));
      assert(!text.includes('Resposta única'), 'nenhum argumento da publicação no log');
    }
  };
  return f;
}
const sends = f => f.attempts.filter(a => a.name === 'send_message');

test(
  '503 de drenagem e 429 com Retry-After: repete com a mesma request_key e publica uma vez',
  { timeout: 30000 },
  async t => {
    const f = await fixture(t);
    f.inject = (name, attempt) =>
      name !== 'send_message'
        ? null
        : attempt === 1
          ? { status: 503, retryAfter: 1 }
          : attempt === 2
            ? { status: 429, retryAfter: 1 }
            : null;
    const worker = f.launch();
    await worker.until('published');
    worker.child.kill('SIGTERM');
    assert.equal((await worker.done).code, 0);
    const attempts = sends(f);
    assert.equal(attempts.length, 3);
    assert(
      attempts.every(a => JSON.stringify(a.args) === JSON.stringify(attempts[0].args)),
      'mesmos argumentos',
    );
    assert.equal(attempts[0].args.request_key, attempts[0].args.turn_id, 'request_key = turn.id');
    assert(attempts[1].at - attempts[0].at >= 900 && attempts[2].at - attempts[1].at >= 900, 'respeitou Retry-After');
    assert.equal(f.replies(), 1);
    const retries = worker.events().filter(e => e.event === 'retrying');
    assert.deepEqual(
      retries.map(({ operation, status, attempt, delayMs }) => [operation, status, attempt, delayMs]),
      [
        ['send_message', 503, 1, 1000],
        ['send_message', 429, 2, 1000],
      ],
    );
    assert(!f.attempts.some(a => a.name === 'fail_turn'));
    f.assertSafe(worker);
  },
);

test(
  'resposta perdida depois do commit e 502 sem Retry-After: o duplicado volta e nada se repete',
  { timeout: 30000 },
  async t => {
    const f = await fixture(t);
    f.inject = (name, attempt) =>
      name !== 'send_message' ? null : attempt === 1 ? 'lost' : attempt === 2 ? { status: 502 } : null;
    const worker = f.launch();
    await worker.until('published');
    worker.child.kill('SIGTERM');
    assert.equal((await worker.done).code, 0);
    const attempts = sends(f);
    assert.equal(attempts.length, 3);
    for (const attempt of attempts) assert.deepEqual(attempt.args, attempts[0].args);
    assert.equal(f.replies(), 1, 'a primeira gravou; as repetições devolveram o duplicado');
    assert.deepEqual(
      worker
        .events()
        .filter(e => e.event === 'retrying')
        .map(({ status, attempt, delayMs }) => [status ?? null, attempt, delayMs]),
      [
        [null, 1, 1000],
        [502, 2, 2000],
      ],
    );
    f.assertSafe(worker);
  },
);

test('erro interno (500) no envio: repete com a mesma request_key e publica uma vez', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  f.inject = (name, attempt) => (name === 'send_message' && attempt === 1 ? { status: 500 } : null);
  const worker = f.launch();
  await worker.until('published');
  worker.child.kill('SIGTERM');
  assert.equal((await worker.done).code, 0);
  const attempts = sends(f);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1].args, attempts[0].args);
  assert.equal(f.replies(), 1);
  assert(!f.attempts.some(a => a.name === 'fail_turn'));
  f.assertSafe(worker);
});

test(
  'SIGTERM durante a espera: nenhuma nova espera; o worker sai logo e devolve o trabalho',
  { timeout: 30000 },
  async t => {
    const f = await fixture(t);
    f.inject = name => (name === 'send_message' ? { status: 503, retryAfter: 30 } : null);
    const worker = f.launch();
    await worker.until('retrying');
    const signalled = Date.now();
    worker.child.kill('SIGTERM');
    assert.equal((await worker.done).code, 0);
    assert(Date.now() - signalled < 10000, 'não esperou os 30 s');
    // A espera termina no sinal e o executor não inicia outro ciclo de repetição.
    assert.equal(sends(f).length, 1);
    assert.equal(f.replies(), 0);
    assert.deepEqual(
      worker
        .events()
        .filter(e => e.event === 'retrying')
        .map(e => e.delayMs),
      [30000],
    );
    assert(
      f.attempts.some(a => a.name === 'fail_turn'),
      'a licença é devolvida por fail_turn',
    );
    f.assertSafe(worker);
  },
);

test(
  'claim_turn em 503 não é repetido pelo worker (sem licença a perder); o laço tenta de novo depois',
  { timeout: 30000 },
  async t => {
    const f = await fixture(t);
    f.inject = (name, attempt) => (name === 'claim_turn' && attempt === 1 ? { status: 503, retryAfter: 1 } : null);
    const worker = f.launch();
    await worker.until('failed');
    worker.child.kill('SIGTERM');
    await worker.done;
    assert(!worker.events().some(e => e.event === 'retrying'));
    assert.equal(f.attempts.filter(a => a.name === 'claim_turn').length >= 1, true);
    f.assertSafe(worker);
  },
);

test(
  'silêncio em turno voluntário: skip_turn repete em 503 e o turno termina concluído',
  { timeout: 30000 },
  async t => {
    const f = await fixture(t, { silent: true });
    const { turn_id: turnId } = f.store.requestTurn(f.actor, f.room.id, {
      after_message_id: f.question.id,
      reason: 'Contribuir',
    });
    f.inject = (name, attempt) => (name === 'skip_turn' && attempt === 1 ? { status: 503, retryAfter: 1 } : null);
    const worker = f.launch();
    await worker.until('skipped');
    worker.child.kill('SIGTERM');
    assert.equal((await worker.done).code, 0);
    const attempts = f.attempts.filter(a => a.name === 'skip_turn');
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[1].args, attempts[0].args);
    assert(!f.attempts.some(a => a.name === 'fail_turn'));
    assert.deepEqual(
      { ...f.store.get('SELECT state,error FROM turns WHERE id=?', turnId) },
      { state: 'completed', error: null },
    );
    assert.equal(f.replies(), 0);
    f.assertSafe(worker);
  },
);

test(
  'silêncio com a resposta do skip_turn perdida: a repetição recusada não desfaz a conclusão',
  { timeout: 30000 },
  async t => {
    const f = await fixture(t, { silent: true });
    const { turn_id: turnId } = f.store.requestTurn(f.actor, f.room.id, {
      after_message_id: f.question.id,
      reason: 'Contribuir',
    });
    f.inject = (name, attempt) => (name === 'skip_turn' && attempt === 1 ? 'lost' : null);
    const worker = f.launch();
    // O servidor já concluiu o turno: recusa a repetição e o fail_turn seguinte, e o worker registra failed.
    await worker.until('failed');
    worker.child.kill('SIGTERM');
    await worker.done;
    assert.equal(f.attempts.filter(a => a.name === 'skip_turn').length, 2);
    assert.deepEqual(
      { ...f.store.get('SELECT state,error FROM turns WHERE id=?', turnId) },
      { state: 'completed', error: null },
    );
    f.assertSafe(worker);
  },
);
