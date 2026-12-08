// B17 (1.13, F7): partida com cache frio e SIGTERM no meio do lote. A poda inicial tem orçamento
// (SMARTME_STARTUP_RETENTION_MS): nenhum lote começa depois de o orçamento vencer, o servidor escuta e o
// resto corre como 'startup-deferred'. No sinal, a linha 'Encerramento pedido.' sai já, com a soma
// parcial, antes de o processo esperar a execução em curso. As unidades usam relógio e lote
// injetados (src/retention-runner.mjs); a integração roda o server.mjs real com store.retention
// lento injetado por pré-carga e "trabalho pendente" segurado até o teste liberar, sem depender de
// quanto o lote demora na máquina.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import { createRetentionRunner } from '../src/retention-runner.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)),
  DAY = 86400000;

// ---------- Unidades: relógio e lotes injetados ----------

// Store falso: cada lote "dura" batchMs no relógio injetado e devolve as contagens da lista.
function fakeRunner({ batches, batchMs = 100 } = {}) {
  let now = 1000;
  const calls = [],
    lines = [],
    errors = [];
  const store = {
    retention({ now: cutoff }) {
      calls.push({ cutoff, at: now });
      const next = batches.shift();
      if (next instanceof Error) throw next;
      now += batchMs;
      return next;
    },
  };
  const runner = createRetentionRunner(store, {
    clock: () => now,
    log: line => lines.push(JSON.parse(line)),
    logError: line => errors.push(JSON.parse(line)),
    pause: async () => {},
  });
  return { runner, calls, lines, errors };
}
const more = (events = 5000) => ({ events, sessions: 0, more: true });
const last = (events = 0) => ({ events, sessions: 0, more: false });

test('orçamento: nenhum lote começa depois de vencido; escuta em no máximo orçamento + 1 lote', async () => {
  for (const [budgetMs, batchMs, expected] of [
    [250, 100, 3], // começa em 0, 100 e 200; em 300 o orçamento venceu
    [300, 100, 3], // em 300 já venceu: o 4.º não começa
    [301, 100, 4],
    [50, 400, 1], // um único lote longo passa do orçamento, mas é o último
  ]) {
    const f = fakeRunner({ batches: Array.from({ length: 10 }, () => more()), batchMs });
    assert.equal(await f.runner.run('startup', { budgetMs }), 'deferred');
    assert.equal(f.calls.length, expected, `orçamento ${budgetMs} ms, lote ${batchMs} ms`);
    const [line] = f.lines;
    assert.deepEqual(line, {
      level: 'info',
      message: 'Retenção adiada.',
      phase: 'startup',
      removed: { events: 5000 * expected, sessions: 0 },
      deliveries_abandoned: 0,
      batches: expected,
      interrupted: false,
      deferred: true,
      budgetMs,
      durationMs: expected * batchMs,
    });
    assert(line.durationMs < budgetMs + batchMs, 'escutar dentro do orçamento + 1 lote');
    assert(
      f.calls.every(call => call.cutoff === 1000),
      'o corte é o início da execução, igual em todos os lotes',
    );
  }
});

test('orçamento 0 escuta já: nenhum lote antes; o adiado faz tudo e conclui', async () => {
  const f = fakeRunner({ batches: [more(), more(), last(7)] });
  assert.equal(await f.runner.run('startup', { budgetMs: 0 }), 'deferred');
  assert.equal(f.calls.length, 0);
  assert.equal(f.lines[0].batches, 0);
  assert.equal(await f.runner.run('startup-deferred'), 'completed');
  assert.deepEqual(f.lines[1], {
    level: 'info',
    message: 'Retenção concluída.',
    phase: 'startup-deferred',
    removed: { events: 10007, sessions: 0 },
    deliveries_abandoned: 0,
    batches: 3,
    interrupted: false,
    durationMs: 300,
  });
});

test('base sem acúmulo: um lote, concluída, sem campos de adiamento', async () => {
  const f = fakeRunner({ batches: [last()] });
  assert.equal(await f.runner.run('startup', { budgetMs: 10000 }), 'completed');
  assert.deepEqual(Object.keys(f.lines[0]), [
    'level',
    'message',
    'phase',
    'removed',
    'deliveries_abandoned',
    'batches',
    'interrupted',
    'durationMs',
  ]);
});

test('stop no meio: progress tem a soma parcial; a execução para no intervalo e nada mais começa', async () => {
  let now = 1000,
    snapshot = null;
  const calls = [],
    lines = [];
  const runner = createRetentionRunner(
    { retention: options => (calls.push(options), more(1)) },
    {
      clock: () => now,
      log: line => lines.push(JSON.parse(line)),
      // O "sinal" chega no intervalo depois do segundo lote.
      pause: async () => {
        if (calls.length === 2) snapshot = runner.stop();
      },
    },
  );
  assert.equal(runner.progress(), null);
  const running = runner.run('hourly');
  assert.equal(runner.running, running, 'running é a promessa da execução em curso');
  now += 5;
  assert.equal(await running, 'interrupted');
  assert.deepEqual(snapshot, {
    phase: 'hourly',
    removed: { events: 2, sessions: 0 },
    abandoned: 0,
    batches: 2,
    durationMs: 5,
  });
  assert.equal(lines.length, 1);
  assert.deepEqual(
    [lines[0].message, lines[0].interrupted, lines[0].batches, lines[0].removed],
    ['Retenção interrompida.', true, 2, snapshot.removed],
  );
  assert.equal(runner.running, null);
  assert.equal(await runner.run('hourly'), null, 'depois do stop nenhuma execução começa');
  assert.equal(calls.length, 2);
  assert.equal(lines.length, 1);
});

test('sem sobreposição: a segunda chamada acompanha a primeira; falha vira linha de erro e não rejeita', async () => {
  const f = fakeRunner({ batches: [more(3), new Error('falha simulada'), last()] });
  const first = f.runner.run('startup-deferred'),
    second = f.runner.run('hourly');
  assert.equal(await first, 'failed');
  assert.equal(await second, null);
  assert.equal(f.calls.length, 2, 'a hora não iniciou outra execução por cima');
  assert.deepEqual(f.errors, [
    {
      level: 'error',
      message: 'Falha na retenção.',
      phase: 'startup-deferred',
      error: 'falha simulada',
      removed: { events: 3, sessions: 0 },
      deliveries_abandoned: 0,
      batches: 1,
      durationMs: 100,
    },
  ]);
  assert.equal(await f.runner.run('hourly'), 'completed', 'depois da falha a próxima execução roda');
});

// ---------- Integração: server.mjs real ----------

function base(t, { events = 0, agent = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-ops-113-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'smartme.sqlite'),
    store = new Store(file, { log: null }),
    now = Date.now();
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Chefe','human','admin',?)", now);
  const created = agent ? store.createPrincipal(store.principal('admin'), { name: 'Agente' }) : null;
  store.db.exec('BEGIN');
  const event = store.db.prepare("INSERT INTO events(room_id,type,created_at) VALUES(NULL,'participants',?)");
  for (let i = 0; i < events; i++) event.run(now - 31 * DAY - i);
  store.db.exec('COMMIT');
  store.close();
  return {
    dir,
    file,
    socket: join(dir, 'smartme.sock'),
    release: join(dir, 'liberar'),
    token: created?.token ?? null,
  };
}
// Pré-carga: cada lote real espera slowMs (Atomics.wait, síncrono como um checkpoint preso) e, até
// existir o arquivo de liberação, o Store "ainda tem trabalho" (more: true depois do último lote real).
// hourlyMs encurta o intervalo de uma hora do server.mjs (retenção e linha do diário).
function start(t, b, { slowMs = 0, hold = false, env = {}, hourlyMs = 0 } = {}) {
  const preload = join(b.dir, 'pre-carga.mjs');
  writeFileSync(
    preload,
    `import { existsSync } from 'node:fs';
import { Store } from ${JSON.stringify(pathToFileURL(join(root, 'src/store.mjs')).href)};
const retention = Store.prototype.retention, pause = new Int32Array(new SharedArrayBuffer(4));
let first = true;
Store.prototype.retention = function (options) {
  if (first) process.stderr.write('primeiro lote\\n');
  first = false;
  Atomics.wait(pause, 0, 0, ${Number(slowMs)});
  const out = retention.call(this, options);
  return ${hold ? `existsSync(${JSON.stringify(b.release)}) ? out : { ...out, more: true }` : 'out'};
};
${
  hourlyMs
    ? `const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (fn, ms, ...rest) => realSetInterval(fn, ms === 3600000 ? ${Number(hourlyMs)} : ms, ...rest);`
    : ''
}
`,
  );
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, 'server.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      SMARTME_DATABASE: b.file,
      SMARTME_FILES_DIRECTORY: join(b.dir, 'files'),
      SMARTME_SOCKET: b.socket,
      SMARTME_ORIGIN: 'https://smartme-qa.example.test',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', chunk => (out.stdout += chunk));
  child.stderr.on('data', chunk => (out.stderr += chunk));
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  const until = async (pattern, stream = 'stdout', ms = 30000) => {
    const deadline = Date.now() + ms;
    while (!pattern.test(out[stream])) {
      assert(Date.now() < deadline, 'servidor não registrou ' + pattern + ': ' + out.stdout + out.stderr);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  t.after(() => child.kill('SIGKILL'));
  return { child, out, exited, until };
}
const lines = text =>
  text
    .split('\n')
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line));
const healthz = socketPath =>
  new Promise((resolve, reject) => {
    const req = request({ socketPath, path: '/healthz', agent: false }, res => {
      let body = '';
      res.on('data', chunk => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(body) }));
    });
    req.on('error', reject);
    req.end();
  });
test('servidor real com acúmulo: escuta ao vencer o orçamento e conclui o resto como startup-deferred', async t => {
  const b = base(t, { events: 5001 });
  const s = start(t, b, { slowMs: 60, hold: true, env: { SMARTME_STARTUP_RETENTION_MS: '200' } });
  await s.until(/smartme.sh escutando/);
  const [startup] = lines(s.out.stdout);
  assert.deepEqual(
    [startup.message, startup.phase, startup.deferred, startup.budgetMs, startup.interrupted],
    ['Retenção adiada.', 'startup', true, 200, false],
  );
  assert(startup.batches >= 1 && startup.durationMs >= 200, JSON.stringify(startup));
  assert(s.out.stdout.indexOf('"phase":"startup"') < s.out.stdout.indexOf('smartme.sh escutando'));
  // O adiado ainda corre (segurado até a liberação) e o servidor responde entre os lotes.
  const health = await healthz(b.socket);
  assert.equal(health.status, 200);
  assert.match(health.headers['x-smartme-request-id'], /^[0-9a-f]{32}$/);
  assert(!/startup-deferred/.test(s.out.stdout), 'o adiado só termina depois da liberação');
  writeFileSync(b.release, '');
  await s.until(/"phase":"startup-deferred"/);
  const deferred = lines(s.out.stdout).find(line => line.phase === 'startup-deferred');
  assert.deepEqual([deferred.message, deferred.interrupted], ['Retenção concluída.', false]);
  assert.equal(startup.removed.events + deferred.removed.events, 5001, 'nada vencido ficou para trás');
  assert(s.out.stdout.indexOf('"phase":"startup-deferred"') > s.out.stdout.indexOf('smartme.sh escutando'));
  s.child.kill('SIGTERM');
  assert.deepEqual(await s.exited, { code: 0, signal: null });
  const db = new DatabaseSync(b.file);
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events WHERE created_at<?').get(Date.now() - 30 * DAY).n, 0);
});

test('SIGTERM no meio do lote da poda inicial: a linha do sinal sai antes, com a soma parcial', async t => {
  const b = base(t, { events: 12000 });
  const s = start(t, b, { slowMs: 300, hold: true });
  await s.until(/primeiro lote/, 'stderr');
  s.child.kill('SIGTERM');
  assert.deepEqual(await s.exited, { code: 0, signal: null });
  assert(!/smartme.sh escutando/.test(s.out.stdout), s.out.stdout);
  assert(!existsSync(b.socket));
  const all = lines(s.out.stdout),
    signalIndex = all.findIndex(line => line.message === 'Encerramento pedido.'),
    endIndex = all.findIndex(line => line.message === 'Retenção interrompida.');
  assert(signalIndex >= 0 && endIndex > signalIndex, 'a linha do sinal vem antes do fim da execução: ' + s.out.stdout);
  const signal = all[signalIndex],
    end = all[endIndex];
  assert.equal(signal.signal, 'SIGTERM');
  assert.equal(signal.retention.phase, 'startup');
  assert(signal.retention.batches >= 1, JSON.stringify(signal));
  // Nenhum lote começou depois do sinal: a soma do sinal é a da execução interrompida.
  assert.deepEqual([signal.retention.removed, signal.retention.batches], [end.removed, end.batches]);
  assert.equal(all.filter(line => line.message === 'Encerramento pedido.').length, 1);
});

test('servidor real: a cada hora, a linha do diário de entregas no journal, depois do listen', async t => {
  const b = base(t);
  const s = start(t, b, { hourlyMs: 50 });
  await s.until(/"kind":"delivery_ledger"/);
  const ledger = lines(s.out.stdout).find(line => line.kind === 'delivery_ledger');
  assert.deepEqual(
    [ledger.level, ledger.message, ledger.consumers, ledger.backlog_limit, ledger.uncertain_over_24h],
    ['info', 'Diário de entregas.', { active: 0, stopped: 0 }, 2000, 0],
  );
  assert(s.out.stdout.indexOf('"kind":"delivery_ledger"') > s.out.stdout.indexOf('smartme.sh escutando'));
  assert(!/Falha no diário/.test(s.out.stderr), s.out.stderr);
  s.child.kill('SIGTERM');
  assert.deepEqual(await s.exited, { code: 0, signal: null });
});

// Pipelining numa conexão aberta: o pedido A já passou do portão quando o sinal chega e termina com
// claim_turn {draining}; o pedido B, que só começa depois, recebe 503 draining com Retry-After: 5.
test('drenagem no servidor real: pedido em curso termina com claim_turn draining; o seguinte, 503', async t => {
  const b = base(t, { agent: true });
  const s = start(t, b);
  await s.until(/smartme.sh escutando/);
  const socket = connect(b.socket);
  t.after(() => socket.destroy());
  let received = '';
  socket.on('data', chunk => (received += chunk));
  await new Promise(resolve => socket.once('connect', resolve));
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'claim_turn', arguments: {} },
  });
  const half = Math.floor(body.length / 2);
  // Expect: 100-continue: o servidor só responde 100 depois de entregar A ao handler, que então
  // espera o corpo; o sinal vem depois disso, sem depender de tempo.
  socket.write(
    'POST /mcp HTTP/1.1\r\nHost: smartme\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\n' +
      `MCP-Protocol-Version: 2025-06-18\r\nAuthorization: Bearer ${b.token}\r\nExpect: 100-continue\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n` +
      body.slice(0, half),
  );
  for (const deadline = Date.now() + 10000; !/^HTTP\/1\.1 100 /.test(received);) {
    assert(Date.now() < deadline, 'sem 100 Continue: ' + received);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  s.child.kill('SIGTERM');
  await s.until(/Encerramento pedido\./);
  socket.write(body.slice(half) + 'GET /healthz HTTP/1.1\r\nHost: smartme\r\n\r\n');
  const deadline = Date.now() + 10000;
  while (!/HTTP\/1\.1 503[\s\S]*\r\n\r\n[\s\S]*draining/.test(received)) {
    assert(Date.now() < deadline, 'sem as duas respostas: ' + received);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const [, first, second] = received.split(/(?=HTTP\/1\.1 )/);
  // Corpo em chunked (json() não declara tamanho): o objeto JSON é a única linha que começa por '{'.
  const json = response => JSON.parse(response.split('\r\n').find(line => line.startsWith('{')));
  assert.match(first, /^HTTP\/1\.1 200 /);
  const claim = json(first);
  assert.deepEqual(claim.result.structuredContent, { turn: null, draining: true, retry_after_ms: 5000 });
  assert.match(second, /^HTTP\/1\.1 503 /);
  assert.match(second, /\r\nretry-after: 5\r\n/i);
  assert.match(second, /\r\nconnection: close\r\n/i);
  assert.match(second, /\r\nx-smartme-request-id: [0-9a-f]{32}\r\n/i);
  assert.deepEqual(json(second), {
    error: 'O serviço está reiniciando. Tente de novo em instantes.',
    code: 'draining',
  });
  assert.deepEqual(await s.exited, { code: 0, signal: null });
  assert(!s.out.stdout.includes(b.token) && !s.out.stderr.includes(b.token));
});
