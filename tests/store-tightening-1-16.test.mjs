// 1.16: o Store passa a recusar o que o schema do MCP já recusava (inventário em src/contracts/legacy.mjs).
// As chaves fechadas e os campos com rótulo ficam nas sondas de tests/contracts.test.mjs; aqui, o que
// elas não alcançam: prorrogação ausente × 0, participantes sem rótulo e o cursor de get_room.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';

function fixture(t) {
  const store = new Store(':memory:', { clock: () => 1_800_000_000_000, log: null });
  t.after(() => store.close());
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Chefe','human','admin','chefe',1)",
  );
  const admin = store.principal('admin'),
    agent = store.authenticateToken(store.createPrincipal(admin, { name: 'Agente', provider: 'codex' }).token);
  const room = store.createRoom(admin, { title: 'Sala', objective: 'Objetivo', participants: [agent.id] });
  return { store, admin, agent, room };
}

test('configure_room: prorrogação ausente não prorroga; informada, começa em 1 s', t => {
  const f = fixture(t);
  const before = f.store.roomDetail(f.admin, f.room.id).max_seconds;
  assert.equal(f.store.configureRoom(f.admin, f.room.id, { title: 'Outro nome' }).max_seconds, before);
  assert.throws(() => f.store.configureRoom(f.admin, f.room.id, { extend_seconds: 0 }), {
    status: 400,
    message: 'Prorrogação: valor fora do intervalo 1–86400.',
  });
  assert.equal(f.store.configureRoom(f.admin, f.room.id, { extend_seconds: 1 }).max_seconds, before + 1);
});

test('create_room: cada participante com 1 a 80 caracteres', t => {
  const f = fixture(t);
  for (const participants of [[''], ['x'.repeat(81)], [f.agent.id, '']])
    assert.throws(() => f.store.createRoom(f.admin, { title: 'Sala', objective: 'Objetivo', participants }), {
      status: 400,
      message: 'Participantes inválidos.',
    });
  assert.throws(
    () => f.store.createRoom(f.admin, { title: 'Sala', objective: 'Objetivo', participants: ['x'.repeat(80)] }),
    error => error.status !== 400 || error.message !== 'Participantes inválidos.',
    '80 caracteres passam da medida (e caem na busca do participante)',
  );
});

test('get_room: cursor inteiro ≥ 0 também no Store', t => {
  const f = fixture(t);
  for (const after of [-1, 1.5, '3', null])
    assert.throws(() => f.store.roomDetail(f.admin, f.room.id, after), {
      status: 400,
      message: 'Cursor da sala: valor fora do intervalo 0–9007199254740991.',
    });
  assert.equal(f.store.roomDetail(f.admin, f.room.id, 0).id, f.room.id);
  assert.equal(f.store.roomDetail(f.admin, f.room.id).id, f.room.id);
});
