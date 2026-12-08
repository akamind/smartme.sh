import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { dispatchMcp } from '../src/mcp.mjs';

class Response extends Writable {
  constructor() {
    super();
    this.headers = {};
    this.statusCode = 200;
    this.output = '';
    this.headersSent = false;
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
    this.output += chunk.toString();
    cb();
  }
}
async function request(handler, path, { method = 'GET', data, headers = {} } = {}) {
  const req = new PassThrough();
  req.method = method;
  req.url = path;
  req.headers = { ...(data === undefined ? {} : { 'content-type': 'application/json' }), ...headers };
  req.socket = { remoteAddress: '127.0.0.1' };
  const res = new Response(),
    done = new Promise(resolve => res.once('finish', resolve));
  req.end(data === undefined ? undefined : JSON.stringify(data));
  await handler(req, res);
  await done;
  return { status: res.statusCode, json: JSON.parse(res.output) };
}
function fixture(t) {
  let now = Date.now();
  const store = new Store(':memory:', { clock: () => now });
  t.after(() => store.close());
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Admin','human','admin','admin',?)",
    now,
  );
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('observer','Leitor','human','observer','reader',?)",
    now,
  );
  const admin = store.principal('admin'),
    observer = store.principal('observer'),
    agentData = store.createPrincipal(admin, { name: 'Codex', provider: 'codex' }),
    agent = store.authenticateToken(agentData.token);
  const authFor = p => {
    const s = store.addSession(p);
    return { cookie: `__Host-smartme_session=${s.token}`, 'x-csrf-token': s.csrf };
  };
  const handler = createHandler(store, {
    origin: 'https://smartme.example',
    publicDir: fileURLToPath(new URL('../public', import.meta.url)),
  });
  const auth = authFor(admin),
    observerAuth = authFor(observer);
  const call = (p, name, args = {}) =>
    dispatchMcp(store, p, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }).result;
  return {
    store,
    admin,
    observer,
    agent,
    handler,
    auth,
    observerAuth,
    call,
    now: () => now,
    advance: ms => (now += ms),
  };
}

test('HTTP cria e converte a mesma sala fixa preservando histórico e membros, com conflito de edição', async t => {
  const f = fixture(t),
    created = await request(f.handler, '/api/rooms', {
      method: 'POST',
      headers: f.auth,
      data: {
        title: 'Implantação',
        objective: 'Planejar entregas',
        room_type: 'fixed',
        participation_mode: 'open',
        participants: [f.agent.id],
      },
    });
  assert.equal(created.status, 201);
  const room = created.json;
  assert.equal(room.room_type, 'fixed');
  assert.equal(room.deadline, null);
  assert(Number.isInteger(room.config_revision));
  const members = f.store.all('SELECT principal_id,role FROM members WHERE room_id=? ORDER BY principal_id', room.id);
  const msg = await request(f.handler, `/api/rooms/${room.id}/messages`, {
    method: 'POST',
    headers: f.auth,
    data: { body: 'Primeira entrega', request_key: 'first', notify: 'none' },
  });
  assert.equal(msg.status, 201);
  assert.equal(f.store.roomDetail(f.admin, room.id).config_revision, room.config_revision);
  const deadline = f.now() + 600000;
  const temporary = await request(f.handler, `/api/rooms/${room.id}`, {
    method: 'PATCH',
    headers: f.auth,
    data: { room_type: 'temporary', deadline, expected_revision: room.config_revision },
  });
  assert.equal(temporary.status, 200);
  assert.equal(temporary.json.id, room.id);
  assert.equal(temporary.json.deadline, deadline);
  const stale = await request(f.handler, `/api/rooms/${room.id}`, {
    method: 'PATCH',
    headers: f.auth,
    data: { title: 'Edição antiga', expected_revision: room.config_revision },
  });
  assert.equal(stale.status, 409);
  assert.equal(f.store.roomDetail(f.admin, room.id).title, 'Implantação');
  const fixed = await request(f.handler, `/api/rooms/${room.id}`, {
    method: 'PATCH',
    headers: f.auth,
    data: {
      room_type: 'fixed',
      objective: 'Especificação revisada',
      expected_revision: temporary.json.config_revision,
    },
  });
  assert.equal(fixed.status, 200);
  assert.equal(fixed.json.deadline, null);
  assert.equal(fixed.json.messages[0].id, msg.json.message.id);
  assert.deepEqual(
    f.store.all('SELECT principal_id,role FROM members WHERE room_id=? ORDER BY principal_id', room.id),
    members,
  );
  f.advance(700000);
  f.store.sweep();
  assert.notEqual(f.store.roomDetail(f.admin, room.id).state, 'closed');
});

test('HTTP mantém CSRF e papel humano administrativo nas salas fixas', async t => {
  const f = fixture(t),
    room = f.store.createRoom(f.admin, { title: 'Fixa', objective: 'Teste', room_type: 'fixed' });
  f.store.setMember(f.admin, room.id, f.observer.id, 'observer');
  for (const [headers, expected] of [
    [{}, 401],
    [{ cookie: f.auth.cookie }, 403],
    [f.observerAuth, 403],
  ]) {
    assert.equal(
      (
        await request(f.handler, `/api/rooms/${room.id}`, {
          method: 'PATCH',
          headers,
          data: { title: 'Alteração proibida' },
        })
      ).status,
      expected,
    );
  }
  assert.equal(f.store.roomDetail(f.admin, room.id).title, 'Fixa');
  assert.equal(
    (
      await request(f.handler, `/api/rooms/${room.id}`, {
        method: 'PATCH',
        headers: f.auth,
        data: { room_type: 'temporary' },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await request(f.handler, `/api/rooms/${room.id}`, {
        method: 'PATCH',
        headers: f.auth,
        data: { room_type: 'temporary', deadline: f.now() - 1 },
      })
    ).status,
    400,
  );
  assert.equal(f.store.roomDetail(f.admin, room.id).room_type, 'fixed');
});

test('HTTP controle com revisão obsoleta não desfaz pausa e encerramento não reabre', async t => {
  const f = fixture(t),
    room = f.store.createRoom(f.admin, { title: 'Fixa', objective: 'Teste', room_type: 'fixed' });
  const control = (action, revision) =>
    request(f.handler, `/api/rooms/${room.id}/control`, {
      method: 'POST',
      headers: f.auth,
      data: { action, expected_revision: revision },
    });
  const paused = await control('pause', room.config_revision);
  assert.equal(paused.status, 200);
  assert.equal(paused.json.state, 'paused');
  assert.equal((await control('resume', room.config_revision)).status, 409);
  assert.equal(f.store.roomDetail(f.admin, room.id).state, 'paused');
  const closed = await control('close', paused.json.config_revision);
  assert.equal(closed.status, 200);
  assert.equal(closed.json.state, 'closed');
  const edit = await request(f.handler, `/api/rooms/${room.id}`, {
    method: 'PATCH',
    headers: f.auth,
    data: { room_type: 'temporary', deadline: f.now() + 60000, expected_revision: closed.json.config_revision },
  });
  assert.equal(edit.status, 409);
  assert.equal(f.store.roomDetail(f.admin, room.id).state, 'closed');
});

test('MCP publica contrato de salas fixas e recusa conversão pelo criador agente sem ampliar concessão', t => {
  const f = fixture(t);
  f.store.updatePrincipal(f.admin, f.agent.id, { can_create_rooms: true });
  const tools = dispatchMcp(f.store, f.agent, { jsonrpc: '2.0', id: 1, method: 'tools/list' }).result.tools;
  const configure = tools.find(x => x.name === 'configure_room').inputSchema.properties;
  assert.deepEqual(configure.room_type.enum, ['temporary', 'fixed']);
  assert.equal(configure.expected_revision.type, 'integer');
  assert.equal(configure.deadline.type, 'integer');
  const made = f.call(f.agent, 'create_room', {
    request_key: 'agent-room',
    title: 'Consulta',
    objective: 'Comparar alternativas',
    participation_mode: 'open',
  });
  assert(!made.isError);
  const room = made.structuredContent;
  assert.equal(room.room_type, 'temporary');
  const before = f.store.principal(f.agent.id);
  const denied = f.call(f.agent, 'configure_room', {
    room_id: room.id,
    room_type: 'fixed',
    expected_revision: room.config_revision,
  });
  assert.equal(denied.isError, true);
  const converted = f.call(f.admin, 'configure_room', {
    room_id: room.id,
    room_type: 'fixed',
    expected_revision: room.config_revision,
  });
  assert(!converted.isError);
  assert.equal(converted.structuredContent.deadline, null);
  assert.equal(f.call(f.agent, 'configure_room', { room_id: room.id, participation_mode: 'directed' }).isError, true);
  assert.deepEqual(f.store.principal(f.agent.id), before);
  const bad = f.call(f.admin, 'configure_room', { room_id: room.id, expected_revision: '0' });
  assert.equal(bad.isError, true);
  assert.equal(bad.structuredContent.error.field, 'arguments.expected_revision');
});
