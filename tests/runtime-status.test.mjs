import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Store, SCHEMA_VERSION } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { serviceVersion, runtimeStartedAt } from '../src/version.mjs';

class Response extends Writable {
  constructor(options = {}) {
    super();
    this.headers = {};
    this.statusCode = 200;
    this.headersSent = false;
    this.output = '';
    this.options = options;
  }
  setHeader(k, v) {
    this.headers[k.toLowerCase()] = v;
  }
  writeHead(code, headers = {}) {
    this.statusCode = code;
    for (const [k, v] of Object.entries(headers)) this.setHeader(k, v);
    this.headersSent = true;
    return this;
  }
  write(chunk, ...args) {
    if (this.options.throwOn && String(chunk).includes(this.options.throwOn))
      throw new Error('Falha simulada do transporte');
    const writable = super.write(chunk, ...args);
    return this.options.blockOn && String(chunk).includes(this.options.blockOn) ? false : writable;
  }
  _write(chunk, encoding, cb) {
    this.output += chunk.toString();
    cb();
  }
}
function begin(handler, path, { method = 'GET', headers = {}, data, responseOptions = {} } = {}) {
  const req = new PassThrough();
  req.method = method;
  req.url = path;
  req.headers = { ...(data !== undefined ? { 'content-type': 'application/json' } : {}), ...headers };
  req.socket = { remoteAddress: '127.0.0.1' };
  const res = new Response(responseOptions),
    finished = new Promise(resolve => res.once('finish', resolve));
  const handling = handler(req, res);
  return { req, res, handling, finished };
}
async function request(handler, path, options = {}) {
  const pending = begin(handler, path, options);
  pending.req.end(options.data !== undefined ? JSON.stringify(options.data) : undefined);
  await pending.handling;
  await pending.finished;
  return { status: pending.res.statusCode, json: JSON.parse(pending.res.output), text: pending.res.output };
}
function fixture(t) {
  const store = new Store(':memory:');
  store.run(
    "INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)",
    Date.now(),
  );
  const admin = store.principal('admin'),
    session = store.addSession(admin),
    streams = [];
  const a = store.createPrincipal(admin, { name: 'Codex de teste', provider: 'codex' });
  const observer = store.createPrincipal(
    admin,
    { name: 'Pessoa observadora', kind: 'human', username: 'observer' },
    'fixture-hash',
  );
  const observerSession = store.addSession(store.principal(observer.participant.id));
  const handler = createHandler(store, {
      origin: 'https://smartme.example',
      publicDir: fileURLToPath(new URL('../public', import.meta.url)),
    }),
    auth = { cookie: '__Host-smartme_session=' + session.token, 'x-csrf-token': session.csrf };
  t.after(() => {
    for (const res of streams) res.destroy();
    store.close();
  });
  const open = async (token = a.token, responseOptions = {}) => {
    const pending = begin(handler, '/api/agent/events', {
      headers: { authorization: 'Bearer ' + token },
      responseOptions,
    });
    streams.push(pending.res);
    pending.req.end();
    await pending.handling;
    return pending.res;
  };
  const participants = async () => (await request(handler, '/api/participants', { headers: auth })).json.participants;
  const participant = async () => (await participants()).find(p => p.id === a.participant.id);
  return { store, admin, a, handler, auth, observerSession, open, participants, participant };
}
const mcpHeaders = token => ({ authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream' });

test('diagnóstico de participantes continua privado e autorização não significa conexão', async t => {
  const f = fixture(t);
  assert.equal((await request(f.handler, '/api/participants')).status, 401);
  assert.equal(
    (
      await request(f.handler, '/api/participants', {
        headers: { cookie: '__Host-smartme_session=' + f.observerSession.token },
      })
    ).status,
    403,
  );
  assert.equal((await request(f.handler, '/api/participants', { headers: mcpHeaders(f.a.token) })).status, 401);
  assert.equal((await request(f.handler, '/api/agent/events')).status, 401);
  const participant = await f.participant();
  assert.equal(participant.enabled, true);
  assert.deepEqual(participant.runtime, {
    mcp_last_seen_at: null,
    connections: [],
    sse: { connected: false, connections: 0, last_signal_at: null },
  });
  assert.equal((await f.participants()).find(p => p.id === 'admin').runtime, undefined);
  assert(!JSON.stringify(participant).includes(f.a.token));
  assert.equal(participant.token_hash, undefined);
});

// Diálogo global de Participantes (1.13.2): GET /api/participants traz runtime_presence com as regras de
// get_room e list_rooms (participantPresence). Estado declarado da identidade de sessão; null para
// humano e identidade permanente; na identidade revogada, zerado como na sala, com a data guardada.
test('participantes: runtime_presence igual ao de get_room e null fora da identidade de sessão', async t => {
  const f = fixture(t),
    id = f.a.participant.id,
    durable = f.store.createPrincipal(f.admin, { name: 'Permanente', identity_mode: 'durable' }).participant,
    room = f.store.createRoom(f.admin, {
      title: 'Presença',
      objective: 'Presença no painel',
      participation_mode: 'open',
      limit_policy: 'time_only',
      participants: [id, durable.id],
    }),
    inRoom = () => f.store.roomDetail(f.store.principal('admin'), room.id).participants.find(m => m.id === id);
  const listed = await f.participants(),
    before = listed.find(p => p.id === id);
  assert.deepEqual(before.runtime_presence, inRoom().runtime_presence);
  assert.deepEqual([before.runtime_presence.state, before.runtime_presence.fresh], ['unknown', false]);
  assert.equal(before.runtime_presence.reported_at, null);
  assert.deepEqual(before.declared_fields, ['provider', 'client_kind']);
  assert.equal(listed.find(p => p.id === 'admin').runtime_presence, null);
  assert.equal(listed.find(p => p.id === durable.id).runtime_presence, null);
  f.store.setPresence(f.store.authenticateToken(f.a.token), { runtime: 'busy', reason: 'user' });
  let presence = (await f.participant()).runtime_presence;
  assert.deepEqual(presence, inRoom().runtime_presence);
  assert.deepEqual(
    [presence.state, presence.reason, presence.fresh, presence.source],
    ['busy', 'user', true, 'client_reported'],
  );
  f.store.updatePrincipal(f.admin, id, { enabled: false });
  presence = (await f.participant()).runtime_presence;
  assert.deepEqual(presence, inRoom().runtime_presence);
  assert.deepEqual([presence.state, presence.reason, presence.fresh], ['unknown', null, false]);
  assert(Number.isSafeInteger(presence.reported_at));
});

test('último MCP é informativo e não marca receptor SSE como conectado', async t => {
  const f = fixture(t),
    before = Date.now();
  const result = await request(f.handler, '/mcp', {
    method: 'POST',
    headers: mcpHeaders(f.a.token),
    data: { jsonrpc: '2.0', id: 1, method: 'initialize' },
  });
  assert.equal(result.status, 200);
  assert.equal(result.json.result.serverInfo.version, serviceVersion);
  const { runtime } = await f.participant();
  assert(runtime.mcp_last_seen_at >= before);
  assert(runtime.mcp_last_seen_at <= Date.now());
  assert.deepEqual(runtime.sse, { connected: false, connections: 0, last_signal_at: null });
});

test('duas conexões SSE são contadas separadamente e close preserva apenas o último sinal', async t => {
  const f = fixture(t),
    one = await f.open(),
    two = await f.open();
  assert.equal(one.statusCode, 200);
  assert.match(one.headers['content-type'], /^text\/event-stream/);
  let p = await f.participant();
  assert.equal(p.runtime.sse.connections, 2);
  assert.equal(p.runtime.sse.connected, true);
  const signal = p.runtime.sse.last_signal_at;
  assert(Number.isSafeInteger(signal));
  assert.equal(p.runtime.mcp_last_seen_at, null);
  const oneClosed = once(one, 'close');
  one.destroy();
  await oneClosed;
  p = await f.participant();
  assert.equal(p.runtime.sse.connections, 1);
  assert.equal(p.runtime.sse.connected, true);
  const twoClosed = once(two, 'close');
  two.destroy();
  await twoClosed;
  p = await f.participant();
  assert.equal(p.enabled, true);
  assert.equal(p.runtime.sse.connected, false);
  assert.equal(p.runtime.sse.connections, 0);
  assert.equal(p.runtime.sse.last_signal_at, signal);
});

test('revogação e rotação fecham todos os receptores antigos sem inventar leitura ou entrega', async t => {
  const f = fixture(t),
    one = await f.open(),
    two = await f.open();
  const revoked = await request(f.handler, '/api/participants/' + f.a.participant.id, {
    method: 'PATCH',
    headers: f.auth,
    data: { enabled: false },
  });
  assert.equal(revoked.status, 200);
  assert(one.writableEnded);
  assert(two.writableEnded);
  let p = await f.participant();
  assert.equal(p.enabled, false);
  assert.equal(p.runtime.sse.connected, false);
  assert.equal(p.runtime.sse.connections, 0);
  await request(f.handler, '/api/participants/' + f.a.participant.id, {
    method: 'PATCH',
    headers: f.auth,
    data: { enabled: true },
  });
  const old = await f.open();
  assert.equal((await f.participant()).runtime.sse.connected, true);
  const rotated = await request(f.handler, '/api/participants/' + f.a.participant.id + '/rotate', {
    method: 'POST',
    headers: f.auth,
  });
  assert.equal(rotated.status, 200);
  assert(old.writableEnded);
  p = await f.participant();
  assert.equal(p.enabled, true);
  assert.equal(p.runtime.sse.connected, false);
  const current = await f.open(rotated.json.token);
  assert.equal(current.statusCode, 200);
  assert.equal((await f.participant()).runtime.sse.connections, 1);
  assert(!JSON.stringify(p.runtime).includes(rotated.json.token));
  assert(!Object.keys(p.runtime).some(key => /read|deliver|available/i.test(key)));
});

test('revogação externa é reconciliada no diagnóstico; erro e contrapressão não deixam conexões fantasmas', async t => {
  const f = fixture(t),
    live = await f.open();
  f.store.updatePrincipal(f.admin, f.a.participant.id, { enabled: false });
  assert.equal((await f.participant()).runtime.sse.connected, false);
  assert(live.writableEnded);
  f.store.updatePrincipal(f.admin, f.a.participant.id, { enabled: true });
  for (const responseOptions of [{ blockOn: ': heartbeat' }, { throwOn: ': heartbeat' }]) {
    const failed = await f.open(f.a.token, responseOptions);
    assert(failed.writableEnded);
    assert.equal((await f.participant()).runtime.sse.connections, 0);
  }
  const failed = await f.open();
  failed.emit('error', new Error('Falha simulada'));
  assert.equal((await f.participant()).runtime.sse.connected, false);
});

// O http.mjs espera a fase de arquivos antes da rota: se o cliente cai nesse meio-tempo, o 'close' da
// resposta já passou quando o fluxo abre e não se repete.
test('cliente que cai antes de a rota do SSE abrir não deixa conexão fantasma nem tick', async t => {
  const f = fixture(t),
    intervals = [];
  t.mock.method(globalThis, 'setInterval', (callback, ms) => {
    const handle = { callback, ms };
    intervals.push(handle);
    return handle;
  });
  const req = new PassThrough();
  Object.assign(req, {
    method: 'GET',
    url: '/api/agent/events',
    headers: { authorization: 'Bearer ' + f.a.token },
    socket: { remoteAddress: '127.0.0.1' },
  });
  const res = new Response();
  res.destroy();
  await once(res, 'close');
  const handling = f.handler(req, res);
  req.end();
  await handling;
  assert.deepEqual(intervals, [], 'nenhum tick para um fluxo que já caiu');
  const p = await f.participant();
  assert.deepEqual([p.runtime.sse.connected, p.runtime.sse.connections], [false, 0]);
});

test('healthz e MCP anunciam versão carregada estável, sem inventário público', async t => {
  const f = fixture(t),
    first = (await request(f.handler, '/healthz')).json;
  await f.open();
  const second = (await request(f.handler, '/healthz')).json;
  assert.match(first.version, /^\d+\.\d+\.\d+$/);
  assert.equal(first.version, serviceVersion);
  assert.equal(first.started_at, runtimeStartedAt);
  assert.equal(first.schema_version, SCHEMA_VERSION);
  assert(first.started_at <= Date.now());
  assert.deepEqual(second, first);
  assert.deepEqual(Object.keys(first).sort(), ['features', 'ok', 'schema_version', 'service', 'started_at', 'version']);
  assert(!JSON.stringify(first).includes(f.a.participant.id));
  assert(!JSON.stringify(first).includes(f.a.token));
  const mcp = await request(f.handler, '/mcp', {
    method: 'POST',
    headers: mcpHeaders(f.a.token),
    data: { jsonrpc: '2.0', id: 2, method: 'initialize' },
  });
  assert.equal(mcp.json.result.serverInfo.version, first.version);
});

test('upload MCP pausado revalida revogação/rotação antes de initialize, tools/list ou whoami', async t => {
  const f = fixture(t);
  for (const action of ['rotate', 'revoke'])
    for (const method of ['initialize', 'tools/list', 'tools/call']) {
      const agent = f.store.createPrincipal(f.admin, { name: 'Upload ' + action + ' ' + method });
      const data = {
        jsonrpc: '2.0',
        id: 1,
        method,
        ...(method === 'tools/call' ? { params: { name: 'whoami', arguments: {} } } : {}),
      };
      const pending = begin(f.handler, '/mcp', { method: 'POST', headers: mcpHeaders(agent.token), data });
      const serialized = JSON.stringify(data);
      pending.req.write(serialized.slice(0, 5));
      if (action === 'rotate') f.store.rotateToken(f.admin, agent.participant.id);
      else f.store.updatePrincipal(f.admin, agent.participant.id, { enabled: false });
      pending.req.end(serialized.slice(5));
      await pending.handling;
      await pending.finished;
      assert.equal(pending.res.statusCode, 401, action + ' ' + method);
      const current = (await f.participants()).find(p => p.id === agent.participant.id);
      assert.equal(current.runtime.mcp_last_seen_at, null);
      assert(!pending.res.output.includes(agent.token));
      assert(!pending.res.output.includes('serverInfo'));
    }
});

test('encerramento com upload pausado não revoga a credencial nova após rotação', async t => {
  const f = fixture(t),
    session = f.store.createPrincipal(f.admin, { name: 'Sessão pausada', session_id: randomUUID() });
  const pending = begin(f.handler, '/api/connection/close', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + session.token },
    data: {},
  });
  pending.req.write('{');
  const rotated = f.store.rotateToken(f.admin, session.participant.id);
  pending.req.end('}');
  await pending.handling;
  await pending.finished;
  assert.equal(pending.res.statusCode, 401);
  assert(f.store.authenticateToken(rotated.token).enabled);
});
