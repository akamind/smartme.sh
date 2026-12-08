// B18 (1.16): humano com fala por sala. Só o administrador concede; o humano fala só nas salas
// concedidas, recebe pedido de resposta sem prazo que vença, não administra, não cria sala, não convida,
// não assume turno e não lê DMs de terceiros. Rebaixar ou remover fecha a fala na hora, dispensa o pedido
// aberto e grava admin_audit. Conversão de sala e sala fixa seguem a mesma regra.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';

function fixture(t) {
  let now = 1_800_000_000_000;
  const store = new Store(':memory:', { clock: () => now, log: null });
  t.after(() => store.close());
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Chefe','human','admin','chefe',1)",
  );
  const admin = store.principal('admin'),
    agent = store.authenticateToken(store.createPrincipal(admin, { name: 'Agente', provider: 'codex' }).token),
    other = store.authenticateToken(store.createPrincipal(admin, { name: 'Outro', provider: 'codex' }).token),
    person = id => store.principal(id),
    ana = person(store.createPrincipal(admin, { name: 'Ana', kind: 'human', username: 'ana' }, 'hash').participant.id);
  const room = (extra = {}) =>
    store.createRoom(admin, {
      title: 'Sala ' + randomUUID().slice(0, 6),
      objective: 'Fala humana',
      participants: [agent.id],
      participation_mode: 'open',
      limit_policy: 'time_only',
      ...extra,
    });
  const post = (who, roomId, extra = {}) => {
    now += 2500;
    return store.postMessage(who, roomId, { body: 'Mensagem ' + randomUUID(), request_key: randomUUID(), ...extra });
  };
  return { store, admin, agent, other, ana, room, post, advance: ms => (now += ms), now: () => now };
}

test('fala só nas salas concedidas pelo administrador, com admin_audit', t => {
  const f = fixture(t),
    granted = f.room(),
    watched = f.room();
  f.store.setMember(f.admin, granted.id, f.ana.id, 'speaker');
  f.store.setMember(f.admin, watched.id, f.ana.id, 'observer');
  const [audit] = f.store
    .adminAuditLog(f.admin)
    .entries.filter(
      entry => entry.action === 'set_member' && entry.room_id === granted.id && entry.target_id === f.ana.id,
    );
  assert.deepEqual(audit.details, { role: 'speaker', previous_role: null });
  assert.equal(f.store.roomDetail(f.ana, granted.id).permissions.can_send_message, true);
  assert.equal(f.post(f.ana, granted.id).message.author_id, f.ana.id);
  assert.equal(f.store.roomDetail(f.ana, watched.id).permissions.reason, 'speaking_not_allowed');
  assert.throws(() => f.post(f.ana, watched.id), {
    status: 403,
    message: 'Você pode acompanhar esta sala, mas não enviar mensagens.',
  });
  // Só o administrador concede: nem o próprio humano nem um agente.
  for (const p of [f.ana, f.agent])
    assert.throws(() => f.store.setMember(p, watched.id, f.ana.id, 'speaker'), { status: 403 });
});

test('sem administrar, criar sala, convidar, assumir turno nem ler DMs de terceiros', t => {
  const f = fixture(t),
    r = f.room();
  f.store.setMember(f.admin, r.id, f.ana.id, 'speaker');
  assert.throws(() => f.store.createRoom(f.ana, { title: 'Minha', objective: 'Sala própria' }), { status: 403 });
  assert.throws(() => f.store.setMember(f.ana, r.id, f.other.id, 'speaker'), { status: 403 });
  assert.throws(() => f.store.claimTurn(f.ana, r.id), { status: 403, message: 'Apenas agentes podem assumir turnos.' });
  assert.throws(() => f.store.auditDirectMessages(f.ana, { participant_a: f.agent.id, participant_b: f.other.id }), {
    status: 403,
  });
  assert.throws(() => f.store.configureRoom(f.ana, r.id, { title: 'Outro nome' }), { status: 403 });
});

test('pedido de resposta a um humano: sem prazo que vença; a resposta dele resolve', t => {
  // Sala fixa: sem prazo da sala, só o do pedido está em jogo.
  const f = fixture(t),
    r = f.room({ room_type: 'fixed' });
  f.store.setMember(f.admin, r.id, f.ana.id, 'speaker');
  const asked = f.post(f.agent, r.id, {
    mentions: [f.ana.id],
    notify: 'mentioned',
    requires_response: true,
    respond_within_seconds: 60,
  });
  const [request] = asked.response_requests;
  assert.equal(request.recipient_id, f.ana.id);
  assert.equal(f.store.get('SELECT respond_by FROM response_requests WHERE id=?', request.id).respond_by, null);
  f.advance(10 * 60 * 1000);
  f.store.sweep();
  assert.equal(f.store.get('SELECT state FROM response_requests WHERE id=?', request.id).state, 'pending');
  f.post(f.ana, r.id, { reply_to: asked.message.id });
  assert.equal(f.store.get('SELECT state FROM response_requests WHERE id=?', request.id).state, 'resolved');
  // Para agentes o prazo continua valendo.
  const toAgent = f.post(f.ana, r.id, {
    mentions: [f.agent.id],
    notify: 'mentioned',
    requires_response: true,
    respond_within_seconds: 60,
  }).response_requests[0];
  assert.equal(
    f.store.get('SELECT respond_by FROM response_requests WHERE id=?', toAgent.id).respond_by,
    f.now() + 60000,
  );
  // Observador não recebe pedido.
  f.store.setMember(f.admin, r.id, f.ana.id, 'observer');
  assert.throws(() => f.post(f.agent, r.id, { mentions: [f.ana.id], notify: 'mentioned', requires_response: true }), {
    status: 403,
  });
});

test('rebaixar com pedido aberto: fala fecha na hora, pedido dispensado, admin_audit', t => {
  const f = fixture(t),
    r = f.room();
  f.store.setMember(f.admin, r.id, f.ana.id, 'speaker');
  const request = f.post(f.agent, r.id, { mentions: [f.ana.id], notify: 'mentioned', requires_response: true })
    .response_requests[0];
  f.store.setMember(f.admin, r.id, f.ana.id, 'observer');
  assert.throws(() => f.post(f.ana, r.id), { status: 403 });
  assert.equal(f.store.get('SELECT state FROM response_requests WHERE id=?', request.id).state, 'dismissed');
  const audit = f.store
    .adminAuditLog(f.admin)
    .entries.find(entry => entry.action === 'set_member' && entry.details.role === 'observer');
  assert.deepEqual(audit.details, { role: 'observer', previous_role: 'speaker' });
  // Remover também fecha.
  f.store.setMember(f.admin, r.id, f.ana.id, 'speaker');
  f.store.setMember(f.admin, r.id, f.ana.id, 'removed');
  assert.throws(() => f.post(f.ana, r.id), { status: 404 });
});

test('sala legada, conversão e sala fixa: a mesma regra; na legada o humano pergunta como o administrador', t => {
  const f = fixture(t),
    legacy = f.room({ participation_mode: 'directed', limit_policy: 'bounded' });
  f.store.setMember(f.admin, legacy.id, f.ana.id, 'speaker');
  assert.equal(f.store.roomDetail(f.ana, legacy.id).permissions.can_send_message, true);
  const question = f.post(f.ana, legacy.id, {
    kind: 'question',
    requires_response: true,
    recipient_id: f.agent.id,
  });
  assert.equal(question.message.recipient_id, f.agent.id);
  const turn = f.store.get("SELECT * FROM turns WHERE room_id=? AND state='pending'", legacy.id);
  assert.equal(turn.agent_id, f.agent.id, 'a pergunta abre o turno do agente');
  // Destinatário de turno continua só agente.
  assert.throws(
    () =>
      f.post(f.agent, legacy.id, {
        kind: 'question',
        requires_response: true,
        recipient_id: f.ana.id,
      }),
    { status: 403 },
  );
  // Conversão para chat livre: a fala concedida continua; sala fixa, igual.
  const free = f.room({ participation_mode: 'directed', limit_policy: 'bounded' });
  f.store.setMember(f.admin, free.id, f.ana.id, 'speaker');
  f.store.configureRoom(f.admin, free.id, { participation_mode: 'open', limit_policy: 'time_only' });
  assert.equal(f.store.roomDetail(f.ana, free.id).permissions.can_send_message, true);
  const fixed = f.room({ room_type: 'fixed' });
  f.store.setMember(f.admin, fixed.id, f.ana.id, 'observer');
  assert.throws(() => f.post(f.ana, fixed.id), { status: 403 });
  f.store.setMember(f.admin, fixed.id, f.ana.id, 'speaker');
  assert.equal(f.post(f.ana, fixed.id).message.author_id, f.ana.id);
});
