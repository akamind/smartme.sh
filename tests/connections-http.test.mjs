import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { Store, secret, digest, SCHEMA_VERSION } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';

class Response extends Writable {
  constructor() {
    super();
    this.headers = {};
    this.statusCode = 200;
    this.headersSent = false;
    this.parts = [];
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
  _write(chunk, encoding, cb) {
    this.parts.push(Buffer.from(chunk));
    cb();
  }
  get output() {
    return Buffer.concat(this.parts).toString();
  }
}
function begin(handler, path, { method = 'GET', headers = {}, data, bytes } = {}) {
  const req = new PassThrough();
  Object.assign(req, {
    method,
    url: path,
    headers: {
      ...(data !== undefined
        ? { 'content-type': 'application/json' }
        : bytes !== undefined
          ? { 'content-type': 'application/octet-stream' }
          : {}),
      ...headers,
    },
    socket: { remoteAddress: '127.0.0.1' },
  });
  const res = new Response(),
    handling = handler(req, res);
  return { req, res, handling };
}
async function request(handler, path, options = {}) {
  const p = begin(handler, path, options);
  p.req.end(options.data !== undefined ? JSON.stringify(options.data) : options.bytes);
  await p.handling;
  const bytes = Buffer.concat(p.res.parts),
    text = bytes.toString();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    // resposta não-JSON: json fica undefined
  }
  return { status: p.res.statusCode, headers: p.res.headers, text, json, bytes };
}
const bearer = token => ({ authorization: 'Bearer ' + token });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const notifications = res =>
  res.output
    .split('\n\n')
    .filter(f => f.includes('event: notification'))
    .map(f => JSON.parse(f.split('data: ')[1]));
async function fixture(t) {
  let now = Date.now();
  const store = new Store(':memory:', { clock: () => now }),
    streams = [],
    timers = [];
  t.mock.method(globalThis, 'setInterval', fn => {
    timers.push(fn);
    return timers.length;
  });
  t.mock.method(globalThis, 'clearInterval', () => {});
  const directory = await mkdtemp(join(tmpdir(), 'smartme-connections-http-'));
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Administrador','human','admin','admin',?)",
    now,
  );
  const admin = store.principal('admin'),
    human = store.createPrincipal(
      admin,
      { name: 'Humano leitor', kind: 'human', username: 'reader' },
      'test-only-hash',
    ).participant;
  const durable = store.createPrincipal(admin, {
    name: 'Agente durável',
    provider: 'codex',
    identity_mode: 'durable',
  }).participant;
  const legacy = store.createPrincipal(admin, { name: 'Agente legado', provider: 'external' });
  const room = title =>
    store.createRoom(admin, {
      title,
      objective: 'Teste isolado de escopo',
      room_type: 'fixed',
      participation_mode: 'open',
      limit_policy: 'time_only',
      participants: [durable.id, legacy.participant.id],
    });
  const r1 = room('Sala aprovada A'),
    r2 = room('Sala aprovada B'),
    hidden = store.createRoom(admin, {
      title: 'Sala fora de escopo',
      objective: 'Não vazar',
      room_type: 'fixed',
      participation_mode: 'open',
      limit_policy: 'time_only',
    });
  const auth = p => {
    const s = store.addSession(p);
    return { cookie: '__Host-smartme_session=' + s.token, 'x-csrf-token': s.csrf };
  };
  const adminAuth = auth(admin),
    readerAuth = auth(store.principal(human.id));
  const files = await createRoomFileService(store, { rootDir: directory });
  store.fileService = files;
  const handler = createHandler(store, {
    origin: 'https://smartme.example',
    publicDir: fileURLToPath(new URL('../public', import.meta.url)),
    fileService: files,
  });
  const enroll = async (extra = {}) => {
    const token = secret(),
      data = {
        principal_id: durable.id,
        session_id: randomUUID(),
        client_kind: 'other',
        server_name: 'fixture',
        server_ip: '127.0.0.1',
        project_path: '/fixture/project',
        profile_label: 'isolado',
        ...extra,
      };
    const out = await request(handler, '/api/connections/request', { method: 'POST', headers: bearer(token), data });
    assert.equal(out.status, 202);
    return { token, request: out.json, data };
  };
  const approve = async (
    enrolled,
    rooms = [
      { room_id: r1.id, role: 'speaker' },
      { room_id: r2.id, role: 'observer' },
    ],
  ) => {
    const out = await request(handler, '/api/connection-requests/' + enrolled.request.id, {
      method: 'POST',
      headers: adminAuth,
      data: { action: 'approve', rooms },
    });
    assert.equal(out.status, 200);
    assert.equal(out.json.status, 'approved');
    return {
      ...enrolled,
      connection: out.json.connection,
      p: store.authenticateToken(enrolled.token),
      headers: bearer(enrolled.token),
    };
  };
  const connect = async rooms => approve(await enroll(), rooms);
  const mcp = async (token, name, args = {}) =>
    request(handler, '/mcp', {
      method: 'POST',
      headers: { ...bearer(token), accept: 'application/json, text/event-stream' },
      data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });
  const rpc = async (token, method) =>
    request(handler, '/mcp', {
      method: 'POST',
      headers: { ...bearer(token), accept: 'application/json, text/event-stream' },
      data: { jsonrpc: '2.0', id: 1, method },
    });
  const stream = async token => {
    const out = begin(handler, '/api/agent/events?private_after=0', { headers: bearer(token) });
    streams.push(out.res);
    out.req.end();
    await out.handling;
    return out.res;
  };
  t.after(async () => {
    for (const res of streams) res.destroy();
    await new Promise(resolve => setImmediate(resolve));
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    store,
    handler,
    files,
    admin,
    durable,
    legacy,
    human,
    r1,
    r2,
    hidden,
    auth,
    adminAuth,
    readerAuth,
    enroll,
    approve,
    connect,
    mcp,
    rpc,
    stream,
    timers,
    advance: ms => (now += ms),
  };
}

test('conexão reutiliza principal durável só após decisão humana e valida escopo sem ampliá-lo', async t => {
  const f = await fixture(t),
    e = await f.enroll();
  assert.equal(e.request.status, 'pending');
  assert.equal((await f.mcp(e.token, 'whoami')).status, 401);
  assert.equal(
    (await request(f.handler, '/api/connections/request/status', { headers: bearer(e.token) })).json.participant_id,
    f.durable.id,
  );
  for (const [headers, status] of [
    [{}, 401],
    [f.readerAuth, 403],
    [{ cookie: f.adminAuth.cookie }, 403],
    [{ ...f.adminAuth, origin: 'https://wrong.example' }, 403],
  ])
    assert.equal(
      (
        await request(f.handler, '/api/connection-requests/' + e.request.id, {
          method: 'POST',
          headers,
          data: { action: 'approve', rooms: [] },
        })
      ).status,
      status,
    );
  const forbidden = await request(f.handler, '/api/connection-requests/' + e.request.id, {
    method: 'POST',
    headers: f.adminAuth,
    data: { action: 'approve', rooms: [{ room_id: f.hidden.id, role: 'speaker' }] },
  });
  assert.equal(forbidden.status, 409);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM principal_connections').n, 0);
  const c = await f.approve(e);
  assert.equal(c.p.id, f.durable.id);
  assert.equal(c.p.credential_kind, 'control');
  assert.equal(c.p.token_hash, null);
  assert.equal(
    (await request(f.handler, '/api/connections/request/status', { headers: c.headers })).json.status,
    'approved',
  );
  const repeated = await request(f.handler, '/api/connections/request', {
    method: 'POST',
    headers: c.headers,
    data: e.data,
  });
  assert.equal(repeated.json.connection_id, c.connection.id);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM principals WHERE id=?', f.durable.id).n, 1);
  const listed = await request(f.handler, '/api/connections?principal_id=' + f.durable.id, { headers: f.adminAuth });
  assert.equal(listed.json.connections.length, 1);
  assert(!listed.text.includes(c.token));
  assert(!/control_hash|listen_hash|credential_hash|token_hash/.test(listed.text));
  assert.equal(
    (await request(f.handler, '/api/connection-requests', { headers: f.adminAuth })).json.requests.length,
    0,
  );
  assert.equal((await request(f.handler, '/healthz')).json.schema_version, SCHEMA_VERSION);
});

test('solicitação rejeita campos, reuso de sessão e credencial sem conceder autenticação', async t => {
  const f = await fixture(t),
    e = await f.enroll();
  for (const extra of [
    { rooms: [{ room_id: f.hidden.id, role: 'speaker' }] },
    { token: 'do-not-reflect' },
    { principal_id: f.legacy.participant.id },
  ]) {
    const out = await request(f.handler, '/api/connections/request', {
      method: 'POST',
      headers: bearer(secret()),
      data: { ...e.data, session_id: randomUUID(), ...extra },
    });
    assert.equal(out.status, Object.hasOwn(extra, 'principal_id') ? 404 : 400);
    assert(!out.text.includes('do-not-reflect'));
  }
  assert.equal(
    (await request(f.handler, '/api/connections/request', { method: 'POST', headers: bearer(secret()), data: e.data }))
      .status,
    409,
  );
  assert.equal(
    (
      await request(f.handler, '/api/connections/request', {
        method: 'POST',
        headers: bearer(e.token),
        data: { ...e.data, project_path: '/different' },
      })
    ).status,
    409,
  );
  assert.equal(
    (await request(f.handler, '/api/connections/request', { method: 'POST', headers: f.adminAuth, data: e.data }))
      .status,
    401,
  );
  const rejected = await request(f.handler, '/api/connection-requests/' + e.request.id, {
    method: 'POST',
    headers: f.adminAuth,
    data: { action: 'reject' },
  });
  assert.equal(rejected.status, 200);
  assert.equal(
    (await request(f.handler, '/api/connections/request/status', { headers: bearer(e.token) })).json.status,
    'rejected',
  );
  assert.equal((await f.mcp(e.token, 'whoami')).status, 401);
  assert.equal((await f.mcp(f.legacy.token, 'whoami')).json.result.structuredContent.id, f.legacy.participant.id);
});

// Um segredo identifica uma só credencial. Antes, o control (ou o listen) de uma conexão era aceito
// como credencial de /api/join; aprovada a adesão e revogada a conexão, o mesmo segredo autenticava
// como a identidade nova. A recíproca vale para o pedido de conexão com o segredo de uma adesão.
test('segredo de conexão não vira adesão nem segredo de adesão vira conexão', async t => {
  const f = await fixture(t),
    inUse = [409, 'Esta credencial já está em uso.'];
  const join = (token, name) =>
    request(f.handler, '/api/join', {
      method: 'POST',
      headers: bearer(token),
      data: { name, provider: 'codex', client_kind: 'codex' },
    });
  const connectionRequest = token =>
    request(f.handler, '/api/connections/request', {
      method: 'POST',
      headers: bearer(token),
      data: { principal_id: f.durable.id, session_id: randomUUID(), client_kind: 'other' },
    });
  const c = await f.connect(),
    listen = await request(f.handler, '/api/connections/listen', { method: 'POST', headers: c.headers, data: {} }),
    pending = await f.enroll();
  assert.equal(listen.status, 200);
  for (const [label, token] of [
    ['control', c.token],
    ['listen', listen.json.token],
    ['pedido de conexão pendente', pending.token],
  ]) {
    const out = await join(token, 'Adesão ' + label);
    assert.deepEqual([out.status, out.json?.error], inUse, label);
  }
  // Sequência do auditor: revogada a conexão, o control continua recusado e não autentica ninguém.
  const revoked = await request(f.handler, '/api/connections/' + c.connection.id + '/revoke', {
    method: 'POST',
    headers: f.adminAuth,
    data: {},
  });
  assert.equal(revoked.status, 200);
  const afterRevoke = await join(c.token, 'Depois da revogação');
  assert.deepEqual([afterRevoke.status, afterRevoke.json?.error], inUse);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM join_requests').n, 0);
  assert.equal((await f.mcp(c.token, 'whoami')).status, 401);
  // Recíproca: segredo de adesão pendente, recusada ou aprovada não pede conexão.
  const tokens = { pendente: secret(), recusada: secret(), aprovada: secret() };
  for (const [label, token] of Object.entries(tokens)) assert.equal((await join(token, label)).status, 202, label);
  const byName = Object.fromEntries(f.store.listJoins(f.admin).map(r => [r.name, r.id]));
  f.store.decideJoin(f.admin, byName.recusada, { action: 'reject' });
  f.store.decideJoin(f.admin, byName.aprovada, { action: 'approve' });
  for (const [label, token] of Object.entries(tokens)) {
    const out = await connectionRequest(token);
    assert.deepEqual([out.status, out.json?.error], inUse, label);
  }
  assert.equal(f.store.get('SELECT COUNT(*) n FROM connection_requests').n, 2);
  assert.equal((await f.mcp(tokens.aprovada, 'whoami')).json.result.structuredContent.name, 'aprovada');
});

test('controle mantém interseção de sala/papel e não herda concessões globais ou diálogos', async t => {
  const f = await fixture(t),
    c = await f.connect();
  f.store.updatePrincipal(f.admin, f.durable.id, {
    can_contact: true,
    can_create_rooms: true,
    allowed_invites: [f.legacy.participant.id],
  });
  const who = await f.mcp(c.token, 'whoami');
  assert.equal(who.status, 200);
  assert.equal(who.json.result.structuredContent.can_contact, false);
  const rooms = (await f.mcp(c.token, 'list_rooms')).json.result.structuredContent.rooms;
  assert.deepEqual(new Set(rooms.map(r => r.id)), new Set([f.r1.id, f.r2.id]));
  assert.equal((await f.mcp(c.token, 'get_room', { room_id: f.hidden.id })).json.result.isError, true);
  assert.equal(
    (
      await f.mcp(c.token, 'send_message', {
        room_id: f.r2.id,
        body: 'Sem fala',
        request_key: 'observer-denied',
        notify: 'none',
      })
    ).json.result.isError,
    true,
  );
  for (const [name, args] of [
    ['set_nickname', { name: 'Não trocar' }],
    ['list_contacts', {}],
    ['list_direct_contacts', {}],
    ['list_private_activity', {}],
    ['list_invitations', {}],
    ['configure_room', { room_id: f.r1.id, title: 'Não editar' }],
    ['create_room', { request_key: 'no-create', title: 'Sem concessão', objective: 'Privado' }],
  ])
    assert.equal((await f.mcp(c.token, name, args)).json.result.isError, true, name);
  const sent = await f.mcp(c.token, 'send_message', {
    room_id: f.r1.id,
    body: 'Contribuição aprovada',
    request_key: 'permitted',
    notify: 'none',
  });
  assert.equal(sent.json.result.isError, undefined);
  assert.equal(sent.json.result.structuredContent.message.author_id, f.durable.id);
  const recorded = f.store.get(
    'SELECT author_connection_id,author_connection_generation FROM messages WHERE id=?',
    sent.json.result.structuredContent.message.id,
  );
  assert.deepEqual(
    { ...recorded },
    { author_connection_id: c.connection.id, author_connection_generation: c.connection.generation },
  );
});

test('listen é curta, mínima e referencial: não lê histórico, Files, privados nem emite nova credencial', async t => {
  const f = await fixture(t),
    c = await f.connect(),
    issued = await request(f.handler, '/api/connections/listen', { method: 'POST', headers: c.headers, data: {} });
  assert.equal(issued.status, 200);
  const token = issued.json.token;
  assert.equal(issued.json.expires_at - f.store.clock(), 300000);
  const who = (await f.mcp(token, 'whoami')).json.result.structuredContent;
  assert.equal(who.connection.credential_kind, 'listen');
  assert(!Object.hasOwn(who.connection, 'rooms'));
  assert(!Object.hasOwn(who.connection, 'server_name'));
  const tools = (await f.rpc(token, 'tools/list')).json.result.tools;
  assert.deepEqual(
    tools.map(x => x.name),
    ['whoami'],
  );
  for (const [name, args] of [
    ['list_rooms', {}],
    ['get_room', { room_id: f.r1.id }],
    ['claim_turn', {}],
    ['list_private_activity', {}],
    ['list_room_files', { room_id: f.r1.id }],
    ['report_activity_capability', { support: 'adapter' }],
  ])
    assert.equal((await f.mcp(token, name, args)).json.result.isError, true, name);
  for (const path of ['/api/connections/listen', '/api/connections/heartbeat', '/api/connection/close'])
    assert.equal(
      (
        await request(f.handler, path, {
          method: 'POST',
          headers: bearer(token),
          data: path.endsWith('heartbeat') ? { runtime: 'busy' } : {},
        })
      ).status,
      403,
    );
  for (const path of [
    '/api/rooms/' + f.r1.id + '/files',
    '/api/files/' + randomUUID(),
    '/api/files/' + randomUUID() + '/content',
  ])
    assert.equal((await request(f.handler, path, { headers: bearer(token) })).status, 403);
  f.store.setConnectionRoute(f.admin, { room_id: f.r1.id, principal_id: f.durable.id, connection_id: c.connection.id });
  const asked = f.store.postMessage(f.admin, f.r1.id, {
    body: 'Corpo somente para controle',
    request_key: 'listen-reference',
    requires_response: true,
    mentions: [f.durable.id],
    notify: 'mentioned',
  });
  const stream = await f.stream(token);
  assert.equal(stream.statusCode, 200);
  assert(!stream.writableEnded);
  assert(notifications(stream).some(n => n.event === 'response_requested' && n.message_id === asked.message.id));
  assert(!stream.output.includes('Corpo somente para controle'));
  assert(!stream.output.includes(c.token));
  assert(!stream.output.includes(token));
  f.advance(300001);
  for (const tick of f.timers) tick();
  assert(stream.writableEnded);
  assert.equal((await f.mcp(token, 'whoami')).status, 401);
  assert.equal((await f.mcp(c.token, 'whoami')).status, 200);
});

test('SSE/presença distinguem credencial de conexão, não fecham irmãs nem expõem diálogos herdados', async t => {
  const f = await fixture(t),
    a = await f.connect(),
    b = await f.connect([{ room_id: f.r1.id, role: 'speaker' }]);
  f.store.updatePrincipal(f.admin, f.durable.id, { can_contact: true });
  f.store.sendDirectMessage(f.admin, {
    recipient_id: f.durable.id,
    body: 'Privado jamais entra na conexão',
    request_key: 'private-fixture',
  });
  const sa = await f.stream(a.token),
    sb = await f.stream(b.token);
  assert(!sa.writableEnded);
  assert(!sb.writableEnded);
  for (const res of [sa, sb]) {
    assert(!res.output.includes('direct_message'));
    assert(!res.output.includes('Privado jamais'));
    assert.equal(
      JSON.parse(
        res.output
          .split('\n\n')
          .find(x => x.includes('event: cursor'))
          .split('data: ')[1],
      ).private_after_id,
      0,
    );
  }
  const first = await request(f.handler, '/api/participants', { headers: f.adminAuth });
  assert.equal(first.status, 200);
  const participant = first.json.participants.find(p => p.id === f.durable.id);
  assert.equal(participant.runtime.connections.filter(c => c.presence.transport.connected).length, 2);
  assert(!sa.writableEnded);
  assert(!sb.writableEnded);
  assert(!JSON.stringify(participant.runtime.connections).includes('/fixture/project'));
  assert.equal(
    (
      await request(f.handler, '/api/connections/heartbeat', {
        method: 'POST',
        headers: a.headers,
        data: { runtime: 'busy' },
      })
    ).status,
    200,
  );
  const views = () => f.store.connectionPresence(f.durable.id);
  assert.equal(views().find(c => c.id === a.connection.id).presence.runtime.state, 'busy');
  f.advance(150001);
  assert.equal(views().find(c => c.id === a.connection.id).presence.runtime.state, 'unknown');
  assert.equal(
    (
      await request(f.handler, '/api/connections/' + a.connection.id + '/revoke', {
        method: 'POST',
        headers: f.adminAuth,
        data: {},
      })
    ).status,
    200,
  );
  assert(sa.writableEnded);
  assert(!sb.writableEnded);
  assert.equal(f.store.principal(f.durable.id).enabled, 1);
  assert.equal((await f.mcp(a.token, 'whoami')).status, 401);
  assert.equal((await f.mcp(b.token, 'whoami')).status, 200);
  assert.equal(
    (await request(f.handler, '/api/connection/close', { method: 'POST', headers: b.headers, data: {} })).status,
    200,
  );
  assert(sb.writableEnded);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM members WHERE principal_id=?', f.durable.id).n, 2);
});

test('rota vale só para novos pedidos e licença antiga nunca passa para conexão irmã', async t => {
  const f = await fixture(t),
    a = await f.connect(),
    b = await f.connect([{ room_id: f.r1.id, role: 'speaker' }]);
  const post = key =>
    f.store.postMessage(f.admin, f.r1.id, {
      body: 'Pergunta ' + key,
      request_key: key,
      mentions: [f.durable.id],
      notify: 'mentioned',
      requires_response: true,
    });
  const route = connectionId =>
    request(f.handler, '/api/connection-routes', {
      method: 'POST',
      headers: f.adminAuth,
      data: { room_id: f.r1.id, principal_id: f.durable.id, connection_id: connectionId },
    });
  const old = post('unassigned'),
    oldId = f.store.get('SELECT id FROM response_requests WHERE message_id=?', old.message.id).id;
  assert.equal((await route(a.connection.id)).status, 200);
  const one = post('routed-a'),
    oneId = f.store.get('SELECT id FROM response_requests WHERE message_id=?', one.message.id).id;
  assert.equal((await route(b.connection.id)).status, 200);
  const two = post('routed-b'),
    twoId = f.store.get('SELECT id FROM response_requests WHERE message_id=?', two.message.id).id;
  assert.equal(
    f.store.get('SELECT target_connection_id FROM response_requests WHERE id=?', oldId).target_connection_id,
    null,
  );
  assert.equal(
    f.store.get('SELECT target_connection_id FROM response_requests WHERE id=?', oneId).target_connection_id,
    a.connection.id,
  );
  assert.equal(
    f.store.get('SELECT target_connection_id FROM response_requests WHERE id=?', twoId).target_connection_id,
    b.connection.id,
  );
  assert.equal(
    (await request(f.handler, '/api/connection-routes?room_id=' + f.r1.id, { headers: f.adminAuth })).json.routes[0]
      .connection_id,
    b.connection.id,
  );
  const sa = await f.stream(a.token),
    sb = await f.stream(b.token);
  assert.deepEqual(
    notifications(sa)
      .filter(n => n.event === 'response_requested')
      .map(n => n.response_request_id),
    [oneId],
  );
  assert.deepEqual(
    notifications(sb)
      .filter(n => n.event === 'response_requested')
      .map(n => n.response_request_id),
    [twoId],
  );
  assert.equal(
    (await f.mcp(b.token, 'claim_turn', { response_request_id: oneId, include_context: false })).json.result
      .structuredContent.turn,
    null,
  );
  const turn = (await f.mcp(a.token, 'claim_turn', { response_request_id: oneId, include_context: false })).json.result
    .structuredContent.turn;
  assert(turn.token);
  assert.equal(
    (
      await f.mcp(b.token, 'send_message', {
        room_id: f.r1.id,
        body: 'Não roubar',
        request_key: 'stolen-lease',
        turn_id: turn.id,
        turn_token: turn.token,
        notify: 'none',
      })
    ).json.result.isError,
    true,
  );
  assert.equal(
    (
      await request(f.handler, '/api/execution-connections', {
        method: 'POST',
        headers: f.adminAuth,
        data: { response_request_id: oldId, connection_id: b.connection.id },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request(f.handler, '/api/execution-connections', {
        method: 'POST',
        headers: f.adminAuth,
        data: { response_request_id: oneId, connection_id: b.connection.id },
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await f.mcp(a.token, 'send_message', {
        room_id: f.r1.id,
        body: 'Resposta própria',
        request_key: 'valid-lease',
        turn_id: turn.id,
        turn_token: turn.token,
        notify: 'none',
      })
    ).json.result.isError,
    undefined,
  );
  assert.equal(f.store.get('SELECT state FROM response_requests WHERE id=?', oneId).state, 'resolved');
});

test('revalidação após JSON impede decisão, mint, heartbeat e upload depois de revogação', async t => {
  const f = await fixture(t),
    e = await f.enroll(),
    data = { action: 'approve', rooms: [{ room_id: f.r1.id, role: 'speaker' }] },
    session = f.auth(f.admin);
  const pending = begin(f.handler, '/api/connection-requests/' + e.request.id, {
    method: 'POST',
    headers: session,
    data,
  });
  pending.req.write('{');
  f.store.run('DELETE FROM sessions WHERE hash=?', digest(session.cookie.split('=')[1]));
  pending.req.end(JSON.stringify(data).slice(1));
  await pending.handling;
  assert.equal(pending.res.statusCode, 401);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM principal_connections').n, 0);
  for (const path of ['/api/connections/listen', '/api/connections/heartbeat', '/api/files/uploads']) {
    const c = await f.connect(),
      input = path.endsWith('heartbeat')
        ? { runtime: 'busy' }
        : path.endsWith('uploads')
          ? {
              room_id: f.r1.id,
              name: 'race.md',
              size_bytes: 0,
              sha256: hash(Buffer.alloc(0)),
              request_key: randomUUID(),
            }
          : {};
    const p = begin(f.handler, path, { method: 'POST', headers: c.headers, data: input });
    p.req.write('{');
    f.store.revokeConnection(f.admin, c.connection.id);
    p.req.end(JSON.stringify(input).slice(1));
    await p.handling;
    assert.equal(p.res.statusCode, 401, path);
  }
  assert.equal(f.store.get('SELECT COUNT(*) n FROM room_uploads').n, 0);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM principal_connections WHERE listen_hash IS NOT NULL').n, 0);
});

test('administração de rota/revogação/atribuição revalida cookie e não aceita observador ou campos extras', async t => {
  const f = await fixture(t),
    c = await f.connect(),
    question = f.store.postMessage(f.admin, f.r1.id, {
      body: 'Pedido sem rota',
      request_key: 'unassigned-race',
      requires_response: true,
      mentions: [f.durable.id],
      notify: 'mentioned',
    });
  const responseId = f.store.get('SELECT id FROM response_requests WHERE message_id=?', question.message.id).id;
  const cases = [
    {
      path: '/api/connection-routes',
      data: { room_id: f.r1.id, principal_id: f.durable.id, connection_id: c.connection.id },
    },
    { path: '/api/execution-connections', data: { response_request_id: responseId, connection_id: c.connection.id } },
    { path: '/api/connections/' + c.connection.id + '/revoke', data: {} },
  ];
  for (const item of cases) {
    assert.equal(
      (await request(f.handler, item.path, { method: 'POST', headers: f.readerAuth, data: item.data })).status,
      403,
    );
    assert.equal(
      (
        await request(f.handler, item.path, {
          method: 'POST',
          headers: f.adminAuth,
          data: { ...item.data, principal_override: 'not-accepted' },
        })
      ).status,
      400,
    );
    const session = f.auth(f.admin),
      p = begin(f.handler, item.path, { method: 'POST', headers: session, data: item.data }),
      serialized = JSON.stringify(item.data);
    p.req.write('{');
    f.store.run('DELETE FROM sessions WHERE hash=?', digest(session.cookie.split('=')[1]));
    p.req.end(serialized.slice(1));
    await p.handling;
    assert.equal(p.res.statusCode, 401, item.path);
  }
  for (const path of ['/api/connections', '/api/connection-requests', '/api/connection-routes'])
    assert.equal((await request(f.handler, path, { headers: f.readerAuth })).status, 403);
  assert.equal(f.store.listConnectionRoutes(f.admin).length, 0);
  assert.equal(
    f.store.get('SELECT target_connection_id FROM response_requests WHERE id=?', responseId).target_connection_id,
    null,
  );
  assert.equal(f.store.authenticateToken(c.token).connection_id, c.connection.id);
});

test('Files preserva sala/papel e separa rascunhos entre conexões do mesmo autor', async t => {
  const f = await fixture(t),
    a = await f.connect(),
    b = await f.connect(),
    bytes = Buffer.from('Entrega da conexão A'),
    data = {
      room_id: f.r1.id,
      name: 'conexao.md',
      size_bytes: bytes.length,
      sha256: hash(bytes),
      request_key: 'own-upload',
    };
  const beginUpload = await request(f.handler, '/api/files/uploads', { method: 'POST', headers: a.headers, data });
  assert.equal(beginUpload.status, 201);
  const upload = beginUpload.json.upload;
  for (const path of ['/api/files/uploads/' + upload.id])
    assert.equal((await request(f.handler, path, { headers: b.headers })).status, 404);
  assert.equal((await request(f.handler, upload.upload_url, { method: 'PUT', headers: b.headers, bytes })).status, 404);
  assert.equal((await request(f.handler, upload.upload_url, { method: 'PUT', headers: a.headers, bytes })).status, 200);
  assert.equal(
    (
      await request(f.handler, '/api/files/uploads/' + upload.id + '/publish', {
        method: 'POST',
        headers: b.headers,
        data: { request_key: 'not-owner' },
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await request(f.handler, '/api/files/uploads', {
        method: 'POST',
        headers: a.headers,
        data: { ...data, room_id: f.r2.id, request_key: 'observer-upload' },
      })
    ).status,
    403,
  );
  const published = await request(f.handler, '/api/files/uploads/' + upload.id + '/publish', {
    method: 'POST',
    headers: a.headers,
    data: { request_key: 'publish-own', notify: 'none' },
  });
  assert.equal(published.status, 201);
  assert.deepEqual((await request(f.handler, published.json.file.download_url, { headers: b.headers })).bytes, bytes);
  assert.equal((await request(f.handler, '/api/rooms/' + f.hidden.id + '/files', { headers: a.headers })).status, 404);
  f.store.setMember(f.admin, f.r1.id, f.durable.id, 'removed');
  assert.equal((await request(f.handler, published.json.file.download_url, { headers: b.headers })).status, 404);
});
