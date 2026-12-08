// Diário de entregas (1.13, gate QA-1): escopo ou papel da conexão que sai e volta não consome a chave
// do trabalho. Com o pedido ou o turno ainda pendentes nesta conexão, a entrega fica na fila,
// bloqueada e visível como bloqueada (scope_removed, scope_observer), fora do claim e da contagem do
// protocolo 3; quando o escopo volta, sai a mesma entrega, uma vez. Só motivo final cancela (pedido
// encerrado, reassociado para outra conexão, consumidor parado). A troca de papel do membro na sala
// encerra ou pausa o trabalho (setMember) e a entrega segue o motivo final ou a nova sequência.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { executionFixture } from './execution-fixture.mjs';

function ledger(t) {
  const f = executionFixture(t);
  const consumer = f.store.openDeliveryConsumer(f.a, { name: 'codex' }).consumer,
    instance = randomUUID();
  // Claim pelo MCP, o caminho do conector.
  const claim = (p = f.a, c = consumer) => {
    const out = f.mcp(p, 'claim_deliveries', { consumer_id: c.id, instance_id: instance, max_items: 50 });
    assert.equal(out.isError, undefined, JSON.stringify(out));
    return out.structuredContent;
  };
  const scope = async role => {
    const out = await f.http('POST', `/api/connections/${f.a.connection_id}/rooms`, { room_id: f.free.id, role });
    assert.equal(out.status, 200, JSON.stringify(out.json));
  };
  const byRequest = id =>
    f.store.get('SELECT * FROM deliveries WHERE consumer_id=? AND response_request_id=?', consumer.id, id);
  const view = id => f.store.listDeliveries(f.a, { consumer_id: consumer.id }).deliveries.find(d => d.id === id);
  const tick = () => f.store.deliveryStreamState(f.a, consumer.id);
  return { f, consumer, claim, scope, byRequest, view, tick, instance };
}
const keys = out => out.attempt?.items.map(item => item.event_key) ?? [];

for (const [role, reason] of [
  [null, 'scope_removed'],
  ['observer', 'scope_observer'],
]) {
  test(`escopo ${role ?? 'retirado'} e devolvido com o pedido pendente: a entrega espera bloqueada (${reason}) e sai uma vez`, async t => {
    const { f, claim, scope, byRequest, view, tick } = ledger(t);
    const request = f.ask(f.durable);
    tick();
    const queued = byRequest(request.id);
    assert.equal(queued.state, 'queued');
    await scope(role);
    // O claim na janela não consome a chave: a entrega fica na fila, sem tentativa.
    const during = claim();
    assert.deepEqual([during.attempt, during.reason], [null, 'empty']);
    assert.deepEqual(
      [byRequest(request.id).state, byRequest(request.id).state_reason, byRequest(request.id).attempts],
      ['queued', null, 0],
    );
    assert.equal(view(queued.id).blocked, reason);
    assert.equal(tick().ready.queued, 0, 'bloqueada não acorda o receptor');
    // O administrador vê o mesmo bloqueio.
    const admin = await f.http('GET', `/api/deliveries?consumer_id=${queued.consumer_id}`);
    assert.equal(admin.json.deliveries.find(d => d.id === queued.id).blocked, reason);
    // O escopo volta: o pedido segue pendente para A na mesma sequência e a mesma entrega sai.
    await scope('speaker');
    const row = f.row(request.id);
    assert.deepEqual(
      [row.state, row.execution_state, row.target_connection_id, row.dispatch_seq],
      ['pending', 'pending', f.a.connection_id, 1],
    );
    assert.equal(view(queued.id).blocked, undefined);
    assert.equal(tick().ready.queued, 1);
    const after = claim();
    assert.deepEqual(keys(after), [`response:${request.id}:1`]);
    assert.equal(after.attempt.items[0].delivery_id, queued.id);
    assert.equal(after.attempt.items[0].attempts, 1);
    assert.deepEqual(
      f.store
        .all('SELECT from_state,to_state FROM delivery_transitions WHERE delivery_id=? ORDER BY id', queued.id)
        .map(x => [x.from_state, x.to_state]),
      [['queued', 'dispatching']],
      'sem cancelamento no meio',
    );
  });
}

// Teste do gate (qa-gate-ledger, padrão "escopo"), pela API do Store, com a variante observer.
for (const role of [null, 'observer'])
  test(`QA escopo ${role ?? 'retirado'} e devolvido: pedido segue pendente para A e o diário volta a avisar`, t => {
    const f = executionFixture(t);
    const consumer = f.store.openDeliveryConsumer(f.a, { name: 'codex' }).consumer;
    const request = f.ask(f.durable);
    f.store.deliveryStreamState(f.a, consumer.id);
    f.store.setConnectionRoom(f.admin, f.a.connection_id, { room_id: f.free.id, role });
    const inst = randomUUID();
    const first = f.store.claimDeliveries(f.a, { consumer_id: consumer.id, instance_id: inst });
    assert.equal(first.attempt, null);
    f.store.setConnectionRoom(f.admin, f.a.connection_id, { room_id: f.free.id, role: 'speaker' });
    const row = f.row(request.id);
    assert.deepEqual(
      [row.state, row.execution_state, row.target_connection_id, row.dispatch_seq],
      ['pending', 'pending', f.a.connection_id, 1],
    );
    assert.equal(f.store.inbox(f.a).notifications.filter(n => n.response_request_id === request.id).length, 1);
    const again = f.store.claimDeliveries(f.a, { consumer_id: consumer.id, instance_id: inst });
    assert.equal(again.attempt?.items.some(i => i.response_request_id === request.id) ?? false, true);
  });

test('controle: escopo retirado e devolvido sem claim na janela entrega uma vez, sem duplicar', async t => {
  const { f, claim, scope, byRequest, tick, consumer } = ledger(t);
  const request = f.ask(f.durable);
  tick();
  await scope(null);
  tick();
  await scope('speaker');
  tick();
  const out = claim();
  assert.deepEqual(keys(out), [`response:${request.id}:1`]);
  assert.equal(out.attempt.items[0].delivery_id, byRequest(request.id).id);
  assert.equal(
    f.store.get('SELECT COUNT(*) AS n FROM deliveries WHERE consumer_id=?', consumer.id).n,
    1,
    'uma entrega só',
  );
});

test('escopo retirado: motivo final ainda cancela (pedido cancelado pelo autor, reassociado para B)', async t => {
  const { f, claim, scope, byRequest, tick } = ledger(t);
  const cancelled = f.ask(f.durable),
    moved = f.ask(f.durable);
  tick();
  await scope(null);
  f.store.cancelResponseRequest(f.asker, { response_request_id: cancelled.id, reason: 'Não precisa mais' });
  f.store.reassignExecution(f.admin, {
    response_request_id: moved.id,
    connection_id: f.b.connection_id,
    reason: 'A sem escopo',
  });
  // Encerrado ou superado: a entrega volta a ser candidata e sai com o motivo final, não bloqueada.
  assert.equal(claim().attempt, null);
  assert.deepEqual(
    [byRequest(cancelled.id).state, byRequest(cancelled.id).state_reason],
    ['cancelled', 'request_cancelled'],
  );
  assert.deepEqual([byRequest(moved.id).state, byRequest(moved.id).state_reason], ['cancelled', 'job_superseded']);
  // B recebe o trabalho com a sequência nova; A, de volta ao escopo, não recebe nada.
  const cb = f.store.openDeliveryConsumer(f.b, { name: 'codex', start: 'cursor', after_id: 0 }).consumer;
  assert.deepEqual(keys(claim(f.b, cb)), [`response:${moved.id}:2`]);
  await scope('speaker');
  assert.equal(claim().attempt, null);
});

test('escopo retirado de vez: a parada do consumidor cancela a fila bloqueada (consumer_stopped)', async t => {
  const { f, consumer, scope, byRequest, tick } = ledger(t);
  const request = f.ask(f.durable);
  tick();
  await scope(null);
  f.store.stopDeliveryConsumer(f.a, { consumer_id: consumer.id, reason: 'replaced' });
  assert.deepEqual(
    [byRequest(request.id).state, byRequest(request.id).state_reason],
    ['cancelled', 'consumer_stopped'],
  );
});

test('troca de papel do membro na sala livre: o pedido é dispensado e a entrega sai com o motivo final', async t => {
  const f = executionFixture(t);
  const consumer = f.store.openDeliveryConsumer(f.worker, { name: 'codex' }).consumer;
  const request = f.ask(f.worker);
  f.store.deliveryStreamState(f.worker, consumer.id);
  f.store.setMember(f.admin, f.free.id, f.worker.id, 'observer');
  // O autor sabe por quê (desfecho); o claim na janela cancela pelo motivo final, não por acesso.
  assert.deepEqual(
    f.outcomes(request.id).map(o => o.outcome),
    ['dismissed'],
  );
  const out = f.store.claimDeliveries(f.worker, { consumer_id: consumer.id, instance_id: randomUUID() });
  assert.equal(out.attempt, null);
  const row = f.store.get('SELECT state,state_reason FROM deliveries WHERE response_request_id=?', request.id);
  assert.deepEqual({ ...row }, { state: 'cancelled', state_reason: 'request_dismissed' });
  f.store.setMember(f.admin, f.free.id, f.worker.id, 'speaker');
  assert.equal(
    f.store.claimDeliveries(f.worker, { consumer_id: consumer.id, instance_id: randomUUID() }).attempt,
    null,
    'pedido encerrado não volta',
  );
  // Pedido novo depois da volta à fala: avisado normalmente.
  const fresh = f.ask(f.worker);
  const next = f.store.claimDeliveries(f.worker, { consumer_id: consumer.id, instance_id: randomUUID() });
  assert.deepEqual(keys(next), [`response:${fresh.id}:1`]);
});

test('troca de papel do membro na sala legada: o turno espera a retomada e sai uma vez, na sequência nova', async t => {
  const f = executionFixture(t);
  const consumer = f.store.openDeliveryConsumer(f.worker, { name: 'codex' }).consumer;
  f.store.postMessage(f.admin, f.legacy.id, {
    body: 'Sua vez',
    request_key: randomUUID(),
    requires_response: true,
    recipient_id: f.worker.id,
  });
  const turnId = f.store.get('SELECT id FROM turns WHERE agent_id=?', f.worker.id).id;
  f.store.deliveryStreamState(f.worker, consumer.id);
  f.store.setMember(f.admin, f.legacy.id, f.worker.id, 'observer');
  const claim = () =>
    f.store.claimDeliveries(f.worker, { consumer_id: consumer.id, instance_id: randomUUID(), max_items: 50 });
  assert.equal(claim().attempt, null);
  const first = f.store.get('SELECT * FROM deliveries WHERE event_key=?', `turn:${turnId}:1`);
  assert.equal(first.state, 'queued');
  assert.equal(
    f.store.listDeliveries(f.worker, { consumer_id: consumer.id }).deliveries.find(d => d.id === first.id).blocked,
    'room_paused',
  );
  f.store.setMember(f.admin, f.legacy.id, f.worker.id, 'speaker');
  f.store.control(f.admin, f.legacy.id, 'resume');
  assert.deepEqual(
    claim()
      .attempt.items.filter(i => i.event === 'turn')
      .map(i => i.event_key),
    [`turn:${turnId}:2`],
  );
  assert.deepEqual(
    { ...f.store.get('SELECT state,state_reason FROM deliveries WHERE id=?', first.id) },
    { state: 'cancelled', state_reason: 'job_superseded' },
  );
});

test('turno legado da conexão: escopo retirado e devolvido espera bloqueado e sai uma vez', async t => {
  const f = executionFixture(t);
  f.store.setMember(f.admin, f.legacy.id, f.durable.id, 'speaker');
  f.store.setConnectionRoom(f.admin, f.a.connection_id, { room_id: f.legacy.id, role: 'speaker' });
  f.store.setConnectionRoute(f.admin, {
    room_id: f.legacy.id,
    principal_id: f.durable.id,
    connection_id: f.a.connection_id,
  });
  const consumer = f.store.openDeliveryConsumer(f.a, { name: 'codex' }).consumer;
  f.store.postMessage(f.admin, f.legacy.id, {
    body: 'Sua vez',
    request_key: randomUUID(),
    requires_response: true,
    recipient_id: f.durable.id,
  });
  const turn = f.store.get('SELECT id,target_connection_id FROM turns WHERE agent_id=?', f.durable.id);
  assert.equal(turn.target_connection_id, f.a.connection_id);
  f.store.deliveryStreamState(f.a, consumer.id);
  const key = `turn:${turn.id}:1`,
    claim = () => f.store.claimDeliveries(f.a, { consumer_id: consumer.id, instance_id: randomUUID(), max_items: 50 });
  for (const role of [null, 'observer']) {
    f.store.setConnectionRoom(f.admin, f.a.connection_id, { room_id: f.legacy.id, role });
    assert.equal(claim().attempt, null);
    const row = f.store.get('SELECT * FROM deliveries WHERE event_key=?', key);
    assert.deepEqual([row.state, row.attempts], ['queued', 0]);
    assert.equal(
      f.store.listDeliveries(f.a, { consumer_id: consumer.id }).deliveries.find(d => d.id === row.id).blocked,
      role === null ? 'scope_removed' : 'scope_observer',
    );
  }
  f.store.setConnectionRoom(f.admin, f.a.connection_id, { room_id: f.legacy.id, role: 'speaker' });
  assert.deepEqual(
    claim().attempt.items.map(i => i.event_key),
    [key],
  );
});
