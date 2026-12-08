// Métricas de operação (1.26, B30): histograma de memória fixa, commits e escritas do Store, pedidos ao
// /mcp por rótulo de lista fechada, a linha operation_metrics do journal (sem conteúdo nem
// identificadores) e o ensaio de carga reproduzível (scripts/load-ledger.mjs), que nunca usa uma base
// que já exista.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { createHistogram, createOperationMetrics, operationMetricsLine, takeEventLoopDelay } from '../src/metrics.mjs';
import { request } from './files-1-13-fixture.mjs';
import { parseArgs, prepareDirectory, stopServer, LoadError } from '../scripts/load-ledger.mjs';
import { spawn } from 'node:child_process';

const scratch = t => {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-metrics-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('histograma: percentis no limite do balde, até 10% acima e nunca acima do máximo', () => {
  const h = createHistogram(0.01, 170);
  assert.equal(h.percentile(0.5), null);
  assert.deepEqual(h.summary('ms'), { count: 0 });
  for (let value = 1; value <= 1000; value++) h.record(value);
  const p50 = h.percentile(0.5),
    p95 = h.percentile(0.95),
    p99 = h.percentile(0.99);
  assert(p50 >= 500 && p50 <= 550, String(p50));
  assert(p95 >= 950 && p95 <= 1000, String(p95));
  assert(p99 >= 990 && p99 <= 1000, String(p99));
  const out = h.summary('ms');
  assert.equal(out.count, 1000);
  assert.equal(out.max_ms, 1000);
  assert.equal(out.mean_ms, 500.5);
  // Acima do último balde: conta no último, com o máximo exato.
  const big = createHistogram(64, 130);
  big.record(10);
  big.record(64 * 1024 * 1024);
  assert.equal(big.summary('bytes').max_bytes, 64 * 1024 * 1024);
  assert.equal(big.percentile(0.5), 64);
});

test('take() resume a janela e recomeça do zero', () => {
  const metrics = createOperationMetrics();
  metrics.request('whoami', 5, 300, false);
  metrics.request('whoami', 7, 500, true);
  metrics.commit(2);
  const first = metrics.take(Date.now() + 1000);
  assert.equal(first.mcp.whoami.count, 2);
  assert.equal(first.mcp.whoami.errors, 1);
  assert.equal(first.mcp.whoami.bytes_max, 500);
  assert.equal(first.commit.count, 1);
  assert(first.window_ms >= 1000);
  const second = metrics.take();
  assert.deepEqual(second.mcp, {});
  assert.deepEqual(second.commit, { count: 0 });
  assert.deepEqual(second.write, { count: 0 });
});

test('Store: COMMIT de transação e escrita solta medidos à parte; o checkpoint explícito também', t => {
  const store = new Store(join(scratch(t), 'smartme.sqlite'), { log: null });
  t.after(() => store.close());
  store.metrics.take();
  store.tx(() => store.run('CREATE TABLE IF NOT EXISTS metric_probe(x INTEGER)'));
  store.tx(() => store.run('INSERT INTO metric_probe(x) VALUES(1)'));
  store.run('INSERT INTO metric_probe(x) VALUES(2)');
  assert.equal(store.purgeStorageInternal(), true);
  const out = store.metrics.take();
  assert.equal(out.commit.count, 2, 'duas transações');
  assert.equal(out.write.count, 1, 'a escrita dentro da transação não conta como solta');
  assert.equal(out.checkpoint.count, 1);
});

function http(t) {
  const store = new Store(':memory:', { log: null });
  t.after(() => store.close());
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Chefe','human','admin','chefe',1)",
  );
  const admin = store.principal('admin'),
    agent = store.createPrincipal(admin, { name: 'Agente', provider: 'codex' }),
    handler = createHandler(store, {
      origin: 'https://smartme.example',
      publicDir: fileURLToPath(new URL('../public', import.meta.url)),
    });
  const post = data =>
    request(handler, '/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + agent.token, accept: 'application/json, text/event-stream' },
      data,
    });
  return { store, admin, agent, post };
}
const call = (id, method, params) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });

test('/mcp: um registro por pedido, com o nome da ferramenta, os bytes do corpo e a falha', async t => {
  const f = http(t);
  f.store.metrics.take();
  const whoami = await f.post(call(1, 'tools/call', { name: 'whoami', arguments: {} }));
  assert.equal(whoami.status, 200);
  await f.post(call(2, 'tools/call', { name: 'get_room', arguments: { room_id: 'sala-inexistente-qualquer' } }));
  await f.post(call(3, 'tools/call', { name: 'ferramenta-secreta-xyz', arguments: {} }));
  await f.post(call(4, 'tools/list'));
  await f.post([call(5, 'ping'), call(6, 'ping')]);
  await f.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const out = f.store.metrics.take();
  assert.deepEqual(Object.keys(out.mcp), ['batch', 'get_room', 'other', 'tools/list', 'whoami']);
  assert.equal(out.mcp.whoami.count, 1);
  assert.equal(out.mcp.whoami.bytes_max, whoami.bytes.length);
  assert.equal(out.mcp.whoami.errors, 0);
  assert.equal(out.mcp.get_room.errors, 1, 'isError conta como falha');
  // Ferramenta desconhecida e notificação (202, sem corpo) caem em other.
  assert.equal(out.mcp.other.count, 2);
  assert.equal(out.mcp.other.errors, 1);
  assert.equal(out.mcp.batch.count, 1);
  assert(!JSON.stringify(out).includes('ferramenta-secreta-xyz'));
});

test('linha operation_metrics: sem conteúdo nem identificadores, com WAL, laço e custo da linha', async t => {
  const dir = scratch(t),
    file = join(dir, 'smartme.sqlite');
  const store = new Store(file, { log: null });
  t.after(() => store.close());
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Chefe','human','admin','chefe',1)",
  );
  const admin = store.principal('admin'),
    agent = store.createPrincipal(admin, { name: 'Agente', provider: 'codex' });
  const room = store.createRoom(admin, {
    title: 'Sala-Titulo-Secreto',
    objective: 'Objetivo',
    room_type: 'fixed',
    participation_mode: 'open',
    limit_policy: 'time_only',
    participants: [agent.participant.id],
  });
  store.postMessage(admin, room.id, { body: 'corpo-secreto-da-mensagem', request_key: randomUUID() });
  store.metrics.request('get_room', 3, 900, false);
  // Monitor de mentira no formato do perf_hooks (nanossegundos, com a resolução de 20 ms embutida).
  let reset = false;
  const monitor = {
    count: 3,
    percentile: q => (q === 50 ? 20.5e6 : q === 95 ? 25e6 : 30e6),
    max: 140e6,
    reset: () => (reset = true),
  };
  const line = operationMetricsLine(store.metrics, { phase: 'hourly', eventLoop: monitor, databaseFile: file });
  assert.equal(line.kind, 'operation_metrics');
  assert.equal(line.phase, 'hourly');
  assert.equal(line.level, 'info');
  assert.deepEqual(line.event_loop, { count: 3, p50_ms: 0.5, p95_ms: 5, p99_ms: 10, max_ms: 120 });
  assert.equal(reset, true);
  assert(line.wal_bytes > 0, 'WAL com as escritas acima');
  assert(typeof line.line_ms === 'number' && line.line_ms >= 0);
  const text = JSON.stringify(line);
  for (const secret of [room.id, 'Sala-Titulo-Secreto', 'corpo-secreto-da-mensagem', agent.participant.id])
    assert(!text.includes(secret), secret);
  assert.deepEqual(takeEventLoopDelay({ count: 0 }), { count: 0 });
  assert.equal(operationMetricsLine(store.metrics, { phase: 'shutdown', databaseFile: ':memory:' }).wal_bytes, null);
});

test('ensaio de carga: opções com limites e nunca um diretório com conteúdo', t => {
  assert.throws(() => parseArgs([]), LoadError);
  assert.throws(() => parseArgs(['--dir', '/x', '--receivers', '0']), LoadError);
  assert.throws(() => parseArgs(['--dir', '/x', '--messages', '201']), LoadError);
  assert.throws(() => parseArgs(['--dir', '/x', '--outra', '1']), LoadError);
  assert.deepEqual(parseArgs(['--dir', '/x']), { dir: '/x', receivers: 16, messages: 50, seconds: 180 });
  const dir = scratch(t);
  writeFileSync(join(dir, 'smartme.sqlite'), '');
  assert.throws(() => prepareDirectory(dir), /não está vazio/);
  const fresh = join(dir, 'novo');
  assert.equal(prepareDirectory(fresh), fresh);
});

// O ensaio roda como o operador o roda: um processo à parte. A suíte usa --test-isolation=none (um
// processo só), e os receptores reais deixavam ali a língua adotada do servidor de ensaio, dependiam do
// fetch global que outros testes trocam e, presos, seguravam o processo da suíte até o teto do executor.
const loadScript = fileURLToPath(new URL('../scripts/load-ledger.mjs', import.meta.url));
function runLoadScript(args, ms) {
  return new Promise(done => {
    const child = spawn(process.execPath, [loadScript, ...args], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '',
      stderr = '';
    child.stdout.on('data', chunk => (stdout += chunk));
    child.stderr.on('data', chunk => (stderr += chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), ms);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      done({ code, signal, stdout, stderr });
    });
  });
}

test(
  'ensaio de carga: receptores reais drenam as entregas e o servidor devolve a linha no encerramento',
  { timeout: 120000 },
  async t => {
    const dir = join(scratch(t), 'ensaio');
    const out = await runLoadScript(['--dir', dir, '--receivers', '3', '--messages', '4', '--seconds', '60'], 110000);
    assert.equal(out.code, 0, `${out.signal ?? ''} ${out.stderr}`);
    const result = JSON.parse(out.stdout);
    assert.equal(result.expected, 12);
    assert.equal(result.accepted, 12);
    assert.equal(result.complete, true);
    assert.deepEqual(result.failures, {});
    // 1.27: o relato assume a próxima entrega (claim_next); o claim_deliveries separado só abre a fila e
    // volta quando ela esvazia.
    assert(result.client.claim_deliveries.count >= 1);
    assert(result.client.claim_deliveries.count < 12, `claims separados: ${result.client.claim_deliveries.count}`);
    assert.equal(result.client.report_delivery_attempt.count, 12);
    assert.equal(result.server.mcp.report_delivery_attempt.count, 12);
    assert(result.server.commit.count > 0);
  },
);

// A suíte da 1.26 parou no teto do executor: o servidor do ensaio já tinha saído, e o fim esperava por
// um 'close' que já tinha passado. Parar um processo já encerrado precisa terminar na hora.
test('ensaio de carga: encerrar um servidor que já saiu não espera para sempre', { timeout: 5000 }, async () => {
  const child = spawn(process.execPath, ['-e', 'process.exit(3)'], { stdio: 'ignore' });
  await new Promise(done => child.once('close', done));
  await stopServer(child);
  assert.equal(child.exitCode, 3);
  const alive = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await stopServer(alive);
  assert.equal(alive.signalCode, 'SIGTERM');
});
