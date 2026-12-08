// Modo sob demanda contra o servidor HTTP real em loopback (1.13.2), cada cenário num processo filho
// (relógio, fetch e servidor não dependem de outros testes): connect, aprovação pelo administrador e
// o aviso de uma menção. Com o diário no manifesto, o canal entra no protocolo 3 (claude-channel,
// channel_write); com o manifesto de um servidor 1.12, segue no protocolo 2; com a rede caindo entre
// o aviso escrito e o relato, o diário local guarda o relato decidido e o repete quando ela volta.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const moduleUrl = path => JSON.stringify(new URL(path, import.meta.url).href);
// Cabeçalho comum: servidor real sobre uma base nova em `dir`, fetch e requestJson redirecionados ao
// loopback e o modo sob demanda ligado por STDIO simulado. `hideLedger` reescreve o manifesto como o
// de um servidor 1.12; `dropReport` derruba a rede no primeiro report_delivery_attempt (toda conexão
// nova falha até `net.down` voltar a false; o fluxo já aberto continua).
const header = `
import { createServer } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { Store } from ${moduleUrl('../src/store.mjs')};
import { createHandler } from ${moduleUrl('../src/http.mjs')};
import * as client from ${moduleUrl('../public/client.mjs')};
setTimeout(() => process.exit(3), 25000).unref();
const ORIGIN = 'https://smartme-demand.example.test', dir = process.argv[2], options = JSON.parse(process.argv[3] ?? '{}');
let now = Date.now();
const store = new Store(join(dir, 'smartme.db'), { clock: () => now, log: null });
store.run("INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Admin','human','admin','admin',?)", now);
const admin = store.principal('admin');
const server = createServer(createHandler(store, { origin: ORIGIN, agentEventsTickMs: 20 }));
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port, urls = [], tools = [], net = { down: false, dropped: false };
const fetchFn = async (input, init) => {
  const url = new URL(String(input));
  if (net.down) throw new TypeError('fetch failed');
  urls.push(url.pathname + url.search);
  const response = await fetch(base + url.pathname + url.search, init);
  if (options.hideLedger && url.pathname === '/.well-known/smartme.json') {
    const manifest = await response.json();
    manifest.notifications.protocol_versions = [1, 2];
    manifest.notifications.delivery_ledger_implemented = false;
    return Response.json(manifest);
  }
  return response;
};
const request = (state, path, init) => {
  const name = path === '/mcp' ? init?.data?.params?.name : undefined;
  if (name) tools.push(name);
  if (name === 'report_delivery_attempt' && options.dropReport && !net.dropped) net.dropped = net.down = true;
  return client.requestJson(state, path, { ...init, fetchFn });
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check, ms = 10000) => {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await sleep(20);
  if (!check()) throw new Error('condição não atingida em ' + ms + ' ms: ' + check.toString().slice(0, 200));
  return true;
};
const deliveries = () => store.all('SELECT event_key, state, evidence FROM deliveries ORDER BY queued_at, id');
const consumers = () => store.all('SELECT name, kind, principal_id, state FROM delivery_consumers');
// STDIO do cliente MCP e o modo sob demanda com canal.
const input = new PassThrough(), output = new PassThrough(), messages = [], stateDir = join(dir, 'clients');
let buffer = '', nextId = 0;
output.on('data', chunk => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\\n')) >= 0) {
    messages.push(JSON.parse(buffer.slice(0, end)));
    buffer = buffer.slice(end + 1);
  }
});
const running = client.serveOnDemand(
  { url: ORIGIN, channel: true, project: dir, 'state-dir': stateDir },
  { input, output, request, fetchFn, log: () => {}, wait: (ms, signal) => client.waitForPoll(Math.min(ms, 50), signal) },
);
const send = async (method, params) => {
  const id = ++nextId;
  input.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\\n');
  await until(() => messages.some(m => m.id === id));
  return messages.find(m => m.id === id);
};
const channel = event =>
  messages.filter(m => m.method === 'notifications/claude/channel' && (!event || m.params.meta.event === event));
// Handshake, connect, aprovação pelo administrador e a sessão numa sala fixa livre.
async function connected() {
  await send('initialize', { protocolVersion: '2025-06-18' });
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n');
  await send('tools/call', { name: 'connect', arguments: {} });
  const participant = store.decideJoin(admin, store.listJoins(admin)[0].id, { action: 'approve' }).participant;
  await until(() => channel('connection_ready').length > 0);
  const room = store.createRoom(admin, {
    title: 'Sob demanda', objective: 'Avisos', room_type: 'fixed', participation_mode: 'open', limit_policy: 'time_only',
    participants: [participant.id],
  });
  return { participant: participant.id, room: room.id };
}
const mention = (session, body) => {
  now += 2100;
  return store.postMessage(admin, session.room, { body, request_key: randomUUID(), mentions: [session.participant], notify: 'mentioned' }).message;
};
// Desconecta pela ferramenta, fecha o STDIO e devolve o que o teste confere.
async function finish(extra = {}) {
  // Arquivos e consumidores com a sessão ainda conectada.
  const files = readdirSync(stateDir).sort(),
    live = consumers();
  const closed = (await send('tools/call', { name: 'disconnect', arguments: {} })).result.structuredContent;
  input.end();
  await running;
  const result = {
    notices: channel().map(m => m.params.meta),
    deliveries: deliveries(),
    consumers: live,
    consumersAfter: store.all('SELECT name, state, stop_reason FROM delivery_consumers'),
    events: urls.filter(url => url.startsWith('/api/agent/events')),
    tools: [...new Set(tools)],
    files,
    filesAfter: readdirSync(stateDir),
    closed,
    ...extra,
  };
  server.closeAllConnections();
  server.close();
  store.close();
  console.log(JSON.stringify(result));
  process.exit(0);
}
`;
async function runScenario(t, body, args = {}) {
  const scratch = mkdtempSync(join(tmpdir(), 'smartme-demand-real-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const script = join(scratch, 'scenario.mjs');
  writeFileSync(script, header + body);
  const child = spawn(process.execPath, [script, scratch, JSON.stringify(args)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.exitCode === null && child.kill('SIGKILL'));
  let stdout = '',
    stderr = '';
  child.stdout.on('data', chunk => (stdout += chunk));
  child.stderr.on('data', chunk => (stderr += chunk));
  const code = await new Promise(resolve => child.once('close', resolve));
  return { code, stderr, result: stdout.trim() ? JSON.parse(stdout.trim().split('\n').at(-1)) : null };
}
const journalFiles = files => files.filter(name => name.endsWith('.replies.json.attempt.json'));

test('sob demanda real: com o diário anunciado, o canal entra no protocolo 3 (claude-channel, channel_write)', async t => {
  const { code, stderr, result } = await runScenario(
    t,
    `
const session = await connected();
await until(() => consumers().some(item => item.state === 'active'));
const sent = mention(session, 'Pergunta para a sessão');
await until(() => channel('mention').length > 0);
await until(() => deliveries().length === 1 && deliveries()[0].state === 'accepted');
await finish({ message: sent.id, participant: session.participant });
`,
  );
  assert.equal(code, 0, stderr);
  assert.deepEqual(
    result.notices.map(meta => meta.event),
    ['connection_ready', 'mention'],
  );
  assert.equal(result.notices[1].key, 'message:' + result.message);
  assert.deepEqual(result.consumers, [
    { name: 'claude-channel', kind: 'claude_channel', principal_id: result.participant, state: 'active' },
  ]);
  assert.deepEqual(result.deliveries, [
    { event_key: 'message:' + result.message, state: 'accepted', evidence: 'channel_write' },
  ]);
  // F2: o disconnect encerra a sessão (close_session), e o consumidor dela para na mesma transação.
  assert.deepEqual(result.consumersAfter, [
    { name: 'claude-channel', state: 'stopped', stop_reason: 'connection_closed' },
  ]);
  assert(result.events.length > 0 && result.events.every(url => url.includes('protocol=3&consumer=')));
  for (const name of ['open_delivery_consumer', 'claim_deliveries', 'report_delivery_attempt'])
    assert(result.tools.includes(name), name);
  // O diário local fica ao lado da identidade da sessão e sai com ela no disconnect.
  assert.equal(journalFiles(result.files).length, 1);
  assert.equal(result.closed.server_closed, true);
  assert.deepEqual(result.filesAfter, []);
});

test('sob demanda real: manifesto sem o diário (servidor 1.12) segue no protocolo 2', async t => {
  const { code, stderr, result } = await runScenario(
    t,
    `
const session = await connected();
await until(() => urls.some(url => url.startsWith('/api/agent/events')));
await sleep(200);
const sent = mention(session, 'Pergunta pelo protocolo 2');
await until(() => channel('mention').length > 0);
await finish({ message: sent.id });
`,
    { hideLedger: true },
  );
  assert.equal(code, 0, stderr);
  assert.deepEqual(
    result.notices.map(meta => meta.event),
    ['connection_ready', 'mention'],
  );
  assert.equal(result.notices[1].key, 'message:' + result.message);
  assert(result.events.length > 0 && result.events.every(url => url.includes('protocol=2')));
  assert(!result.tools.some(name => /deliver/.test(name)), 'nenhuma ferramenta do diário: ' + result.tools);
  assert.deepEqual(result.consumers, []);
  assert.deepEqual(result.consumersAfter, []);
  assert.deepEqual(journalFiles(result.files), []);
  assert.deepEqual(result.filesAfter, []);
});

test('sob demanda real: rede cai entre o aviso e o relato; o diário local repete o relato, sem novo aviso', async t => {
  const { code, stderr, result } = await runScenario(
    t,
    `
const session = await connected();
await until(() => consumers().some(item => item.state === 'active'));
const sent = mention(session, 'Pergunta antes da queda');
await until(() => net.down);
const journal = join(stateDir, readdirSync(stateDir).find(name => name.endsWith('.replies.json.attempt.json')));
const pending = () => JSON.parse(readFileSync(journal, 'utf8')).attempt;
// O relato não chegou: o diário local guarda a decisão, e a entrega segue em voo no servidor.
await until(() => pending()?.report !== undefined);
const during = { attempt: pending(), deliveries: deliveries(), notices: channel('mention').length };
net.down = false;
await until(() => deliveries()[0]?.state === 'accepted');
await until(() => pending() === null);
await sleep(300);
await finish({ message: sent.id, during });
`,
    { dropReport: true },
  );
  assert.equal(code, 0, stderr);
  const { attempt, deliveries, notices } = result.during;
  assert.equal(attempt.phase, 'sending');
  assert.deepEqual(attempt.report, { outcome: 'accepted', evidence: 'channel_write' });
  assert.deepEqual(
    deliveries.map(item => item.state),
    ['dispatching'],
  );
  assert.equal(notices, 1);
  assert.deepEqual(result.deliveries, [
    { event_key: 'message:' + result.message, state: 'accepted', evidence: 'channel_write' },
  ]);
  assert.deepEqual(
    result.notices.map(meta => meta.event),
    ['connection_ready', 'mention'],
    'o aviso não é escrito de novo',
  );
  assert.deepEqual(result.filesAfter, []);
});
