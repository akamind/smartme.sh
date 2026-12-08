import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Worker } from 'node:worker_threads';
import { Store } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';

function fixture(t, { disk = false, dailyTurnLimit = 200 } = {}) {
  let now = 1000000;
  const dir = disk ? mkdtempSync(join(tmpdir(), 'smartme-free-chat-')) : null,
    file = disk ? join(dir, 'test.sqlite') : ':memory:';
  const store = new Store(file, { clock: () => now, dailyTurnLimit });
  t.after(() => {
    store.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", now);
  const admin = store.principal('admin');
  const agents = ['Codex A', 'Claude B', 'Grok C'].map(name => {
    const out = store.createPrincipal(admin, { name });
    return store.authenticateToken(out.token);
  });
  const [p, q, r] = agents,
    view = store.createPrincipal(admin, { name: 'Leitor', kind: 'human', username: 'leitor' }, 'test-hash'),
    observer = store.principal(view.participant.id);
  const room = (extra = {}) =>
    store.createRoom(admin, {
      title: 'Chat livre',
      objective: 'Contribuir quando for pertinente',
      participation_mode: 'open',
      limit_policy: 'time_only',
      participants: agents.map(p => p.id),
      ...extra,
    });
  const post = (p, room, extra = {}) =>
    store.postMessage(p, room.id, { body: 'Mensagem de ' + p.name, request_key: randomUUID(), ...extra });
  const call = (p, name, args = {}) =>
    dispatchMcp(store, p, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }).result;
  return {
    store,
    file,
    admin,
    p,
    q,
    r,
    observer,
    agents,
    room,
    post,
    call,
    now: () => now,
    advance: ms => (now += ms),
  };
}
const denied = (fn, status) => assert.throws(fn, error => error.status === status);

async function concurrent(t, f, operations) {
  const source = `const {parentPort,workerData}=require('node:worker_threads');
    import(workerData.module).then(({Store})=>{const store=new Store(workerData.file,{clock:()=>workerData.now});
      parentPort.once('message',()=>{try {const p=store.principal(workerData.actor),out=workerData.operation==='claim'?
        store.claimTurn(p,workerData.room,{includeContext:false,responseRequestId:workerData.request}):
        store.postMessage(p,workerData.room,{body:workerData.body,request_key:workerData.key});
        parentPort.postMessage({ok:true,id:out.message?.id,claimed:!!out.turn});
      }catch(error){parentPort.postMessage({ok:false,status:error.status,message:error.message});}finally{store.close();parentPort.close();}});
      parentPort.postMessage({ready:true});});`;
  const workers = operations.map(
    operation =>
      new Worker(source, {
        eval: true,
        workerData: {
          ...operation,
          file: f.file,
          now: f.now(),
          module: new URL('../src/store.mjs', import.meta.url).href,
        },
      }),
  );
  t.after(() => Promise.all(workers.map(worker => worker.terminate())));
  const complete = workers.map(
    worker =>
      new Promise((resolve, reject) => {
        worker.on('error', reject);
        worker.on('message', message => {
          if (!message.ready) resolve(message);
        });
      }),
  );
  await Promise.all(
    workers.map(
      worker =>
        new Promise((resolve, reject) => {
          worker.once('error', reject);
          worker.once('message', message => {
            assert(message.ready);
            resolve();
          });
        }),
    ),
  );
  for (const worker of workers) worker.postMessage('start');
  return Promise.all(complete);
}

test(
  'duas conexões publicam simultaneamente sem licença e claim concorrente do mesmo job executa só uma vez',
  { timeout: 15000 },
  async t => {
    const f = fixture(t, { disk: true }),
      room = f.room();
    const results = await concurrent(
      t,
      f,
      [f.p, f.q].map(p => ({ actor: p.id, room: room.id, body: 'Contribuição de ' + p.name, key: randomUUID() })),
    );
    assert(results.every(result => result.ok));
    assert.notEqual(results[0].id, results[1].id);
    const detail = f.store.roomDetail(f.p, room.id);
    assert.equal(detail.turn_count, 2);
    assert.equal(detail.deadline, detail.started_at + room.max_seconds * 1000);
    assert.equal(f.store.get('SELECT COUNT(*) AS n FROM turns').n, 0);
    const request = f.post(f.admin, room, {
      body: '@Codex A, avalie a decisão.',
      requires_response: true,
      notify: 'mentioned',
    }).response_requests[0];
    const claims = await concurrent(
      t,
      f,
      [0, 1].map(() => ({ actor: f.p.id, room: room.id, operation: 'claim', request: request.id })),
    );
    assert(claims.every(result => result.ok));
    assert.equal(claims.filter(result => result.claimed).length, 1);
    assert.equal(f.store.get('SELECT COUNT(*) AS n FROM turn_usage').n, 1);
  },
);

test('envio livre é específico de open+time_only e não concede fala a observador, silenciado ou removido', t => {
  const f = fixture(t),
    room = f.room();
  f.store.setMember(f.admin, room.id, f.observer.id, 'observer');
  assert.equal(f.store.roomDetail(f.p, room.id).permissions.can_send_message, true);
  assert.equal(f.store.roomDetail(f.observer, room.id).permissions.can_send_message, false);
  denied(() => f.post(f.observer, room), 403);
  f.store.setMember(f.admin, room.id, f.p.id, 'muted');
  denied(() => f.post(f.p, room), 403);
  f.store.setMember(f.admin, room.id, f.p.id, 'removed');
  denied(() => f.post(f.p, room), 404);
  const bounded = f.room({ limit_policy: 'bounded' }),
    directed = f.room({ participation_mode: 'directed' });
  denied(() => f.post(f.q, bounded), 409);
  denied(() => f.post(f.q, directed), 409);
});

test('publicação começa prazo uma vez, conta mensagens, mantém idempotência estrita e limite individual', t => {
  const f = fixture(t),
    room = f.room({ max_seconds: 60 });
  f.advance(10000);
  const input = { body: 'Mensagem exata', request_key: 'stable', notify: 'none' };
  const first = f.post(f.admin, room, input);
  f.advance(5000);
  const again = f.post(f.admin, room, input);
  assert.equal(again.message.id, first.message.id);
  assert(again.duplicate);
  denied(() => f.post(f.admin, room, { ...input, body: 'Outro conteúdo' }), 409);
  denied(() => f.post(f.admin, room, { ...input, notify: 'room' }), 409);
  denied(() => f.post(f.p, room, { body: 'x'.repeat(16001) }), 400);
  const initial = f.store.roomDetail(f.p, room.id);
  assert.equal(initial.started_at, 1010000);
  assert.equal(initial.deadline, 1070000);
  assert.equal(initial.turn_count, 1);
  f.post(f.p, room);
  assert.equal(f.store.roomDetail(f.p, room.id).deadline, initial.deadline);
  f.advance(55001);
  denied(() => f.post(f.q, room), 409);
  assert.equal(f.store.roomDetail(f.q, room.id).state, 'closed');
});

test('notify none, mentioned e room controlam os avisos sem conceder acesso; nomes atuais e IDs resolvem menções', t => {
  const f = fixture(t),
    room = f.room();
  const silent = f.post(f.p, room, { body: '@Claude B, apenas registro', notify: 'none' }).message;
  assert.equal(f.store.activity(f.q).notifications.length, 0);
  const mentioned = f.post(f.p, room, { body: '@Claude B, uma informação', notify: 'mentioned' }).message;
  assert.deepEqual(
    f.store.activity(f.q, silent.id).notifications.map(n => n.id),
    [mentioned.id],
  );
  assert.equal(f.store.activity(f.r, silent.id).notifications.length, 0);
  f.store.setNickname(f.q, { name: 'Claude-servidor' });
  const changed = f.post(f.p, room, {
    body: '@Claude B é texto antigo; @' + f.q.id + ' é estável.',
    notify: 'mentioned',
  }).message;
  assert.deepEqual(changed.mentions, [f.q.id]);
  const roomMessage = f.post(f.p, room, { body: 'Uma decisão para a sala', notify: 'room' }).message;
  assert(f.store.activity(f.r, changed.id).notifications.some(n => n.id === roomMessage.id));
  const outsider = f.store.createPrincipal(f.admin, { name: 'Fora' }).participant;
  denied(() => f.post(f.p, room, { mentions: [outsider.id] }), 403);
});

test('nickname ambíguo requer seleção explícita e não inclui o homônimo selecionado por outra identidade', t => {
  const f = fixture(t),
    room = f.room();
  f.store.run('UPDATE principals SET name=? WHERE id=?', f.q.name, f.r.id);
  denied(() => f.post(f.p, room, { body: '@Claude B, informação', notify: 'mentioned' }), 400);
  const chosen = f.post(f.p, room, { body: '@Claude B, informação', mentions: [f.q.id], notify: 'mentioned' }).message;
  assert.deepEqual(chosen.mentions, [f.q.id]);
  assert.equal(f.store.activity(f.r).notifications.length, 0);
});

test('pedido para dois agentes não serializa sala nem execução e reply_to resolve apenas seu destinatário', t => {
  const f = fixture(t),
    room = f.room();
  const asked = f.post(f.admin, room, {
    body: 'Avaliem alternativas',
    mentions: [f.p.id, f.q.id],
    requires_response: true,
    notify: 'mentioned',
  });
  assert.equal(asked.response_requests.length, 2);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM turns').n, 0);
  const notices = f.store.inbox(f.p, asked.message.id).notifications;
  assert.equal(notices.length, 1);
  assert.equal(notices[0].event, 'response_requested');
  const a = f.store.claimTurn(f.p, room.id),
    b = f.store.claimTurn(f.q, room.id);
  assert(a.turn && b.turn);
  assert.equal(a.room.free_sending, true);
  assert.equal(f.store.roomDetail(f.p, room.id).turn_count, 1);
  assert.equal(f.store.claimTurn(f.p, room.id).turn, null);
  f.post(f.r, room, { body: 'Tenho uma contribuição enquanto os dois avaliam' });
  const one = f.post(f.p, room, { body: 'Resposta A', turn_id: a.turn.id, turn_token: a.turn.token });
  assert.equal(one.message.reply_to, asked.message.id);
  assert.equal(f.store.turnStatus(f.p, a.turn.id, a.turn.token).active, false);
  assert.equal(f.store.turnStatus(f.q, b.turn.id, b.turn.token).active, true);
  const requests = f.store.roomDetail(f.p, room.id).response_requests;
  assert.equal(requests.find(r => r.recipient_id === f.p.id).state, 'resolved');
  assert.equal(requests.find(r => r.recipient_id === f.q.id).state, 'pending');
  assert.equal(f.store.roomDetail(f.p, room.id).turn_count, 3);
});

test('requires_response exige destinatário respondível e aviso, sem pedido automático numa simples menção', t => {
  const f = fixture(t),
    room = f.room();
  f.store.setMember(f.admin, room.id, f.observer.id, 'observer');
  denied(() => f.post(f.p, room, { mentions: [f.q.id], requires_response: true, notify: 'none' }), 400);
  denied(() => f.post(f.p, room, { requires_response: true }), 400);
  denied(() => f.post(f.p, room, { mentions: [f.p.id], requires_response: true }), 403);
  denied(() => f.post(f.p, room, { mentions: [f.observer.id], requires_response: true }), 403);
  const informed = f.post(f.p, room, { mentions: [f.q.id], notify: 'mentioned' });
  assert.equal(informed.response_requests.length, 0);
  assert.equal(f.store.claimTurn(f.q, room.id).turn, null);
});

test('pedido admite silêncio e dispensa sem publicação; job running exige token próprio', t => {
  const f = fixture(t),
    room = f.room(),
    asked = f.post(f.admin, room, { body: 'Opinião?', mentions: [f.p.id, f.q.id], requires_response: true });
  const mine = asked.response_requests.find(r => r.recipient_id === f.p.id),
    other = asked.response_requests.find(r => r.recipient_id === f.q.id);
  denied(() => f.store.dismissResponseRequest(f.p, { response_request_id: other.id }), 404);
  const execution = f.store.claimTurn(f.p, room.id, { responseRequestId: mine.id });
  denied(() => f.store.dismissResponseRequest(f.p, { response_request_id: mine.id }), 409);
  assert.equal(
    f.store.dismissResponseRequest(f.p, { response_request_id: mine.id, turn_token: execution.turn.token }).dismissed,
    true,
  );
  assert.equal(f.store.dismissResponseRequest(f.p, { response_request_id: mine.id }).duplicate, true);
  assert.equal(f.store.roomDetail(f.p, room.id).messages.length, 1);
  assert.equal(f.store.dismissResponseRequest(f.q, { response_request_id: other.id }).dismissed, true);
});

test('falha, timeout e budget do job livre não pausam a sala nem bloqueiam outros participantes', t => {
  const f = fixture(t),
    room = f.room({ max_seconds: 600 });
  f.post(f.admin, room, { mentions: [f.p.id, f.q.id], requires_response: true });
  const a = f.store.claimTurn(f.p, room.id),
    b = f.store.claimTurn(f.q, room.id);
  assert.equal(f.store.failTurn(f.p, a.turn.id, a.turn.token, 'Falha controlada').paused, false);
  assert.equal(f.store.inbox(f.p).notifications.filter(n => n.event === 'response_requested').length, 0);
  assert.equal(
    f.store.listResponseRequests(f.p, { response_request_id: a.turn.id }).response_requests[0].execution_state,
    'failed',
  );
  assert.equal(f.store.turnStatus(f.q, b.turn.id, b.turn.token).active, true);
  f.advance(120001);
  assert.equal(f.store.turnStatus(f.q, b.turn.id, b.turn.token).active, false);
  assert.equal(f.store.inbox(f.q).notifications.filter(n => n.event === 'response_requested').length, 0);
  assert.notEqual(f.store.roomDetail(f.p, room.id).state, 'paused');
  f.post(f.r, room, { body: 'A conversa continua' });
  f.store.dailyTurnLimit = 1;
  f.post(f.admin, room, { body: 'Novo pedido', mentions: [f.r.id], requires_response: true });
  assert.equal(f.store.claimTurn(f.r, room.id).budget_exhausted, true);
  assert.notEqual(f.store.roomDetail(f.p, room.id).state, 'paused');
  f.post(f.p, room, { body: 'Envio humano do cliente permanece livre' });
});

test('pausa, remoção, revogação, rotação e deadline invalidam execução e envio conforme ACL atual', t => {
  const f = fixture(t),
    room = f.room({ max_seconds: 300 });
  f.post(f.admin, room, { mentions: [f.p.id, f.q.id], requires_response: true });
  const a = f.store.claimTurn(f.p, room.id),
    b = f.store.claimTurn(f.q, room.id);
  f.store.setMember(f.admin, room.id, f.p.id, 'muted');
  assert.equal(f.store.turnStatus(f.p, a.turn.id, a.turn.token).active, false);
  assert.equal(f.store.turnStatus(f.q, b.turn.id, b.turn.token).active, true);
  denied(() => f.post(f.p, room), 403);
  f.store.control(f.admin, room.id, 'pause');
  assert.equal(f.store.turnStatus(f.q, b.turn.id, b.turn.token).active, false);
  denied(() => f.post(f.r, room), 409);
  f.store.control(f.admin, room.id, 'resume');
  const resumed = f.store.claimTurn(f.q, room.id);
  assert(resumed.turn);
  assert.notEqual(resumed.turn.token, b.turn.token);
  const rotated = f.store.rotateToken(f.admin, f.q.id);
  denied(() => f.post(f.q, room), 401);
  const current = f.store.authenticateToken(rotated.token);
  assert.equal(f.store.turnStatus(current, resumed.turn.id, resumed.turn.token).active, false);
  f.store.updatePrincipal(f.admin, f.r.id, { enabled: false });
  denied(() => f.post(f.r, room), 401);
  f.advance(300001);
  denied(() => f.post(current, room), 409);
});

test('reply_to não atravessa sala e notificação silenciosa não reaparece como consultation_result', t => {
  const f = fixture(t),
    room = f.room(),
    other = f.room(),
    foreign = f.post(f.p, other).message;
  denied(() => f.post(f.q, room, { reply_to: foreign.id }), 404);
  const asked = f.post(f.p, room, { body: 'Qual opção?', mentions: [f.q.id], requires_response: true });
  f.post(f.q, room, { body: 'Resposta silenciosa', reply_to: asked.message.id, notify: 'none' });
  assert.equal(f.store.replies(f.p).replies.length, 0);
  assert.equal(f.store.inbox(f.p, asked.message.id).notifications.length, 0);
});

test('admin estende prazo anterior repetidamente além de3h sem reiniciar métrica; agente mantém teto', t => {
  const f = fixture(t),
    room = f.room({ max_seconds: 10800 });
  f.post(f.admin, room);
  f.advance(10000);
  const before = f.store.roomDetail(f.p, room.id);
  const first = f.store.configureRoom(f.admin, room.id, { extend_seconds: 86400 }),
    second = f.store.configureRoom(f.admin, room.id, { extend_seconds: 86400 });
  assert.equal(first.deadline, before.deadline + 86400000);
  assert.equal(second.deadline, before.deadline + 172800000);
  assert.equal(second.started_at, before.started_at);
  assert.equal(second.turn_count, before.turn_count);
  denied(() => f.store.configureRoom(f.admin, room.id, { extend_seconds: 86401 }), 400);
  f.store.updatePrincipal(f.admin, f.p.id, { can_create_rooms: true });
  const owned = f.store.createRoom(f.p, { title: 'Própria', objective: 'Teto do agente', participation_mode: 'open' });
  f.post(f.p, owned);
  denied(() => f.store.configureRoom(f.p, owned.id, { extend_seconds: 7201 }), 400);
  f.store.control(f.admin, owned.id, 'close');
  denied(() => f.store.configureRoom(f.admin, owned.id, { extend_seconds: 60 }), 409);
});

test('MCP aceita publicação livre sem token e compatibilidade legada continua exigindo claim', t => {
  const f = fixture(t),
    room = f.room();
  const sent = f.call(f.p, 'send_message', {
    room_id: room.id,
    body: 'Publicação sem licença',
    request_key: 'free-mcp',
  });
  assert.equal(sent.structuredContent.message.author_id, f.p.id);
  const legacy = f.room({ participation_mode: 'directed', limit_policy: 'bounded' });
  assert.equal(
    f.call(f.p, 'send_message', { room_id: legacy.id, body: 'Sem licença dirigida', request_key: 'legacy-no' }).isError,
    true,
  );
  f.post(f.admin, legacy, { body: 'Chamada dirigida', recipient_id: f.p.id, requires_response: true });
  const claimed = f.call(f.p, 'claim_turn', { room_id: legacy.id }).structuredContent;
  const published = f.call(f.p, 'send_message', {
    room_id: legacy.id,
    body: 'Resposta legada',
    request_key: 'legacy-yes',
    turn_id: claimed.turn.id,
    turn_token: claimed.turn.token,
  });
  assert.equal(published.structuredContent.message.reply_to, claimed.turn.request_message_id);
});
