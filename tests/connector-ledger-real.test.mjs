// Receptores contra o servidor HTTP real em loopback (1.13, F4), cada cenário num processo filho
// (relógio, fetch e servidor não dependem de outros testes). O fallback para o protocolo 2 roda já;
// os cenários marcados `todo` dependem do diário de entregas no servidor (F1) e são ligados na
// integração (Onda 2): queda entre sending e o relato, dois receptores no mesmo consumidor, Codex
// ocupado acumulando o lote e pausa observada antes do turn/start.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const moduleUrl = path => JSON.stringify(new URL(path, import.meta.url).href);
// Cabeçalho comum: servidor real sobre a base em `dir` (criada na primeira execução), um agente
// external e um Codex numa sala fixa livre, e fetch/requestJson redirecionados ao loopback.
// `hideLedger` reescreve o manifesto como o de um servidor 1.12 (sem o diário).
const headerFor = clientPath => `
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from ${moduleUrl('../src/store.mjs')};
import { createHandler } from ${moduleUrl('../src/http.mjs')};
import * as client from ${moduleUrl(clientPath)};
setTimeout(() => process.exit(3), 25000).unref();
const ORIGIN = 'https://smartme-ledger.example.test', dir = process.argv[2], options = JSON.parse(process.argv[3] ?? '{}');
let now = Date.now();
const store = new Store(join(dir, 'smartme.db'), { clock: () => now, log: null });
const setupFile = join(dir, 'setup.json');
let setup;
if (existsSync(setupFile)) setup = JSON.parse(readFileSync(setupFile, 'utf8'));
else {
  store.run("INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Admin','human','admin','admin',?)", now);
  const admin = store.principal('admin'),
    external = store.createPrincipal(admin, { name: 'Externo', provider: 'external' }),
    codex = store.createPrincipal(admin, { name: 'Codex', provider: 'codex' });
  const room = store.createRoom(admin, {
    title: 'Diário', objective: 'Entregas', room_type: 'fixed', participation_mode: 'open', limit_policy: 'time_only',
    participants: [external.participant.id, codex.participant.id],
  });
  setup = { external: { id: external.participant.id, token: external.token }, codex: { id: codex.participant.id, token: codex.token }, room: room.id };
  writeFileSync(setupFile, JSON.stringify(setup), { mode: 0o600 });
}
const admin = store.principal('admin');
const say = (body, extra = {}) => { now += 2100; return store.postMessage(admin, setup.room, { body, request_key: randomUUID(), ...extra }).message; };
const server = createServer(createHandler(store, { origin: ORIGIN, agentEventsTickMs: 20 }));
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port, urls = [];
const fetchFn = async (input, init) => {
  const url = new URL(String(input));
  urls.push(url.pathname + url.search);
  const response = await fetch(base + url.pathname + url.search, init);
  if (options.hideLedger && url.pathname === '/.well-known/smartme.json') {
    const manifest = await response.json();
    manifest.notifications.protocol_versions = [1, 2];
    manifest.notifications.delivery_ledger_implemented = false;
    return Response.json(manifest);
  }
  if (options.hideClaimNext && url.pathname === '/.well-known/smartme.json') {
    const manifest = await response.json();
    delete manifest.delivery.report_claim_next;
    return Response.json(manifest);
  }
  return response;
};
const request = (state, path, init) => client.requestJson(state, path, { ...init, fetchFn });
const stateOf = who => ({ url: ORIGIN, token: setup[who].token });
const deliveries = () => store.all('SELECT d.event_key, d.state, d.evidence, d.attempts FROM deliveries d ORDER BY d.queued_at, d.id');
// Espera por condição, com prazo, em vez de tempo fixo: sob carga, abrir o consumidor passa de
// centenas de ms, e a mensagem postada antes dele (que começa na cabeça) nunca vira entrega.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// No prazo sem a condição, falha aqui (com a condição no texto), e não numa asserção posterior.
const until = async (check, ms = 10000) => {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await sleep(20);
  if (!check()) throw new Error('condição não atingida em ' + ms + ' ms: ' + check.toString().slice(0, 200));
  return true;
};
const consumerOpen = name =>
  until(() => !!store.get("SELECT 1 FROM delivery_consumers WHERE state='active' AND name LIKE ?", name ?? '%'));
// Cenários do diário: sem o diário anunciado pelo servidor real, terminam já (o teste todo falha
// rápido em vez de esperar o prazo do processo).
const announced = (await (await fetch(base + '/.well-known/smartme.json')).json()).notifications.delivery_ledger_implemented;
if (options.requireLedger && announced !== true) {
  server.closeAllConnections(); server.close(); store.close();
  console.log(JSON.stringify({ ledger: false }));
  process.exit(0);
}
const finish = result => { server.closeAllConnections(); server.close(); store.close(); console.log(JSON.stringify(result)); process.exit(0); };
`;
const header = headerFor('../public/client.mjs');

async function runScenario(t, body, { dir, args = {} } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), 'smartme-ledger-real-script-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const script = join(scratch, 'scenario.mjs');
  writeFileSync(script, header + body);
  const child = spawn(process.execPath, [script, dir, JSON.stringify(args)], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.exitCode === null && child.kill('SIGKILL'));
  let stdout = '',
    stderr = '';
  child.stdout.on('data', chunk => (stdout += chunk));
  child.stderr.on('data', chunk => (stderr += chunk));
  const code = await new Promise(resolve => child.once('close', resolve));
  return { code, stderr, result: stdout.trim() ? JSON.parse(stdout.trim().split('\n').at(-1)) : null };
}
function scenarioDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-ledger-real-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test(
  'fallback: servidor sem o diário no manifesto entrega pelo protocolo 2 com notify',
  { timeout: 40000 },
  async t => {
    const dir = scenarioDir(t);
    const { code, stderr, result } = await runScenario(
      t,
      `
const controller = new AbortController(), notices = [], calls = [];
const tracked = (state, path, init) => {
  if (path === '/mcp' && init?.data?.params?.name) calls.push(init.data.params.name);
  return request(state, path, init);
};
const running = client.watchDeliveries(stateOf('external'), {
  provider: 'external', signal: controller.signal, request: tracked, fetchFn, log: () => {},
  cursorFile: join(dir, 'cursor.json'),
  consumer: { name: 'real-fallback', kind: 'other' }, evidence: 'local_write',
  dispatch: async () => { throw new Error('o diário não deveria ser usado'); },
  notify: async notice => { notices.push(notice.params.meta.key); if (notices.length >= 1) controller.abort(); },
});
await new Promise(resolve => setTimeout(resolve, 100));
say('Mensagem para o receptor', { mentions: [setup.external.id], notify: 'mentioned' });
await running;
finish({ notices, calls, urls: urls.filter(url => url.startsWith('/api/agent/events')) });
`,
      { dir, args: { hideLedger: true } },
    );
    assert.equal(code, 0, stderr);
    assert(result.notices.length >= 1);
    assert(!result.calls.includes('open_delivery_consumer'), 'nenhuma ferramenta do diário');
    assert(result.urls.every(url => url.includes('protocol=2')));
  },
);

test(
  'diário real: queda entre sending e o relato vira uncertain no reinício, sem novo envio',
  { timeout: 60000 },
  async t => {
    const dir = scenarioDir(t);
    const journal = `
const journalFile = join(dir, 'cursor.json.attempt.json');
const common = { provider: 'external', request, fetchFn, log: () => {}, cursorFile: join(dir, 'cursor.json'), journalFile,
  consumer: { name: 'real-crash', kind: 'other' }, evidence: 'local_write' };
`;
    // Primeira execução: assume, grava sending e cai antes do relato.
    const first = await runScenario(
      t,
      journal +
        `
consumerOpen('real-crash').then(() => say('Primeira', { mentions: [setup.external.id], notify: 'mentioned' }));
await client.watchDeliveries(stateOf('external'), { ...common,
  dispatch: async (_items, delivery) => { delivery.sending(); finish({ crashed: true, deliveries: deliveries() }); } });
`,
      { dir, args: { requireLedger: true } },
    );
    assert.equal(first.code, 0, first.stderr);
    assert.notEqual(first.result.ledger, false, 'servidor sem o diário de entregas');
    assert.deepEqual(
      first.result.deliveries.map(item => item.state),
      ['dispatching'],
    );
    // Reinício: o diário local relata uncertain; nada é despachado de novo.
    const second = await runScenario(
      t,
      journal +
        `
const controller = new AbortController(), dispatched = [];
const running = client.watchDeliveries(stateOf('external'), { ...common, signal: controller.signal,
  log: line => { if (JSON.parse(line).event === 'attempt_reported') setTimeout(() => controller.abort(), 200); },
  dispatch: async items => { dispatched.push(...items.map(item => item.event_key)); return { accepted: items.map(item => item.delivery_id) }; } });
await running;
finish({ dispatched, deliveries: deliveries(), journal: JSON.parse(readFileSync(journalFile, 'utf8')) });
`,
      { dir, args: { requireLedger: true } },
    );
    assert.equal(second.code, 0, second.stderr);
    assert.deepEqual(second.result.dispatched, []);
    assert.deepEqual(
      second.result.deliveries.map(item => item.state),
      ['uncertain'],
    );
    assert.equal(second.result.journal.attempt, null);
  },
);

// Queda no meio do lote (QA-2): a entrega escreve item a item (sending(id), accepted(id)) e o processo
// cai logo depois do primeiro item escrito. No reinício, só ele é aceito; os dois que nunca saíram
// voltam à fila (not_sent, retry_wait), em vez de ficarem incertos.
test(
  'diário real: queda entre itens escritos um a um deixa not_sent os que nunca saíram',
  { timeout: 60000 },
  async t => {
    const dir = scenarioDir(t);
    const journal = `
const journalFile = join(dir, 'cursor.json.attempt.json');
const common = { provider: 'external', request, fetchFn, log: () => {}, journalFile,
  consumer: { name: 'real-items', kind: 'other' }, evidence: 'local_write', maxItems: 10 };
`;
    const first = await runScenario(
      t,
      journal +
        `
consumerOpen('real-items').then(() => {
  for (const body of ['Um', 'Dois', 'Três']) say(body, { mentions: [setup.external.id], notify: 'mentioned' });
});
await client.watchDeliveries(stateOf('external'), { ...common,
  dispatch: async (items, delivery) => {
    delivery.sending(items[0].delivery_id);
    delivery.accepted(items[0].delivery_id); // escrito; a queda vem antes do segundo
    finish({ items: items.length, written: items[0].event_key, deliveries: deliveries() });
  } });
`,
      { dir, args: { requireLedger: true } },
    );
    assert.equal(first.code, 0, first.stderr);
    assert.notEqual(first.result.ledger, false, 'servidor sem o diário de entregas');
    assert.equal(first.result.items, 3, 'os três avisos na mesma tentativa');
    const second = await runScenario(
      t,
      journal +
        `
const controller = new AbortController(), dispatched = [];
const running = client.watchDeliveries(stateOf('external'), { ...common, signal: controller.signal,
  log: line => { if (JSON.parse(line).event === 'attempt_reported') setTimeout(() => controller.abort(), 200); },
  dispatch: async items => { dispatched.push(...items.map(item => item.event_key)); return { accepted: items.map(item => item.delivery_id) }; } });
await running;
finish({ dispatched, deliveries: deliveries() });
`,
      { dir, args: { requireLedger: true } },
    );
    assert.equal(second.code, 0, second.stderr);
    assert.deepEqual(second.result.dispatched, []);
    const states = Object.fromEntries(second.result.deliveries.map(item => [item.event_key, item.state]));
    assert.equal(states[first.result.written], 'accepted');
    assert.deepEqual(
      Object.entries(states)
        .filter(([key]) => key !== first.result.written)
        .map(([, state]) => state),
      ['retry_wait', 'retry_wait'],
      'os que nunca saíram não ficam incertos',
    );
  },
);

test(
  'diário real: dois receptores no mesmo consumidor nunca despacham o mesmo item duas vezes',
  { timeout: 60000 },
  async t => {
    const dir = scenarioDir(t);
    const { code, stderr, result } = await runScenario(
      t,
      `
const controller = new AbortController(), dispatched = [], logs = [];
let release;
const held = new Promise(resolve => (release = resolve));
// Os dois ficam suspensos com a tentativa aberta: quem assumir primeiro segura, e o outro só pode
// receber a recusa de tentativa aberta (claim_waiting), conferida abaixo em vez de um tempo fixo.
const receiver = name => client.watchDeliveries(stateOf('external'), {
  provider: 'external', signal: controller.signal, request, fetchFn,
  log: line => logs.push({ name, ...JSON.parse(line) }),
  journalFile: join(dir, name + '.attempt.json'),
  consumer: { name: 'real-shared', kind: 'other' }, evidence: 'local_write',
  dispatch: async (items, delivery) => {
    dispatched.push(...items.map(item => name + ':' + item.event_key));
    delivery.sending();
    await held;
    return { accepted: items.map(item => item.delivery_id) };
  },
});
const first = receiver('a'), second = receiver('b');
await consumerOpen('real-shared');
say('Uma', { mentions: [setup.external.id], notify: 'mentioned' });
await until(() => dispatched.length > 0);
const holder = dispatched[0].split(':')[0];
await until(() => logs.some(item => item.event === 'claim_waiting' && item.name !== holder), 15000);
release();
await until(() => deliveries().length > 0 && deliveries().every(item => item.state === 'accepted'));
await sleep(300);
controller.abort();
await Promise.all([first, second]);
finish({
  dispatched,
  deliveries: deliveries(),
  holder,
  waiting: [...new Set(logs.filter(item => item.event === 'claim_waiting').map(item => item.name))],
});
`,
      { dir, args: { requireLedger: true } },
    );
    assert.equal(code, 0, stderr);
    assert.notEqual(result.ledger, false, 'servidor sem o diário de entregas');
    assert.equal(result.dispatched.length, 1, 'um único despacho: ' + result.dispatched.join(', '));
    // O outro receptor tentou de fato com a tentativa aberta.
    assert.deepEqual(result.waiting, [result.holder === 'a' ? 'b' : 'a']);
    assert.deepEqual(
      result.deliveries.map(item => item.state),
      ['accepted'],
    );
  },
);

// Cenários do watch-codex com App Server simulado no processo filho.
const appServer = `
const THREAD = '0199aaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', starts = [];
let status = options.status ?? 'idle', onRead = () => {};
const rpcFactory = () => ({
  request: async (method, params) => {
    if (method === 'initialize') return {};
    if (method === 'thread/read') { await onRead(); return { thread: { id: THREAD, status: { type: status } } }; }
    starts.push(params.input[0].text);
    return { turn: { id: 'turn-' + starts.length } };
  },
  initialized() {}, onNotification: () => () => {}, onClose: () => () => {}, close() {},
});
const codexFile = join(dir, 'codex.json');
if (!existsSync(codexFile)) writeFileSync(codexFile, JSON.stringify({ url: ORIGIN, token: setup.codex.token, provider: 'codex' }), { mode: 0o600 });
const signals = new (await import('node:events')).EventEmitter();
const watch = extra => client.watchCodex({ 'state-file': codexFile, 'thread-id': THREAD },
  { signals, request, fetchFn, rpcFactory, log: () => {}, ...extra });
`;

test(
  'diário real: Codex ocupado acumula; ocioso, um claim e um único turn/start com o lote',
  { timeout: 60000 },
  async t => {
    const dir = scenarioDir(t);
    const { code, stderr, result } = await runScenario(
      t,
      appServer +
        `
const running = watch();
await consumerOpen('codex:%');
for (const body of ['Um', 'Dois', 'Três']) say(body, { mentions: [setup.codex.id], notify: 'mentioned' });
await sleep(2500); // ativo: nada sai
const before = starts.length;
status = 'idle';
await until(() => starts.length > 0, 15000);
await sleep(500);
signals.emit('SIGTERM');
await running;
finish({ before, starts: starts.length, text: starts[0] ?? '', deliveries: deliveries() });
`,
      { dir, args: { status: 'active', requireLedger: true } },
    );
    assert.equal(code, 0, stderr);
    assert.notEqual(result.ledger, false, 'servidor sem o diário de entregas');
    assert.equal(result.before, 0, 'nenhum turn/start com a conversa ativa');
    assert.equal(result.starts, 1, 'um turn/start para os três avisos');
    assert.match(result.text, /3 avisos reunidos neste turno/);
    assert(result.deliveries.every(item => item.state === 'accepted' && item.evidence === 'runtime_ack'));
  },
);

test(
  'diário real: pausa observada antes do turn/start devolve à fila (delivery_deferred) e a retomada entrega uma vez',
  { timeout: 60000 },
  async t => {
    const dir = scenarioDir(t);
    const { code, stderr, result } = await runScenario(
      t,
      appServer +
        `
// Pausa entre o claim e a revalidação local: o primeiro get_room já vê a sala pausada.
let paused = false;
const pausingRequest = async (state, path, init) => {
  if (!paused && path === '/mcp' && init?.data?.params?.name === 'get_room') {
    paused = true;
    store.control(admin, setup.room, 'pause');
  }
  return request(state, path, init);
};
const running = watch({ request: pausingRequest });
await consumerOpen('codex:%');
say('Pergunta', { mentions: [setup.codex.id], notify: 'mentioned' });
await until(() => paused);
// O relato delivery_deferred devolve à fila em espera (retry_wait, 1.13.1: conta como tentativa).
await until(() => deliveries().length === 1 && deliveries()[0].state === 'retry_wait');
const whilePaused = { starts: starts.length, deliveries: deliveries() };
if (paused) store.control(admin, setup.room, 'resume');
// A espera da primeira tentativa (5 s) passa no relógio do servidor.
now += 5000;
await until(() => starts.length > 0, 15000);
await sleep(500);
signals.emit('SIGTERM');
await running;
finish({ whilePaused, starts: starts.length, deliveries: deliveries() });
`,
      { dir, args: { requireLedger: true } },
    );
    assert.equal(code, 0, stderr);
    assert.notEqual(result.ledger, false, 'servidor sem o diário de entregas');
    assert.equal(result.whilePaused.starts, 0, 'nenhum turn/start com a pausa observada');
    assert.equal(result.whilePaused.deliveries.length, 1);
    assert(result.whilePaused.deliveries.every(item => item.state === 'retry_wait' && item.attempts === 1));
    assert.equal(result.starts, 1, 'a retomada entrega uma vez');
  },
);

// 1.27 (B30): com delivery.report_claim_next no manifesto, o receptor relata e assume a próxima
// tentativa na mesma chamada; o claim_deliveries separado só abre a fila. Sem o anúncio, nada muda.
const claimNextScenario = `
const controller = new AbortController(), calls = [], accepted = [];
const tracked = async (state, path, init) => {
  const name = init?.data?.params?.name;
  if (path === '/mcp' && name) calls.push({ name, claimNext: !!init.data.params.arguments?.claim_next });
  const reply = await request(state, path, init),
    out = reply?.result?.structuredContent;
  // Termina quando a fila responde vazia depois da quarta entrega, e não por tempo.
  if (accepted.length === 4 && (name === 'claim_deliveries' ? out : out?.next)?.attempt === null) controller.abort();
  return reply;
};
const running = client.watchDeliveries(stateOf('external'), {
  provider: 'external', signal: controller.signal, request: tracked, fetchFn, log: () => {},
  consumer: { name: 'real-next', kind: 'other' }, evidence: 'local_write', maxItems: 1,
  dispatch: async items => {
    accepted.push(...items.map(item => item.delivery_id));
    return { accepted: items.map(item => item.delivery_id) };
  },
});
await consumerOpen('real-next');
for (let i = 0; i < 4; i++) say('Aviso ' + i, { mentions: [setup.external.id], notify: 'mentioned' });
await running;
finish({ calls, accepted: accepted.length, deliveries: deliveries() });
`;
test('diário real 1.27: claim_next anunciado faz o relato assumir a próxima tentativa', { timeout: 60000 }, async t => {
  const { code, stderr, result } = await runScenario(t, claimNextScenario, {
    dir: scenarioDir(t),
    args: { requireLedger: true },
  });
  assert.equal(code, 0, stderr);
  assert.equal(result.accepted, 4);
  assert.ok(result.deliveries.every(item => item.state === 'accepted'));
  const reports = result.calls.filter(call => call.name === 'report_delivery_attempt'),
    claims = result.calls.filter(call => call.name === 'claim_deliveries');
  assert.equal(reports.length, 4);
  assert.ok(
    reports.every(call => call.claimNext),
    'todo relato leva claim_next',
  );
  assert.ok(claims.length < reports.length, `claims separados: ${claims.length}`);
});
test('diário real 1.27: sem o anúncio no manifesto, nenhum relato leva claim_next', { timeout: 60000 }, async t => {
  const { code, stderr, result } = await runScenario(t, claimNextScenario, {
    dir: scenarioDir(t),
    args: { requireLedger: true, hideClaimNext: true },
  });
  assert.equal(code, 0, stderr);
  assert.equal(result.accepted, 4);
  const reports = result.calls.filter(call => call.name === 'report_delivery_attempt'),
    claims = result.calls.filter(call => call.name === 'claim_deliveries');
  assert.ok(reports.every(call => !call.claimNext));
  assert.ok(claims.length > reports.length, 'um claim por entrega e o vazio');
});
test(
  'diário real 1.27: parada durante o relato devolve a tentativa do claim_next à fila (not_sent adiado)',
  { timeout: 60000 },
  async t => {
    const { code, stderr, result } = await runScenario(
      t,
      `
const controller = new AbortController(), reported = [];
const tracked = async (state, path, init) => {
  const out = await request(state, path, init);
  const args = init?.data?.params?.arguments;
  if (init?.data?.params?.name === 'report_delivery_attempt') {
    reported.push({ outcome: args.outcome, error_code: args.error_code ?? null, claimNext: !!args.claim_next });
    if (args.claim_next) controller.abort();
  }
  return out;
};
const running = client.watchDeliveries(stateOf('external'), {
  provider: 'external', signal: controller.signal, request: tracked, fetchFn, log: () => {},
  consumer: { name: 'real-stop', kind: 'other' }, evidence: 'local_write', maxItems: 1,
  dispatch: async items => ({ accepted: items.map(item => item.delivery_id) }),
});
await consumerOpen('real-stop');
say('Um', { mentions: [setup.external.id], notify: 'mentioned' });
say('Dois', { mentions: [setup.external.id], notify: 'mentioned' });
await running;
finish({ reported, deliveries: deliveries(),
  open: store.get("SELECT COUNT(*) AS n FROM delivery_attempts WHERE state='open'").n });
`,
      { dir: scenarioDir(t), args: { requireLedger: true } },
    );
    assert.equal(code, 0, stderr);
    assert.deepEqual(result.reported, [
      { outcome: 'accepted', error_code: null, claimNext: true },
      { outcome: 'not_sent', error_code: 'delivery_deferred', claimNext: false },
    ]);
    assert.deepEqual(result.deliveries.map(item => item.state).sort(), ['accepted', 'retry_wait']);
    assert.equal(result.open, 0, 'nenhuma tentativa presa até o prazo');
  },
);
test(
  'diário real 1.27: resposta perdida do relato com claim_next: a repetição a retoma e nada fica preso',
  { timeout: 60000 },
  async t => {
    const { code, stderr, result } = await runScenario(
      t,
      `
const controller = new AbortController(), calls = [], accepted = [];
let lost = false;
const tracked = async (state, path, init) => {
  const name = init?.data?.params?.name, args = init?.data?.params?.arguments;
  const out = await request(state, path, init);
  if (path === '/mcp' && name) calls.push({ name, claimNext: !!args?.claim_next, reason: out?.result?.structuredContent?.reason ?? null });
  // O servidor gravou o relato e assumiu a próxima tentativa; a resposta não chega ao receptor.
  if (name === 'report_delivery_attempt' && args?.claim_next && !lost) {
    lost = true;
    throw Object.assign(new Error('resposta perdida'), { name: 'TimeoutError' });
  }
  return out;
};
const running = client.watchDeliveries(stateOf('external'), {
  provider: 'external', signal: controller.signal, request: tracked, fetchFn, log: () => {},
  consumer: { name: 'real-lost', kind: 'other' }, evidence: 'local_write', maxItems: 1, leaseMs: 10000,
  dispatch: async items => {
    accepted.push(...items.map(item => item.delivery_id));
    if (accepted.length === 3) setTimeout(() => controller.abort(), 300);
    return { accepted: items.map(item => item.delivery_id) };
  },
});
setTimeout(() => controller.abort(), 9000);
await consumerOpen('real-lost');
for (let i = 0; i < 3; i++) say('Aviso ' + i, { mentions: [setup.external.id], notify: 'mentioned' });
await running;
finish({ calls, accepted: accepted.length, deliveries: deliveries(),
  open: store.get("SELECT COUNT(*) AS n FROM delivery_attempts WHERE state='open'").n });
`,
      { dir: scenarioDir(t), args: { requireLedger: true } },
    );
    assert.equal(code, 0, stderr);
    assert.equal(result.accepted, 3, 'as três entregas antes do prazo de 9 s');
    assert.ok(result.deliveries.every(item => item.state === 'accepted'));
    assert.equal(result.open, 0, 'nenhuma tentativa presa até o prazo');
    assert.ok(!result.calls.some(call => call.reason === 'attempt_open'), 'nenhum claim esperando a tentativa órfã');
  },
);
test(
  'diário real 1.29: relato sem resposta vence o prazo da tentativa e a repetição o grava, sem esperar o prazo total',
  { timeout: 60000 },
  async t => {
    const { code, stderr, result } = await runScenario(
      t,
      `
const controller = new AbortController(), reports = [];
let accepted = 0, hung = false;
const tracked = async (state, path, init) => {
  const name = init?.data?.params?.name;
  if (name === 'report_delivery_attempt') {
    reports.push(Date.now());
    // O primeiro relato fica sem resposta (servidor parado): só termina quando o sinal da tentativa vence.
    if (!hung) {
      hung = true;
      return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    }
  }
  return request(state, path, init);
};
const running = client.watchDeliveries(stateOf('external'), {
  provider: 'external', signal: controller.signal, request: tracked, fetchFn, log: () => {},
  consumer: { name: 'real-hang', kind: 'other' }, evidence: 'local_write', maxItems: 1, leaseMs: 10000,
  reportAttemptMs: 300, reportDeadlineMs: 20000, wait: async () => {},
  dispatch: async items => {
    accepted += items.length;
    return { accepted: items.map(item => item.delivery_id) };
  },
});
const started = Date.now();
const done = setInterval(() => {
  if (deliveries().every(item => item.state === 'accepted') && deliveries().length) controller.abort();
}, 50);
setTimeout(() => controller.abort(), 8000);
await consumerOpen('real-hang');
say('Aviso único', { mentions: [setup.external.id], notify: 'mentioned' });
await running;
clearInterval(done);
finish({ accepted, reports: reports.length, gap: reports.length > 1 ? reports[1] - reports[0] : null,
  elapsed: Date.now() - started, deliveries: deliveries() });
`,
      { dir: scenarioDir(t), args: { requireLedger: true } },
    );
    assert.equal(code, 0, stderr);
    assert.equal(result.accepted, 1);
    assert.ok(
      result.deliveries.length === 1 && result.deliveries[0].state === 'accepted',
      'relato gravado no servidor',
    );
    assert.equal(result.reports, 2, 'uma tentativa sem resposta e a repetição');
    assert.ok(
      result.gap >= 250 && result.gap < 3000,
      'a repetição sai logo depois do prazo da tentativa: ' + result.gap,
    );
  },
);
