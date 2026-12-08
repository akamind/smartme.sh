import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import {
  createState,
  watchAgentEvents,
  parseEventStream,
  codexDelivery,
  activityNotice,
  appServerRpc,
} from '../public/client.mjs';

function fixture(t) {
  let now = 1000000;
  const store = new Store(':memory:', { clock: () => now });
  t.after(() => store.close());
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", now);
  const admin = store.principal('admin'),
    a = store.createPrincipal(admin, { name: 'Codex A', provider: 'codex' }),
    b = store.createPrincipal(admin, { name: 'Claude B', provider: 'claude' });
  const p = store.authenticateToken(a.token),
    q = store.authenticateToken(b.token);
  const room = (extra = {}) =>
    store.createRoom(admin, {
      title: 'Discussão',
      objective: 'Avaliar alternativas',
      participants: [p.id, q.id],
      participation_mode: 'open',
      limit_policy: 'bounded',
      ...extra,
    });
  const say = (r, body = 'Uma alternativa nova', extra = {}) =>
    store.postMessage(admin, r.id, { body, request_key: randomUUID(), ...extra });
  const request = (p, r, messageId) =>
    store.requestTurn(p, r.id, { after_message_id: messageId, reason: 'Acrescentar uma alternativa concreta.' });
  const answer = (p, r) => {
    const c = store.claimTurn(p, r.id);
    return store.postMessage(p, r.id, {
      body: 'Contribuição ' + randomUUID(),
      request_key: randomUUID(),
      turn_id: c.turn.id,
      turn_token: c.turn.token,
    });
  };
  return { store, admin, a, b, p, q, room, say, request, answer, advance: ms => (now += ms) };
}
const denies = (fn, status) => assert.throws(fn, e => e.status === status);

test('participação livre aceita contribuições consecutivas sem alternar agentes, com licença exclusiva', t => {
  const f = fixture(t),
    r = f.room(),
    m = f.say(r).message;
  assert(f.request(f.p, r, m.id).requested);
  assert.equal(f.request(f.q, r, m.id).reason, 'room_busy');
  const first = f.answer(f.p, r).message;
  f.advance(10001);
  assert(f.request(f.p, r, first.id).requested);
  f.answer(f.p, r);
  assert.equal(f.store.roomDetail(f.admin, r.id).turn_count, 2);
  assert.equal(f.store.get("SELECT COUNT(*) AS n FROM turns WHERE state IN ('pending','running')").n, 0);
});
test('chamadas antigas continuam dirigidas; @menção exata permite pedir turno', t => {
  const f = fixture(t),
    r = f.room({ participation_mode: 'directed' }),
    m = f.say(r, '@Codex AA, isto não chama Codex A.').message;
  denies(() => f.request(f.p, r, m.id), 403);
  assert.equal(f.store.activity(f.p).notifications.length, 0);
  const mentioned = f.say(r, '@Codex A, qual sua avaliação?').message;
  assert.equal(f.store.activity(f.p).notifications[0].event, 'mention');
  assert(f.request(f.p, r, mentioned.id).requested);
});
test('pertinência exige contexto atual e respeita pausa, silêncio, revogação e limites', t => {
  const f = fixture(t),
    r = f.room({ max_turns: 1 }),
    old = f.say(r).message,
    current = f.say(r).message;
  denies(() => f.request(f.p, r, old.id), 409);
  f.store.setMember(f.admin, r.id, f.p.id, 'muted');
  denies(() => f.request(f.p, r, current.id), 403);
  f.store.setMember(f.admin, r.id, f.p.id, 'speaker');
  f.store.control(f.admin, r.id, 'pause');
  denies(() => f.request(f.p, r, current.id), 409);
  f.store.control(f.admin, r.id, 'resume');
  f.request(f.p, r, current.id);
  f.answer(f.p, r);
  assert.equal(f.store.roomDetail(f.admin, r.id).state, 'closed');
  denies(() => f.request(f.q, r, current.id), 409);
  f.store.updatePrincipal(f.admin, f.q.id, { enabled: false });
  denies(() => f.store.activity(f.q), 401);
});
test('uma mensagem não provoca nova execução do mesmo agente e há intervalo entre contribuições', t => {
  const f = fixture(t),
    r = f.room(),
    m = f.say(r).message;
  f.request(f.p, r, m.id);
  f.answer(f.p, r);
  const latest = f.store.roomDetail(f.p, r.id).messages.at(-1);
  denies(() => f.request(f.p, r, latest.id), 429);
  f.advance(10001);
  assert(f.request(f.p, r, latest.id).requested);
  assert.equal(f.request(f.p, r, latest.id).reason, 'already_considered');
});
test('avisos isolam salas, não repetem o próprio autor e respeitam o cursor', t => {
  const f = fixture(t),
    visible = f.room(),
    hidden = f.room({ participants: [f.q.id] });
  f.say(hidden, 'Texto privado');
  const msg = f.say(visible, 'Texto visível').message;
  let events = f.store.inbox(f.p);
  assert.deepEqual(
    events.notifications.map(n => n.message_id),
    [msg.id],
  );
  assert.equal(f.store.inbox(f.p, events.after_id).notifications.length, 0);
  f.request(f.p, visible, msg.id);
  f.answer(f.p, visible);
  events = f.store.activity(f.p, events.after_id);
  assert.equal(events.notifications.length, 0);
  f.store.setMember(f.admin, visible.id, f.p.id, 'observer');
  f.say(visible);
  assert.equal(f.store.inbox(f.p).notifications.length, 0);
});
test('desistir de um turno não publica mensagens nem abre outra rodada', t => {
  const f = fixture(t),
    r = f.room(),
    m = f.say(r).message;
  f.request(f.p, r, m.id);
  const c = f.store.claimTurn(f.p, r.id),
    lease = { turn_id: c.turn.id, turn_token: c.turn.token };
  assert(f.store.skipTurn(f.p, lease).skipped);
  assert.equal(f.store.roomDetail(f.p, r.id).messages.length, 1);
  assert.equal(f.store.roomDetail(f.p, r.id).current_turn, null);
  denies(() => f.store.skipTurn(f.p, lease), 409);
});
test('configuração não permite que outro membro altere a sala nem conceda permissões', t => {
  const f = fixture(t);
  f.store.updatePrincipal(f.admin, f.p.id, { can_create_rooms: true, allowed_invites: [f.q.id] });
  const r = f.store.createRoom(f.p, { title: 'Consulta', objective: 'Validar', participants: [f.q.id] });
  denies(() => f.store.configureRoom(f.q, r.id, { participation_mode: 'open' }), 403);
  assert.equal(
    f.store.configureRoom(f.p, r.id, { participation_mode: 'open', max_turns: 20, max_seconds: 1800 }).max_turns,
    20,
  );
  denies(() => f.store.configureRoom(f.p, r.id, { allowed_invites: [f.q.id] }), 400);
  f.store.updatePrincipal(f.admin, f.p.id, { can_create_rooms: false });
  denies(() => f.store.configureRoom(f.p, r.id, { max_turns: 25 }), 403);
});
test('prorrogar duas horas preserva o prazo anterior, a licença e a contagem de turnos', t => {
  const f = fixture(t),
    r = f.room({ max_seconds: 1800 }),
    m = f.say(r).message;
  f.request(f.p, r, m.id);
  const lease = f.store.claimTurn(f.p, r.id),
    before = f.store.roomDetail(f.p, r.id);
  f.advance(30000);
  const after = f.store.configureRoom(f.admin, r.id, { extend_seconds: 7200 });
  assert.equal(after.deadline, before.deadline + 7200000);
  assert.equal(after.max_seconds, 9000);
  assert.equal(after.started_at, before.started_at);
  assert.equal(after.turn_count, before.turn_count);
  assert(f.store.turnStatus(f.p, lease.turn.id, lease.turn.token).active);
  denies(() => f.store.configureRoom(f.admin, r.id, { max_seconds: 100, extend_seconds: 60 }), 400);
  denies(() => f.store.configureRoom(f.q, r.id, { extend_seconds: 60 }), 403);
});
test('SSE autentica o agente e entrega a chamada e o cursor na conexão persistente', { timeout: 5000 }, async t => {
  const f = fixture(t),
    r = f.room();
  f.say(r, 'Responda esta chamada', { requires_response: true, recipient_id: f.p.id });
  const server = createServer(
    createHandler(f.store, {
      origin: 'https://smartme.example',
      publicDir: fileURLToPath(new URL('../public', import.meta.url)),
    }),
  );
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = 'http://127.0.0.1:' + server.address().port + '/api/agent/events';
  assert.equal((await fetch(url)).status, 401);
  const controller = new AbortController(),
    response = await fetch(url, { headers: { Authorization: 'Bearer ' + f.a.token }, signal: controller.signal });
  assert.equal(response.status, 200);
  const stream = parseEventStream(response.body);
  const first = (await stream.next()).value;
  assert.equal(first.event, 'notification');
  assert.equal(first.data.event, 'turn');
  assert.equal(first.data.room_id, r.id);
  assert.equal((await stream.next()).value.event, 'cursor');
  controller.abort();
  await stream.return().catch(() => {});
});
test('socket reconecta com cursor e deduplicação persistentes, sem expor credenciais', async t => {
  const f = fixture(t),
    r = f.room(),
    message = f.say(r).message,
    dir = mkdtempSync(join(tmpdir(), 'smartme-events-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = createState(join(dir, 'agent.json'), { url: 'https://smartme.example', token: f.a.token });
  state.token = f.a.token;
  const cursorFile = join(dir, 'events.json'),
    notices = [],
    logs = [];
  const request = async (s, path, { data }) => dispatchMcp(f.store, f.store.authenticateToken(s.token), data);
  const notification = { key: 'message:' + message.id, event: 'room_activity', room_id: r.id, message_id: message.id };
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    await watchAgentEvents(state, {
      provider: 'codex',
      request,
      cursorFile,
      signal: controller.signal,
      notify: async n => notices.push(n),
      log: l => logs.push(l),
      fetchFn: async () =>
        new Response(
          'event: notification\ndata: ' +
            JSON.stringify(notification) +
            '\n\nevent: cursor\ndata: ' +
            JSON.stringify({ after_id: message.id }) +
            '\n\n',
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
      wait: async () => controller.abort(),
    });
  }
  assert.equal(notices.length, 1);
  assert(!logs.join('').includes(f.a.token));
  assert(!readFileSync(cursorFile, 'utf8').includes(f.a.token));
});
test('ponte Codex espera a sessão ociosa e entrega só na conversa escolhida, sem mudar políticas', async () => {
  const calls = [];
  let reads = 0,
    waits = 0;
  const room = { state: 'active', messages: [], current_turn: { id: 'turn-1', state: 'pending' } };
  const rpc = {
    request: async (method, params) => {
      calls.push({ method, params });
      if (method === 'thread/read')
        return { thread: { id: 'thread-123', status: { type: ++reads === 1 ? 'active' : 'idle' } } };
      return { turn: { id: 'accepted' } };
    },
  };
  const deliver = codexDelivery({
    threadId: 'thread-123',
    rpc,
    getRoom: async () => room,
    wait: async () => waits++,
    log: () => {},
  });
  await deliver(activityNotice({ key: 'turn:1', event: 'turn', room_id: 'room-1', turn_id: 'turn-1', message_id: 1 }));
  assert.equal(waits, 1);
  const start = calls.find(c => c.method === 'turn/start');
  assert.equal(start.params.threadId, 'thread-123');
  assert.deepEqual(Object.keys(start.params).sort(), ['clientUserMessageId', 'input', 'threadId']);
  assert(!calls.some(c => c.method === 'turn/steer'));
  room.state = 'closed';
  calls.length = 0;
  await deliver(activityNotice({ key: 'message:2', event: 'room_activity', room_id: 'room-1', message_id: 2 }));
  assert.equal(calls.length, 0);
});
test('ponte rejeita outra conversa e não injeta em sessão descarregada', async () => {
  for (const thread of [
    { id: 'wrong-thread', status: { type: 'idle' } },
    { id: 'thread-123', status: { type: 'notLoaded' } },
  ]) {
    const rpc = {
      request: async method => {
        assert.equal(method, 'thread/read');
        return { thread };
      },
    };
    const deliver = codexDelivery({
      threadId: 'thread-123',
      rpc,
      getRoom: async () => ({
        state: 'active',
        messages: [{ id: 1, author_name: 'Admin', body: 'Mensagem de teste' }],
      }),
      log: () => {},
    });
    await assert.rejects(
      deliver(activityNotice({ key: 'message:1', event: 'room_activity', room_id: 'room-1', message_id: 1 })),
    );
  }
});
test(
  'App Server usa WebSocket no socket Unix, mascara os envios e aceita respostas fragmentadas',
  { timeout: 5000 },
  async t => {
    const dir = mkdtempSync(join(tmpdir(), 'smartme-rpc-')),
      socket = join(dir, 'app.sock'),
      server = createServer();
    let peer;
    t.after(() => {
      peer?.destroy();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    });
    server.on('upgrade', (req, stream) => {
      peer = stream;
      const accept = createHash('sha1')
        .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');
      stream.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' +
          accept +
          '\r\n\r\n',
      );
      let buffer = Buffer.alloc(0);
      stream.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 2) {
          assert(buffer[1] & 128);
          let length = buffer[1] & 127,
            offset = 2;
          if (length === 126) {
            if (buffer.length < 4) return;
            length = buffer.readUInt16BE(2);
            offset = 4;
          }
          if (buffer.length < offset + 4 + length) return;
          const mask = buffer.subarray(offset, offset + 4),
            payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
          buffer = buffer.subarray(offset + 4 + length);
          const m = JSON.parse(payload);
          if (m.id === undefined) continue;
          const out = Buffer.from(JSON.stringify({ id: m.id, result: { ok: true } })),
            middle = Math.floor(out.length / 2);
          stream.write(
            Buffer.concat([
              Buffer.from([0x01, middle]),
              out.subarray(0, middle),
              Buffer.from([0x80, out.length - middle]),
              out.subarray(middle),
            ]),
          );
        }
      });
    });
    await new Promise(resolve => server.listen(socket, resolve));
    const rpc = appServerRpc(undefined, { socket });
    t.after(() => rpc.close());
    assert.deepEqual(await rpc.request('initialize', { clientInfo: { name: 'test', version: '1' } }), { ok: true });
    rpc.initialized();
    assert.deepEqual(await rpc.request('thread/read', { threadId: 'thread-123' }), { ok: true });
    rpc.close();
  },
);
