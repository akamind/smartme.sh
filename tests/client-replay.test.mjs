// B06 no conector: watchAgentEvents pede protocol=2, relata replay_head, cursor_ahead e
// replay_complete só com números e rótulos, nunca reinicia o cursor por conta própria e segue
// compatível com servidores 1.9.x. Nada aqui troca globais (fetch, timers): tudo é injetado, e o
// cenário com o servidor real roda num processo filho.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createState, watchAgentEvents, watchEvents } from '../public/client.mjs';

const identity = { id: 'agent-1', kind: 'agent', provider: 'external', enabled: true },
  state = { url: 'https://smartme.example.test', token: 'CREDENCIAL-QUE-NAO-PODE-IR-PARA-O-LOG-' + 'x'.repeat(8) };
const frame = (event, data, id) =>
  (id === undefined ? '' : 'id: ' + id + '\n') +
  'event: ' +
  event +
  '\ndata: ' +
  (typeof data === 'string' ? data : JSON.stringify(data)) +
  '\n\n';
const sse = text => new Response(text, { headers: { 'content-type': 'text/event-stream' } });
const request = async (s, path, { data }) => {
  assert.equal(path, '/mcp');
  assert.equal(data.params.name, 'whoami');
  return { jsonrpc: '2.0', id: data.id, result: { structuredContent: identity } };
};
const notice = id => ({ key: 'message:' + id, event: 'room_activity', room_id: 'room-1', message_id: id });
const head = (extra = {}) => ({
  protocol: 2,
  after_id: 0,
  private_after_id: 0,
  head_after_id: 12,
  head_private_after_id: 3,
  private_track: 'enabled',
  ...extra,
});
const complete = (extra = {}) => ({
  after_id: 12,
  private_after_id: 3,
  head_after_id: 12,
  head_private_after_id: 3,
  scope: 'history',
  ...extra,
});
// Fluxo da versão 1 (como um servidor 1.9.x) e o mesmo fluxo com os frames da versão 2.
const v1Stream = 'retry: 3000\n\n' + frame('notification', notice(11)) + frame('notification', notice(12));
const v1Body = v1Stream + frame('cursor', { after_id: 12, private_after_id: 3 }, 12) + ': heartbeat\n\n';
const v2Body =
  'retry: 3000\n\n' +
  frame('replay_head', head()) +
  frame('notification', notice(11)) +
  frame('notification', notice(12)) +
  frame('cursor', { after_id: 12, private_after_id: 3 }, 12) +
  frame('replay_complete', complete()) +
  ': heartbeat\n\n';

function cursorFile(t, saved) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-client-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'cursor.json');
  if (saved) writeFileSync(file, JSON.stringify({ principal_id: identity.id, seen: [], ...saved }), { mode: 0o600 });
  return file;
}
// watchAgentEvents sobre corpos SSE prontos, uma conexão por corpo; para depois do último.
async function run(bodies, { cursor, onReplayComplete } = {}) {
  const urls = [],
    logs = [],
    notices = [],
    controller = new AbortController();
  await watchAgentEvents(state, {
    provider: 'external',
    request,
    cursorFile: cursor,
    signal: controller.signal,
    log: line => logs.push(JSON.parse(line)),
    notify: async n => notices.push(n.params.meta.key),
    onReplayComplete,
    fetchFn: async url => {
      urls.push(new URL(url));
      return sse(bodies[urls.length - 1]);
    },
    wait: async () => {
      if (urls.length >= bodies.length) controller.abort();
    },
  });
  return { urls, logs, notices, events: logs.map(entry => entry.event) };
}
const replayLogs = logs => logs.filter(entry => entry.event.startsWith('replay_') || entry.event === 'cursor_ahead');

test('pede protocol=2 e relata cabeça e término só com números e rótulos', async t => {
  const completed = [],
    cursor = cursorFile(t),
    out = await run([v2Body], { cursor, onReplayComplete: info => completed.push(info) });
  assert.equal(out.urls.length, 1);
  assert.equal(out.urls[0].pathname, '/api/agent/events');
  assert.equal(out.urls[0].searchParams.get('protocol'), '2');
  assert.equal(out.urls[0].searchParams.get('after'), '0');
  assert.equal(out.urls[0].searchParams.get('private_after'), '0');
  assert.deepEqual(out.notices, ['message:11', 'message:12']);
  assert.deepEqual(replayLogs(out.logs), [
    {
      component: 'smartme-events',
      event: 'replay_head',
      head_after_id: 12,
      head_private_after_id: 3,
      private_track: 'enabled',
    },
    { component: 'smartme-events', event: 'replay_complete', ...complete() },
  ]);
  assert.deepEqual(completed, [complete()], 'onReplayComplete recebe os cursores e as cabeças');
  const saved = JSON.parse(readFileSync(cursor, 'utf8'));
  assert.equal(saved.after_id, 12);
  assert.equal(saved.private_after_id, 3);
  assert(!JSON.stringify(out.logs).includes(state.token));
  assert(!out.events.includes('reconnecting'));
});

test('cursor_ahead só relata: o cursor do cliente segue e a reconexão pede o mesmo valor', async t => {
  const cursor = cursorFile(t, { after_id: 99, private_after_id: 7 }),
    opening =
      'retry: 3000\n\n' +
      frame('replay_head', head({ after_id: 99, private_after_id: 7 })) +
      frame('cursor_ahead', { track: 'room', after_id: 99, head_after_id: 12 }) +
      frame('cursor_ahead', { track: 'private', private_after_id: 7, head_private_after_id: 3 }),
    body =
      opening +
      frame('cursor', { after_id: 99, private_after_id: 7 }, 99) +
      frame('replay_complete', complete({ after_id: 99, private_after_id: 7 })) +
      ': heartbeat\n\n';
  // A primeira conexão cai logo depois dos diagnósticos, antes de qualquer cursor do servidor.
  const out = await run([opening, body, body], { cursor });
  assert.deepEqual(
    out.urls.map(url => [url.searchParams.get('after'), url.searchParams.get('private_after')]),
    [
      ['99', '7'],
      ['99', '7'],
      ['99', '7'],
    ],
    'nenhum reinício para a cabeça',
  );
  const reported = [
    { component: 'smartme-events', event: 'cursor_ahead', track: 'room', after_id: 99, head_after_id: 12 },
    {
      component: 'smartme-events',
      event: 'cursor_ahead',
      track: 'private',
      private_after_id: 7,
      head_private_after_id: 3,
    },
  ];
  assert.deepEqual(
    out.logs.filter(entry => entry.event === 'cursor_ahead'),
    [...reported, ...reported, ...reported],
    'uma linha por trilha à frente, em cada conexão',
  );
  const saved = JSON.parse(readFileSync(cursor, 'utf8'));
  assert.deepEqual([saved.after_id, saved.private_after_id], [99, 7]);
  assert(!out.events.includes('cursor_reset') && !out.events.includes('reconnecting'));
});

test('servidor 1.9.x (sem frames da versão 2): mesma entrega, sem diagnósticos de replay', async t => {
  const completed = [],
    old = await run([v1Body], { cursor: cursorFile(t), onReplayComplete: info => completed.push(info) }),
    current = await run([v2Body], { cursor: cursorFile(t) });
  assert.deepEqual(old.notices, current.notices);
  assert.deepEqual(old.events, ['connected']);
  assert.deepEqual(completed, []);
  assert.equal(old.urls[0].searchParams.get('protocol'), '2', 'o parâmetro é ignorado pelo servidor antigo');
});

test('frame da versão 2 malformado é pulado com replay_frame_skipped, sem falha nem reconexão', async t => {
  const completed = [],
    cursor = cursorFile(t),
    malformed = [
      ['replay_head', '{"protocol":2,'],
      ['replay_head', head({ protocol: 3 })],
      ['replay_head', head({ private_track: 'disabled' })],
      ['replay_head', head({ head_after_id: -1 })],
      ['cursor_ahead', { track: 'outra', after_id: 9, head_after_id: 2 }],
      ['cursor_ahead', { track: 'room', after_id: '9', head_after_id: 2 }],
      ['cursor_ahead', { track: 'private', after_id: 9, head_after_id: 2 }],
      ['replay_complete', complete({ scope: 'live' })],
      ['replay_complete', complete({ head_private_after_id: 'x' })],
      ['replay_complete', 'null'],
    ];
  const body =
    'retry: 3000\n\n' +
    malformed.map(([event, data]) => frame(event, data)).join('') +
    frame('notification', notice(12)) +
    frame('cursor', { after_id: 12, private_after_id: 3 }, 12);
  const out = await run([body], { cursor, onReplayComplete: info => completed.push(info) });
  assert.deepEqual(
    replayLogs(out.logs),
    malformed.map(([event]) => ({ component: 'smartme-events', event: 'replay_frame_skipped', frame: event })),
  );
  assert.deepEqual(out.notices, ['message:12'], 'o fluxo segue depois dos frames pulados');
  assert.equal(JSON.parse(readFileSync(cursor, 'utf8')).after_id, 12);
  assert.equal(out.urls.length, 1);
  assert.deepEqual(out.events, ['connected', ...malformed.map(() => 'replay_frame_skipped')]);
  assert.deepEqual(completed, []);
});

test('watch-events: stdout continua só com referências v1 e os diagnósticos vão ao stderr', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-client-replay-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exported = async (body, name) => {
    const stateFile = join(dir, name + '.json'),
      parts = [],
      logs = [],
      signals = new EventEmitter();
    createState(stateFile, { url: state.url });
    const output = new Writable({
      write(chunk, _encoding, callback) {
        parts.push(chunk.toString());
        callback();
      },
    });
    const code = await watchEvents(
      { 'state-file': stateFile, 'cursor-file': join(dir, name + '.cursor.json') },
      {
        request,
        output,
        signals,
        log: line => logs.push(JSON.parse(line)),
        fetchFn: async () => sse(body),
        wait: async () => signals.emit('SIGTERM'),
      },
    );
    return { code, stdout: parts.join(''), logs };
  };
  const cliBody =
      'retry: 3000\n\n' +
      frame('replay_head', head()) +
      frame('cursor_ahead', { track: 'room', after_id: 15, head_after_id: 12 }) +
      frame('notification', notice(11)) +
      frame('notification', notice(12)) +
      frame('cursor', { after_id: 12, private_after_id: 3 }, 12) +
      frame('replay_complete', complete()) +
      frame('cursor_ahead', { track: 'room' }) +
      ': heartbeat\n\n',
    old = await exported(v1Body, 'v1'),
    current = await exported(cliBody, 'v2');
  assert.equal(old.code, 0);
  assert.equal(current.code, 0);
  assert.equal(current.stdout, old.stdout, 'stdout idêntico com ou sem os frames da versão 2');
  for (const line of current.stdout.trim().split('\n')) {
    const reference = JSON.parse(line);
    assert.equal(reference.type, 'smartme_event_reference');
    assert.equal(reference.version, 1);
  }
  const diagnostics = current.logs.filter(entry => !['started', 'connected', 'stopped'].includes(entry.event));
  assert.deepEqual(diagnostics, [
    {
      component: 'smartme-watch-events',
      event: 'replay_head',
      head_after_id: 12,
      head_private_after_id: 3,
      private_track: 'enabled',
      provider: 'external',
    },
    {
      component: 'smartme-watch-events',
      event: 'cursor_ahead',
      track: 'room',
      after_id: 15,
      head_after_id: 12,
      provider: 'external',
    },
    { component: 'smartme-watch-events', event: 'replay_complete', ...complete(), provider: 'external' },
    {
      component: 'smartme-watch-events',
      event: 'replay_frame_skipped',
      reason: 'invalid_replay_frame',
      frame: 'cursor_ahead',
      provider: 'external',
    },
  ]);
  assert.deepEqual(
    old.logs.map(entry => entry.event),
    ['started', 'connected', 'stopped'],
  );
});

const moduleUrl = path => JSON.stringify(new URL(path, import.meta.url).href);
// Servidor HTTP real com protocolo 2, num processo próprio (timers e fetch reais, sem os mocks
// globais de outros arquivos): backlog acima de 50 nas duas trilhas.
const realServerScenario = `
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Store } from ${moduleUrl('../src/store.mjs')};
import { createHandler } from ${moduleUrl('../src/http.mjs')};
import { dispatchMcp } from ${moduleUrl('../src/mcp.mjs')};
import { watchAgentEvents } from ${moduleUrl('../public/client.mjs')};
setTimeout(() => process.exit(3), 15000).unref();
const ORIGIN = 'https://smartme-replay.example.test';
let now = Date.now();
const store = new Store(':memory:', { clock: () => now, log: null });
store.run("INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Admin','human','admin','admin',?)", now);
const admin = store.principal('admin'),
  made = store.createPrincipal(admin, { name: 'Agente', provider: 'external' }),
  agent = store.authenticateToken(made.token),
  alice = store.createPrincipal(admin, { name: 'Alice', kind: 'human', username: 'alice' }, 'hash').participant;
store.updatePrincipal(admin, agent.id, { can_contact: true });
store.updatePrincipal(admin, alice.id, { can_contact: true });
const room = store.createRoom(admin, {
  title: 'Backlog', objective: 'Replay', room_type: 'fixed', participation_mode: 'open', limit_policy: 'time_only',
  participants: [agent.id],
});
for (let i = 0; i < 120; i++) {
  now += 2100;
  store.postMessage(admin, room.id, { body: 'Mensagem ' + i, request_key: randomUUID() });
}
for (let i = 0; i < 70; i++) {
  now += 2100;
  store.sendDirectMessage(store.principal(alice.id), { recipient_id: agent.id, body: 'Privada', request_key: randomUUID() });
}
const server = createServer(createHandler(store, { origin: ORIGIN, agentEventsTickMs: 20 }));
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port, controller = new AbortController(),
  keys = [], logs = [], completions = [], urls = [], cursorFile = join(process.argv[2], 'cursor.json');
const running = watchAgentEvents({ url: ORIGIN, token: made.token }, {
  provider: 'external',
  signal: controller.signal,
  cursorFile,
  request: async (s, path, { data }) => dispatchMcp(store, store.authenticateToken(s.token), data),
  fetchFn: (input, options) => {
    const url = new URL(String(input));
    urls.push(url.search);
    return fetch(base + url.pathname + url.search, options);
  },
  notify: async n => keys.push(n.params.meta.key),
  log: line => logs.push(JSON.parse(line)),
  onReplayComplete: info => {
    completions.push({ info, delivered: keys.length });
    setTimeout(() => controller.abort(), 100);
  },
});
await running;
server.closeAllConnections();
server.close();
console.log(JSON.stringify({
  keys: keys.length,
  unique: new Set(keys).size,
  completions,
  heads: logs.filter(entry => entry.event === 'replay_head'),
  skipped: logs.filter(entry => entry.event === 'replay_frame_skipped').length,
  reconnects: logs.filter(entry => entry.event === 'reconnecting').length,
  saved: JSON.parse(readFileSync(cursorFile, 'utf8')),
  urls,
  tokenInLogs: JSON.stringify(logs).includes(made.token),
}));
store.close();
process.exit(0);
`;
test(
  'contra o servidor real: backlog acima de 50, um replay_complete no fim e cursor na cabeça',
  { timeout: 20000 },
  async t => {
    const dir = mkdtempSync(join(tmpdir(), 'smartme-client-replay-real-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const script = join(dir, 'scenario.mjs');
    writeFileSync(script, realServerScenario);
    const child = spawn(process.execPath, [script, dir], { stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => child.exitCode === null && child.kill('SIGKILL'));
    let stdout = '',
      stderr = '';
    child.stdout.on('data', chunk => (stdout += chunk));
    child.stderr.on('data', chunk => (stderr += chunk));
    const code = await new Promise(resolve => child.once('close', resolve));
    assert.equal(code, 0, stderr);
    const result = JSON.parse(stdout.trim().split('\n').at(-1));
    assert.equal(result.keys, 190);
    assert.equal(result.unique, 190);
    assert.equal(result.completions.length, 1, 'um único replay_complete por conexão');
    const [{ info, delivered }] = result.completions;
    assert.equal(delivered, 190, 'o término só chega depois do backlog inteiro');
    assert.deepEqual(info, {
      after_id: 120,
      private_after_id: 70,
      head_after_id: 120,
      head_private_after_id: 70,
      scope: 'history',
    });
    assert.deepEqual(result.heads, [
      {
        component: 'smartme-events',
        event: 'replay_head',
        head_after_id: 120,
        head_private_after_id: 70,
        private_track: 'enabled',
      },
    ]);
    assert.equal(result.skipped, 0);
    assert.equal(result.reconnects, 0);
    assert.deepEqual([result.saved.after_id, result.saved.private_after_id], [120, 70]);
    assert.deepEqual(result.urls, ['?protocol=2&after=0&private_after=0']);
    assert.equal(result.tokenInLogs, false);
  },
);
