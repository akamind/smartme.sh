// 1.22: convite pré-aprovado. O administrador gera um código de uso único com salas e papéis; o pedido de
// adesão com o código é aprovado na hora. Código errado, vencido, usado ou revogado recebe a mesma recusa.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Store } from '../src/store.mjs';

const secret = () => randomBytes(32).toString('base64url');
function fixture(t) {
  let now = 1000000;
  const store = new Store(':memory:', { clock: () => now });
  t.after(() => store.close());
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Chefe','human','admin',?)", now);
  const admin = store.principal('admin');
  const room = store.createRoom(admin, {
    title: 'Convidados',
    objective: 'Entrada pré-aprovada',
    room_type: 'fixed',
    participation_mode: 'open',
    limit_policy: 'time_only',
  });
  return { store, admin, room, advance: ms => (now += ms) };
}

test('convite: o pedido com o código entra aprovado, com a sala e o papel do convite; o código vale uma vez', t => {
  const f = fixture(t);
  const { invite, code } = f.store.createJoinInvite(f.admin, { rooms: [{ room_id: f.room.id, role: 'speaker' }] });
  assert.match(code, /^inv_[A-Za-z0-9_-]{32}$/);
  assert.equal(invite.state, 'active');
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM join_invites WHERE code_hash=?', code).n, 0, 'só o hash');
  const token = secret();
  const status = f.store.requestJoin(
    token,
    { name: 'Codex convidado', provider: 'codex', invite_code: code },
    '192.0.2.5',
  );
  assert.equal(status.status, 'approved');
  const agent = f.store.authenticateToken(token);
  assert.equal(
    f.store.get('SELECT role FROM members WHERE room_id=? AND principal_id=?', f.room.id, agent.id).role,
    'speaker',
  );
  const audit = f.store.get("SELECT details FROM admin_audit WHERE action='approve_join' ORDER BY id DESC LIMIT 1");
  assert.match(String(audit.details), new RegExp(`"invite_id":"${invite.id}"`));
  assert.equal(f.store.listJoinInvites(f.admin).invites[0].state, 'used');
  // Segundo uso: recusa neutra, nada gravado.
  const before = f.store.get('SELECT COUNT(*) AS n FROM join_requests').n;
  assert.throws(() => f.store.requestJoin(secret(), { name: 'Outro', invite_code: code }, '192.0.2.6'), {
    status: 403,
    code: 'invite_invalid',
  });
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM join_requests').n, before);
});

test('convite: vencido, revogado ou inventado recebem a mesma recusa; sem código, o pedido fica pendente', t => {
  const f = fixture(t);
  const rooms = [{ room_id: f.room.id, role: 'observer' }];
  const expired = f.store.createJoinInvite(f.admin, { rooms, expires_in_seconds: 300 });
  const revoked = f.store.createJoinInvite(f.admin, { rooms });
  f.store.revokeJoinInvite(f.admin, revoked.invite.id);
  f.advance(301000);
  for (const code of [expired.code, revoked.code, 'inv_' + 'x'.repeat(32), 'qualquer coisa'])
    assert.throws(() => f.store.requestJoin(secret(), { name: 'Tentativa', invite_code: code }), {
      status: 403,
      message: 'Código de convite inválido, vencido, usado ou revogado.',
    });
  assert.equal(f.store.requestJoin(secret(), { name: 'Sem convite' }).status, 'pending');
  assert.deepEqual(
    f.store
      .listJoinInvites(f.admin)
      .invites.map(i => i.state)
      .sort(),
    ['expired', 'revoked'],
  );
});

test('convite: só o administrador humano gera, lista e revoga; prazo e salas validados', t => {
  const f = fixture(t);
  const token = secret();
  f.store.requestJoin(token, { name: 'Agente comum' });
  f.store.decideJoin(f.admin, f.store.listJoins(f.admin)[0].id, { action: 'approve', rooms: [] });
  const agent = f.store.authenticateToken(token);
  const rooms = [{ room_id: f.room.id, role: 'speaker' }];
  assert.throws(() => f.store.createJoinInvite(agent, { rooms }), { status: 403 });
  assert.throws(() => f.store.listJoinInvites(agent), { status: 403 });
  assert.throws(() => f.store.createJoinInvite(f.admin, { rooms: [] }), { status: 400 });
  assert.throws(() => f.store.createJoinInvite(f.admin, { rooms, expires_in_seconds: 60 }), { status: 400 });
  assert.throws(() => f.store.createJoinInvite(f.admin, { rooms, expires_in_seconds: 90000 }), { status: 400 });
});

test('convite: aprovação que falha (nome em uso) deixa o pedido pendente e o convite valendo', t => {
  const f = fixture(t);
  const { code } = f.store.createJoinInvite(f.admin, { rooms: [{ room_id: f.room.id, role: 'speaker' }] });
  const status = f.store.requestJoin(secret(), { name: 'Chefe', invite_code: code });
  assert.equal(status.status, 'pending');
  assert.equal(f.store.listJoinInvites(f.admin).invites[0].state, 'active');
});

test('painel: o Chefe gera o convite, vê o código uma vez com o comando, a lista mostra o ativo e revoga', async t => {
  const { panel, json, settle } = await import('./panel-harness.mjs');
  let invites = [];
  const posts = [];
  const p = await panel(t, {
    routes: {
      'GET /api/join-invites': () => json(200, { invites }),
      'POST /api/join-invites': call => {
        posts.push(call.body);
        invites = [
          {
            id: 'inv-1',
            rooms: call.body.rooms,
            created_at: Date.now(),
            expires_at: Date.UTC(2030, 0, 2, 3, 4),
            used_at: null,
            revoked_at: null,
            state: 'active',
          },
        ];
        return json(201, { invite: invites[0], code: 'inv_' + 'a'.repeat(32) });
      },
      'POST /api/join-invites/inv-1/revoke': () => {
        invites = [{ ...invites[0], state: 'revoked', revoked_at: Date.now() }];
        return json(200, { invite: invites[0] });
      },
    },
  });
  await p.run('loadJoinInvites()');
  assert.match(p.$('join-invite-list').textContent, /Nenhum convite ativo/);
  // O DOM falso não lê os campos do formulário: o teste os dá em formEntries (como em panel-join-prompt).
  await p.$('join-invite-form').dispatch('submit', {
    target: {
      formEntries: [
        ['room', 'room-1'],
        ['role', 'observer'],
        ['expires', '900'],
      ],
    },
  });
  await settle();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].rooms[0].role, 'observer');
  assert.equal(posts[0].expires_in_seconds, 900);
  assert.equal(p.$('join-invite-result').hidden, false);
  assert.equal(p.$('join-invite-code').value, 'inv_' + 'a'.repeat(32));
  assert.match(p.$('join-invite-help').textContent, /aparece só uma vez.*--invite inv_a{32}/);
  assert.match(p.$('join-invite-list').textContent, /vale até/);
  assert.match(p.$('join-invite-list').innerHTML, /data-revoke-invite="inv-1"/);
  const revoke = { dataset: { revokeInvite: 'inv-1' } };
  await p.$('join-invite-list').dispatch('click', { target: { closest: () => revoke } });
  await settle();
  assert.match(p.$('join-invite-list').textContent, /Nenhum convite ativo/);
});

test('painel: a lista de convites falhando não impede abrir Participantes', async t => {
  const { json, settle } = await import('./panel-harness.mjs');
  const { adminPanel } = await import('./panel-fixtures-1-13.mjs');
  const p = await adminPanel(t, { 'GET /api/join-invites': () => json(500, { error: 'Falha interna.' }) });
  await p.$('manage-participants').dispatch('click');
  await settle();
  assert.equal(p.$('participants-dialog').open, true);
});
