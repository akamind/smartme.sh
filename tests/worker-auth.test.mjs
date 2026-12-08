import test from 'node:test';
import { copyWorkerFiles } from './worker-files.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  const start = Date.now();
  while (Date.now() - start < 5000) {
    if (await check()) return;
    await wait(20);
  }
  assert.fail('A operação simulada não chegou ao estado esperado.');
}
const exists = path =>
  access(path).then(
    () => true,
    () => false,
  );

async function fixture(t, { enabled = true, job = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'smartme-worker-auth-'));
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
    title: 'Teste de acesso do worker',
    objective: 'Não inferir após revogação',
    participants: [actor.id],
    participation_mode: 'open',
    limit_policy: 'time_only',
    max_seconds: 120,
  });
  if (job)
    store.postMessage(admin, room.id, {
      body: 'Pedido de teste',
      requires_response: true,
      mentions: [actor.id],
      notify: 'mentioned',
      request_key: 'pedido',
    });
  if (!enabled) store.updatePrincipal(admin, actor.id, { enabled: false });
  const tokenFile = join(directory, 'identity.token');
  await writeFile(tokenFile, created.token + '\n', { mode: 0o600 });
  const started = join(directory, 'executor-started.json'),
    stopped = join(directory, 'executor-stopped'),
    binary = join(directory, 'fake-cli.mjs');
  await writeFile(
    binary,
    '#!/usr/bin/env node\nimport {writeFileSync} from "node:fs";writeFileSync(' +
      JSON.stringify(started) +
      ',JSON.stringify({pid:process.pid,args:process.argv.slice(2),smartme_env:Object.keys(process.env).filter(k=>k.startsWith("SMARTME_"))}));process.stdin.resume();const timer=setInterval(()=>{},1000);process.on("SIGTERM",()=>{writeFileSync(' +
      JSON.stringify(stopped) +
      ',"cancelado");clearInterval(timer);process.exit(0);});',
    { mode: 0o700 },
  );
  const f = { directory, store, admin, actor, room, started, stopped, status: null, afterResponse: null, calls: [] };
  const handler = createHandler(store, {
    origin: 'https://smartme.example.test',
    publicDir: new URL('../public', import.meta.url).pathname,
  });
  const server = createServer((req, res) => {
    if (f.status) {
      res.writeHead(f.status, { 'content-type': 'text/plain' });
      res.end('CORPO-REMOTO-QUE-NAO-DEVE-SAIR-NO-JOURNAL');
      return;
    }
    const call = { name: null };
    f.calls.push(call);
    const iterator = req[Symbol.asyncIterator].bind(req);
    req[Symbol.asyncIterator] = async function* () {
      let body = '';
      for await (const chunk of { [Symbol.asyncIterator]: iterator }) {
        if (body.length < 1000000) body += chunk.toString();
        yield chunk;
      }
      try {
        const parsed = JSON.parse(body);
        // tools/call registra a ferramenta; tools/list (modo de licença na partida), o método.
        call.name = parsed.params?.name ?? parsed.method;
      } catch {
        // corpo não-JSON-RPC: chamada fica sem nome
      }
    };
    const end = res.end.bind(res);
    res.end = (...args) => {
      call.status = res.statusCode;
      const out = end(...args);
      f.afterResponse?.(call);
      return out;
    };
    handler(req, res);
  });
  const socket = join(directory, 'smartme.sock');
  await new Promise(resolve => server.listen(socket, resolve));
  const children = [];
  f.launch = (extra = {}) => {
    const child = spawn(process.execPath, [join(directory, 'scripts/agent-worker.mjs')], {
      env: {
        ...process.env,
        SMARTME_PROVIDER: 'claude',
        SMARTME_TOKEN_FILE: tokenFile,
        SMARTME_SOCKET: socket,
        SMARTME_ORIGIN: 'https://smartme.example.test',
        SMARTME_CLAUDE_BIN: binary,
        ...extra,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const result = { child, stdout: '', stderr: '' };
    children.push(result);
    child.stdout.on('data', chunk => {
      result.stdout += chunk.toString();
    });
    child.stderr.on('data', chunk => {
      result.stderr += chunk.toString();
    });
    result.done = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    return result;
  };
  t.after(async () => {
    for (const child of children) {
      if (child.child.exitCode === null) {
        child.child.kill('SIGKILL');
        await child.done;
      }
    }
    if ((await exists(started)) && !(await exists(stopped))) {
      const info = JSON.parse(await readFile(started, 'utf8'));
      try {
        process.kill(-info.pid, 'SIGKILL');
      } catch {
        // limpeza best-effort: o grupo de processos pode já ter terminado
      }
    }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  f.assertSafe = child => {
    assert(!child.stdout.includes(created.token));
    assert(!child.stderr.includes(created.token));
    assert(!child.stderr.includes('CORPO-REMOTO-QUE-NAO-DEVE-SAIR-NO-JOURNAL'));
  };
  return f;
}

test(
  'worker real com identidade desativada sai78, sem inferência nem credencial/corpo no diagnóstico',
  { timeout: 10000 },
  async t => {
    const f = await fixture(t, { enabled: false }),
      worker = f.launch();
    assert.equal((await worker.done).code, 78);
    const event = JSON.parse(worker.stderr.trim());
    assert.equal(event.event, 'access_refused');
    assert.equal(event.status, 401);
    assert.equal(event.provider, 'claude');
    assert.equal(f.calls.length, 1);
    assert(!(await exists(f.started)));
    f.assertSafe(worker);
    const unit = await readFile(new URL('../deploy/smartme-agent@.service', import.meta.url), 'utf8');
    assert.match(unit, /^Restart=on-failure$/m);
    assert.match(unit, /^RestartPreventExitStatus=78$/m);
    assert(!/^SuccessExitStatus=.*\b78\b/m.test(unit));
  },
);

test(
  'HTTP403 global é permanente; 503 e falha de rede saem1 e permitem recuperação posterior',
  { timeout: 10000 },
  async t => {
    const f = await fixture(t);
    f.status = 403;
    const refused = f.launch();
    assert.equal((await refused.done).code, 78);
    f.assertSafe(refused);
    f.status = 503;
    const unavailable = f.launch();
    assert.equal((await unavailable.done).code, 1);
    assert.equal(JSON.parse(unavailable.stderr.trim()).event, 'backend_unavailable');
    f.assertSafe(unavailable);
    const network = f.launch({ SMARTME_SOCKET: join(f.directory, 'inexistente.sock') });
    assert.equal((await network.done).code, 1);
    f.assertSafe(network);
    f.status = null;
    const recovered = f.launch();
    await until(() => recovered.stdout.includes('worker pronto.'));
    assert.equal(recovered.child.exitCode, null);
    assert(!(await exists(f.started)));
    recovered.child.kill('SIGTERM');
    assert.equal((await recovered.done).code, 0);
    f.assertSafe(recovered);
  },
);

test(
  'revogação depois de claim e antes de executar impede até o início do subprocesso',
  { timeout: 10000 },
  async t => {
    const f = await fixture(t, { job: true });
    let revoked = false;
    f.afterResponse = call => {
      if (call.name === 'claim_turn' && !revoked) {
        revoked = true;
        f.store.updatePrincipal(f.admin, f.actor.id, { enabled: false });
      }
    };
    const worker = f.launch();
    assert.equal((await worker.done).code, 78);
    assert(revoked);
    assert(!(await exists(f.started)));
    assert.deepEqual(
      f.calls.slice(0, 3).map(call => call.name),
      ['whoami', 'tools/list', 'claim_turn'],
    );
    assert.deepEqual(
      f.calls.map(call => call.status),
      [200, 200, 200, 401],
    ); // Recusa antes de ler até o nome da ferramenta.
    assert.equal(f.store.get('SELECT COUNT(*) AS n FROM messages WHERE author_id=?', f.actor.id).n, 0);
    f.assertSafe(worker);
  },
);

test(
  'revogação durante executor mata o processo e sai78 sem publicar, retry ou fail_turn não autorizado',
  { timeout: 10000 },
  async t => {
    const f = await fixture(t, { job: true }),
      worker = f.launch();
    await until(() => exists(f.started));
    const executor = JSON.parse(await readFile(f.started, 'utf8'));
    assert.deepEqual(executor.smartme_env, []);
    assert(executor.args.includes('--restricted'));
    assert.equal(executor.args[executor.args.indexOf('--tools') + 1], '');
    f.store.updatePrincipal(f.admin, f.actor.id, { enabled: false });
    const before = f.calls.length;
    assert.equal((await worker.done).code, 78);
    assert(await exists(f.stopped));
    assert.throws(
      () => process.kill(executor.pid, 0),
      error => error.code === 'ESRCH',
    );
    assert.deepEqual(
      f.calls.slice(before).map(call => call.status),
      [401],
    );
    assert.equal(f.store.get('SELECT COUNT(*) AS n FROM messages WHERE author_id=?', f.actor.id).n, 0);
    assert(!f.calls.some(call => ['send_message', 'fail_turn'].includes(call.name)));
    f.assertSafe(worker);
  },
);
