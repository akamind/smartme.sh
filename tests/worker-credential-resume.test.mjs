// Worker com licença por credencial (1.13.1). O worker (scripts/agent-worker.mjs e src/runner.mjs) pede
// license=credential quando o schema de claim_turn oferece o campo, omite turn_token depois e trata
// already_claimed como um claim normal. Com o claim idempotente no servidor: a resposta perdida do claim
// e a queda do worker no meio do turno devolvem o mesmo trabalho ao reinício, e um trabalho que derruba
// o worker a cada volta para quando a licença original vence, sem laço infinito.
// Servidor real (Store + createHandler) num socket Unix com relógio adiantável, um intermediário que
// pode perder a resposta e um CLI simulado cujo comportamento vem de um arquivo de modo.
import test from 'node:test';
import { copyWorkerFiles } from './worker-files.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { runWorkerStep, claimLicense } from '../src/runner.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'smartme-worker-resume-'));
  await mkdir(join(directory, 'scripts'));
  await mkdir(join(directory, 'src'));
  await copyWorkerFiles(directory);
  let offset = 0;
  const store = new Store(':memory:', { clock: () => Date.now() + offset, log: null });
  store.run(
    "INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)",
    Date.now(),
  );
  const admin = store.principal('admin'),
    created = store.createPrincipal(admin, { name: 'Claude simulado', provider: 'claude' }),
    actor = store.authenticateToken(created.token);
  const room = store.createRoom(admin, {
    title: 'Reinício do worker',
    objective: 'Retomar o mesmo trabalho',
    participants: [actor.id],
    participation_mode: 'open',
    limit_policy: 'time_only',
    max_seconds: 3600,
  });
  const question = store.postMessage(admin, room.id, {
    body: 'Pergunta',
    requires_response: true,
    mentions: [actor.id],
    notify: 'mentioned',
    request_key: 'pergunta',
  });
  const tokenFile = join(directory, 'identity.token'),
    binary = join(directory, 'fake-cli.mjs'),
    modeFile = join(directory, 'cli-mode'),
    runsFile = join(directory, 'cli-runs');
  await writeFile(tokenFile, created.token + '\n', { mode: 0o600 });
  await writeFile(modeFile, 'answer');
  // answer: responde; hang: grava o pid e espera ser morto; crash: derruba o worker (o processo pai).
  await writeFile(
    binary,
    `#!/usr/bin/env node
import { readFileSync, appendFileSync } from 'node:fs';
const mode = readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
appendFileSync(${JSON.stringify(runsFile)}, process.pid + ' ' + mode + '\\n');
if (mode === 'crash') process.kill(process.ppid, 'SIGKILL');
process.stdin.resume();
process.stdin.on('end', () => {
  if (mode === 'hang') return setInterval(() => {}, 1000);
  if (mode === 'answer')
    process.stdout.write(JSON.stringify({ structured_output: { body: 'Resposta única', kind: 'message',
      requires_response: false, recipient_id: null, respond: true } }));
});
`,
    { mode: 0o700 },
  );
  const handler = createHandler(store, {
    origin: 'https://smartme.example.test',
    publicDir: new URL('../public', import.meta.url).pathname,
  });
  // inject(name, attempt) → 'lost': o servidor processa e a conexão cai antes da resposta.
  const f = { store, actor, question, attempts: [], inject: () => null, advance: ms => (offset += ms) };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    let name = null,
      args = null;
    try {
      const parsed = JSON.parse(raw);
      name = parsed.params?.name ?? parsed.method;
      args = parsed.params?.arguments ?? null;
    } catch {
      // não é JSON-RPC
    }
    const attempt = f.attempts.filter(a => a.name === name).length + 1;
    f.attempts.push({ name, args });
    const action = f.inject(name, attempt);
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
        await wait(20);
      }
    };
    return result;
  };
  f.mode = mode => writeFile(modeFile, mode);
  f.runs = async () =>
    (await readFile(runsFile, 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map(line => ({ pid: Number(line.split(' ')[0]), mode: line.split(' ')[1] }));
  t.after(async () => {
    for (const { child, done } of children)
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await done;
      }
    for (const { pid } of await f.runs())
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // o grupo do CLI simulado pode já ter terminado
      }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const requestId = question.response_requests[0].id;
  f.request = () => store.get('SELECT * FROM response_requests WHERE id=?', requestId);
  f.requestId = requestId;
  f.replies = () =>
    store.get('SELECT COUNT(*) AS n FROM messages WHERE author_id=? AND reply_to=?', actor.id, question.message.id).n;
  f.usage = () => store.get('SELECT COUNT(*) AS n FROM turn_usage').n;
  f.claims = () => f.attempts.filter(a => a.name === 'claim_turn');
  f.assertSafe = worker => {
    for (const text of [worker.stdout, worker.stderr]) {
      assert(!text.includes(created.token));
      assert(!text.includes('Resposta única'), 'nenhum argumento da publicação no log');
    }
  };
  return f;
}
// Nenhum envio do trabalho leva turn_token; todo claim pede a licença por credencial.
function assertCredentialCalls(f) {
  assert(f.claims().length > 0);
  for (const claim of f.claims()) assert.deepEqual(claim.args, { license: 'credential' });
  for (const call of f.attempts.filter(a => ['turn_status', 'send_message', 'fail_turn'].includes(a.name))) {
    assert.equal(Object.hasOwn(call.args, 'turn_token'), false, call.name);
    assert.equal(call.args.expected_dispatch_seq, f.request().dispatch_seq, call.name);
  }
}

test('claimLicense: credential só quando o schema de claim_turn oferece o campo', async t => {
  assert.equal(claimLicense(undefined), 'token');
  assert.equal(claimLicense([{ name: 'claim_turn', inputSchema: { properties: {} } }]), 'token');
  assert.equal(
    claimLicense([{ name: 'claim_turn', inputSchema: { properties: { license: { enum: ['token'] } } } }]),
    'token',
  );
  assert.equal(
    claimLicense([{ name: 'claim_turn', inputSchema: { properties: { license: { enum: ['token', 'credential'] } } } }]),
    'credential',
  );
  const store = new Store(':memory:', { log: null });
  t.after(() => store.close());
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',1)");
  const agent = store.authenticateToken(store.createPrincipal(store.principal('admin'), { name: 'Agente' }).token);
  const listed = dispatchMcp(store, agent, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(claimLicense(listed.result.tools), 'credential', 'o servidor atual oferece o modo');
});

test('runWorkerStep com licença credential: claim com license, envios sem turn_token, falha e silêncio também', async t => {
  const store = new Store(':memory:', { log: null });
  t.after(() => store.close());
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',1)");
  const admin = store.principal('admin'),
    agent = store.authenticateToken(store.createPrincipal(admin, { name: 'Agente', provider: 'codex' }).token);
  const room = store.createRoom(admin, {
    title: 'Worker',
    objective: 'Credencial',
    participants: [agent.id],
    participation_mode: 'open',
    limit_policy: 'time_only',
  });
  const calls = [];
  const call = async (name, args) => {
    calls.push({ name, args });
    const out = dispatchMcp(store, agent, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    if (out.result?.isError) throw new Error('recusado');
    return out.result.structuredContent;
  };
  const ask = key =>
    store.postMessage(admin, room.id, {
      body: 'Pergunta ' + key,
      requires_response: true,
      mentions: [agent.id],
      request_key: key,
    }).response_requests[0].id;
  const step = execute =>
    runWorkerStep({
      call,
      execute,
      provider: 'codex',
      binary: 'x',
      identity: agent,
      workspace: '/x',
      license: 'credential',
      dispatchGuard: true,
    });
  const reply = { body: 'Resposta', kind: 'message', requires_response: false, recipient_id: null, respond: true };
  const published = ask('a');
  assert.deepEqual(await step(async () => reply), { worked: true, published: true });
  assert.equal(
    store.get('SELECT state,lease_mode FROM response_requests WHERE id=?', published).lease_mode,
    'credential',
  );
  const silent = ask('b');
  assert.deepEqual(await step(async () => ({ ...reply, body: '', respond: false })), { worked: true, dismissed: true });
  assert.equal(store.get('SELECT state FROM response_requests WHERE id=?', silent).state, 'dismissed');
  const failed = ask('c');
  assert.deepEqual(await step(async () => Promise.reject(new Error('CLI caiu'))), { worked: true, failed: true });
  assert.equal(store.get('SELECT execution_state FROM response_requests WHERE id=?', failed).execution_state, 'failed');
  for (const { name, args } of calls) {
    if (name === 'claim_turn') assert.deepEqual(args, { license: 'credential' });
    else {
      assert.equal(Object.hasOwn(args, 'turn_token'), false, name);
      assert.equal(args.expected_dispatch_seq, 1, name);
    }
  }
  assert.deepEqual([...new Set(calls.map(c => c.name))].sort(), [
    'claim_turn',
    'dismiss_response_request',
    'fail_turn',
    'send_message',
    'turn_status',
  ]);
});

test(
  'resposta do claim perdida: o próximo laço recebe o mesmo trabalho e publica uma vez',
  { timeout: 30000 },
  async t => {
    const f = await fixture(t);
    f.inject = (name, attempt) => (name === 'claim_turn' && attempt === 1 ? 'lost' : null);
    const worker = f.launch();
    await worker.until('published');
    worker.child.kill('SIGTERM');
    assert.equal((await worker.done).code, 0);
    assert.equal(f.replies(), 1);
    assert.equal(f.usage(), 1, 'a repetição não consumiu outro uso');
    const started = worker.events().filter(e => e.event === 'started');
    assert.deepEqual(
      started.map(e => e.already_claimed),
      [true],
    );
    assert.equal(worker.events().find(e => e.event === 'license').mode, 'credential');
    assert(!f.attempts.some(a => a.name === 'fail_turn'));
    assertCredentialCalls(f);
    f.assertSafe(worker);
  },
);

test(
  'worker morto no meio do turno: o reinício recebe o mesmo trabalho e publica uma vez',
  { timeout: 30000 },
  async t => {
    const f = await fixture(t);
    await f.mode('hang');
    const first = f.launch();
    await first.until('started');
    for (let i = 0; i < 250 && !(await f.runs()).length; i++) await wait(20);
    const expires = f.request().lease_expires;
    first.child.kill('SIGKILL');
    await first.done;
    for (const { pid } of await f.runs()) process.kill(-pid, 'SIGKILL');
    assert.equal(f.request().execution_state, 'running', 'a licença continua com a credencial');
    await f.mode('answer');
    const second = f.launch();
    await second.until('published');
    second.child.kill('SIGTERM');
    assert.equal((await second.done).code, 0);
    assert.equal(f.replies(), 1);
    assert.equal(f.usage(), 1);
    assert.deepEqual(
      second
        .events()
        .filter(e => e.event === 'started')
        .map(e => e.already_claimed),
      [true],
    );
    assert.equal(f.request().state, 'resolved');
    assert(expires > Date.now(), 'publicou dentro da licença original');
    assertCredentialCalls(f);
    f.assertSafe(second);
  },
);

test('trabalho que derruba o worker a cada volta para quando a licença original vence', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  await f.mode('crash');
  let lastExpires = null;
  // Como o systemd (Restart=on-failure): cada queda reinicia o worker, que recebe o mesmo trabalho.
  for (let crash = 1; crash <= 3; crash++) {
    const worker = f.launch();
    const exit = await worker.done;
    assert.equal(exit.signal, 'SIGKILL', worker.stderr);
    assert.equal((await f.runs()).length, crash);
    const request = f.request();
    assert.equal(request.execution_state, 'running');
    if (lastExpires !== null) assert.equal(request.lease_expires, lastExpires, 'a repetição não renova a licença');
    lastExpires = request.lease_expires;
  }
  assert.equal(f.usage(), 1, 'só o claim original consumiu');
  assert.deepEqual([...new Set(f.claims().map(claim => JSON.stringify(claim.args)))], ['{"license":"credential"}']);
  // A licença original vence: o pedido sai da execução (falha comunicada ao autor) e não volta sozinho.
  f.advance(120000);
  const idle = f.launch();
  await idle.until('license');
  const claimsBefore = f.claims().length;
  for (let i = 0; i < 300 && f.claims().length < claimsBefore + 2; i++) await wait(20);
  assert(f.claims().length >= claimsBefore + 2, 'o worker segue vivo, sem trabalho');
  assert.equal(idle.child.exitCode, null);
  assert.equal((await f.runs()).length, 3, 'o CLI não rodou de novo');
  const request = f.request();
  assert.deepEqual([request.state, request.execution_state, request.error], ['pending', 'failed', 'Licença expirada.']);
  assert.equal(f.replies(), 0);
  assert.equal(f.usage(), 1);
  idle.child.kill('SIGTERM');
  assert.equal((await idle.done).code, 0);
  f.assertSafe(idle);
});
