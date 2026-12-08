// B06: replay do SSE de agentes com cabeça e término explícitos (GET /api/agent/events?protocol=2).
// Os ticks são manuais: setInterval é trocado só dentro de cada teste (como em http-review e
// qa-http-edges), e o intervalo pedido confere com a opção agentEventsTickMs do createHandler.
import test from 'node:test';
import assert from 'node:assert/strict';
import timers from 'node:timers';
import { PassThrough, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Store, secret } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';

const publicDir = fileURLToPath(new URL('../public', import.meta.url)),
  tickMs = 25,
  replayEvents = ['replay_head', 'cursor_ahead', 'replay_complete'];

class Response extends Writable {
  constructor() {
    super();
    this.headers = {};
    this.statusCode = 200;
    this.headersSent = false;
    this.output = '';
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
  _write(chunk, _encoding, callback) {
    this.output += chunk.toString();
    callback();
  }
}
// Frames na ordem em que saíram: retry, comentário (heartbeat) e eventos com id e data.
function parseFrames(text) {
  return text
    .split('\n\n')
    .filter(Boolean)
    .map(block => {
      const frame = {};
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) frame.comment = line.slice(1).trim();
        else frame[line.slice(0, line.indexOf(': '))] = line.slice(line.indexOf(': ') + 2);
      }
      if (frame.data !== undefined) frame.data = JSON.parse(frame.data);
      return frame;
    });
}
const label = frame => frame.event ?? (frame.retry ? 'retry' : frame.comment);

// Um mock dos temporizadores por teste, compartilhado pelas fixtures dele: dois t.mock.method do
// mesmo global são restaurados na ordem errada e deixariam setInterval trocado para os arquivos
// seguintes (o npm test roda todos no mesmo processo).
const manualIntervals = new WeakMap();
function intervalsFor(t) {
  let intervals = manualIntervals.get(t);
  if (intervals) return intervals;
  intervals = [];
  t.mock.method(globalThis, 'setInterval', (callback, ms) => {
    const handle = { callback, ms, unref() {} };
    intervals.push(handle);
    return handle;
  });
  t.mock.method(globalThis, 'clearInterval', handle => {
    if (handle) handle.cleared = true;
  });
  manualIntervals.set(t, intervals);
  return intervals;
}
function fixture(t, handlerOptions = { agentEventsTickMs: tickMs }) {
  let now = 1800000000000;
  const intervals = intervalsFor(t),
    responses = [];
  const store = new Store(':memory:', { clock: () => now, log: null });
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Admin','human','admin','admin',?)",
    now,
  );
  const admin = store.principal('admin'),
    agentMade = store.createPrincipal(admin, { name: 'Agente replay', provider: 'external' }),
    agent = store.authenticateToken(agentMade.token),
    helper = store.authenticateToken(store.createPrincipal(admin, { name: 'Ajudante', provider: 'external' }).token);
  store.updatePrincipal(admin, agent.id, { can_contact: true });
  store.updatePrincipal(admin, helper.id, { can_contact: true });
  const human = name => {
    const made = store.createPrincipal(admin, { name, kind: 'human', username: name.toLowerCase() }, 'hash-fixo');
    store.updatePrincipal(admin, made.participant.id, { can_contact: true });
    return store.principal(made.participant.id);
  };
  const alice = human('Alice');
  const handler = createHandler(store, { origin: 'https://smartme.example', publicDir, ...handlerOptions });
  t.after(async () => {
    for (const res of responses) res.destroy();
    await new Promise(resolve => setImmediate(resolve));
    store.close();
  });
  // Salas fixas de chat livre não expiram; cada publicação avança o relógio para ficar abaixo do
  // limite de 30 publicações por minuto por autor.
  const room = (title, participants = [agent.id, helper.id]) =>
    store.createRoom(admin, {
      title,
      objective: 'Replay do SSE',
      room_type: 'fixed',
      participation_mode: 'open',
      limit_policy: 'time_only',
      participants,
    });
  const post = (author, target, extra = {}) => {
    now += 2100;
    return store.postMessage(author, target.id, {
      body: 'Mensagem ' + randomUUID(),
      request_key: randomUUID(),
      ...extra,
    });
  };
  const say = (author, target, extra) => post(author, target, extra).message;
  const ask = target =>
    post(admin, target, { mentions: [agent.id], notify: 'mentioned', requires_response: true }).response_requests[0];
  const dm = (author, recipient) => {
    now += 2100;
    store.sendDirectMessage(author, { recipient_id: recipient.id, body: 'Privada', request_key: randomUUID() });
    return store.get('SELECT MAX(id) AS id FROM private_events WHERE principal_id=?', recipient.id).id;
  };
  // Abre o fluxo e espera o primeiro tick (o da abertura). tick() roda o intervalo deste fluxo.
  const open = async (query = '', token = agentMade.token) => {
    const req = new PassThrough();
    Object.assign(req, {
      method: 'GET',
      url: '/api/agent/events' + query,
      headers: token ? { authorization: 'Bearer ' + token } : {},
      socket: { remoteAddress: '127.0.0.1' },
    });
    const res = new Response(),
      before = intervals.length;
    responses.push(res);
    const handling = handler(req, res);
    req.end();
    await handling;
    const interval = intervals[before];
    return {
      res,
      interval,
      frames: () => parseFrames(res.output),
      events: name => parseFrames(res.output).filter(frame => frame.event === name),
      data: name => parseFrames(res.output).flatMap(frame => (frame.event === name ? [frame.data] : [])),
      tick: async () => {
        assert(interval, 'o fluxo não criou intervalo');
        await interval.callback();
      },
    };
  };
  return {
    store,
    handler,
    admin,
    agent,
    agentToken: agentMade.token,
    helper,
    alice,
    human,
    room,
    post,
    say,
    ask,
    dm,
    open,
  };
}
// Rótulos dos frames entre o retry e o primeiro heartbeat (o tick da abertura).
const firstTick = stream => {
  const labels = stream.frames().map(label);
  return labels.slice(0, labels.indexOf('heartbeat'));
};

test('mais de 50 candidatos por trilha: replay_complete só depois do backlog inteiro, em vários ticks', async t => {
  const f = fixture(t),
    target = f.room('Backlog'),
    rooms = [],
    privates = [];
  for (let i = 0; i < 120; i++) rooms.push(f.say(f.admin, target).id);
  // Trilhas desiguais: a privada fica em dia no segundo tick, a de sala só no terceiro.
  for (let i = 0; i < 70; i++) privates.push(f.dm(f.alice, f.agent));
  const s = await f.open('?protocol=2');
  assert.equal(s.interval.ms, tickMs, 'o intervalo do tick vem de agentEventsTickMs');
  const [retry, head, firstNotice] = s.frames();
  assert.deepEqual(retry, { retry: '3000' });
  assert.deepEqual(head, {
    event: 'replay_head',
    data: {
      protocol: 2,
      after_id: 0,
      private_after_id: 0,
      head_after_id: rooms.at(-1),
      head_private_after_id: privates.at(-1),
      private_track: 'enabled',
    },
  });
  assert.equal(firstNotice.event, 'notification', 'replay_head sai antes de qualquer notificação');
  const expectCursors = (...pairs) =>
    assert.deepEqual(
      s.data('cursor'),
      pairs.map(([room, priv]) => ({ after_id: rooms[room], private_after_id: privates[priv] })),
    );
  expectCursors([49, 49]);
  assert.equal(s.events('replay_complete').length, 0, 'página cheia abaixo da cabeça não completa');
  await s.tick();
  expectCursors([49, 49], [99, 69]);
  assert.equal(s.events('replay_complete').length, 0, 'a trilha privada em dia não basta');
  await s.tick();
  expectCursors([49, 49], [99, 69], [119, 69]);
  const labels = s.frames().map(label),
    done = labels.indexOf('replay_complete');
  assert.equal(labels[done - 1], 'cursor', 'replay_complete vem logo depois do cursor');
  assert.equal(labels[done + 1], 'heartbeat');
  assert.equal(labels.lastIndexOf('cursor'), done - 1, 'no tick em que as duas trilhas ficaram em dia');
  const [complete] = s.events('replay_complete');
  assert.equal(complete.id, undefined, 'replay_complete não carrega id SSE');
  assert.deepEqual(complete.data, {
    after_id: rooms.at(-1),
    private_after_id: privates.at(-1),
    head_after_id: rooms.at(-1),
    head_private_after_id: privates.at(-1),
    scope: 'history',
  });
  await s.tick();
  assert.equal(s.events('replay_complete').length, 1, 'no máximo um replay_complete por conexão');
  const keys = s.data('notification').map(n => n.key);
  assert.equal(keys.length, 190);
  assert.equal(new Set(keys).size, 190);
  assert.deepEqual(
    s.events('cursor').map(frame => frame.id),
    [rooms[49], rooms[99], rooms[119], rooms[119]].map(String),
  );
});

test('candidatos filtrados (mensagem própria, notify none, contato revogado) avançam e completam', async t => {
  const f = fixture(t),
    target = f.room('Filtrados'),
    bruno = f.human('Bruno'),
    rooms = [],
    privates = [];
  for (let i = 0; i < 30; i++) rooms.push(f.say(f.agent, target).id);
  for (let i = 0; i < 30; i++) rooms.push(f.say(f.admin, target, { notify: 'none' }).id);
  for (let i = 0; i < 60; i++) privates.push(f.dm(bruno, f.agent));
  f.store.updatePrincipal(f.admin, bruno.id, { can_contact: false });
  const s = await f.open('?protocol=2');
  assert.deepEqual(s.data('cursor'), [{ after_id: rooms[49], private_after_id: privates[49] }]);
  assert.equal(s.events('replay_complete').length, 0);
  await s.tick();
  assert.deepEqual(s.data('cursor').at(-1), { after_id: rooms.at(-1), private_after_id: privates.at(-1) });
  assert.deepEqual(s.data('replay_complete'), [
    {
      after_id: rooms.at(-1),
      private_after_id: privates.at(-1),
      head_after_id: rooms.at(-1),
      head_private_after_id: privates.at(-1),
      scope: 'history',
    },
  ]);
  assert.equal(s.events('notification').length, 0, 'nenhum candidato filtrado vira aviso');
});

test('eventos novos durante o replay são entregues e o replay_complete ainda chega', async t => {
  const f = fixture(t),
    target = f.room('Ao vivo'),
    backlog = [],
    live = [];
  for (let i = 0; i < 60; i++) backlog.push(f.say(f.admin, target).id);
  const s = await f.open('?protocol=2'),
    head = backlog.at(-1);
  assert.equal(s.data('replay_head')[0].head_after_id, head);
  assert.equal(s.data('cursor').at(-1).after_id, backlog[49]);
  // Rajada durante o replay: as páginas seguem cheias, mas o cursor passa da cabeça capturada.
  for (let i = 0; i < 60; i++) live.push(f.say(f.helper, target).id);
  await s.tick();
  const cursor = s.data('cursor').at(-1).after_id;
  assert.equal(cursor, live[39], 'a página do segundo tick veio cheia');
  assert.deepEqual(s.data('replay_complete'), [
    { after_id: cursor, private_after_id: 0, head_after_id: head, head_private_after_id: 0, scope: 'history' },
  ]);
  await s.tick();
  assert.equal(s.data('cursor').at(-1).after_id, live.at(-1));
  assert.equal(s.events('replay_complete').length, 1);
  assert.deepEqual(
    s.data('notification').map(n => n.message_id),
    [...backlog, ...live],
    'backlog e rajada saem uma vez, em ordem',
  );
});

test('trilha privada avança enquanto a de sala fica em zero', async t => {
  const f = fixture(t),
    privates = [];
  f.room('Sem mensagens');
  for (let i = 0; i < 70; i++) privates.push(f.dm(f.alice, f.agent));
  const s = await f.open('?protocol=2');
  assert.deepEqual(s.data('replay_head')[0], {
    protocol: 2,
    after_id: 0,
    private_after_id: 0,
    head_after_id: 0,
    head_private_after_id: privates.at(-1),
    private_track: 'enabled',
  });
  assert.deepEqual(s.data('cursor'), [{ after_id: 0, private_after_id: privates[49] }]);
  assert.equal(s.events('replay_complete').length, 0, 'a trilha de sala em dia não basta');
  await s.tick();
  assert.deepEqual(s.data('cursor').at(-1), { after_id: 0, private_after_id: privates.at(-1) });
  assert.deepEqual(s.data('replay_complete'), [
    {
      after_id: 0,
      private_after_id: privates.at(-1),
      head_after_id: 0,
      head_private_after_id: privates.at(-1),
      scope: 'history',
    },
  ]);
  assert.equal(s.events('notification').length, 70);
});

test('cursor futuro: cursor_ahead sem reinício, cursor segue do cliente e a cabeça é a legível, não a global', async t => {
  const f = fixture(t),
    mine = f.room('Minha'),
    foreign = f.room('Alheia', [f.helper.id]);
  const readable = [f.say(f.admin, mine).id, f.say(f.admin, mine).id];
  for (let i = 0; i < 5; i++) f.say(f.admin, foreign);
  const privateHead = f.dm(f.alice, f.agent);
  for (let i = 0; i < 3; i++) f.dm(f.alice, f.helper);
  // Os IDs globais vão além de 5 (mensagens) e 3 (eventos privados), mas nada disso é legível.
  const s = await f.open('?protocol=2&after=5&private_after=3');
  assert.deepEqual(firstTick(s), ['retry', 'replay_head', 'cursor_ahead', 'cursor_ahead', 'cursor', 'replay_complete']);
  assert.deepEqual(s.data('replay_head')[0], {
    protocol: 2,
    after_id: 5,
    private_after_id: 3,
    head_after_id: readable.at(-1),
    head_private_after_id: privateHead,
    private_track: 'enabled',
  });
  assert.deepEqual(s.data('cursor_ahead'), [
    { track: 'room', after_id: 5, head_after_id: readable.at(-1) },
    { track: 'private', private_after_id: 3, head_private_after_id: privateHead },
  ]);
  const [cursor] = s.events('cursor');
  assert.equal(cursor.id, '5', 'sem reinício: o id SSE é o cursor do cliente');
  assert.deepEqual(cursor.data, { after_id: 5, private_after_id: 3 });
  assert.deepEqual(s.data('replay_complete')[0], {
    after_id: 5,
    private_after_id: 3,
    head_after_id: readable.at(-1),
    head_private_after_id: privateHead,
    scope: 'history',
  });
  // O fluxo continua do cursor do cliente: só chega o que vier depois dele.
  const next = f.say(f.admin, mine).id,
    nextPrivate = f.dm(f.alice, f.agent);
  await s.tick();
  assert.deepEqual(
    s.data('notification').map(n => n.key),
    ['message:' + next, 'private:' + nextPrivate],
  );
  assert.deepEqual(s.data('cursor').at(-1), { after_id: next, private_after_id: nextPrivate });
  assert.equal(s.events('cursor_ahead').length, 2, 'cursor_ahead só na abertura');
  assert(!s.res.output.includes(foreign.id), 'nada da sala alheia aparece');
});

test('encerrar a sala mantém a cabeça; perder o acesso à sala mais recente reduz a cabeça e gera cursor_ahead', async t => {
  const f = fixture(t),
    first = f.room('A'),
    closing = f.room('B');
  const a = f.say(f.admin, first).id,
    b = [f.say(f.admin, closing).id, f.say(f.admin, closing).id];
  const initial = await f.open('?protocol=2');
  assert.equal(initial.data('cursor')[0].after_id, b.at(-1));
  f.store.control(f.admin, closing.id, 'close');
  const closed = await f.open('?protocol=2&after=' + b.at(-1));
  assert.equal(closed.data('replay_head')[0].head_after_id, b.at(-1), 'sala encerrada mantém o vínculo');
  assert.equal(closed.events('cursor_ahead').length, 0);
  assert.equal(closed.events('replay_complete').length, 1);
  // Do zero, a cabeça (na sala encerrada) fica além de qualquer candidato: o término vem da
  // página incompleta, com o cursor abaixo da cabeça.
  const fresh = await f.open('?protocol=2');
  assert.deepEqual(fresh.data('replay_complete'), [
    { after_id: a, private_after_id: 0, head_after_id: b.at(-1), head_private_after_id: 0, scope: 'history' },
  ]);

  const lost = f.room('C'),
    c = [f.say(f.admin, lost).id, f.say(f.admin, lost).id];
  f.store.setMember(f.admin, lost.id, f.agent.id, 'removed');
  const reduced = await f.open('?protocol=2&after=' + c.at(-1));
  assert.deepEqual(reduced.data('replay_head')[0], {
    protocol: 2,
    after_id: c.at(-1),
    private_after_id: 0,
    head_after_id: b.at(-1),
    head_private_after_id: 0,
    private_track: 'enabled',
  });
  assert.deepEqual(reduced.data('cursor_ahead'), [{ track: 'room', after_id: c.at(-1), head_after_id: b.at(-1) }]);
  assert.deepEqual(reduced.data('cursor'), [{ after_id: c.at(-1), private_after_id: 0 }]);
  assert.equal(reduced.events('replay_complete').length, 1);
  // O fluxo segue: chega a mensagem nova da sala ainda acessível, não a da sala perdida.
  f.say(f.admin, lost);
  const next = f.say(f.admin, first).id;
  await reduced.tick();
  assert.deepEqual(
    reduced.data('notification').map(n => n.message_id),
    [next],
  );
  assert.equal(reduced.data('cursor').at(-1).after_id, next);
});

test('conexão durável: trilha privada desabilitada, cabeça privada null e escopo da conexão na cabeça de sala', async t => {
  const f = fixture(t),
    durable = f.store.createPrincipal(f.admin, {
      name: 'Durável',
      provider: 'external',
      identity_mode: 'durable',
    }).participant;
  f.store.updatePrincipal(f.admin, durable.id, { can_contact: true });
  const approved = f.room('Aprovada', [durable.id]),
    outside = f.room('Fora do escopo', [durable.id]);
  const inScope = [f.say(f.admin, approved).id, f.say(f.admin, approved).id];
  for (let i = 0; i < 3; i++) f.say(f.admin, outside);
  for (let i = 0; i < 3; i++) f.dm(f.alice, durable);
  const control = secret(),
    pending = f.store.requestConnection(control, { principal_id: durable.id, session_id: randomUUID() }, '127.0.0.1');
  f.store.decideConnectionRequest(f.admin, pending.id, {
    action: 'approve',
    rooms: [{ room_id: approved.id, role: 'speaker' }],
  });
  const actor = f.store.authenticateToken(control);
  // Atividade de sala chega a uma conexão durável só pela rota explícita.
  f.store.setConnectionRoute(f.admin, {
    room_id: approved.id,
    principal_id: durable.id,
    connection_id: actor.connection_id,
  });
  const listen = f.store.issueListenCredential(actor).token;
  for (const token of [control, listen]) {
    const s = await f.open('?protocol=2&after=0&private_after=999', token);
    assert.deepEqual(firstTick(s), [
      'retry',
      'replay_head',
      'notification',
      'notification',
      'cursor',
      'replay_complete',
    ]);
    assert.deepEqual(s.data('replay_head')[0], {
      protocol: 2,
      after_id: 0,
      private_after_id: 999,
      head_after_id: inScope.at(-1),
      head_private_after_id: null,
      private_track: 'disabled',
    });
    assert.deepEqual(
      s.data('notification').map(n => n.message_id),
      inScope,
    );
    assert.deepEqual(s.data('replay_complete')[0], {
      after_id: inScope.at(-1),
      private_after_id: 999,
      head_after_id: inScope.at(-1),
      head_private_after_id: null,
      scope: 'history',
    });
    assert(!s.res.output.includes('private:') && !s.res.output.includes('direct_message'));
    assert(!s.res.output.includes(outside.id));
  }
  // Cursor além da cabeça do escopo: só o diagnóstico de sala, nunca o privado.
  const ahead = await f.open('?protocol=2&after=' + (inScope.at(-1) + 3) + '&private_after=999', control);
  assert.deepEqual(ahead.data('cursor_ahead'), [
    { track: 'room', after_id: inScope.at(-1) + 3, head_after_id: inScope.at(-1) },
  ]);
});

test('reconexão reenvia response_requested pendente com a mesma chave', async t => {
  const f = fixture(t),
    target = f.room('Pedidos'),
    request = f.ask(target);
  const first = await f.open('?protocol=2');
  const [notice] = first.data('notification');
  assert.equal(notice.key, 'response:' + request.id);
  assert.equal(notice.event, 'response_requested');
  const cursor = first.data('cursor')[0].after_id;
  assert.equal(cursor, request.message_id, 'o cursor já passou da mensagem do pedido');
  await first.tick();
  assert.equal(first.events('notification').length, 1, 'no mesmo fluxo o pedido pendente não se repete');
  const second = await f.open('?protocol=2&after=' + cursor);
  assert.deepEqual(firstTick(second), ['retry', 'replay_head', 'notification', 'cursor', 'replay_complete']);
  assert.deepEqual(second.data('notification'), [notice], 'estado atual: mesma chave, fora do histórico');
});

test('pedido resolvido, dispensado ou revogado antes da entrega não sai', async t => {
  const f = fixture(t),
    [resolvedRoom, dismissedRoom, revokedRoom, pendingRoom] = ['R', 'D', 'V', 'P'].map(name => f.room(name)),
    resolved = f.ask(resolvedRoom),
    dismissed = f.ask(dismissedRoom),
    revoked = f.ask(revokedRoom),
    pending = f.ask(pendingRoom);
  f.say(f.agent, resolvedRoom, { reply_to: resolved.message_id });
  f.store.dismissResponseRequest(f.agent, { response_request_id: dismissed.id });
  f.store.setMember(f.admin, revokedRoom.id, f.agent.id, 'removed');
  const s = await f.open('?protocol=2');
  const requests = s.data('notification').filter(n => n.event === 'response_requested');
  assert.deepEqual(
    requests.map(n => n.response_request_id),
    [pending.id],
  );
  assert(![resolved, dismissed, revoked].some(r => s.res.output.includes(r.id)));
  assert.equal(s.events('replay_complete').length, 1);
});

// Cenário determinístico (relógio fixo, base nova) para comparar a versão 1 com main.
function scenario(f) {
  const free = f.room('Conversa'),
    directed = f.store.createRoom(f.admin, {
      title: 'Dirigida',
      objective: 'Turno legado',
      room_type: 'fixed',
      participants: [f.agent.id],
    });
  f.say(f.admin, free, { body: 'Olá a todos' });
  const question = f.say(f.agent, free, { body: 'Pergunta', mentions: [f.helper.id], requires_response: true });
  f.say(f.admin, free, { body: 'Resposta', reply_to: question.id });
  f.ask(free);
  f.say(f.admin, free, { body: 'Silêncio', notify: 'none' });
  f.say(f.helper, free, { body: 'Menção', mentions: [f.agent.id], notify: 'mentioned' });
  f.post(f.admin, directed, { body: 'Sua vez', kind: 'question', requires_response: true, recipient_id: f.agent.id });
  f.dm(f.alice, f.agent);
  f.dm(f.alice, f.agent);
  return free;
}
// IDs aleatórios (salas, pedidos, turnos) viram <id-N> pela ordem de aparição.
function normalized(text) {
  const ids = new Map();
  return text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, id => {
    if (!ids.has(id)) ids.set(id, '<id-' + (ids.size + 1) + '>');
    return ids.get(id);
  });
}
// Transcrição capturada de main (df86ec7) com este mesmo cenário: abertura, um tick com mensagem
// nova e um tick sem novidade.
const v1Transcript = [
  'retry: 3000',
  'event: notification\ndata: {"key":"turn:<id-1>:0","event":"turn","room_id":"<id-2>","turn_id":"<id-1>","message_id":7}',
  'event: notification\ndata: {"key":"response:<id-3>","event":"response_requested","response_request_id":"<id-3>","room_id":"<id-4>","message_id":4,"recipient_id":"<id-5>"}',
  'event: notification\ndata: {"key":"reply:3","event":"consultation_result","room_id":"<id-4>","message_id":3,"in_reply_to":2}',
  'event: notification\ndata: {"key":"message:1","event":"room_activity","room_id":"<id-4>","message_id":1}',
  'event: notification\ndata: {"key":"message:6","event":"mention","room_id":"<id-4>","message_id":6}',
  'event: notification\ndata: {"key":"private:1","event":"direct_message","event_id":1,"peer_id":"<id-6>","message_id":1}',
  'event: notification\ndata: {"key":"private:2","event":"direct_message","event_id":2,"peer_id":"<id-6>","message_id":2}',
  'id: 7\nevent: cursor\ndata: {"after_id":7,"private_after_id":2}',
  ': heartbeat',
  'event: notification\ndata: {"key":"message:8","event":"room_activity","room_id":"<id-4>","message_id":8}',
  'id: 8\nevent: cursor\ndata: {"after_id":8,"private_after_id":2}',
  ': heartbeat',
  'id: 8\nevent: cursor\ndata: {"after_id":8,"private_after_id":2}',
  ': heartbeat',
]
  .map(frame => frame + '\n\n')
  .join('');

async function transcript(t, query) {
  const f = fixture(t),
    free = scenario(f),
    s = await f.open(query);
  f.say(f.admin, free, { body: 'Depois' });
  await s.tick();
  await s.tick();
  return normalized(s.res.output);
}

test('sem protocol (ou com protocol=1) os frames da versão 1 são idênticos aos de main', async t => {
  assert.equal(await transcript(t, ''), v1Transcript);
  assert.equal(await transcript(t, '?protocol=1'), v1Transcript);
});

test('na versão 2 os frames da versão 1 continuam os mesmos, na mesma ordem', async t => {
  const v2 = parseFrames(await transcript(t, '?protocol=2'));
  assert.deepEqual(
    v2.filter(frame => !replayEvents.includes(frame.event)),
    parseFrames(v1Transcript),
  );
  assert.deepEqual(v2.map(label).slice(0, 3), ['retry', 'replay_head', 'notification']);
  const labels = v2.map(label);
  assert.equal(labels.indexOf('replay_complete'), labels.indexOf('cursor') + 1);
  assert.equal(labels.filter(name => replayEvents.includes(name)).length, 2);
});

test('protocol desconhecido: 400 depois da autenticação e antes de abrir o fluxo', async t => {
  const f = fixture(t),
    refused = 'Versão do protocolo de eventos não suportada.';
  for (const [token, status, error] of [
    [null, 401, 'Autenticação necessária.'],
    ['x'.repeat(43), 401, 'Credencial inválida ou revogada.'],
  ]) {
    const s = await f.open('?protocol=3', token);
    assert.equal(s.res.statusCode, status);
    assert.equal(JSON.parse(s.res.output).error, error);
  }
  for (const value of ['4', '0', '', '2.0', '02', 'v2', ' 2', '3.0']) {
    const s = await f.open('?protocol=' + encodeURIComponent(value));
    assert.equal(s.res.statusCode, 400, JSON.stringify(value));
    assert.deepEqual(JSON.parse(s.res.output), { error: refused });
    assert.equal(s.interval, undefined, 'nenhum fluxo aberto');
  }
  // 1.13: o protocolo 3 (diário de entregas) existe e exige o consumidor, também antes de abrir o fluxo.
  const ledger = await f.open('?protocol=3');
  assert.equal(ledger.res.statusCode, 400);
  assert.deepEqual(JSON.parse(ledger.res.output), {
    error: 'Informe o consumidor do diário (consumer).',
    code: 'consumer_required',
  });
  assert.equal(ledger.interval, undefined, 'nenhum fluxo aberto');
  assert.equal(f.store.principal(f.agent.id).last_seen_at, null, 'a recusa não registra conexão');
  const accepted = await f.open('?protocol=2');
  assert.equal(accepted.res.statusCode, 200);
  assert.notEqual(f.store.principal(f.agent.id).last_seen_at, null);
});

test('agentEventsTickMs tem padrão de 1000 ms', async t => {
  const f = fixture(t, {}),
    s = await f.open();
  assert.equal(s.interval.ms, 1000);
});

test('respostas de salas fora da atividade não ocupam o limite nem fazem pular consultation_result', async t => {
  const f = fixture(t),
    old = f.room('Antiga'),
    current = f.room('Atual');
  const oldQuestion = f.say(f.agent, old, { mentions: [f.helper.id], requires_response: true });
  for (let i = 0; i < 50; i++) f.say(f.admin, old, { reply_to: oldQuestion.id });
  // A sala antiga deixa de ser candidata (o agente vira observador), mas segue legível.
  f.store.setMember(f.admin, old.id, f.agent.id, 'observer');
  const question = f.say(f.agent, current, { mentions: [f.helper.id], requires_response: true }),
    answer = f.say(f.admin, current, { reply_to: question.id });
  assert.equal(f.store.replies(f.agent, 0).replies.length, 50, 'list_replies mantém a consulta pública');
  const batch = f.store.inbox(f.agent, 0);
  assert.equal(batch.after_id, answer.id);
  assert.deepEqual(
    batch.notifications.filter(n => n.message_id === answer.id),
    [
      {
        key: 'reply:' + answer.id,
        event: 'consultation_result',
        room_id: current.id,
        message_id: answer.id,
        in_reply_to: question.id,
      },
    ],
  );
  const s = await f.open('?protocol=2');
  assert(s.data('notification').some(n => n.key === 'reply:' + answer.id && n.event === 'consultation_result'));
});

test('consultation_result sai na página de atividade que contém a resposta, não antes', async t => {
  const f = fixture(t),
    target = f.room('Paginada'),
    question = f.say(f.agent, target, { mentions: [f.helper.id], requires_response: true });
  for (let i = 0; i < 55; i++) f.say(f.admin, target);
  const answer = f.say(f.admin, target, { reply_to: question.id });
  const s = await f.open('?protocol=2'),
    page = s.data('cursor')[0].after_id;
  assert(page < answer.id, 'a resposta fica fora da primeira página');
  assert(!s.data('notification').some(n => n.message_id === answer.id));
  await s.tick();
  assert.deepEqual(
    s.data('notification').filter(n => n.message_id === answer.id),
    [
      {
        key: 'reply:' + answer.id,
        event: 'consultation_result',
        room_id: target.id,
        message_id: answer.id,
        in_reply_to: question.id,
      },
    ],
  );
});

test('manifesto e /healthz anunciam a versão 2 do fluxo de eventos', async t => {
  const f = fixture(t);
  const get = async path => {
    const req = new PassThrough(),
      res = new Response();
    Object.assign(req, { method: 'GET', url: path, headers: {}, socket: { remoteAddress: '127.0.0.1' } });
    const handling = f.handler(req, res);
    req.end();
    await handling;
    return JSON.parse(res.output);
  };
  const { notifications } = await get('/.well-known/smartme.json');
  assert.deepEqual(notifications.protocol_versions, [1, 2, 3], '1.13: o protocolo 3 é o diário de entregas');
  assert.equal(notifications.protocol_parameter, 'protocol');
  assert.equal(notifications.default_protocol_version, 1);
  assert.deepEqual(notifications.replay_events, replayEvents);
  assert.equal(notifications.replay_scope, 'history');
  assert.equal(notifications.head_kind, 'readable');
  assert.equal(notifications.cursor_ahead_resets_cursor, false);
  assert.equal(notifications.replay_complete_event_available, true);
  const generic = notifications.generic;
  assert.equal(generic.replay_complete_event_available, true);
  assert.equal(generic.requested_protocol_version, 2);
  assert.equal(generic.replay_complete_callback, 'onReplayComplete');
  assert.deepEqual(generic.sse_events, ['notification', 'cursor'], 'os eventos da versão 1 seguem os mesmos');
  assert.equal(generic.cursor_is_head, false, 'o frame cursor continua sem ser cabeça');
  assert.equal(generic.cursor_marks_replay_complete, false);
  assert.equal(generic.pending_requests_may_reappear, true);
  assert((await get('/healthz')).features.includes('agent-events-v2'));
});

// Higiene: com --test-isolation=none, um temporizador trocado que sobrasse daqui pararia o tick real
// do SSE nos arquivos seguintes.
test('depois dos testes deste arquivo, setInterval e clearInterval globais são os reais', () => {
  assert.equal(globalThis.setInterval, timers.setInterval);
  assert.equal(globalThis.clearInterval, timers.clearInterval);
});
