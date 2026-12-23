// Cobertura de pendências fora de cursor, incluindo o caso de 2.001 pedidos em uma sala fixa.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deliveryContract } from '../src/contracts.mjs';
import { ledgerSetup } from './ledger-harness.mjs';

const limit = deliveryContract.limits.backlogLimit;
const cursors = (f, c) => {
  const row = f.consumerRow(c);
  return [row.room_after_id, row.private_after_id, row.outcome_after_id];
};

test('diário novo com mais de 2.000 pedidos avança até o fim sem repetir entregas nem pular outros avisos', t => {
  const f = ledgerSetup(t);
  const requests = [];
  for (let i = 0; i <= limit; i++) {
    f.advance(19000);
    requests.push(f.ask(f.helper, f.free, f.agent));
    if (requests.length === limit - 1 || requests.length === limit) {
      const probe = f.open();
      const state = f.store.deliveryStreamState(f.agent, probe.id, { materialize: false });
      assert.deepEqual([state.ready.queued, state.blocked, state.open], [requests.length, false, 0]);
    }
  }
  const c = f.open(),
    before = cursors(f, c),
    mine = f.ask(f.agent, f.free, f.helper),
    outcome = f.outcome(mine),
    dm = f.dm(f.helper, f.agent),
    mention = f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' }).message;
  const tick = f.store.deliveryStreamState(f.agent, c.id, { materialize: false });
  assert.deepEqual([tick.ready.queued, tick.blocked, tick.open], [limit, true, 0]);
  const all = [];
  const consume = maxItems => {
    const { attempt, materialized } = f.claim(c, f.agent, { max_items: maxItems });
    assert.ok(attempt?.items.length);
    all.push(...attempt.items);
    f.report(attempt, 'accepted', { evidence: 'local_write' });
    return materialized;
  };
  assert.equal(consume(1), limit);
  assert.deepEqual(cursors(f, c), before);
  assert.equal(consume(50), 1, 'a última vaga atende o pedido restante');
  assert.deepEqual(cursors(f, c), before, 'a página das outras trilhas continua inteira');
  assert.equal(consume(50), 3);
  assert.deepEqual(cursors(f, c), [mention.id, dm, outcome]);
  while (all.length < limit + 4) consume(50);
  assert.deepEqual(
    all.filter(item => item.event === 'response_requested').map(item => item.response_request_id),
    requests.map(r => r.id),
  );
  assert.deepEqual(
    all
      .filter(item => item.event !== 'response_requested')
      .map(item => item.event_key)
      .sort(),
    ['message:' + mention.id, 'outcome:' + outcome, 'private:' + dm],
  );
  assert.equal(f.claim(c).reason, 'empty');
  // O histórico do receptor antigo é independente das vagas do consumidor novo.
  const imported = f.open(f.agent, { start: 'cursor', after_id: mention.id, private_after_id: dm });
  assert.equal(f.rows(imported).length, limit + 1);
  assert.ok(f.rows(imported).every(row => row.state_reason === 'legacy_seen_unverified'));
  assert.equal(f.claim(imported).reason, 'empty');
});

test('diário aplica o escopo de fala, destino e filtros antes de contar os pedidos', t => {
  const f = ledgerSetup(t);
  const durable = f.durableAgent('Permanente');
  f.store.setMember(f.admin, f.free.id, durable.id, 'speaker');
  const other = f.room('Segunda', [f.helper.id, durable.id]);
  const scope = [f.free, other].map(room => ({ room_id: room.id, role: 'speaker' }));
  const a = f.connect(durable, scope),
    b = f.connect(durable, scope);
  const route = (room, p) =>
    f.store.setConnectionRoute(f.admin, {
      room_id: room.id,
      principal_id: durable.id,
      connection_id: p.connection_id,
    });
  route(f.free, a);
  const target = f.ask(f.helper, f.free, durable);
  route(f.free, b);
  f.ask(f.helper, f.free, durable);
  route(other, a);
  f.ask(f.helper, other, durable);
  const c = f.open(a, { filters: { rooms: [f.free.id], events: ['response_requested'] } });
  const skip = f.open(a, { filters: { events: ['turn'] } });
  assert.equal(f.claim(skip, a).reason, 'empty');
  const role = value => f.store.setConnectionRoom(f.admin, a.connection_id, { room_id: f.free.id, role: value });
  role('observer');
  assert.equal(f.claim(c, a).reason, 'empty');
  role('speaker');
  const listen = f.store.authenticateToken(a.listenToken());
  const tick = f.store.deliveryStreamState(listen, c.id);
  assert.equal(tick.ready.queued, 1);
  assert.deepEqual(
    f.claim(c, a).attempt.items.map(item => item.response_request_id),
    [target.id],
  );
});

test('tick ocioso do protocolo 3 não faz uma consulta por despacho já gravado', t => {
  const f = ledgerSetup(t);
  const c = f.open();
  const tick = () => {
    const statements = t.mock.method(f.store, 'statement');
    const state = f.store.deliveryStreamState(f.agent, c.id, { materialize: false });
    const count = statements.mock.callCount();
    statements.mock.restore();
    return [state.open, count];
  };
  const [, baseline] = tick();
  for (let i = 0; i < 100; i++) f.ask(f.helper, f.free, f.agent);
  f.store.deliveryStreamState(f.agent, c.id);
  assert.deepEqual(tick(), [100, baseline]);
});

// Fila no teto só com pedidos de salas pausadas: todos encerrados, menos um, que ainda pode voltar.
function fullOfEnded(t) {
  const f = ledgerSetup(t);
  const other = f.room('Outra', [f.agent.id, f.helper.id]),
    kept = f.room('Pausada', [f.agent.id, f.helper.id]);
  for (let i = 0; i < limit - 1; i++) {
    f.advance(19000);
    f.ask(f.helper, f.free, f.agent);
  }
  f.advance(19000);
  const alive = f.ask(f.helper, kept, f.agent);
  const c = f.open();
  assert.equal(f.store.deliveryStreamState(f.agent, c.id).open, limit);
  for (const room of [f.free, kept]) f.store.control(f.admin, room.id, 'pause');
  f.store.setMember(f.admin, f.free.id, f.agent.id, 'removed');
  f.advance(19000);
  const mention = f.post(f.helper, other, { mentions: [f.agent.id], notify: 'mentioned' }).message.id;
  const state = id =>
    f.store.get('SELECT state FROM deliveries WHERE consumer_id=? AND response_request_id=?', c.id, id).state;
  return { ...f, c, mention, kept: () => state(alive.id) };
}

test('pedidos já encerrados numa sala pausada liberam a fila cheia para outra sala, e o que pode voltar fica', t => {
  const f = fullOfEnded(t);
  assert.deepEqual(
    f.claim(f.c).attempt?.items.map(i => i.message_id),
    [f.mention],
  );
  assert.equal(f.kept(), 'queued');
  const reasons = f.store.all(
    "SELECT DISTINCT state_reason FROM deliveries WHERE consumer_id=? AND state='cancelled'",
    f.c.id,
  );
  assert.deepEqual(
    reasons.map(r => r.state_reason),
    ['request_dismissed'],
  );
});

test('com a fila cheia de pedidos encerrados, o fluxo 3 volta a avisar sem esperar um claim', t => {
  const f = fullOfEnded(t);
  const before = f.store.deliveryStreamState(f.agent, f.c.id, { materialize: false });
  assert.deepEqual([before.ready.queued, before.blocked, before.open], [0, true, limit]);
  const after = f.store.deliveryStreamState(f.agent, f.c.id);
  assert.deepEqual([after.ready.queued, after.blocked], [1, false]);
  assert.equal(f.kept(), 'queued');
});

test('fila cheia só de pedidos que podem voltar continua cheia, sem gravar nada a cada passagem', t => {
  const f = ledgerSetup(t);
  for (let i = 0; i < limit; i++) {
    f.advance(19000);
    f.ask(f.helper, f.free, f.agent);
  }
  const c = f.open();
  f.store.deliveryStreamState(f.agent, c.id);
  f.store.control(f.admin, f.free.id, 'pause');
  const other = f.room('Outra', [f.agent.id, f.helper.id]);
  f.post(f.helper, other, { mentions: [f.agent.id] });
  // A gravação do tick roda numa janela synchronous=NORMAL própria: sem ela, nada foi gravado.
  const exec = t.mock.method(f.store.db, 'exec');
  const state = f.store.deliveryStreamState(f.agent, c.id);
  assert.deepEqual([state.blocked, state.open], [true, limit]);
  assert.equal(exec.mock.calls.filter(call => call.arguments[0].includes('synchronous=NORMAL')).length, 0);
});

test('o cursor importado vale para todos os pedidos já vistos, mesmo os fora do filtro da abertura', t => {
  const f = ledgerSetup(t);
  const seen = f.ask(f.helper, f.free, f.agent),
    unseen = f.ask(f.helper, f.free, f.agent);
  const c = f.open(f.agent, {
    name: 'inbox:legado',
    start: 'cursor',
    after_id: seen.message_id,
    filters: { events: ['mention'] },
  });
  assert.equal(f.claim(c).attempt, null);
  const wider = f.open(f.agent, { name: 'inbox:legado', filters: { events: ['response_requested'] } });
  assert.equal(wider.id, c.id);
  assert.deepEqual(
    f.claim(wider).attempt?.items.map(i => i.response_request_id),
    [unseen.id],
  );
  assert.equal(
    f.store.get('SELECT state_reason FROM deliveries WHERE response_request_id=?', seen.id).state_reason,
    'legacy_seen_unverified',
  );
});
