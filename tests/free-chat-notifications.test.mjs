import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import {
  activityNotice,
  codexDelivery,
  watchAgentEvents,
  watchTurns,
  callTool,
  requestJson,
} from '../public/client.mjs';

function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.run(
    "INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)",
    Date.now(),
  );
  const admin = store.principal('admin'),
    actors = [];
  for (const name of ['Codex A', 'Codex B', 'Terceiro']) {
    const created = store.createPrincipal(admin, { name, provider: 'codex' }),
      p = store.authenticateToken(created.token);
    actors.push({ p, state: { url: 'https://smartme.example.test', token: created.token } });
  }
  const [a, b, c] = actors;
  const room = store.createRoom(admin, {
    title: 'Conversa livre',
    objective: 'Contribuições por pertinência',
    participation_mode: 'open',
    limit_policy: 'time_only',
    participants: [a.p.id, b.p.id],
    max_seconds: 300,
  });
  const say = (p, body, extra = {}) =>
    store.postMessage(p, room.id, { body, request_key: 'message-' + Math.random(), ...extra }).message;
  const request = async (state, path, { data }) => dispatchMcp(store, store.authenticateToken(state.token), data);
  const tool = (actor, name, args = {}) => callTool(actor.state, name, args, { request });
  const bridge = (actor, rpc, extra = {}) =>
    codexDelivery({
      threadId: 'thread-123',
      principalId: actor.p.id,
      rpc,
      getRoom: (roomId, args) => tool(actor, 'get_room', { room_id: roomId, ...args }),
      getResponseRequests: args => tool(actor, 'list_response_requests', args),
      log: () => {},
      ...extra,
    });
  return { store, admin, a, b, c, room, say, request, tool, bridge };
}
function runtime(override) {
  const calls = [];
  return {
    calls,
    rpc: {
      request: async (method, params) => {
        calls.push({ method, params });
        if (override) return override(method, params);
        return method === 'thread/read'
          ? { thread: { id: 'thread-123', status: { type: 'idle' } } }
          : { turn: { id: 'accepted' } };
      },
    },
  };
}
function payload(call) {
  const text = call.params.input[0].text;
  return JSON.parse(text.slice(text.indexOf('<dados-externos>') + 16, text.indexOf('</dados-externos>')));
}
const frames = (items, cursor) =>
  items.map(data => 'event: notification\ndata: ' + JSON.stringify(data) + '\n\n').join('') +
  'event: cursor\ndata: ' +
  JSON.stringify({ after_id: cursor, private_after_id: 0 }) +
  '\n\n';

test('notify none/mentioned/room isola avisos, sem criar pedido ou inferência por atividade genérica', t => {
  const f = fixture(t);
  const silent = f.say(f.admin, 'Silenciosa', { notify: 'none', mentions: [f.a.p.id] });
  assert(!f.store.inbox(f.a.p).notifications.some(n => n.message_id === silent.id));
  const mentioned = f.say(f.admin, 'Somente pessoa mencionada', { notify: 'mentioned', mentions: [f.a.p.id] });
  assert(f.store.inbox(f.a.p).notifications.some(n => n.event === 'mention' && n.message_id === mentioned.id));
  assert(!f.store.inbox(f.b.p).notifications.some(n => n.message_id === mentioned.id));
  const all = f.say(f.admin, 'Discussão para a sala', { notify: 'room' });
  assert(f.store.inbox(f.a.p).notifications.some(n => n.event === 'room_activity' && n.message_id === all.id));
  assert(f.store.inbox(f.b.p).notifications.some(n => n.event === 'room_activity' && n.message_id === all.id));
  assert(!f.store.inbox(f.c.p).notifications.some(n => n.room_id === f.room.id));
  assert.equal(f.store.listResponseRequests(f.a.p).response_requests.length, 0);
  const before = f.store.get('SELECT COUNT(*) AS n FROM messages').n;
  assert.throws(
    () =>
      f.say(f.admin, 'Pedido silencioso inválido', { requires_response: true, mentions: [f.a.p.id], notify: 'none' }),
    error => error.status === 400,
  );
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM messages').n, before);
});

test('pedidos por destinatário chegam sem lease e a ponte orienta publicação direta com preview limitado', async t => {
  const f = fixture(t);
  f.say(f.admin, 'HISTORICO-QUE-NAO-DEVE-ENTRAR', { notify: 'none' });
  const question = f.say(f.admin, 'INICIO ' + 'x'.repeat(1000), {
    kind: 'question',
    requires_response: true,
    mentions: [f.a.p.id, f.b.p.id],
    notify: 'mentioned',
  });
  const keys = [];
  for (const actor of [f.a, f.b]) {
    const notice = f.store
      .inbox(actor.p)
      .notifications.find(n => n.event === 'response_requested' && n.message_id === question.id);
    assert(notice);
    assert.equal(notice.recipient_id, actor.p.id);
    keys.push(notice.key);
    assert(
      !f.store
        .inbox(actor.p)
        .notifications.some(n => ['mention', 'room_activity'].includes(n.event) && n.message_id === question.id),
    );
    const app = runtime();
    await f.bridge(actor, app.rpc)(activityNotice(notice));
    const start = app.calls.find(c => c.method === 'turn/start'),
      data = payload(start),
      text = start.params.input[0].text;
    assert.equal(data.free_sending, true);
    assert.equal(data.reply_to, question.id);
    assert.equal(data.response_request_id, notice.response_request_id);
    assert.equal(data.response_request.recipient_id, actor.p.id);
    assert.equal(data.message.preview.length, 640);
    assert(!text.includes('HISTORICO-QUE-NAO-DEVE-ENTRAR'));
    assert(!text.includes('claim_turn'));
    assert(!text.includes('request_turn'));
    assert.match(text, /send_message diretamente/);
    assert.match(text, /não obriga resposta/);
    assert.deepEqual(Object.keys(start.params).sort(), ['clientUserMessageId', 'input', 'threadId']);
  }
  assert.notEqual(keys[0], keys[1]);
  assert.equal(f.store.roomDetail(f.a.p, f.room.id).current_turn, null);
});

test('pedido já respondido não reinjeta e responder um destinatário mantém o pedido do outro', async t => {
  const f = fixture(t),
    question = f.say(f.admin, 'Pergunta para dois', {
      requires_response: true,
      mentions: [f.a.p.id, f.b.p.id],
      notify: 'mentioned',
    });
  const notice = f.store.inbox(f.a.p).notifications.find(n => n.event === 'response_requested');
  f.say(f.a.p, 'Resposta direta A', { reply_to: question.id, notify: 'none' });
  const app = runtime();
  await f.bridge(f.a, app.rpc)(activityNotice(notice));
  assert.equal(app.calls.length, 0);
  assert.equal(f.store.listResponseRequests(f.b.p).response_requests[0].state, 'pending');
  assert(!f.store.inbox(f.a.p).notifications.some(n => n.event === 'response_requested'));
});

test('revogação ou resposta durante espera impede o aviso antigo ao thread ocioso', async t => {
  for (const action of ['revoke', 'reply']) {
    const f = fixture(t),
      question = f.say(f.admin, 'Pedido que pode mudar', {
        requires_response: true,
        mentions: [f.a.p.id],
        notify: 'mentioned',
      });
    const notice = f.store.inbox(f.a.p).notifications.find(n => n.event === 'response_requested'),
      app = runtime(async method => {
        assert.equal(method, 'thread/read');
        return { thread: { id: 'thread-123', status: { type: 'active' } } };
      });
    const delivery = f.bridge(f.a, app.rpc, {
      wait: async () => {
        if (action === 'revoke') f.store.updatePrincipal(f.admin, f.a.p.id, { enabled: false });
        else f.say(f.a.p, 'Resposta enquanto aguardava', { reply_to: question.id, notify: 'none' });
      },
    });
    if (action === 'revoke') await assert.rejects(delivery(activityNotice(notice)), error => error.status === 401);
    else await delivery(activityNotice(notice));
    assert(!app.calls.some(c => c.method === 'turn/start'));
  }
});

test('reconexão mantém ID estável por pedido, não salva falha e deduplica após reinício', async t => {
  const f = fixture(t);
  f.say(f.admin, 'Pedido persistente', { requires_response: true, mentions: [f.a.p.id], notify: 'mentioned' });
  const batch = f.store.inbox(f.a.p),
    notice = batch.notifications.find(n => n.event === 'response_requested');
  const directory = mkdtempSync(join(tmpdir(), 'smartme-free-events-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cursorFile = join(directory, 'cursor.json'),
    starts = [];
  let loseAck = true;
  const app = runtime(async (method, params) => {
    if (method === 'thread/read') return { thread: { id: 'thread-123', status: { type: 'idle' } } };
    starts.push(params.clientUserMessageId);
    if (loseAck) {
      loseAck = false;
      throw new Error('ACK perdido');
    }
    return { turn: { id: 'accepted' } };
  });
  for (let run = 0; run < 2; run++) {
    const controller = new AbortController();
    await watchAgentEvents(f.a.state, {
      provider: 'codex',
      request: f.request,
      cursorFile,
      signal: controller.signal,
      notify: f.bridge(f.a, app.rpc),
      log: () => {},
      fetchFn: async () =>
        new Response(frames([notice], batch.after_id), { headers: { 'Content-Type': 'text/event-stream' } }),
      wait: async () => {
        if (!loseAck && starts.length >= 2) controller.abort();
      },
    });
  }
  assert.equal(starts.length, 2);
  assert.equal(starts[0], starts[1]);
  const saved = JSON.parse(readFileSync(cursorFile, 'utf8'));
  assert(saved.seen.includes(notice.key));
  assert.equal(saved.after_id, batch.after_id);
  assert.equal(saved.private_after_id, 0);
});

test('fallback por consulta descobre pedidos livres e não repete aviso pendente', async t => {
  const f = fixture(t);
  f.say(f.admin, 'Pedido para o fallback', { requires_response: true, mentions: [f.a.p.id], notify: 'mentioned' });
  const controller = new AbortController(),
    notices = [];
  let loops = 0;
  await watchTurns(f.a.state, {
    provider: 'codex',
    request: f.request,
    signal: controller.signal,
    notify: async n => notices.push(n),
    log: () => {},
    wait: async () => {
      if (++loops === 2) controller.abort();
    },
  });
  assert.equal(notices.filter(n => n.params.meta.event === 'response_requested').length, 1);
});

test('pedido failed ou interrupted continua consultável e não desperta automaticamente o app nem o polling', async t => {
  for (const state of ['failed', 'interrupted']) {
    const f = fixture(t);
    f.say(f.admin, 'Pedido sem retry automático', {
      requires_response: true,
      mentions: [f.a.p.id],
      notify: 'mentioned',
    });
    const notice = f.store.inbox(f.a.p).notifications.find(n => n.event === 'response_requested');
    f.store.run('UPDATE response_requests SET execution_state=? WHERE id=?', state, notice.response_request_id);
    assert.equal((await f.tool(f.a, 'list_response_requests', {})).response_requests[0].execution_state, state);
    const app = runtime();
    await f.bridge(f.a, app.rpc)(activityNotice(notice));
    assert.equal(app.calls.length, 0);
    const controller = new AbortController(),
      notices = [];
    await watchTurns(f.a.state, {
      provider: 'codex',
      request: f.request,
      signal: controller.signal,
      notify: async n => notices.push(n),
      log: () => {},
      wait: async () => controller.abort(),
    });
    assert(!notices.some(n => n.params.meta.event === 'response_requested'));
  }
});

test('pausar enquanto thread está ocupado preserva aviso pendente para entregar após retomada', async t => {
  for (const timing of ['busy', 'after_read']) {
    const f = fixture(t);
    f.say(f.admin, 'Pedido preservado na pausa', {
      requires_response: true,
      mentions: [f.a.p.id],
      notify: 'mentioned',
    });
    const batch = f.store.inbox(f.a.p),
      notice = batch.notifications.find(n => n.event === 'response_requested');
    const directory = mkdtempSync(join(tmpdir(), 'smartme-pause-notice-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const cursorFile = join(directory, 'events.json');
    let paused = false;
    const pause = () => {
      if (!paused) {
        f.store.control(f.admin, f.room.id, 'pause');
        paused = true;
      }
    };
    const busy = runtime(async () => {
      if (timing === 'after_read') pause();
      return { thread: { id: 'thread-123', status: { type: timing === 'busy' ? 'active' : 'idle' } } };
    });
    const first = new AbortController(),
      delivery = f.bridge(f.a, busy.rpc, { wait: async () => pause() });
    await watchAgentEvents(f.a.state, {
      provider: 'codex',
      request: f.request,
      cursorFile,
      signal: first.signal,
      notify: delivery,
      log: () => {},
      fetchFn: async () =>
        new Response(frames([notice], batch.after_id), { headers: { 'Content-Type': 'text/event-stream' } }),
      wait: async () => first.abort(),
    });
    assert(paused);
    assert(!busy.calls.some(call => call.method === 'turn/start'));
    assert(!existsSync(cursorFile));
    f.store.control(f.admin, f.room.id, 'resume');
    const pending = f.store.inbox(f.a.p).notifications.find(n => n.event === 'response_requested');
    assert.equal(pending.key, notice.key);
    const idle = runtime(),
      second = new AbortController();
    await watchAgentEvents(f.a.state, {
      provider: 'codex',
      request: f.request,
      cursorFile,
      signal: second.signal,
      notify: f.bridge(f.a, idle.rpc),
      log: () => {},
      fetchFn: async () =>
        new Response(frames([pending], batch.after_id), { headers: { 'Content-Type': 'text/event-stream' } }),
      wait: async () => second.abort(),
    });
    assert.equal(idle.calls.filter(call => call.method === 'turn/start').length, 1);
  }
});

test('pedido resolvido ou dispensado continua descarte terminal mesmo quando sala está pausada', async t => {
  for (const state of ['resolved', 'dismissed']) {
    const f = fixture(t),
      question = f.say(f.admin, 'Pedido que não precisa mais de aviso', {
        requires_response: true,
        mentions: [f.a.p.id],
        notify: 'mentioned',
      });
    const notice = f.store.inbox(f.a.p).notifications.find(n => n.event === 'response_requested');
    if (state === 'resolved') f.say(f.a.p, 'Resposta já publicada', { reply_to: question.id, notify: 'none' });
    else await f.tool(f.a, 'dismiss_response_request', { response_request_id: notice.response_request_id });
    f.store.control(f.admin, f.room.id, 'pause');
    const app = runtime();
    await f.bridge(f.a, app.rpc)(activityNotice(notice));
    assert.equal(app.calls.length, 0);
  }
});

test('turno legado oculto durante pausa preserva mesma chave e entrega após retomada', async t => {
  for (const timing of ['busy', 'after_read']) {
    const f = fixture(t),
      room = f.store.createRoom(f.admin, {
        title: 'Legado dirigido',
        objective: 'Retomar aviso ainda pendente',
        participants: [f.a.p.id, f.b.p.id],
        participation_mode: 'directed',
        limit_policy: 'bounded',
        max_turns: 20,
        max_seconds: 300,
      });
    f.store.postMessage(f.admin, room.id, {
      body: 'Pergunta com turno legado',
      kind: 'question',
      recipient_id: f.a.p.id,
      requires_response: true,
      request_key: 'legacy-question',
    });
    const batch = f.store.inbox(f.a.p),
      notice = batch.notifications.find(n => n.room_id === room.id && n.event === 'turn');
    assert(notice);
    const directory = mkdtempSync(join(tmpdir(), 'smartme-legacy-pause-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const cursorFile = join(directory, 'events.json');
    let paused = false;
    const pause = () => {
      if (!paused) {
        f.store.control(f.admin, room.id, 'pause');
        paused = true;
        assert.equal(f.store.roomDetail(f.a.p, room.id).current_turn, null);
      }
    };
    const busy = runtime(async () => {
      if (timing === 'after_read') pause();
      return { thread: { id: 'thread-123', status: { type: timing === 'busy' ? 'active' : 'idle' } } };
    });
    const first = new AbortController();
    await watchAgentEvents(f.a.state, {
      provider: 'codex',
      request: f.request,
      cursorFile,
      signal: first.signal,
      notify: f.bridge(f.a, busy.rpc, { wait: async () => pause() }),
      log: () => {},
      fetchFn: async () =>
        new Response(frames([notice], batch.after_id), { headers: { 'Content-Type': 'text/event-stream' } }),
      wait: async () => first.abort(),
    });
    assert(paused);
    assert(!busy.calls.some(call => call.method === 'turn/start'));
    assert(!existsSync(cursorFile));
    f.store.control(f.admin, room.id, 'resume');
    const pending = f.store.inbox(f.a.p).notifications.find(n => n.room_id === room.id && n.event === 'turn');
    assert.equal(pending.turn_id, notice.turn_id);
    assert.equal(pending.key, notice.key);
    const idle = runtime(),
      second = new AbortController();
    await watchAgentEvents(f.a.state, {
      provider: 'codex',
      request: f.request,
      cursorFile,
      signal: second.signal,
      notify: f.bridge(f.a, idle.rpc),
      log: () => {},
      fetchFn: async () =>
        new Response(frames([pending], batch.after_id), { headers: { 'Content-Type': 'text/event-stream' } }),
      wait: async () => second.abort(),
    });
    assert.equal(idle.calls.filter(call => call.method === 'turn/start').length, 1);
    assert.equal(JSON.parse(readFileSync(cursorFile, 'utf8')).seen.includes(pending.key), true);
  }
});

test('SSE HTTP e ferramentas reais chegam à ponte livre sem pedir licença', { timeout: 5000 }, async t => {
  const f = fixture(t);
  f.say(f.admin, 'Pergunta HTTP real', { requires_response: true, mentions: [f.a.p.id], notify: 'mentioned' });
  const server = createServer(
    createHandler(f.store, { origin: f.a.state.url, publicDir: new URL('../public', import.meta.url).pathname }),
  );
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const base = 'http://127.0.0.1:' + server.address().port,
    network = async (input, options) => {
      const target = new URL(input),
        response = await fetch(base + target.pathname + target.search, options);
      if (target.pathname !== '/api/agent/events') return response;
      const reader = response.body.getReader();
      let data = '';
      return {
        ok: response.ok,
        status: response.status,
        headers: response.headers,
        body: {
          async *[Symbol.asyncIterator]() {
            try {
              while (true) {
                const chunk = await reader.read();
                if (chunk.done) return;
                data += Buffer.from(chunk.value).toString();
                yield chunk.value;
                const at = data.indexOf('event: cursor\n');
                if (at >= 0 && data.indexOf('\n\n', at) >= 0) return;
              }
            } finally {
              await reader.cancel();
            }
          },
          cancel: async () => reader.cancel(),
        },
      };
    };
  const request = (s, path, options) => requestJson(s, path, { ...options, fetchFn: network }),
    tools = [];
  const tool = (name, args) => {
    tools.push(name);
    return callTool(f.a.state, name, args, { request });
  };
  const app = runtime(),
    controller = new AbortController();
  const deliver = codexDelivery({
    threadId: 'thread-123',
    principalId: f.a.p.id,
    rpc: app.rpc,
    log: () => {},
    getRoom: (roomId, args) => tool('get_room', { room_id: roomId, ...args }),
    getResponseRequests: args => tool('list_response_requests', args),
  });
  await watchAgentEvents(f.a.state, {
    provider: 'codex',
    request,
    signal: controller.signal,
    fetchFn: network,
    notify: deliver,
    log: () => {},
    wait: async () => controller.abort(),
  });
  assert.equal(app.calls.filter(c => c.method === 'turn/start').length, 1);
  assert(tools.includes('list_response_requests'));
  assert(!tools.some(name => ['claim_turn', 'request_turn', 'send_message'].includes(name)));
});
