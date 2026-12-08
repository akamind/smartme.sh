// QA do gate 1.9.0 (rodada 2/3): retenção em lotes no server.mjs real. B16: a primeira poda roda
// antes do listen (phase 'startup', linha antes de "smartme.sh escutando") e as de hora em hora depois
// ('hourly'). SIGTERM no meio da poda inicial sai com 0 sem escutar e registra uma única linha
// com a soma parcial e interrupted: true; falha na poda inicial não impede a subida.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Store, SCHEMA_VERSION } from '../src/store.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)),
  DAY = 86400000;

// failDelete: gatilho que recusa apagar de events, uma falha real da poda (só ela apaga events).
function base(t, { turnUsage = 0, events = 0, failDelete = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-qa-ret-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'smartme.sqlite'),
    store = new Store(file, { log: null }),
    now = Date.now();
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Chefe','human','admin',?)", now);
  const agent = store.createPrincipal(store.principal('admin'), { name: 'Agente' }).participant.id;
  store.db.exec('BEGIN');
  const usage = store.db.prepare('INSERT INTO turn_usage(agent_id,created_at) VALUES(?,?)');
  for (let i = 0; i < turnUsage; i++) usage.run(agent, now - 3 * DAY - i);
  const event = store.db.prepare("INSERT INTO events(room_id,type,created_at) VALUES(NULL,'participants',?)");
  for (let i = 0; i < events; i++) event.run(now - 31 * DAY - i);
  if (failDelete)
    store.db.exec(
      "CREATE TRIGGER falha_poda BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'falha simulada na poda'); END",
    );
  store.db.exec('COMMIT');
  const recent = store.get('SELECT COUNT(*) AS n FROM events WHERE created_at>?', now - DAY).n;
  store.close();
  return { dir, file, socket: join(dir, 'smartme.sock'), recent };
}
// Pré-carga (--import) do server.mjs:
// - slowBatchMs segura cada lote do Store por esse tempo e avisa no stderr quando o primeiro
//   começa. Com synchronous=NORMAL o lote leva poucos ms; assim o SIGTERM chega no meio da poda
//   mesmo num disco rápido ou com a suíte carregada.
// - hourlyMs encurta o intervalo de 1 h da retenção, para observar a fase 'hourly'.
function start(b, { slowBatchMs = 0, hourlyMs = 0 } = {}) {
  const args = ['server.mjs'],
    preload = [];
  if (slowBatchMs)
    preload.push(`import { Store } from ${JSON.stringify(pathToFileURL(join(root, 'src/store.mjs')).href)};
const retention = Store.prototype.retention, pause = new Int32Array(new SharedArrayBuffer(4));
let first = true;
Store.prototype.retention = function (options) {
  if (first) process.stderr.write('primeiro lote\\n');
  first = false;
  Atomics.wait(pause, 0, 0, ${Number(slowBatchMs)});
  return retention.call(this, options);
};`);
  if (hourlyMs)
    preload.push(`const interval = globalThis.setInterval;
globalThis.setInterval = (fn, ms, ...rest) => interval(fn, ms === 3600000 ? ${Number(hourlyMs)} : ms, ...rest);`);
  if (preload.length) {
    const file = join(b.dir, 'pre-carga.mjs');
    writeFileSync(file, preload.join('\n') + '\n');
    args.unshift('--import', pathToFileURL(file).href);
  }
  const child = spawn(process.execPath, args, {
    cwd: root,
    env: {
      ...process.env,
      SMARTME_DATABASE: b.file,
      SMARTME_FILES_DIRECTORY: join(b.dir, 'files'),
      SMARTME_SOCKET: b.socket,
      SMARTME_ORIGIN: 'https://smartme-qa.example.test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', chunk => (out.stdout += chunk));
  child.stderr.on('data', chunk => (out.stderr += chunk));
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  const until = async (pattern, stream = 'stdout', ms = 20000) => {
    const deadline = Date.now() + ms;
    while (!pattern.test(out[stream])) {
      assert(Date.now() < deadline, 'servidor não registrou ' + pattern + ': ' + out.stdout + out.stderr);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  return { child, out, exited, until };
}
const healthz = socketPath =>
  new Promise((resolve, reject) => {
    const req = request({ socketPath, path: '/healthz' }, res => {
      let body = '';
      res.on('data', chunk => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(body) }));
    });
    req.on('error', reject);
    req.end();
  });
const logLines = text =>
  text
    .split('\n')
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line));
// Linhas de fim de execução da retenção (concluída ou interrompida).
const retentionLines = text =>
  logLines(text).filter(line => /^Retenção (concluída|interrompida)\.$/.test(line.message));
// O abandono da incerteza de consumidor parado (1.13.1) sai em deliveries_abandoned, fora de removed (1.34).
const noRemovals = {
  turn_usage: 0,
  events: 0,
  sessions: 0,
  private_events: 0,
  join_requests: 0,
  connection_requests: 0,
  // Regras do diário de entregas (1.13).
  deliveries: 0,
  delivery_attempts: 0,
  delivery_consumers: 0,
  request_outcomes: 0,
};
// A linha da poda inicial sai no stdout antes da linha de escuta.
function assertStartupBeforeListen(stdout) {
  const startup = stdout.indexOf('"phase":"startup"'),
    listening = stdout.indexOf('smartme.sh escutando');
  assert(startup >= 0 && listening > startup, 'poda inicial registrada antes de escutar: ' + stdout);
}
async function stopCleanly(s) {
  s.child.kill('SIGTERM');
  assert.deepEqual(await s.exited, { code: 0, signal: null });
  assert(!logLines(s.out.stderr).some(line => line.level === 'error'), s.out.stderr);
}

test(
  'base com acúmulo: a poda inicial termina e registra antes da escuta; as de hora em hora vêm depois',
  { timeout: 60000 },
  async t => {
    const b = base(t, { turnUsage: 12001, events: 5001 });
    const s = start(b, { hourlyMs: 300 });
    t.after(() => s.child.kill('SIGKILL'));
    await s.until(/"phase":"hourly"/);
    assertStartupBeforeListen(s.out.stdout);
    const [initial, ...hourly] = retentionLines(s.out.stdout);
    assert.equal(initial.message, 'Retenção concluída.');
    assert.equal(initial.phase, 'startup');
    assert.equal(initial.interrupted, false);
    assert.deepEqual(initial.removed, { ...noRemovals, turn_usage: 12001, events: 5001 });
    assert.equal(initial.deliveries_abandoned, 0);
    assert.equal(initial.batches, 3, 'ceil(12001/5000) lotes');
    assert(Number.isSafeInteger(initial.durationMs) && initial.durationMs >= 0, JSON.stringify(initial));
    assert(s.out.stdout.indexOf('"phase":"hourly"') > s.out.stdout.indexOf('smartme.sh escutando'));
    for (const line of hourly)
      assert.deepEqual(
        [line.message, line.phase, line.batches, line.removed],
        ['Retenção concluída.', 'hourly', 1, noRemovals],
      );
    const health = await healthz(b.socket);
    assert.equal(health.status, 200);
    assert.equal(health.json.schema_version, SCHEMA_VERSION);
    await stopCleanly(s);
    const db = new DatabaseSync(b.file);
    t.after(() => db.close());
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM turn_usage').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, b.recent);
  },
);

test(
  'SIGTERM durante a poda inicial: sai com 0 sem escutar e registra uma única linha interrompida',
  { timeout: 90000 },
  async t => {
    // 150000 eventos = 30 lotes de pelo menos 50 ms (pré-carga): a poda dura mais de 1,5 s.
    const total = 150000,
      b = base(t, { events: total });
    const s = start(b, { slowBatchMs: 50 });
    t.after(() => s.child.kill('SIGKILL'));
    await s.until(/primeiro lote/, 'stderr');
    // Um lote depois do fechamento do banco falharia em stopCleanly ("Falha na retenção").
    await stopCleanly(s);
    assert(!/smartme.sh escutando/.test(s.out.stdout), 'não chegou a escutar: ' + s.out.stdout);
    assert(!existsSync(b.socket), 'o socket nunca foi criado');
    const lines = retentionLines(s.out.stdout);
    assert.equal(lines.length, 1, 'uma única linha da execução, registrada antes de fechar o banco: ' + s.out.stdout);
    const [entry] = lines;
    assert.deepEqual([entry.message, entry.phase, entry.interrupted], ['Retenção interrompida.', 'startup', true]);
    const db = new DatabaseSync(b.file);
    t.after(() => db.close());
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    const left = db.prepare('SELECT COUNT(*) AS n FROM events WHERE created_at<?').get(Date.now() - 30 * DAY).n;
    assert(
      left > 0 && entry.batches >= 1,
      `o SIGTERM chegou no meio da poda: ${entry.batches} lotes, ${left} restantes`,
    );
    // A linha bate com o banco, e cada lote é uma transação inteira: nada pela metade nem sem registro.
    assert.equal(entry.removed.events, total - left);
    assert.equal(entry.removed.events, entry.batches * 5000, 'lotes inteiros: ' + JSON.stringify(entry));
  },
);

test('falha na poda inicial é registrada e o serviço sobe assim mesmo', { timeout: 60000 }, async t => {
  const b = base(t, { turnUsage: 10, events: 10, failDelete: true });
  const s = start(b);
  t.after(() => s.child.kill('SIGKILL'));
  await s.until(/Falha na retenção/, 'stderr');
  await s.until(/smartme.sh escutando/);
  const failures = logLines(s.out.stderr).filter(line => line.message === 'Falha na retenção.');
  assert.equal(failures.length, 1, s.out.stderr);
  assert.equal(failures[0].phase, 'startup');
  assert.match(failures[0].error, /falha simulada na poda/);
  assert.deepEqual(retentionLines(s.out.stdout), [], 'sem linha de conclusão da poda que falhou');
  assert.equal((await healthz(b.socket)).status, 200);
  s.child.kill('SIGTERM');
  assert.deepEqual(await s.exited, { code: 0, signal: null });
  const db = new DatabaseSync(b.file);
  t.after(() => db.close());
  // A tabela anterior à que falhou confirmou a própria transação; events ficou como estava.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM turn_usage').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 10 + b.recent);
});

test('base sem acúmulo: um único lote e a escuta começa logo, sem outra poda depois', { timeout: 60000 }, async t => {
  const b = base(t);
  const s = start(b);
  t.after(() => s.child.kill('SIGKILL'));
  await s.until(/smartme.sh escutando/);
  assertStartupBeforeListen(s.out.stdout);
  // A poda logo depois do listen deixou de existir: só a inicial, mesmo um tempo depois.
  await new Promise(resolve => setTimeout(resolve, 300));
  const lines = retentionLines(s.out.stdout);
  assert.equal(lines.length, 1, s.out.stdout);
  const [initial] = lines;
  assert.deepEqual(
    [
      initial.message,
      initial.phase,
      initial.batches,
      initial.interrupted,
      initial.removed,
      initial.deliveries_abandoned,
    ],
    ['Retenção concluída.', 'startup', 1, false, noRemovals, 0],
  );
  assert(initial.durationMs < 1000, 'poda inicial vazia em milissegundos: ' + JSON.stringify(initial));
  assert.equal((await healthz(b.socket)).status, 200);
  await stopCleanly(s);
});
