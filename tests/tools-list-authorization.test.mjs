// tools/list coerente com a autorização (1.13, B07; F3): a credencial control não lista as
// operações de DENIED (12 delas são ferramentas), create_room some sem a concessão can_create_rooms
// e a listen só vê whoami.
// A lista é vitrine: chamar uma ferramenta oculta continua recusado (authorizeOperation e Store).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store, secret } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { TOOL_ORDER } from '../src/mcp/tools/index.mjs';
import { visibleOperations } from '../src/connections/access.mjs';

const DENIED = [
  'private_access',
  'list_contacts',
  'list_direct_contacts',
  'send_direct_message',
  'list_direct_messages',
  'invite_to_room',
  'list_invitations',
  'respond_invitation',
  'list_private_activity',
  'set_nickname',
  'configure_room',
  'create_room',
  'ask_question',
];
function fixture(t) {
  const store = new Store(':memory:', { clock: () => 1_000_000, log: null });
  t.after(() => store.close());
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", 1);
  const admin = store.principal('admin');
  const session = name => store.authenticateToken(store.createPrincipal(admin, { name }).token);
  const plain = session('Sem concessão'),
    creator = session('Criador');
  store.updatePrincipal(admin, creator.id, { can_create_rooms: true });
  const durable = store.createPrincipal(admin, { name: 'Permanente', identity_mode: 'durable' }).participant;
  const room = store.createRoom(admin, {
    title: 'Sala',
    objective: 'Lista',
    participation_mode: 'open',
    limit_policy: 'time_only',
    participants: [plain.id, durable.id],
  });
  const token = secret(),
    request = store.requestConnection(
      token,
      { principal_id: durable.id, session_id: randomUUID(), client_kind: 'codex' },
      '127.0.0.1',
    );
  store.decideConnectionRequest(admin, request.id, {
    action: 'approve',
    rooms: [{ room_id: room.id, role: 'speaker' }],
  });
  const control = store.authenticateToken(token),
    listen = store.authenticateToken(store.issueListenCredential(control).token);
  // creator relido depois da concessão (o principal autenticado antes ainda não a tinha).
  return { store, plain, creator: { ...creator, ...store.principal(creator.id) }, control, listen, room };
}
const rpc = (store, p, method, params) =>
  dispatchMcp(store, p, { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) });
const listed = (store, p) => rpc(store, p, 'tools/list').result.tools.map(tool => tool.name);
const call = (store, p, name, args = {}) => rpc(store, p, 'tools/call', { name, arguments: args }).result;

test('control: as 43 menos as 12 ferramentas de DENIED, na ordem publicada', t => {
  const f = fixture(t);
  const names = listed(f.store, f.control);
  assert.deepEqual(
    names,
    TOOL_ORDER.filter(name => !DENIED.includes(name)),
  );
  assert.equal(names.length, TOOL_ORDER.length - DENIED.filter(name => TOOL_ORDER.includes(name)).length);
  assert.deepEqual(visibleOperations(f.control, DENIED), []);
});

test('ferramenta oculta continua recusada: control em DENIED, sessão sem concessão em create_room', t => {
  const f = fixture(t);
  const hidden = TOOL_ORDER.filter(name => DENIED.includes(name));
  for (const name of hidden) {
    const out = call(f.store, f.control, name, {});
    assert.equal(out.isError, true, name);
    assert.equal(out.content[0].text, 'Esta operação não faz parte do escopo aprovado desta conexão.', name);
  }
  assert.equal(listed(f.store, f.plain).includes('create_room'), false);
  assert.equal(listed(f.store, f.creator).includes('create_room'), true);
  const refused = call(f.store, f.plain, 'create_room', {
    title: 'Sala nova',
    objective: 'Sem concessão',
    request_key: randomUUID(),
  });
  assert.equal(refused.isError, true);
  assert.equal(f.store.get("SELECT COUNT(*) AS n FROM rooms WHERE title='Sala nova'").n, 0);
  const created = call(f.store, f.creator, 'create_room', {
    title: 'Sala nova',
    objective: 'Com concessão',
    request_key: randomUUID(),
  });
  assert.equal(created.isError, undefined, JSON.stringify(created));
  // A sessão comum vê todas as outras ferramentas.
  assert.deepEqual(
    listed(f.store, f.plain),
    TOOL_ORDER.filter(name => name !== 'create_room'),
  );
});

test('listen: só whoami listado; as demais, inclusive as novas, recusadas na chamada', t => {
  const f = fixture(t);
  assert.deepEqual(listed(f.store, f.listen), ['whoami']);
  for (const name of ['list_rooms', 'claim_turn', 'set_presence', 'claim_deliveries', 'send_message']) {
    const out = call(f.store, f.listen, name, {});
    assert.equal(out.isError, true, name);
  }
});
