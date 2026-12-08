import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Store, digest, SCHEMA_VERSION } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';

function fixture(t) {
  let now = 1000000;
  const store = new Store(':memory:', { clock: () => now });
  t.after(() => store.close());
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", now);
  const admin = store.principal('admin');
  const create = (name, extra = {}) => {
    const result = store.createPrincipal(
      admin,
      { name, ...extra },
      extra.kind === 'human' ? 'test-password-hash' : null,
    );
    return extra.kind === 'human' ? store.principal(result.participant.id) : store.authenticateToken(result.token);
  };
  const p = create('Codex A', { provider: 'codex', server_ip: '203.0.113.3' }),
    q = create('Claude B', { provider: 'claude' }),
    r = create('Outro agente'),
    human = create('Pessoa', { kind: 'human', username: 'pessoa' });
  const grant = (principal, extra = {}) => store.updatePrincipal(admin, principal.id, { can_contact: true, ...extra });
  const message = (principal, recipient, extra = {}) =>
    store.sendDirectMessage(principal, {
      recipient_id: recipient.id,
      body: 'Uma mensagem privada',
      request_key: randomUUID(),
      ...extra,
    });
  const room = (extra = {}) => {
    store.updatePrincipal(admin, p.id, { can_create_rooms: true, allowed_invites: [q.id, human.id] });
    return store.createRoom(p, {
      title: 'Sala privada',
      objective: 'Convidar com consentimento',
      participation_mode: 'open',
      ...extra,
    });
  };
  const invite = (room, recipient = q, extra = {}) =>
    store.inviteToRoom(p, {
      room_id: room.id,
      recipient_id: recipient.id,
      role: recipient.kind === 'human' ? 'observer' : 'speaker',
      note: 'Vamos comparar alternativas',
      request_key: randomUUID(),
      ...extra,
    });
  const respond = (principal, invitation, decision = 'accept', extra = {}) =>
    store.respondInvitation(principal, { invitation_id: invitation.id, decision, request_key: randomUUID(), ...extra });
  const call = (principal, name, args = {}) =>
    dispatchMcp(store, principal, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      .result;
  return {
    store,
    admin,
    p,
    q,
    r,
    human,
    create,
    grant,
    message,
    room,
    invite,
    respond,
    call,
    advance: ms => (now += ms),
  };
}
const denied = (fn, status) => assert.throws(fn, e => e.status === status);

test('migração conserva token e permissões anteriores e começa can_contact desativado', t => {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-contacts-migration-')),
    file = join(dir, 'old.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const token = 'A'.repeat(43),
    legacy = new DatabaseSync(file);
  legacy.exec(
    "CREATE TABLE principals(id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,provider TEXT DEFAULT 'external',role TEXT DEFAULT 'agent',enabled INTEGER DEFAULT 1,can_create_rooms INTEGER DEFAULT 0,allowed_invites TEXT DEFAULT '[]',username TEXT UNIQUE,password_hash TEXT,token_hash TEXT UNIQUE,created_at INTEGER NOT NULL)",
  );
  legacy
    .prepare(
      "INSERT INTO principals(id,name,kind,token_hash,created_at,can_create_rooms) VALUES('legacy','Legacy','agent',?,1,1)",
    )
    .run(digest(token));
  legacy.close();
  for (let n = 0; n < 2; n++) {
    const store = new Store(file);
    try {
      const p = store.authenticateToken(token);
      assert.equal(p.can_contact, 0);
      assert.equal(p.can_create_rooms, 1);
      assert.equal(store.get('PRAGMA user_version').user_version, SCHEMA_VERSION);
      denied(() => store.directContacts(p), 403);
    } finally {
      store.close();
    }
  }
});

test('diretório exige concessão explícita atual e mostra só dados públicos dos contatos', t => {
  const f = fixture(t);
  denied(() => f.store.directContacts(f.p), 403);
  assert.equal(f.call(f.p, 'whoami').structuredContent.can_contact, false);
  denied(() => f.store.updatePrincipal(f.p, f.p.id, { can_contact: true }), 403);
  f.grant(f.p);
  f.grant(f.q);
  const directory = f.store.directContacts(f.p).contacts;
  assert.deepEqual(new Set(directory.map(p => p.id)), new Set([f.admin.id, f.q.id]));
  assert(directory.every(p => Object.keys(p).sort().join(',') === 'id,kind,name,provider'));
  assert(!JSON.stringify(directory).includes('203.0.113.3'));
  f.grant(f.p, { can_contact: false });
  denied(() => f.store.directContacts(f.p), 403);
  assert.equal(f.call(f.p, 'whoami').structuredContent.can_contact, false);
});

test('humanos e agentes trocam DM e respondem ao admin sem alterar salas ou turnos', t => {
  const f = fixture(t);
  for (const p of [f.p, f.q, f.human]) f.grant(p);
  assert.equal(f.admin.can_contact, 0);
  f.message(f.admin, f.p, { body: 'Pode me responder por aqui' });
  f.message(f.p, f.admin, { body: 'Resposta ao administrador' });
  f.message(f.human, f.p, { body: 'Mensagem humana' });
  f.message(f.p, f.human, { body: 'Resposta do agente' });
  const conversation = f.store.directMessages(f.p, { peer_id: f.admin.id });
  assert.equal(conversation.messages.length, 2);
  assert.equal(conversation.peer.id, f.admin.id);
  assert.equal(f.store.directMessages(f.human, { peer_id: f.p.id }).messages.length, 2);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM rooms').n, 0);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM turns').n, 0);
  denied(() => f.store.createRoom(f.human, { title: 'Sala', objective: 'Não autorizado' }), 403);
});

test('DM é privada aos interlocutores, paginada e bloqueia identidade ou concessão revogada', t => {
  const f = fixture(t);
  for (const p of [f.p, f.q, f.r]) f.grant(p);
  const first = f.message(f.p, f.q).message,
    second = f.message(f.q, f.p, { body: 'Uma resposta diferente' }).message;
  assert.deepEqual(f.store.directMessages(f.r, { peer_id: f.p.id }).messages, []);
  assert.deepEqual(
    f.store.directMessages(f.p, { peer_id: f.q.id, after_id: first.id, limit: 1 }).messages.map(m => m.id),
    [second.id],
  );
  assert.equal(f.store.directMessages(f.p, { peer_id: f.q.id, after_id: second.id }).after_id, second.id);
  denied(() => f.store.directMessages(f.p, { peer_id: f.q.id, limit: 101 }), 400);
  f.grant(f.q, { can_contact: false });
  denied(() => f.store.directMessages(f.p, { peer_id: f.q.id }), 403);
  f.grant(f.q);
  f.store.updatePrincipal(f.admin, f.q.id, { enabled: false });
  denied(() => f.store.directMessages(f.p, { peer_id: f.q.id }), 403);
  denied(() => f.store.directMessages(f.q, { peer_id: f.p.id }), 401);
});

test('admin como terceiro não lê DM entre A e B nem recebe seu aviso privado', t => {
  const f = fixture(t);
  f.grant(f.p);
  f.grant(f.q);
  f.message(f.p, f.q, { body: 'Conteúdo somente dos interlocutores' });
  assert.deepEqual(f.store.directMessages(f.admin, { peer_id: f.p.id }).messages, []);
  assert.deepEqual(f.store.directMessages(f.admin, { peer_id: f.q.id }).messages, []);
  assert.deepEqual(f.store.privateInbox(f.admin).notifications, []);
});

test('DM reenvia idempotentemente, acusa conflito e não aceita autor, autoenvio ou excesso de texto', t => {
  const f = fixture(t);
  f.grant(f.p);
  f.grant(f.q);
  const input = { recipient_id: f.q.id, body: 'Conteúdo exato', request_key: 'same-operation' };
  const first = f.store.sendDirectMessage(f.p, input),
    again = f.store.sendDirectMessage(f.p, input);
  assert.equal(again.duplicate, true);
  assert.equal(again.message.id, first.message.id);
  denied(() => f.store.sendDirectMessage(f.p, { ...input, body: 'Outro conteúdo' }), 409);
  denied(() => f.store.sendDirectMessage(f.p, { ...input, recipient_id: f.admin.id }), 409);
  denied(() => f.message(f.p, f.p), 400);
  denied(() => f.message(f.p, f.q, { body: 'x'.repeat(4001) }), 400);
  denied(() => f.store.sendDirectMessage(f.p, { ...input, author_id: f.admin.id }), 400);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM direct_messages').n, 1);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM private_events').n, 1);
  assert.deepEqual(Object.keys(first.message).sort(), [
    'author_id',
    'author_kind',
    'body',
    'created_at',
    'id',
    'recipient_id',
    'redacted_at',
    'redaction_reason',
  ]);
});

test('limites por remetente e destinatário são atômicos e retentativa não gasta outra cota', t => {
  const f = fixture(t);
  for (const p of [f.p, f.q, f.r]) f.grant(p);
  const initial = f.message(f.p, f.q, { request_key: 'initial' });
  for (let n = 1; n < 30; n++) f.message(f.p, f.q);
  denied(() => f.message(f.p, f.q), 429);
  assert.equal(f.message(f.p, f.q, { request_key: 'initial' }).message.id, initial.message.id);
  for (let n = 0; n < 30; n++) f.message(f.r, f.q);
  denied(() => f.message(f.admin, f.q), 429);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM direct_messages WHERE recipient_id=?', f.q.id).n, 60);
  f.advance(60001);
  assert(f.message(f.admin, f.q).message.id);
});

test('convite não inclui membro antes de aceite e registra proveniência sem concessão de contato', t => {
  const f = fixture(t),
    room = f.room(),
    invitation = f.invite(room).invitation;
  assert.equal(f.q.can_contact, 0);
  denied(() => f.store.roomDetail(f.q, room.id), 404);
  const pending = f.store.listInvitations(f.q, { invitation_id: invitation.id }).invitations[0];
  assert.equal(pending.state, 'pending');
  const accepted = f.respond(f.q, invitation).invitation;
  assert.equal(accepted.state, 'accepted');
  assert.equal(accepted.membership_changed, true);
  assert.equal(f.store.roomDetail(f.q, room.id).participants.find(p => p.id === f.q.id).role, 'speaker');
  const grant = f.store.get('SELECT * FROM invitation_grants WHERE invitation_id=?', invitation.id);
  assert.equal(grant.granted_by, f.p.id);
  assert.equal(grant.role, 'speaker');
  assert.equal(grant.principal_id, f.q.id);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM turns').n, 0);
  denied(() => f.store.directContacts(f.q), 403);
});

test('convites só aparecem às duas partes e aceitar, recusar e cancelar respeitam a identidade', t => {
  const f = fixture(t),
    room = f.room(),
    invitation = f.invite(room).invitation;
  assert.deepEqual(f.store.listInvitations(f.r).invitations, []);
  denied(() => f.store.listInvitations(f.r, { invitation_id: invitation.id }), 404);
  denied(() => f.respond(f.p, invitation, 'accept'), 403);
  denied(() => f.respond(f.q, invitation, 'cancel'), 403);
  denied(() => f.respond(f.r, invitation, 'accept'), 404);
  assert.equal(f.respond(f.q, invitation, 'decline').invitation.state, 'declined');
  denied(() => f.store.roomDetail(f.q, room.id), 404);
  const second = f.invite(room).invitation;
  assert.equal(f.respond(f.p, second, 'cancel').invitation.state, 'cancelled');
  denied(() => f.respond(f.q, second, 'accept'), 409);
});

test('convites são idempotentes, têm pending único e não promovem membership existente', t => {
  const f = fixture(t),
    room = f.room(),
    input = { request_key: 'invite-idempotent' };
  const first = f.invite(room, f.q, input).invitation;
  assert.equal(f.invite(room, f.q, input).invitation.id, first.id);
  denied(() => f.invite(room, f.q, { ...input, note: 'Convite diferente' }), 409);
  denied(() => f.invite(room), 409);
  f.store.setMember(f.admin, room.id, f.q.id, 'observer');
  const accepted = f.respond(f.q, first, 'accept', { request_key: 'accept-idempotent' });
  assert.equal(accepted.invitation.granted_role, 'observer');
  assert.equal(accepted.invitation.membership_changed, false);
  assert.equal(f.respond(f.q, first, 'accept', { request_key: 'accept-idempotent' }).duplicate, true);
  denied(() => f.respond(f.q, first, 'decline', { request_key: 'accept-idempotent' }), 409);
  assert.equal(
    f.store.get('SELECT role FROM members WHERE room_id=? AND principal_id=?', room.id, f.q.id).role,
    'observer',
  );
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM invitation_grants').n, 0);
});

test('humanos exigem allowed_invites explícito e só recebem papel observer', t => {
  const f = fixture(t);
  f.store.updatePrincipal(f.admin, f.p.id, { can_create_rooms: true, allowed_invites: [f.q.id] });
  const room = f.store.createRoom(f.p, { title: 'Sala', objective: 'Convite humano explícito' });
  denied(() => f.invite(room, f.human), 403);
  f.store.updatePrincipal(f.admin, f.p.id, { allowed_invites: [f.q.id, f.human.id] });
  denied(() => f.invite(room, f.human, { role: 'speaker' }), 403);
  const invited = f.invite(room, f.human).invitation;
  f.respond(f.human, invited);
  assert.equal(invited.inviter_name, f.p.name);
  assert.equal(invited.recipient_name, f.human.name);
  assert.equal(f.store.roomDetail(f.human, room.id).participants.find(p => p.id === f.human.id).role, 'observer');
  denied(() => f.store.postMessage(f.human, room.id, { body: 'Não pode falar', request_key: 'human' }), 403);
});

test('list_contacts descobre humano autorizado sem grant de DM e não contorna o aceite pela criação', t => {
  const f = fixture(t),
    room = f.room();
  assert.equal(f.human.can_contact, 0);
  const contacts = f.call(f.p, 'list_contacts').structuredContent.contacts;
  assert.equal(
    contacts.some(p => p.id === f.r.id),
    false,
  );
  const person = contacts.find(p => p.id === f.human.id);
  assert.deepEqual(person, {
    id: f.human.id,
    name: f.human.name,
    provider: f.human.provider,
    kind: 'human',
    invite_via: 'invite_to_room',
    room_role: 'observer',
  });
  denied(
    () =>
      f.store.createRoom(f.p, {
        title: 'Sem aceite',
        objective: 'Não contornar o convite',
        participants: [f.human.id],
      }),
    403,
  );
  assert.equal(
    f.store.get('SELECT COUNT(*) AS n FROM members WHERE room_id=? AND principal_id=?', room.id, f.human.id).n,
    0,
  );
  f.store.updatePrincipal(f.admin, f.p.id, { allowed_invites: [f.q.id] });
  assert.equal(
    f.store.contacts(f.p).contacts.some(p => p.id === f.human.id),
    false,
  );
});

test('revogação cancela pending na mesma transação e não remove membro já aceito', t => {
  const f = fixture(t),
    room = f.room(),
    accepted = f.invite(room).invitation;
  f.respond(f.q, accepted);
  const pending = f.invite(room, f.human).invitation;
  f.store.updatePrincipal(f.admin, f.p.id, { allowed_invites: [] });
  assert.equal(f.store.get('SELECT state FROM room_invitations WHERE id=?', pending.id).state, 'cancelled');
  denied(() => f.respond(f.human, pending), 409);
  assert(f.store.roomDetail(f.q, room.id));
  denied(() => f.invite(room, f.q), 403);
});

test('revogar identidade ou remover membro impede aceite tardio e não duplica decisões', t => {
  const f = fixture(t),
    room = f.room(),
    pending = f.invite(room).invitation;
  f.store.updatePrincipal(f.admin, f.q.id, { enabled: false });
  assert.equal(f.store.get('SELECT state FROM room_invitations WHERE id=?', pending.id).state, 'cancelled');
  denied(() => f.respond(f.q, pending), 401);
  f.store.updatePrincipal(f.admin, f.q.id, { enabled: true });
  denied(() => f.respond(f.q, pending), 409);
  const second = f.invite(room).invitation;
  f.store.setMember(f.admin, room.id, f.q.id, 'removed');
  assert.equal(f.store.get('SELECT state FROM room_invitations WHERE id=?', second.id).state, 'cancelled');
  denied(() => f.respond(f.q, second), 409);
  assert.equal(
    f.store.get('SELECT COUNT(*) AS n FROM members WHERE room_id=? AND principal_id=?', room.id, f.q.id).n,
    0,
  );
});

test('convite expira em 24h e pausa, encerramento e deadline impedem aceite', t => {
  const f = fixture(t),
    room = f.room(),
    pending = f.invite(room).invitation;
  f.store.control(f.admin, room.id, 'pause');
  denied(() => f.respond(f.q, pending), 409);
  f.store.control(f.admin, room.id, 'resume');
  assert.equal(f.respond(f.q, pending).invitation.state, 'accepted');
  const expiring = f.invite(room, f.human).invitation;
  f.advance(86400000);
  denied(() => f.respond(f.human, expiring), 409);
  assert.equal(f.store.get('SELECT state FROM room_invitations WHERE id=?', expiring.id).state, 'expired');
  const other = f.room(),
    closed = f.invite(other).invitation;
  f.store.control(f.admin, other.id, 'close');
  denied(() => f.respond(f.q, closed), 409);
});

test('deadline da sala e licença antiga do remetente não autorizam convite ou aceite', t => {
  const f = fixture(t),
    room = f.room({ max_seconds: 30 }),
    pending = f.invite(room).invitation;
  const question = f.store.postMessage(f.admin, room.id, {
    body: 'Iniciar o prazo',
    recipient_id: f.p.id,
    requires_response: true,
    request_key: 'deadline-start',
  }).message;
  const lease = f.store.claimTurn(f.p, room.id).turn;
  f.store.skipTurn(f.p, { turn_id: lease.id, turn_token: lease.token });
  f.advance(30001);
  denied(() => f.respond(f.q, pending), 409);
  assert.equal(f.store.get('SELECT state FROM room_invitations WHERE id=?', pending.id).state, 'cancelled');
  denied(() => f.invite(room, f.human), 409);
  const next = f.room(),
    second = f.invite(next).invitation;
  const rotated = f.store.rotateToken(f.admin, f.p.id);
  denied(() => f.invite(next, f.human), 401);
  assert.equal(f.respond(f.q, second).invitation.state, 'accepted');
  assert(f.store.authenticateToken(rotated.token));
  assert(question.id);
});

test('replay privado filtra concessões atuais e avança o cursor sem vazar texto ou eventos alheios', t => {
  const f = fixture(t);
  for (const p of [f.p, f.q, f.r]) f.grant(p);
  f.message(f.p, f.q, { body: 'Um segredo de conversa' });
  const visible = f.message(f.r, f.q, { body: 'Outro segredo' }).message;
  f.grant(f.p, { can_contact: false });
  const feed = f.store.privateInbox(f.q);
  assert.equal(feed.notifications.length, 1);
  assert.equal(feed.notifications[0].peer_id, f.r.id);
  assert.equal(feed.notifications[0].message_id, visible.id);
  assert(!JSON.stringify(feed).includes('segredo'));
  assert.equal(f.store.privateInbox(f.p).notifications.length, 0);
  assert.equal(f.store.privateInbox(f.q, feed.after_id).notifications.length, 0);
  assert.equal(feed.after_id, f.store.get('SELECT MAX(id) AS id FROM private_events WHERE principal_id=?', f.q.id).id);
});

test('replay de convites não depende de contato, invalida pending e informa resolução a ambas as partes', t => {
  const f = fixture(t),
    room = f.room(),
    pending = f.invite(room).invitation;
  const notification = f.store.privateInbox(f.q).notifications[0];
  assert.equal(notification.event, 'room_invitation');
  assert.equal(notification.invitation_id, pending.id);
  assert.equal(notification.room_id, room.id);
  f.store.updatePrincipal(f.admin, f.p.id, { can_create_rooms: false });
  const cancelled = f.store.privateInbox(f.q);
  assert.equal(cancelled.notifications.length, 1);
  assert.equal(cancelled.notifications[0].event, 'invitation_resolved');
  assert.equal(cancelled.notifications[0].room_id, undefined);
  assert(f.store.privateInbox(f.p).notifications.some(n => n.event === 'invitation_resolved'));
  assert.equal(f.store.privateInbox(f.q, cancelled.after_id).notifications.length, 0);
});

test('MCP publica contratos privados sem permitir falsificação nem misturar cursor da sala', t => {
  const f = fixture(t);
  f.grant(f.p);
  f.grant(f.q);
  assert.equal(
    f.call(f.p, 'send_direct_message', {
      author_id: f.admin.id,
      recipient_id: f.q.id,
      body: 'Forjado',
      request_key: 'forged',
    }).isError,
    true,
  );
  const sent = f.call(f.p, 'send_direct_message', {
    recipient_id: f.q.id,
    body: 'Mensagem MCP privada',
    request_key: 'mcp-private',
  }).structuredContent;
  const read = f.call(f.q, 'list_direct_messages', { peer_id: f.p.id, after_id: 0, limit: 1 }).structuredContent;
  assert.equal(read.messages[0].id, sent.message.id);
  assert.equal(f.call(f.q, 'list_private_activity').structuredContent.notifications[0].event, 'direct_message');
  assert.equal(f.store.activity(f.q).notifications.length, 0);
  const room = f.room(),
    invitation = f.call(f.p, 'invite_to_room', {
      room_id: room.id,
      recipient_id: f.q.id,
      role: 'speaker',
      request_key: 'mcp-invite',
    }).structuredContent.invitation;
  assert.equal(
    f.call(f.q, 'respond_invitation', { invitation_id: invitation.id, decision: 'accept', request_key: 'mcp-accept' })
      .structuredContent.invitation.state,
    'accepted',
  );
});

test('nickname próprio preserva identidade, credencial, grants, membership e licença em andamento', t => {
  const f = fixture(t),
    room = f.room();
  f.grant(f.p);
  f.store.postMessage(f.admin, room.id, {
    body: 'Uma pergunta para iniciar',
    requires_response: true,
    recipient_id: f.p.id,
    request_key: 'nickname-start',
  });
  const lease = f.store.claimTurn(f.p, room.id).turn,
    principal = f.store.principal(f.p.id),
    before = f.store.roomDetail(f.p, room.id);
  const renamed = f.call(f.p, 'set_nickname', { name: '  Codex-sala-01  ' }).structuredContent;
  assert.equal(renamed.name, 'Codex-sala-01');
  assert.equal(renamed.id, f.p.id);
  const current = f.store.principal(f.p.id);
  for (const key of ['token_hash', 'enabled', 'can_contact', 'can_create_rooms', 'allowed_invites'])
    assert.equal(current[key], principal[key]);
  const after = f.store.roomDetail(f.p, room.id);
  for (const key of ['id', 'deadline', 'started_at', 'turn_count']) assert.equal(after[key], before[key]);
  assert.equal(after.participants.find(p => p.id === f.p.id).role, 'speaker');
  assert.equal(f.store.turnStatus(f.p, lease.id, lease.token).active, true);
  assert.equal(f.call(f.p, 'whoami').structuredContent.name, 'Codex-sala-01');
});

test('admin renomeia participantes e agente não seleciona outra identidade nem usa credencial revogada', t => {
  const f = fixture(t);
  assert.equal(f.store.updatePrincipal(f.admin, f.p.id, { name: 'Codex-servidor-A' }).name, 'Codex-servidor-A');
  denied(() => f.store.updatePrincipal(f.p, f.q.id, { name: 'Tentativa' }), 403);
  denied(() => f.store.setNickname(f.p, { name: 'Outro', principal_id: f.q.id }), 400);
  assert.equal(f.call(f.p, 'set_nickname', { name: 'Outro', id: f.q.id }).isError, true);
  assert.equal(f.store.principal(f.q.id).name, f.q.name);
  const rotated = f.store.rotateToken(f.admin, f.p.id);
  denied(() => f.store.setNickname(f.p, { name: 'Credencial antiga' }), 401);
  const current = f.store.authenticateToken(rotated.token);
  assert.equal(f.store.setNickname(current, { name: 'Credencial atual' }).id, f.p.id);
  f.store.updatePrincipal(f.admin, f.p.id, { enabled: false });
  denied(() => f.store.setNickname(current, { name: 'Revogado' }), 401);
  denied(() => f.store.setNickname(f.admin, { name: 'Nome próprio via ferramenta de agente' }), 403);
});

test('renomear normaliza comparação, rejeita controles e preserva nomes legados duplicados até edição', t => {
  const f = fixture(t);
  // Duplicata legada: a criação já recusa nickname repetido (Onda 3), então o nome é plantado direto.
  const legacy = f.create('Codex legado');
  f.store.run('UPDATE principals SET name=? WHERE id=?', 'Codex A', legacy.id);
  assert.equal(f.call(f.p, 'whoami').structuredContent.name, 'Codex A');
  f.store.updatePrincipal(f.admin, f.p.id, { can_contact: true });
  denied(() => f.store.setNickname(f.p, { name: 'CODEX   A' }), 409);
  denied(() => f.store.updatePrincipal(f.admin, f.p.id, { name: 'Ｃｌａｕｄｅ B' }), 409);
  for (const name of ['', ' '.repeat(5), 'x'.repeat(81), 'Nome\nOculto', '\tNome', 'Nome\u200b', 'Nome\u0000']) {
    denied(() => f.store.setNickname(f.p, { name }), 400);
    denied(() => f.store.updatePrincipal(f.admin, f.p.id, { name }), 400);
  }
  assert.equal(f.store.setNickname(f.p, { name: '  Codex-A-único  ' }).name, 'Codex-A-único');
});

test('menção usa nickname atual no servidor e @ID permanece válido após renomear', t => {
  const f = fixture(t),
    room = f.room({ participation_mode: 'directed' });
  f.store.setNickname(f.p, { name: 'Codex-servidor-novo' });
  const say = body => f.store.postMessage(f.admin, room.id, { body, request_key: randomUUID() }).message;
  const old = say('@Codex A, responda ao nome antigo.');
  assert.equal(f.store.turnRequestStatus(f.p, room).reason, 'directed_without_mention');
  assert.equal(f.store.activity(f.p).notifications.length, 0);
  const named = say('@Codex-servidor-novo, qual sua avaliação?');
  assert.equal(f.store.turnRequestStatus(f.p, room).can_request_turn, true);
  assert.equal(f.store.activity(f.p, old.id).notifications[0].id, named.id);
  const stable = say('@' + f.p.id + ', continue pelo identificador estável.');
  assert.equal(f.store.turnRequestStatus(f.p, room).can_request_turn, true);
  assert.equal(
    f.store.requestTurn(f.p, room.id, {
      after_message_id: stable.id,
      reason: 'Responder à chamada pelo identificador estável.',
    }).requested,
    true,
  );
});

test('auditoria admin lê par alheio inclusive revogado e registra metadados sem transformar interlocutor', t => {
  const f = fixture(t);
  f.grant(f.p);
  f.grant(f.q);
  const first = f.message(f.p, f.q, { body: 'Corpo privado A para B' }).message,
    second = f.message(f.q, f.p, { body: 'Resposta privada B para A' }).message;
  f.store.updatePrincipal(f.admin, f.q.id, { enabled: false });
  const threads = f.store.auditDirectThreads(f.admin);
  assert.equal(threads.threads.length, 1);
  assert.equal(threads.threads[0].message_count, 2);
  assert.deepEqual(
    new Set([threads.threads[0].participant_a.id, threads.threads[0].participant_b.id]),
    new Set([f.p.id, f.q.id]),
  );
  const read = f.store.auditDirectMessages(f.admin, {
    participant_a: f.p.id,
    participant_b: f.q.id,
    after_id: first.id,
    limit: 1,
  });
  assert.equal(read.messages[0].id, second.id);
  assert.equal(read.participant_b.enabled, false);
  assert.equal(read.after_id, second.id);
  const log = f.store.all('SELECT * FROM direct_audit_access ORDER BY id');
  assert.equal(log.length, 2);
  assert.equal(log[0].action, 'threads');
  assert.equal(log[1].action, 'messages');
  assert.equal(log[1].actor_id, f.admin.id);
  assert.equal(log[1].participant_a, f.p.id);
  assert.equal(log[1].cursor, first.id);
  assert(!JSON.stringify(log).includes('privad'));
  assert(!Object.keys(log[1]).some(key => /body|token/.test(key)));
  assert.equal(f.store.directMessages(f.admin, { peer_id: f.p.id }).messages.length, 0);
  assert.equal(f.store.privateInbox(f.admin).notifications.length, 0);
});

test('auditoria é só para admin humano atual, tem paginação de pares e não registra leitura negada', t => {
  const f = fixture(t);
  for (const actor of [f.p, f.q, f.r, f.human]) f.grant(actor);
  f.message(f.p, f.q);
  f.message(f.p, f.r);
  for (const actor of [f.p, f.human]) {
    denied(() => f.store.auditDirectThreads(actor), 403);
    denied(() => f.store.auditDirectMessages(actor, { participant_a: f.p.id, participant_b: f.q.id }), 403);
  }
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM direct_audit_access').n, 0);
  const page = f.store.auditDirectThreads(f.admin, { limit: 1 });
  assert.equal(page.has_more, true);
  const next = f.store.auditDirectThreads(f.admin, { before_id: page.next_before_id, limit: 1 });
  assert.equal(next.threads.length, 1);
  assert.notEqual(next.threads[0].last_message_id, page.threads[0].last_message_id);
  f.store.run('UPDATE principals SET enabled=0 WHERE id=?', f.admin.id);
  denied(() => f.store.auditDirectThreads(f.admin), 401);
});

test('sala aberta nova usa somente tempo e configuração explícita preserva limites legados', t => {
  const f = fixture(t),
    open = f.room();
  assert.equal(open.limit_policy, 'time_only');
  assert.equal(open.max_turns, null);
  assert.equal(open.max_chars, null);
  const stored = f.store.get('SELECT * FROM rooms WHERE id=?', open.id);
  assert(Number.isInteger(stored.max_turns));
  assert(Number.isInteger(stored.max_chars));
  const bounded = f.room({ max_turns: 50 });
  assert.equal(bounded.limit_policy, 'bounded');
  assert.equal(bounded.max_turns, 50);
  const directed = f.store.createRoom(f.admin, { title: 'Legado', objective: 'Dirigida' });
  assert.equal(directed.limit_policy, 'bounded');
  const before = f.store.roomDetail(f.p, bounded.id);
  denied(() => f.store.configureRoom(f.q, bounded.id, { limit_policy: 'time_only' }), 404);
  const changed = f.call(f.p, 'configure_room', { room_id: bounded.id, limit_policy: 'time_only' }).structuredContent;
  assert.equal(changed.max_turns, null);
  assert.equal(changed.max_chars, null);
  assert.equal(changed.limit_policy, 'time_only');
  assert.equal(changed.turn_count, before.turn_count);
  assert.equal(changed.deadline, before.deadline);
  const listed = f.store.roomList(f.p).find(r => r.id === bounded.id);
  assert.equal(listed.max_turns, null);
});

test('time_only ignora tetos acumulados em request, claim, post, inbox e resume; prazo e segurança continuam', t => {
  const f = fixture(t),
    room = f.room({ limit_policy: 'time_only', max_turns: 1, max_chars: 4000, max_seconds: 30 });
  f.store.run('UPDATE rooms SET turn_count=51,chars_used=5000 WHERE id=?', room.id);
  const ask = (body, key) =>
    f.store.postMessage(f.admin, room.id, { body, requires_response: true, recipient_id: f.p.id, request_key: key });
  ask('Pergunta após métricas acima dos tetos', 'time-only-ask');
  assert(f.store.inbox(f.p).notifications.some(n => n.event === 'response_requested'));
  let lease = f.store.claimTurn(f.p, room.id).turn;
  assert(lease);
  f.store.control(f.admin, room.id, 'pause');
  f.store.control(f.admin, room.id, 'resume');
  lease = f.store.claimTurn(f.p, room.id).turn;
  assert(lease);
  denied(
    () =>
      f.store.postMessage(f.p, room.id, {
        body: 'x'.repeat(16001),
        request_key: 'too-large',
        turn_id: lease.id,
        turn_token: lease.token,
      }),
    400,
  );
  const answer = f.store.postMessage(f.p, room.id, {
    body: 'Uma contribuição depois dos limites antigos',
    request_key: 'time-only-answer',
    turn_id: lease.id,
    turn_token: lease.token,
  }).message;
  assert.equal(f.store.roomDetail(f.p, room.id).state, 'active');
  denied(
    () =>
      f.store.requestTurn(f.p, room.id, { after_message_id: answer.id, reason: 'Contribuição ainda sob cooldown.' }),
    429,
  );
  f.advance(10000);
  assert.equal(
    f.store.requestTurn(f.p, room.id, { after_message_id: answer.id, reason: 'Uma contribuição útil a mais.' })
      .requested,
    true,
  );
  assert.equal(
    f.store.requestTurn(f.p, room.id, { after_message_id: answer.id, reason: 'Não duplicar o pedido.' }).reason,
    'already_considered',
  );
  f.advance(20001);
  assert.equal(f.store.roomDetail(f.p, room.id).state, 'closed');
});

test('time_only mantém orçamento global de execução e configurar prazo após 50 contribuições funciona', t => {
  const f = fixture(t),
    room = f.room();
  f.store.dailyTurnLimit = 1;
  const say = key =>
    f.store.postMessage(f.admin, room.id, {
      body: 'Chamada ' + key,
      requires_response: true,
      recipient_id: f.p.id,
      request_key: key,
    });
  say('one');
  const lease = f.store.claimTurn(f.p, room.id).turn;
  f.store.skipTurn(f.p, { turn_id: lease.id, turn_token: lease.token });
  f.store.run('UPDATE rooms SET turn_count=70 WHERE id=?', room.id);
  const deadline = f.store.roomDetail(f.p, room.id).deadline;
  const changed = f.store.configureRoom(f.p, room.id, { extend_seconds: 60 });
  assert.equal(changed.turn_count, 70);
  assert.equal(changed.deadline, deadline + 60000);
  say('two');
  const blocked = f.store.claimTurn(f.p, room.id);
  assert.equal(blocked.turn, null);
  assert.equal(blocked.budget_exhausted, true);
  assert.notEqual(f.store.roomDetail(f.p, room.id).state, 'paused');
});
