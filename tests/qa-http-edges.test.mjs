// QA do gate 1.9.0 (HTTP): revogações durante a espera de drain do SSE de agentes, cursor da
// auditoria vindo da query string e login sob inundação de nomes/IPs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, secret } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { hashPassword } from '../src/auth.mjs';

const publicDir = join(fileURLToPath(new URL('..', import.meta.url)), 'public');

// Writable de teste: a primeira notificação devolve write() → false (consumidor lento).
class SlowResponse extends Writable {
  constructor() {
    super();
    this.headers = {};
    this.statusCode = 200;
    this.headersSent = false;
    this.output = '';
    this.refused = false;
    this.blocked = new Promise(resolve => (this.unblock = resolve));
  }
  setHeader(key, value) {
    this.headers[key.toLowerCase()] = value;
  }
  writeHead(status, headers = {}) {
    this.statusCode = status;
    for (const [key, value] of Object.entries(headers)) this.setHeader(key, value);
    this.headersSent = true;
    return this;
  }
  write(chunk, ...args) {
    const accepted = super.write(chunk, ...args);
    if (!this.refused && String(chunk).includes('event: notification')) {
      this.refused = true;
      this.unblock();
      return false;
    }
    return accepted;
  }
  _write(chunk, _encoding, callback) {
    this.output += chunk.toString();
    callback();
  }
}
const frames = (text, event) =>
  text
    .split('\n\n')
    .filter(frame => frame.includes('data: ') && frame.includes('event: ' + event))
    .map(frame => JSON.parse(frame.match(/^data: (.+)$/m)[1]));

function begin(handler, path, { method = 'GET', headers = {}, remoteAddress = '127.0.0.1', res } = {}) {
  const req = new PassThrough();
  Object.assign(req, { method, url: path, headers, socket: { remoteAddress } });
  const response = res ?? new SlowResponse(),
    handling = handler(req, response);
  return { req, res: response, handling };
}
async function request(handler, path, { data, headers = {}, ...options } = {}) {
  const pending = begin(handler, path, {
    ...options,
    headers: data !== undefined ? { 'content-type': 'application/json', ...headers } : headers,
  });
  pending.req.end(data !== undefined ? JSON.stringify(data) : undefined);
  await pending.handling;
  let json;
  try {
    json = JSON.parse(pending.res.output);
  } catch {
    // Sem JSON.
  }
  return { status: pending.res.statusCode, json };
}

function fixture(t) {
  const intervals = new Set();
  t.mock.method(globalThis, 'setInterval', callback => {
    const handle = { callback, unref() {} };
    intervals.add(handle);
    return handle;
  });
  t.mock.method(globalThis, 'clearInterval', handle => intervals.delete(handle));
  const store = new Store(':memory:'),
    responses = [];
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Administrador','human','admin','admin',?)",
    Date.now(),
  );
  const admin = store.principal('admin'),
    made = store.createPrincipal(admin, { name: 'Agente', provider: 'codex' }),
    agent = store.authenticateToken(made.token);
  const freeRoom = title =>
    store.createRoom(admin, {
      title,
      objective: 'Pedidos de resposta',
      participants: [agent.id],
      participation_mode: 'open',
      limit_policy: 'time_only',
    });
  const ask = room =>
    store.postMessage(admin, room.id, {
      body: 'Responda, @Agente',
      mentions: [agent.id],
      notify: 'mentioned',
      requires_response: true,
      request_key: randomUUID(),
    });
  const handler = createHandler(store, { origin: 'https://smartme.example', publicDir });
  t.after(() => {
    for (const res of responses) res.destroy();
    store.close();
  });
  const auth = p => {
    const session = store.addSession(p);
    return { cookie: '__Host-smartme_session=' + session.token, 'x-csrf-token': session.csrf };
  };
  const stream = (token, path = '/api/agent/events') => {
    const pending = begin(handler, path, { headers: { authorization: 'Bearer ' + token } });
    responses.push(pending.res);
    pending.req.end();
    return pending;
  };
  return { store, admin, agent, token: made.token, freeRoom, ask, handler, auth, stream, intervals };
}
const requests = notices => notices.filter(n => n.event === 'response_requested');

test('SSE de agente: sala retirada durante a espera de drain não recebe o aviso pendente', async t => {
  const f = fixture(t),
    errors = t.mock.method(console, 'error', () => {});
  const rooms = [f.freeRoom('Sala A'), f.freeRoom('Sala B')];
  for (const room of rooms) f.ask(room);
  const sse = f.stream(f.token);
  await sse.res.blocked;
  const [first] = frames(sse.res.output, 'notification');
  const other = rooms.find(room => room.id !== first.room_id);
  f.store.setMember(f.admin, other.id, f.agent.id, 'removed');
  sse.res.emit('drain');
  await sse.handling;
  const notices = requests(frames(sse.res.output, 'notification'));
  assert.deepEqual(
    notices.map(n => n.room_id),
    [first.room_id],
    'o aviso da sala retirada não sai depois da espera',
  );
  assert.equal(frames(sse.res.output, 'cursor').length, 1);
  assert.equal(sse.res.writableEnded, false, 'a revogação parcial não derruba o fluxo');
  assert.equal(errors.mock.callCount(), 0);
});

test('SSE de agente: participante desativado durante o drain encerra sem cursor e sem log de erro', async t => {
  const f = fixture(t),
    errors = t.mock.method(console, 'error', () => {});
  for (const room of [f.freeRoom('Sala A'), f.freeRoom('Sala B')]) f.ask(room);
  const sse = f.stream(f.token);
  await sse.res.blocked;
  f.store.updatePrincipal(f.admin, f.agent.id, { enabled: false });
  sse.res.emit('drain');
  await sse.handling;
  assert.equal(requests(frames(sse.res.output, 'notification')).length, 1);
  assert.equal(frames(sse.res.output, 'cursor').length, 0);
  assert.equal(sse.res.writableEnded, true);
  assert.equal(errors.mock.callCount(), 0);
});

test('SSE de agente: sala pausada durante o drain segura o aviso e o fluxo segue vivo', async t => {
  const f = fixture(t),
    errors = t.mock.method(console, 'error', () => {});
  const rooms = [f.freeRoom('Sala A'), f.freeRoom('Sala B')];
  for (const room of rooms) f.ask(room);
  const sse = f.stream(f.token);
  await sse.res.blocked;
  const [first] = frames(sse.res.output, 'notification');
  const other = rooms.find(room => room.id !== first.room_id);
  f.store.control(f.admin, other.id, 'pause');
  sse.res.emit('drain');
  await sse.handling;
  assert.deepEqual(
    requests(frames(sse.res.output, 'notification')).map(n => n.room_id),
    [first.room_id],
  );
  assert.equal(sse.res.writableEnded, false);
  assert.equal(errors.mock.callCount(), 0);
});

test('SSE de conexão durável: revogação pelo painel durante o drain encerra o fluxo e limpa a presença', async t => {
  const f = fixture(t),
    errors = t.mock.method(console, 'error', () => {});
  const durable = f.store.createPrincipal(f.admin, { name: 'Duravel', identity_mode: 'durable' }).participant;
  const rooms = [f.freeRoom('Sala A'), f.freeRoom('Sala B')];
  for (const room of rooms) f.store.setMember(f.admin, room.id, durable.id, 'speaker');
  const token = secret(),
    enrollment = f.store.requestConnection(
      token,
      { principal_id: durable.id, session_id: randomUUID(), client_kind: 'codex' },
      '127.0.0.1',
    );
  const { connection } = f.store.decideConnectionRequest(f.admin, enrollment.id, {
    action: 'approve',
    rooms: rooms.map(room => ({ room_id: room.id, role: 'speaker' })),
  });
  // Sem rota a conexão não recebe pedidos: a rota direciona os novos pedidos para ela.
  for (const room of rooms)
    f.store.setConnectionRoute(f.admin, { room_id: room.id, principal_id: durable.id, connection_id: connection.id });
  for (const room of rooms)
    f.store.postMessage(f.admin, room.id, {
      body: 'Responda, @Duravel',
      mentions: [durable.id],
      notify: 'mentioned',
      requires_response: true,
      request_key: randomUUID(),
    });
  const sse = f.stream(token);
  await sse.res.blocked;
  const admin = f.auth(f.admin);
  const revoked = await request_(f, '/api/connections/' + connection.id + '/revoke', admin);
  assert.equal(revoked.status, 200);
  await sse.handling;
  assert.equal(sse.res.writableEnded, true);
  assert.equal(frames(sse.res.output, 'cursor').length, 0);
  assert.equal(requests(frames(sse.res.output, 'notification')).length, 1);
  const listed = await request(f.handler, '/api/participants', { headers: admin });
  const runtime = listed.json.participants.find(p => p.id === durable.id).runtime;
  assert.equal(runtime.sse.connected, false, 'o fluxo encerrado sai do registro de presença');
  assert.equal(errors.mock.callCount(), 0);
});
const request_ = (f, path, headers) => request(f.handler, path, { method: 'POST', data: {}, headers });

test('SSE de agente: cliente que cai durante a espera de drain não deixa fluxo nem timer pendurado', async t => {
  const f = fixture(t),
    errors = t.mock.method(console, 'error', () => {});
  for (const room of [f.freeRoom('Sala A'), f.freeRoom('Sala B')]) f.ask(room);
  const sse = f.stream(f.token);
  await sse.res.blocked;
  assert.equal(f.intervals.size, 1);
  sse.res.destroy();
  await sse.handling;
  assert.equal(f.intervals.size, 0, 'o intervalo do fluxo é limpo');
  assert.equal(frames(sse.res.output, 'cursor').length, 0);
  const listed = await request(f.handler, '/api/participants', { headers: f.auth(f.admin) });
  assert.equal(listed.json.participants.find(p => p.id === f.agent.id).runtime.sse.connected, false);
  assert.equal(errors.mock.callCount(), 0);
});

test('auditoria por HTTP: before_id malformado é 400; vazio, zero e fora do inteiro seguro também', async t => {
  const f = fixture(t),
    admin = f.auth(f.admin);
  for (let i = 0; i < 3; i++) f.store.createPrincipal(f.admin, { name: 'Agente ' + i });
  const all = (await request(f.handler, '/api/audit/admin?limit=100', { headers: admin })).json.entries.map(e => e.id);
  for (const path of ['/api/audit/admin', '/api/audit/direct/access'])
    for (const query of [
      'before_id=',
      'before_id=0',
      'before_id=-5',
      'before_id=1.5',
      'before_id=abc',
      'before_id=9007199254740992',
      'before_id=NaN',
      'before_id=Infinity',
      'limit=',
      'limit=-1',
    ]) {
      const out = await request(f.handler, path + '?' + query, { headers: admin });
      assert.equal(out.status, 400, path + '?' + query);
      assert.equal(typeof out.json.error, 'string');
    }
  // Valor válido com a primeira ocorrência repetida: vale o primeiro, como URLSearchParams.get.
  const repeated = await request(f.handler, '/api/audit/admin?before_id=' + all[0] + '&before_id=abc', {
    headers: admin,
  });
  assert.equal(repeated.status, 200);
  assert.deepEqual(
    repeated.json.entries.map(e => e.id),
    all.slice(1),
  );
  const past = await request(f.handler, '/api/audit/admin?before_id=1', { headers: admin });
  assert.deepEqual(past.json, { entries: [], next_before_id: null });
});

// Rodada 3 (segurança N1): o IP agora soma todos os nomes; 30 falhas barram aquele IP.
test('login: inundação de nomes de um IP barra o IP; par confiável e outros IPs entram; janela expira', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture(t),
    password = 'Senha suficientemente longa!';
  const alice = f.store.createPrincipal(
    f.admin,
    { name: 'Alice', kind: 'human', username: 'alice' },
    await hashPassword(password),
  ).participant;
  f.store.run('UPDATE principals SET password_hash=? WHERE id=?', await hashPassword(password), 'admin');
  const login = (username, pass, remoteAddress) =>
    request(f.handler, '/api/login', { method: 'POST', data: { username, password: pass }, remoteAddress });
  assert.equal((await login('alice', password, '203.0.113.7')).status, 200, 'alice já entrou deste IP');
  const statuses = [];
  for (let i = 0; i < 40; i++)
    statuses.push((await login('fantasma-' + i + '-' + 'x'.repeat(60), 'errada', '203.0.113.7')).status);
  assert.deepEqual(statuses, [...Array(30).fill(401), ...Array(10).fill(429)]);
  assert.equal((await login('admin', password, '203.0.113.7')).status, 429, 'mesmo IP, sem login recente');
  assert.equal((await login('alice', password, '203.0.113.7')).status, 200, 'par confiável não sofre o bloqueio do IP');
  for (let i = 0; i < 5; i++) assert.equal((await login('admin', 'errada', '198.51.100.9')).status, 401);
  assert.equal((await login('admin', password, '198.51.100.9')).status, 429);
  assert.equal((await login('admin', password, '192.0.2.10')).status, 200);
  t.mock.timers.tick(15 * 60000 - 1);
  assert.equal((await login('admin', password, '203.0.113.7')).status, 429, 'ainda dentro da janela');
  t.mock.timers.tick(2);
  assert.equal((await login('admin', password, '203.0.113.7')).status, 200, 'a janela expira');
  assert(alice.id);
});
