// B22 (1.20): o agente declara que está bloqueado, na fase blocked da atividade efêmera, com motivo de lista
// fechada (waiting_human, waiting_agent, waiting_input) e as mesmas referências, expiração e sequência das
// outras fases. Só o agente com fala na sala declara; não resolve nem cancela pedido.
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
  const agent = store.authenticateToken(store.createPrincipal(admin, { name: 'Codex bloqueado' }).token);
  const room = store.createRoom(admin, {
    title: 'Bloqueio',
    objective: 'Agente que espera uma decisão',
    room_type: 'fixed',
    participation_mode: 'open',
    limit_policy: 'time_only',
    participants: [agent.id],
  });
  const base = { room_id: room.id, generation: store.activitySignals.generation };
  const update = (input, who = agent) => store.activitySignals.update(who, { ...base, ...input });
  return { store, admin, agent, room, update, advance: ms => (now += ms) };
}

test('B22: fase blocked com motivo aparece na lista da sala e expira como as outras', t => {
  const f = fixture(t),
    id = randomUUID();
  const out = f.update({ activity_id: id, seq: 1, action: 'start', phase: 'blocked', blocked_reason: 'waiting_human' });
  const item = out.activities.find(a => a.activity_id === id);
  assert.deepEqual([item.phase, item.blocked_reason, item.state], ['blocked', 'waiting_human', 'active']);
  // Renovar sem repetir o motivo mantém o de antes; trocar de fase tira o motivo.
  const renewed = f.update({ activity_id: id, seq: 2, action: 'renew' }).activities.find(a => a.activity_id === id);
  assert.equal(renewed.blocked_reason, 'waiting_human');
  const other = f.update({ activity_id: id, seq: 3, action: 'renew', blocked_reason: 'waiting_input' });
  assert.equal(other.activities.find(a => a.activity_id === id).blocked_reason, 'waiting_input');
  const working = f.update({ activity_id: id, seq: 4, action: 'renew', phase: 'working' });
  assert.equal(
    Object.hasOwn(
      working.activities.find(a => a.activity_id === id),
      'blocked_reason',
    ),
    false,
  );
  f.advance(31000);
  assert.equal(f.store.activitySignals.snapshot(f.agent, f.room.id).activities[0].state, 'stale');
});

test('B22: motivo obrigatório em blocked, recusado fora dela e fora da lista; humano não declara bloqueio', t => {
  const f = fixture(t);
  const start = extra => () => f.update({ activity_id: randomUUID(), seq: 1, action: 'start', ...extra });
  assert.throws(start({ phase: 'blocked' }), { status: 400 });
  assert.throws(start({ phase: 'working', blocked_reason: 'waiting_human' }), { status: 400 });
  assert.throws(start({ phase: 'blocked', blocked_reason: 'waiting_coffee' }), { status: 400 });
  assert.throws(
    () =>
      f.store.activitySignals.update(f.admin, {
        room_id: f.room.id,
        generation: f.store.activitySignals.generation,
        activity_id: randomUUID(),
        seq: 1,
        action: 'start',
        phase: 'blocked',
        blocked_reason: 'waiting_agent',
      }),
    { status: 400 },
  );
});

test('B22: set_room_activity pelo MCP publica blocked_reason no schema e aceita a fase', t => {
  const f = fixture(t);
  const list = dispatchMcp(f.store, f.agent, { jsonrpc: '2.0', id: 1, method: 'tools/list' }).result.tools;
  const schema = list.find(tool => tool.name === 'set_room_activity').inputSchema;
  assert.deepEqual(schema.properties.phase.enum, ['typing', 'working', 'preparing', 'blocked']);
  assert.deepEqual(schema.properties.blocked_reason.enum, ['waiting_human', 'waiting_agent', 'waiting_input']);
  const call = dispatchMcp(f.store, f.agent, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'set_room_activity',
      arguments: {
        room_id: f.room.id,
        generation: f.store.activitySignals.generation,
        activity_id: randomUUID(),
        seq: 1,
        action: 'start',
        phase: 'blocked',
        blocked_reason: 'waiting_agent',
      },
    },
  }).result;
  assert.equal(call.isError, undefined, JSON.stringify(call));
  assert.equal(call.structuredContent.activities[0].blocked_reason, 'waiting_agent');
});
