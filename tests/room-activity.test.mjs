import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';

function fixture(t) {
  let now = 1000000;
  const store = new Store(':memory:', { clock: () => now });
  t.after(() => store.close());
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Chefe','human','admin',?)", now);
  const admin = store.principal('admin');
  const agents = ['Codex atividade', 'Claude atividade', 'Grok fora'].map(name => {
    const created = store.createPrincipal(admin, { name });
    return store.authenticateToken(created.token);
  });
  const [p, q, outsider] = agents,
    created = store.createPrincipal(
      admin,
      { name: 'Leitor', kind: 'human', username: 'leitor' },
      'not-a-real-password',
    ),
    observer = store.principal(created.participant.id);
  const room = (extra = {}) =>
    store.createRoom(admin, {
      title: 'Atividade',
      objective: 'Observar sinais sem alterar o chat',
      room_type: 'fixed',
      participation_mode: 'open',
      limit_policy: 'time_only',
      participants: [p.id, q.id],
      ...extra,
    });
  const post = (who, r, extra = {}) =>
    store.postMessage(who, r.id, {
      body: 'Mensagem ' + randomUUID(),
      request_key: randomUUID(),
      notify: 'none',
      ...extra,
    });
  const activity = (who, r, extra = {}) =>
    store.activitySignals.update(who, {
      room_id: r.id,
      generation: store.activitySignals.generation,
      activity_id: randomUUID(),
      seq: 1,
      action: 'start',
      phase: who.kind === 'human' ? 'typing' : 'working',
      ...extra,
    });
  const call = (who, name, args = {}) =>
    dispatchMcp(store, who, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }).result;
  return {
    store,
    admin,
    p,
    q,
    outsider,
    observer,
    room,
    post,
    activity,
    call,
    now: () => now,
    advance: ms => (now += ms),
  };
}
const denied = (fn, status, code) =>
  assert.throws(fn, error => error.status === status && (!code || error.code === code));

test('TTL do humano remove digitação; agente vira stale e execução observada pode renovar sem começar outra', t => {
  const f = fixture(t),
    room = f.room(),
    humanId = randomUUID(),
    agentId = randomUUID();
  f.activity(f.admin, room, { activity_id: humanId });
  f.activity(f.p, room, { activity_id: agentId });
  const initial = f.store.activitySignals.snapshot(f.q, room.id);
  assert.equal(initial.activities.length, 2);
  assert.equal(initial.activities.find(a => a.kind === 'human').expires_at, f.now() + 5000);
  assert.equal(initial.activities.find(a => a.kind === 'agent').expires_at, f.now() + 30000);
  f.advance(5000);
  assert.deepEqual(
    f.store.activitySignals.snapshot(f.q, room.id).activities.map(a => a.activity_id),
    [agentId],
  );
  denied(() => f.activity(f.admin, room, { activity_id: humanId, seq: 2, action: 'renew' }), 404, 'activity_not_found');
  f.advance(25000);
  let current = f.store.activitySignals.snapshot(f.q, room.id).activities[0];
  assert.equal(current.state, 'stale');
  const started = current.started_at;
  f.advance(10000);
  f.activity(f.p, room, { activity_id: agentId, seq: 2, action: 'renew' });
  current = f.store.activitySignals.snapshot(f.q, room.id).activities[0];
  assert.equal(current.state, 'active');
  assert.equal(current.started_at, started);
  assert.equal(current.expires_at, f.now() + 30000);
  f.advance(90000);
  assert.equal(f.store.activitySignals.snapshot(f.q, room.id).activities.length, 0);
  denied(() => f.activity(f.p, room, { activity_id: agentId, seq: 3, action: 'renew' }), 404, 'activity_not_found');
});

test('snapshot_seq ordena fotos da mesma sala no mesmo milissegundo sem gravar eventos ou banco', t => {
  const f = fixture(t),
    room = f.room(),
    other = f.room(),
    id = randomUUID();
  const before = f.store.get('SELECT COUNT(*) AS n FROM events').n,
    dbBefore = f.store.get('SELECT * FROM rooms WHERE id=?', room.id);
  const first = f.activity(f.p, room, { activity_id: id }),
    ended = f.activity(f.p, room, { activity_id: id, seq: 2, action: 'end' }),
    read = f.store.activitySignals.snapshot(f.q, room.id);
  assert.equal(first.server_now, ended.server_now);
  assert.equal(read.server_now, first.server_now);
  assert(first.snapshot_seq < ended.snapshot_seq);
  assert(ended.snapshot_seq < read.snapshot_seq);
  assert.equal(first.activities.length, 1);
  assert.equal(ended.activities.length, 0);
  assert.equal(f.store.activitySignals.snapshot(f.p, other.id).snapshot_seq, 1, 'contador é independente por sala');
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM events').n, before);
  assert.deepEqual(f.store.get('SELECT * FROM rooms WHERE id=?', room.id), dbBefore);
});

test('foto vazia interna usa contador canônico e regrant não colide com limpeza no mesmo clock', t => {
  const f = fixture(t),
    room = f.room();
  f.activity(f.q, room);
  const real = f.store.activitySignals.snapshot(f.p, room.id);
  f.store.setMember(f.admin, room.id, f.p.id, 'removed');
  const before = f.store.get('SELECT COUNT(*) AS n FROM events').n;
  const empty = f.store.activitySignals.emptySnapshot(room.id);
  assert.equal(empty.server_now, real.server_now);
  assert(real.snapshot_seq < empty.snapshot_seq);
  assert.deepEqual(empty.activities, []);
  assert.deepEqual(empty.capabilities, []);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM events').n, before);
  denied(() => f.store.activitySignals.snapshot(f.p, room.id), 404);
  f.store.setMember(f.admin, room.id, f.p.id, 'speaker');
  const granted = f.store.activitySignals.snapshot(f.p, room.id);
  assert.equal(granted.server_now, empty.server_now);
  assert(empty.snapshot_seq < granted.snapshot_seq);
  assert.equal(granted.activities.length, 1);
  denied(() => f.store.activitySignals.emptySnapshot(randomUUID()), 404);
});

test('retry não prorroga TTL, sequência antiga diverge e end recebido antes de renew é terminal', t => {
  const f = fixture(t),
    room = f.room(),
    id = randomUUID(),
    input = { activity_id: id };
  const first = f.activity(f.p, room, input).activities[0];
  f.advance(5000);
  const retry = f.activity(f.p, room, input).activities[0];
  assert.deepEqual(retry, first);
  denied(() => f.activity(f.p, room, { ...input, phase: 'preparing' }), 409, 'activity_sequence_conflict');
  f.activity(f.p, room, { ...input, seq: 3, action: 'renew', phase: 'preparing' });
  denied(() => f.activity(f.p, room, { ...input, seq: 2, action: 'renew' }), 409, 'activity_sequence_conflict');
  const ended = f.activity(f.p, room, { ...input, seq: 5, action: 'end', outcome: 'silent' });
  assert.equal(ended.activities.length, 0);
  assert.equal(f.activity(f.p, room, { ...input, seq: 5, action: 'end', outcome: 'silent' }).activities.length, 0);
  denied(() => f.activity(f.p, room, { ...input, seq: 4, action: 'renew' }), 409, 'activity_ended');
  denied(() => f.activity(f.p, room, { ...input, seq: 6, action: 'renew' }), 409, 'activity_ended');
  denied(() => f.activity(f.p, room, input), 409, 'activity_ended');
  f.advance(600000);
  denied(() => f.activity(f.p, room, { ...input, seq: 7, action: 'renew' }), 404, 'activity_not_found');
  assert.equal(f.activity(f.p, room, { activity_id: randomUUID() }).activities.length, 1);
});

test('atividades paralelas de abas/execuções são independentes e identidade não altera sinal alheio', t => {
  const f = fixture(t),
    room = f.room(),
    a = randomUUID(),
    b = randomUUID(),
    c = randomUUID();
  f.activity(f.p, room, { activity_id: a });
  f.activity(f.p, room, { activity_id: b });
  f.activity(f.q, room, { activity_id: c });
  denied(() => f.activity(f.q, room, { activity_id: a, seq: 2, action: 'end' }), 409, 'activity_sequence_conflict');
  f.activity(f.p, room, { activity_id: a, seq: 2, action: 'end' });
  assert.deepEqual(
    new Set(f.store.activitySignals.snapshot(f.admin, room.id).activities.map(a => a.activity_id)),
    new Set([b, c]),
  );
  for (let i = 0; i < 7; i++) f.activity(f.p, room);
  denied(() => f.activity(f.p, room), 429);
  const active = f.store.activitySignals.snapshot(f.q, room.id).activities.find(a => a.participant_id === f.p.id);
  f.activity(f.p, room, { activity_id: active.activity_id, seq: 2, action: 'end' });
  f.activity(f.p, room);
  assert.equal(f.store.activitySignals.snapshot(f.q, room.id).activities.length, 9);
});

test('limite de retenção recusa novos IDs sem expulsar terminal e coleta após dez minutos', { timeout: 30000 }, t => {
  const f = fixture(t),
    room = f.room(),
    first = randomUUID();
  for (let i = 0; i < 4000; i++) {
    const id = i === 0 ? first : randomUUID();
    f.activity(f.p, room, { activity_id: id });
    f.activity(f.p, room, { activity_id: id, seq: 2, action: 'end' });
  }
  denied(() => f.activity(f.p, room), 429);
  denied(() => f.activity(f.p, room, { activity_id: first, seq: 3, action: 'renew' }), 409, 'activity_ended');
  assert.equal(f.activity(f.p, room, { activity_id: first, seq: 2, action: 'end' }).activities.length, 0);
  f.advance(600000);
  f.activity(f.p, room);
  assert.equal(f.store.activitySignals.snapshot(f.q, room.id).activities.length, 1);
});

test('snapshot e escrita revalidam ACL atual, nome e papel sem confiar no principal autenticado antigo', t => {
  const f = fixture(t),
    room = f.room();
  f.store.setMember(f.admin, room.id, f.observer.id, 'observer');
  assert(f.store.activitySignals.rooms(f.observer).includes(room.id));
  assert.equal(f.store.activitySignals.snapshot(f.observer, room.id).activities.length, 0);
  denied(() => f.store.activitySignals.snapshot(f.outsider, room.id), 404);
  denied(() => f.activity(f.outsider, room), 404);
  denied(() => f.activity(f.observer, room), 403);
  f.activity(f.p, room);
  f.store.setNickname(f.p, { name: 'Codex nome atual' });
  assert.equal(f.store.activitySignals.snapshot(f.observer, room.id).activities[0].name, 'Codex nome atual');
  f.store.setMember(f.admin, room.id, f.p.id, 'muted');
  assert.equal(f.store.activitySignals.snapshot(f.q, room.id).activities.length, 0);
  denied(() => f.activity(f.p, room), 403);
  f.store.setMember(f.admin, room.id, f.p.id, 'speaker');
  f.activity(f.p, room);
  f.store.setMember(f.admin, room.id, f.p.id, 'removed');
  assert.equal(f.store.activitySignals.snapshot(f.q, room.id).activities.length, 0);
  assert(!f.store.activitySignals.rooms(f.p).includes(room.id));
  denied(() => f.store.activitySignals.snapshot(f.p, room.id), 404);
});

test('rotação/revogação limpam atividade e capacidade sem reativar credencial', t => {
  const f = fixture(t),
    room = f.room();
  f.activity(f.p, room);
  f.store.activitySignals.reportCapability(f.p, { support: 'adapter' });
  assert.equal(f.store.activitySignals.capability(f.p).support, 'adapter');
  const rotated = f.store.rotateToken(f.admin, f.p.id),
    current = f.store.authenticateToken(rotated.token);
  assert.equal(f.store.activitySignals.snapshot(f.q, room.id).activities.length, 0);
  assert.equal(f.store.activitySignals.capability(current).support, 'unknown');
  denied(() => f.activity(f.p, room), 401);
  f.activity(current, room);
  f.store.activitySignals.reportCapability(current, { support: 'hooks' });
  f.store.updatePrincipal(f.admin, current.id, { enabled: false });
  assert.equal(f.store.activitySignals.snapshot(f.q, room.id).activities.length, 0);
  assert(!f.store.activitySignals.snapshot(f.q, room.id).capabilities.some(c => c.participant_id === current.id));
  denied(() => f.store.activitySignals.reportCapability(current, { support: 'none' }), 401);
});

test('pausa, encerramento e deadline limpam sinais; salas fixas não expiram e reinício troca generation', t => {
  const f = fixture(t),
    room = f.room(),
    temporary = f.room({ room_type: 'temporary', max_seconds: 30 });
  f.activity(f.p, room);
  f.store.control(f.admin, room.id, 'pause');
  assert.equal(f.store.activitySignals.snapshot(f.q, room.id).activities.length, 0);
  denied(() => f.activity(f.p, room), 403);
  f.store.control(f.admin, room.id, 'resume');
  f.activity(f.p, room);
  f.store.control(f.admin, room.id, 'close');
  assert.equal(f.store.activitySignals.snapshot(f.q, room.id).activities.length, 0);
  f.post(f.admin, temporary);
  f.activity(f.p, temporary);
  f.advance(30000);
  assert.equal(f.store.activitySignals.snapshot(f.q, temporary.id).activities.length, 0);
  const fixed = f.room(),
    generation = f.store.activitySignals.generation;
  f.advance(86400000);
  f.activity(f.p, fixed);
  assert.equal(f.store.activitySignals.snapshot(f.q, fixed.id).activities.length, 1);
  const restarted = new Store(':memory:');
  t.after(() => restarted.close());
  assert.notEqual(restarted.activitySignals.generation, generation);
  denied(
    () => f.activity(f.p, fixed, { generation: restarted.activitySignals.generation }),
    409,
    'activity_generation_outdated',
  );
});

test('referências só aceitam mensagens da sala e pedidos próprios; publicação intermediária não termina atividade', t => {
  const f = fixture(t),
    room = f.room(),
    other = f.room(),
    foreign = f.post(f.admin, other).message;
  const asked = f.post(f.admin, room, { mentions: [f.p.id, f.q.id], requires_response: true, notify: 'mentioned' }),
    mine = asked.response_requests.find(r => r.recipient_id === f.p.id),
    theirs = asked.response_requests.find(r => r.recipient_id === f.q.id);
  denied(() => f.activity(f.p, room, { trigger_message_ids: [foreign.id] }), 403);
  denied(() => f.activity(f.p, room, { response_request_ids: [theirs.id] }), 403);
  denied(() => f.activity(f.p, other, { response_request_ids: [mine.id] }), 403);
  const before = f.store.get('SELECT COUNT(*) AS n FROM events').n,
    roomBefore = f.store.get('SELECT * FROM rooms WHERE id=?', room.id),
    requestBefore = f.store.get('SELECT * FROM response_requests WHERE id=?', mine.id);
  const id = randomUUID();
  f.activity(f.p, room, { activity_id: id, trigger_message_ids: [asked.message.id], response_request_ids: [mine.id] });
  f.advance(10000);
  f.activity(f.p, room, { activity_id: id, seq: 2, action: 'renew' });
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM events').n, before);
  assert.deepEqual(f.store.get('SELECT * FROM rooms WHERE id=?', room.id), roomBefore);
  assert.deepEqual(f.store.get('SELECT * FROM response_requests WHERE id=?', mine.id), requestBefore);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM turns').n, 0);
  f.post(f.p, room, { reply_to: asked.message.id });
  assert.equal(f.store.get('SELECT state FROM response_requests WHERE id=?', mine.id).state, 'resolved');
  assert.equal(f.store.activitySignals.snapshot(f.q, room.id).activities.length, 1);
  f.advance(10000);
  f.activity(f.p, room, { activity_id: id, seq: 3, action: 'renew' });
  assert.equal(f.store.activitySignals.snapshot(f.q, room.id).activities.length, 1);
  const afterReply = f.activity(f.p, room, { response_request_ids: [mine.id] });
  assert.equal(afterReply.activities.length, 2);
  f.activity(f.p, room, { activity_id: id, seq: 4, action: 'end', outcome: 'published' });
  assert.equal(f.store.activitySignals.snapshot(f.q, room.id).activities.length, 1);
});

test('capacidade é declaração própria, restrita aos membros e sem inferir atividade', t => {
  const f = fixture(t),
    room = f.room();
  let snapshot = f.store.activitySignals.snapshot(f.p, room.id);
  assert(snapshot.capabilities.every(c => c.support === 'unknown' && c.reported_at === null));
  f.store.activitySignals.reportCapability(f.q, { support: 'none' });
  f.store.activitySignals.reportCapability(f.outsider, { support: 'hooks' });
  snapshot = f.store.activitySignals.snapshot(f.p, room.id);
  assert.equal(snapshot.activities.length, 0);
  assert.equal(snapshot.capabilities.find(c => c.participant_id === f.q.id).support, 'none');
  assert(!snapshot.capabilities.some(c => c.participant_id === f.outsider.id));
  denied(() => f.store.activitySignals.reportCapability(f.admin, { support: 'adapter' }), 403);
  denied(() => f.store.activitySignals.reportCapability(f.p, { support: 'unknown' }), 400);
  denied(() => f.store.activitySignals.reportCapability(f.p, { support: 'adapter', participant_id: f.q.id }), 400);
});

test('MCP publica schema e erros seguros; não aceita corpo/identidade e não expõe credenciais', t => {
  const f = fixture(t),
    room = f.room(),
    listed = dispatchMcp(f.store, f.p, { jsonrpc: '2.0', id: 1, method: 'tools/list' }).result.tools;
  for (const name of ['list_room_activity', 'set_room_activity', 'report_activity_capability'])
    assert(listed.some(tool => tool.name === name));
  const snapshot = f.call(f.p, 'list_room_activity', { room_id: room.id }).structuredContent;
  const args = {
    room_id: room.id,
    generation: snapshot.generation,
    activity_id: randomUUID(),
    seq: 1,
    action: 'start',
    phase: 'working',
  };
  assert.equal(f.call(f.p, 'set_room_activity', args).structuredContent.activities[0].participant_id, f.p.id);
  assert.equal(f.call(f.p, 'report_activity_capability', { support: 'adapter' }).structuredContent.support, 'adapter');
  assert.deepEqual(f.call(f.p, 'set_room_activity', { ...args, generation: randomUUID() }).structuredContent.error, {
    code: 'activity_generation_outdated',
  });
  assert.deepEqual(
    f.call(f.p, 'set_room_activity', { ...args, activity_id: randomUUID(), action: 'renew', seq: 2 }).structuredContent
      .error,
    { code: 'activity_not_found' },
  );
  assert.equal(f.call(f.p, 'set_room_activity', { ...args, body: 'segredo que não deve aparecer' }).isError, true);
  assert.equal(
    f.call(f.p, 'set_room_activity', { ...args, seq: '2' }).structuredContent.error.expected_type,
    'integer',
  );
  const ended = f.call(f.p, 'set_room_activity', { ...args, seq: 2, action: 'end' });
  assert.equal(ended.structuredContent.activities.length, 0);
  assert.deepEqual(f.call(f.p, 'set_room_activity', { ...args, seq: 3, action: 'renew' }).structuredContent.error, {
    code: 'activity_ended',
  });
  const output = JSON.stringify(snapshot);
  assert(!output.includes(f.p.token_hash));
  assert(!output.includes('lease_hash'));
  assert(!output.includes('body'));
});

test('whoami expõe somente suporte próprio atual e recusa identidade revogada ou rotacionada', t => {
  const f = fixture(t);
  let me = f.call(f.p, 'whoami').structuredContent;
  assert.deepEqual(me.activity, { participant_id: f.p.id, support: 'unknown', reported_at: null });
  f.call(f.q, 'report_activity_capability', { support: 'hooks' });
  f.call(f.p, 'report_activity_capability', { support: 'none' });
  me = f.call(f.p, 'whoami').structuredContent;
  assert.deepEqual(me.activity, { participant_id: f.p.id, support: 'none', reported_at: f.now() });
  assert(!JSON.stringify(me.activity).includes(f.q.id));
  const rotated = f.store.rotateToken(f.admin, f.p.id);
  assert.equal(f.call(f.p, 'whoami').isError, true);
  const current = f.store.authenticateToken(rotated.token);
  assert.equal(f.call(current, 'whoami').structuredContent.activity.support, 'unknown');
  f.store.updatePrincipal(f.admin, current.id, { enabled: false });
  assert.equal(f.call(current, 'whoami').isError, true);
});

test('remover membro desabilitado preserva outras salas, mensagens e revogação; não permite conceder papel', t => {
  const f = fixture(t),
    room = f.room(),
    other = f.room();
  f.post(f.p, room);
  f.post(f.p, other);
  const messages = f.store.all('SELECT id,body,author_id FROM messages ORDER BY id');
  f.store.updatePrincipal(f.admin, f.p.id, { enabled: false });
  const disabled = f.store.principal(f.p.id);
  denied(() => f.store.setMember(f.admin, room.id, f.p.id, 'speaker'), 400);
  f.store.setMember(f.admin, room.id, f.p.id, 'removed');
  assert(!f.store.get('SELECT 1 FROM members WHERE room_id=? AND principal_id=?', room.id, f.p.id));
  assert(f.store.get('SELECT 1 FROM members WHERE room_id=? AND principal_id=?', other.id, f.p.id));
  assert.deepEqual(f.store.all('SELECT id,body,author_id FROM messages ORDER BY id'), messages);
  assert.equal(f.store.principal(f.p.id).enabled, 0);
  assert.equal(f.store.principal(f.p.id).token_hash, disabled.token_hash);
  denied(() => f.store.setMember(f.q, other.id, f.p.id, 'removed'), 403);
  denied(() => f.activity(f.p, other), 401);
});
