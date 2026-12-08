// B17 (1.13, F7): lacunas de teste em conexões. (1) Remover a rota de uma sala com connection_id: null,
// pelo Store e pelo HTTP: os pedidos futuros voltam a não ter destino (nenhuma escolha implícita), os já
// atribuídos continuam com a conexão de antes e a remoção repetida é idempotente. (2) roomAllowed só
// traduz em "fora do escopo" as recusas 401, 403 e 404; qualquer outra falha (banco, 409, 500) sobe
// intacta, em vez de virar "sem permissão" em silêncio.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, AppError, secret } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

function fixture(t) {
  let now = 1700000000000;
  const store = new Store(':memory:', { clock: () => now });
  t.after(() => store.close());
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Chefe','human','admin','admin',?)",
    now,
  );
  const admin = store.principal('admin');
  const durable = store.createPrincipal(admin, {
    name: 'Participante permanente',
    provider: 'codex',
    identity_mode: 'durable',
  }).participant;
  const room = store.createRoom(admin, {
    title: 'Rotas',
    objective: 'Remover a rota e conferir o escopo',
    room_type: 'fixed',
    participation_mode: 'open',
    limit_policy: 'time_only',
    participants: [durable.id],
  });
  const connect = () => {
    const token = secret(),
      request = store.requestConnection(
        token,
        { principal_id: durable.id, session_id: randomUUID(), client_kind: 'codex', server_name: 'fixture' },
        '127.0.0.1',
      );
    const { connection } = store.decideConnectionRequest(admin, request.id, {
      action: 'approve',
      rooms: [{ room_id: room.id, role: 'speaker' }],
    });
    return { connection, token, p: store.authenticateToken(token) };
  };
  const route = connectionId =>
    store.setConnectionRoute(admin, { room_id: room.id, principal_id: durable.id, connection_id: connectionId });
  const question = () =>
    store.postMessage(admin, room.id, {
      body: 'Pergunta ' + randomUUID(),
      request_key: randomUUID(),
      mentions: [durable.id],
      notify: 'mentioned',
      requires_response: true,
    }).response_requests[0];
  const routes = () => store.listConnectionRoutes(admin, { room_id: room.id });
  return { store, admin, durable, room, connect, route, question, routes, advance: ms => (now += ms) };
}

test('rota removida com connection_id null: futuros sem destino, atribuídos preservados, idempotente', t => {
  const f = fixture(t),
    a = f.connect();
  assert.equal(f.route(a.connection.id).route.connection_id, a.connection.id);
  const before = f.question();
  assert.equal(before.target_connection_id, a.connection.id);
  const events = f.store.get("SELECT COUNT(*) AS n FROM events WHERE type='connection_route'").n;
  assert.deepEqual(f.route(null), { route: null });
  assert.deepEqual(f.routes(), []);
  assert.equal(
    f.store.get("SELECT COUNT(*) AS n FROM events WHERE type='connection_route'").n,
    events + 1,
    'o painel recebe o evento da mudança',
  );
  const after = f.question();
  assert.equal(after.target_connection_id, null, 'sem rota não há escolha implícita');
  assert.equal(
    f.store.get('SELECT target_connection_id FROM response_requests WHERE id=?', before.id).target_connection_id,
    a.connection.id,
    'a remoção vale só para pedidos futuros',
  );
  // A conexão continua ativa e com escopo; só não recebe mais pedidos novos por rota.
  assert.equal(f.store.claimTurn(a.p, f.room.id, { responseRequestId: after.id }).turn, null);
  assert(f.store.claimTurn(a.p, f.room.id, { responseRequestId: before.id, includeContext: false }).turn.token);
  // A auditoria das conexões registra a remoção com a conexão que perdeu a rota, como a definição.
  const audit = () =>
    f.store
      .all(
        'SELECT actor_id,connection_id,action,room_id FROM connection_audit WHERE action LIKE ? ORDER BY id',
        'route%',
      )
      .map(row => ({ ...row }));
  assert.deepEqual(audit(), [
    { actor_id: 'admin', connection_id: a.connection.id, action: 'route', room_id: f.room.id },
    { actor_id: 'admin', connection_id: a.connection.id, action: 'route_removed', room_id: f.room.id },
  ]);
  // Remover de novo (sem rota) não falha, não cria rota nem grava outra auditoria.
  assert.deepEqual(f.route(null), { route: null });
  assert.deepEqual(f.routes(), []);
  assert.equal(audit().length, 2);
  // Recusas antes da remoção: só o administrador, só participante permanente da sala.
  const outsider = f.store.createPrincipal(f.admin, { name: 'Outro', provider: 'claude' }).participant;
  assert.throws(
    () => f.store.setConnectionRoute(f.admin, { room_id: f.room.id, principal_id: outsider.id, connection_id: null }),
    error => error.status === 400,
  );
  assert.throws(
    () => f.store.setConnectionRoute(a.p, { room_id: f.room.id, principal_id: f.durable.id, connection_id: null }),
    error => error.status === 403,
  );
});

test('rota removida pelo HTTP: administrador com CSRF; campo ausente não é remoção', async t => {
  const f = fixture(t),
    a = f.connect();
  f.route(a.connection.id);
  const session = f.store.addSession(f.admin);
  const server = createServer(
    createHandler(f.store, {
      origin: 'https://smartme.example.test',
      publicDir: join(root, 'public'),
      secureCookies: false,
    }),
  );
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const post = (body, headers = {}) =>
    fetch(`http://127.0.0.1:${server.address().port}/api/connection-routes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `smartme_session=${session.token}`, ...headers },
      body: JSON.stringify(body),
    }).then(async response => ({ status: response.status, json: await response.json() }));
  const target = { room_id: f.room.id, principal_id: f.durable.id };
  assert.equal((await post({ ...target, connection_id: null })).status, 403, 'sem CSRF');
  assert.deepEqual(f.routes().length, 1);
  const missing = await post(target, { 'X-CSRF-Token': session.csrf });
  assert.equal(missing.status, 400, 'connection_id ausente não remove: ' + JSON.stringify(missing.json));
  assert.deepEqual(f.routes().length, 1);
  const removed = await post({ ...target, connection_id: null }, { 'X-CSRF-Token': session.csrf });
  assert.deepEqual(removed, { status: 200, json: { route: null } });
  assert.deepEqual(f.routes(), []);
});

test('roomAllowed: 401, 403 e 404 viram "fora do escopo"; outra falha sobe intacta', t => {
  const f = fixture(t),
    a = f.connect();
  const allowed = speak => f.store.connections.roomAllowed(a.p, f.room.id, speak);
  assert.equal(allowed(false), true);
  assert.equal(allowed(true), true);
  assert.equal(f.store.connections.roomAllowed(f.admin, f.room.id), true, 'sem conexão: a ACL da sala decide');
  assert.equal(f.store.connections.roomAllowed(a.p, randomUUID()), false, '404 de sala fora do escopo');
  // Falha injetada na consulta do escopo da conexão.
  const get = f.store.get.bind(f.store);
  let failure = null;
  f.store.get = (sql, ...params) => {
    if (failure && sql.includes('FROM connection_rooms WHERE connection_id=? AND room_id=?')) throw failure;
    return get(sql, ...params);
  };
  t.after(() => delete f.store.get);
  for (const status of [401, 403, 404]) {
    failure = new AppError(status, 'Recusa esperada.');
    assert.equal(allowed(false), false, String(status));
  }
  const busy = Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
  for (const error of [busy, new TypeError('falha interna'), new AppError(409, 'Conflito.'), new AppError(500, 'x')]) {
    failure = error;
    assert.throws(() => allowed(false), error, error.message);
    assert.throws(() => allowed(true), error, error.message);
  }
  // Quem consulta o escopo pela sala não transforma a falha em "sem permissão de fala".
  failure = busy;
  assert.throws(() => f.store.roomPermissions(a.p, f.store.get('SELECT * FROM rooms WHERE id=?', f.room.id)), busy);
  failure = null;
  assert.equal(f.store.roomPermissions(a.p, get('SELECT * FROM rooms WHERE id=?', f.room.id)).reason, 'eligible');
});

test('roomAllowed com conexão revogada é recusa esperada (401), não falha', t => {
  const f = fixture(t),
    a = f.connect();
  f.store.revokeConnection(f.admin, a.connection.id);
  assert.equal(f.store.connections.roomAllowed(a.p, f.room.id), false);
  assert.equal(f.store.connections.roomAllowed(a.p, f.room.id, true), false);
});
