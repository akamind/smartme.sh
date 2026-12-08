// Diário de entregas na 1.13.1 (frente A): limite de requeue por entrega, parada do consumidor que
// vence a tentativa aberta, abandono automático na poda e o alerta de crescimento da linha horária.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dispatchMcp } from '../src/mcp.mjs';
import { deliveryContract } from '../src/contracts.mjs';
import { ledgerSetup as setup } from './ledger-harness.mjs';

const call = (store, p, name, args) =>
  dispatchMcp(store, p, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }).result;

// Assume a única entrega pronta e a deixa uncertain (relato dentro do prazo).
function toUncertain(f, consumer) {
  const { attempt } = f.claim(consumer);
  assert(attempt, 'a entrega volta a ser assumida');
  f.report(attempt, 'uncertain', { error_code: 'timeout' });
  return attempt.items[0].delivery_id;
}

test('requeue: até 3 voltas à fila por entrega; a quarta recusa com 409 requeue_limit_reached (Store, MCP e HTTP)', async t => {
  const f = setup(t);
  const consumer = f.open();
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const id = toUncertain(f, consumer);
  const resolve = (p, reason, decision = 'requeue') =>
    f.store.resolveDelivery(p, { delivery_id: id, decision, reason });
  assert.equal(deliveryContract.limits.requeueLimit, 3);
  for (let round = 1; round <= 3; round++) {
    const out = resolve(f.agent, 'Volta ' + round);
    assert.deepEqual([out.delivery.state, out.delivery.requeue_count], ['queued', round]);
    // Repetir a mesma decisão é duplicate e não conta outra volta.
    assert.deepEqual([resolve(f.agent, 'Volta ' + round).duplicate, f.row(id).state], [true, 'queued']);
    assert.equal(toUncertain(f, consumer), id);
  }
  assert.equal(f.store.listDeliveries(f.agent, { consumer_id: consumer.id }).deliveries[0].requeue_count, 3);
  assert.throws(() => resolve(f.agent, 'Volta 4'), {
    status: 409,
    code: 'requeue_limit_reached',
    message: /já voltou à fila 3 vezes/,
  });
  const mcp = call(f.store, f.agent, 'resolve_delivery', { delivery_id: id, decision: 'requeue', reason: 'Pelo MCP' });
  assert.deepEqual([mcp.isError, mcp.structuredContent.error], [true, { code: 'requeue_limit_reached' }]);
  const http = await f.asAdmin('POST', `/api/deliveries/${id}/resolve`, { decision: 'requeue', reason: 'Painel' });
  assert.deepEqual([http.status, http.json.code], [409, 'requeue_limit_reached']);
  const admin = await f.asAdmin('GET', `/api/deliveries?consumer_id=${consumer.id}`);
  assert.deepEqual(
    admin.json.deliveries.map(d => [d.state, d.requeue_count]),
    [['uncertain', 3]],
  );
  assert.equal(
    f.transitions(id).filter(tr => tr.from_state === 'uncertain' && tr.to_state === 'queued').length,
    3,
    'nenhuma transição da recusa',
  );
  // A entrega segue resolvível pelas outras decisões.
  assert.equal(resolve(f.admin, 'Desisto', 'abandon').delivery.state, 'cancelled');
});

test('requeue: a contagem é por entrega; outra entrega do mesmo consumidor começa do zero', async t => {
  const f = setup(t);
  const consumer = f.open();
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const first = toUncertain(f, consumer);
  for (let round = 1; round <= 3; round++) {
    f.store.resolveDelivery(f.agent, { delivery_id: first, decision: 'requeue', reason: 'Volta ' + round });
    toUncertain(f, consumer);
  }
  f.store.resolveDelivery(f.agent, { delivery_id: first, decision: 'abandon', reason: 'Fim' });
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const second = toUncertain(f, consumer);
  assert.notEqual(second, first);
  const out = f.store.resolveDelivery(f.agent, { delivery_id: second, decision: 'requeue', reason: 'Primeira' });
  assert.deepEqual([out.delivery.state, out.delivery.requeue_count], ['queued', 1]);
});

const DAY = 86400000;

test('parada: a tentativa aberta vence na hora em stop, encerramento da conexão e sessão convertida', async t => {
  const f = setup(t);
  // stop_delivery_consumer: dispatching → uncertain (consumer_stopped), na tentativa, sem ator.
  const consumer = f.open();
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const { attempt } = f.claim(consumer, f.agent, { lease_ms: 600000 });
  const id = attempt.items[0].delivery_id;
  f.store.stopDeliveryConsumer(f.agent, { consumer_id: consumer.id, reason: 'user' });
  assert.deepEqual([f.row(id).state, f.row(id).state_reason], ['uncertain', 'consumer_stopped']);
  assert.deepEqual(f.transitions(id).at(-1), {
    from_state: 'dispatching',
    to_state: 'uncertain',
    reason: 'consumer_stopped',
    attempt_id: attempt.id,
    actor_id: null,
  });
  assert.equal(f.store.get("SELECT COUNT(*) AS n FROM delivery_attempts WHERE state='open'").n, 0);
  // Encerrar a própria conexão (close_session): connection_ended, sem esperar o prazo de 10 min.
  const durable = f.durableAgent('Permanente');
  f.store.setMember(f.admin, f.free.id, durable.id, 'speaker');
  const connection = f.connect(durable, [{ room_id: f.free.id, role: 'speaker' }]);
  f.store.setConnectionRoute(f.admin, {
    room_id: f.free.id,
    principal_id: durable.id,
    connection_id: connection.connection_id,
  });
  const durableConsumer = f.open(connection);
  f.post(f.helper, f.free, { mentions: [durable.id], notify: 'mentioned' });
  const inFlight = f.claim(durableConsumer, connection, { lease_ms: 600000 });
  f.store.closeSession(connection);
  const closed = f.row(inFlight.attempt.items[0].delivery_id);
  assert.deepEqual([closed.state, closed.state_reason], ['uncertain', 'connection_ended']);
  assert.equal(f.store.get('SELECT state FROM delivery_attempts WHERE id=?', inFlight.attempt.id).state, 'expired');
  // Sessão convertida em permanente: consumer_stopped.
  const helperConsumer = f.open(f.helper);
  f.post(f.agent, f.free, { mentions: [f.helper.id], notify: 'mentioned' });
  const helperAttempt = f.claim(helperConsumer, f.helper, { lease_ms: 600000 });
  f.store.updatePrincipal(f.admin, f.helper.id, { identity_mode: 'durable' });
  const converted = f.row(helperAttempt.attempt.items[0].delivery_id);
  assert.deepEqual([converted.state, converted.state_reason], ['uncertain', 'consumer_stopped']);
  assert.equal(f.store.get("SELECT COUNT(*) AS n FROM delivery_attempts WHERE state='open'").n, 0);
});

test('poda: incerteza de consumidor parado há mais de 14 dias é abandonada pelo sistema e segue a regra das terminais', async t => {
  const f = setup(t);
  const stopped = f.open(),
    active = f.open();
  for (let i = 0; i < 2; i++) f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const { attempt } = f.claim(stopped, f.agent, { lease_ms: 10000 });
  const kept = f.claim(active, f.agent, { lease_ms: 10000 });
  f.report(kept.attempt, 'uncertain');
  f.store.stopDeliveryConsumer(f.agent, { consumer_id: stopped.id, reason: 'destination_closed' });
  const ids = attempt.items.map(item => item.delivery_id),
    activeIds = kept.attempt.items.map(item => item.delivery_id);
  assert.equal(ids.length, 2);
  // No limite exato de 14 dias, nada muda; o consumidor ativo nunca entra na regra.
  f.advance(14 * DAY);
  assert.equal(f.store.retention().deliveries_abandoned, 0);
  assert(ids.every(id => f.row(id).state === 'uncertain'));
  f.advance(1);
  const settled = f.store.retention({ batchSize: 1 });
  assert.deepEqual([settled.deliveries_abandoned, settled.more], [1, true], 'em lotes, com more');
  assert.equal(f.store.retention().deliveries_abandoned, 1);
  for (const id of ids) {
    assert.deepEqual(
      [f.row(id).state, f.row(id).state_reason, f.row(id).finished_at],
      ['cancelled', 'abandoned_after_stop', f.now()],
    );
    assert.deepEqual(f.transitions(id).at(-1), {
      from_state: 'uncertain',
      to_state: 'cancelled',
      reason: 'abandoned_after_stop',
      attempt_id: null,
      actor_id: null,
    });
  }
  assert(
    activeIds.every(id => f.row(id).state === 'uncertain'),
    'a incerteza do consumidor ativo continua com quem decide',
  );
  // Depois, a regra das terminais: sai 14 dias depois do abandono, e a tentativa sem itens também.
  f.advance(14 * DAY);
  assert.equal(f.store.retention().deliveries, 0);
  f.advance(1);
  const pruned = f.store.retention();
  assert.deepEqual([pruned.deliveries, pruned.delivery_attempts], [2, 1]);
  assert.equal(f.rows(stopped).length, 0);
  assert.equal(f.rows(active).length, 2);
});

test('poda: tentativa aberta de consumidor parado antes da 1.13.1 vence com consumer_stopped e depois é abandonada', async t => {
  const f = setup(t);
  const consumer = f.open();
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const { attempt } = f.claim(consumer, f.agent, { lease_ms: 600000 });
  // Como a 1.13.0 deixava: consumidor parado e a tentativa ainda aberta, com o item em voo.
  f.store.run(
    "UPDATE delivery_consumers SET state='stopped',stop_reason='user',stopped_at=?,updated_at=? WHERE id=?",
    f.now(),
    f.now(),
    consumer.id,
  );
  const id = attempt.items[0].delivery_id;
  assert.equal(f.row(id).state, 'dispatching');
  assert.equal(f.store.retention().deliveries_abandoned, 0);
  assert.deepEqual([f.row(id).state, f.row(id).state_reason], ['uncertain', 'consumer_stopped']);
  assert.equal(f.store.get('SELECT state FROM delivery_attempts WHERE id=?', attempt.id).state, 'expired');
  f.advance(14 * DAY + 1);
  assert.equal(f.store.retention().deliveries_abandoned, 1);
  assert.equal(f.row(id).state_reason, 'abandoned_after_stop');
});

// QA-1131-02: a desativação pelo administrador não para os consumidores da identidade de sessão, porque
// Reativar devolve a validade ao mesmo token (o receptor volta ao mesmo consumidor). Sem claim nem
// listagem, a tentativa aberta ficava open e os itens dispatching para sempre, sem alerta. Desde a 1.13.2
// (F2), close_session para os consumidores da sessão na hora (tests/session-close-consumers.test.mjs);
// a poda por lease_expired fica para a identidade desativada e para qualquer consumidor ativo.
test('poda: tentativa de prazo vencido de consumidor ativo vence com lease_expired (identidade desativada)', async t => {
  const f = setup(t);
  const disabled = f.sessionAgent('Desativada'),
    other = f.sessionAgent('Ativa');
  for (const p of [disabled, other]) f.store.setMember(f.admin, f.free.id, p.id, 'speaker');
  const consumers = [f.open(disabled), f.open(other)];
  f.post(f.helper, f.free, { mentions: [disabled.id, other.id], notify: 'mentioned' });
  const attempts = [
    f.claim(consumers[0], disabled, { lease_ms: 10000 }).attempt,
    f.claim(consumers[1], other, { lease_ms: 10000 }).attempt,
  ];
  const ids = attempts.map(attempt => attempt.items[0].delivery_id);
  f.store.updatePrincipal(f.admin, disabled.id, { enabled: false });
  assert.equal(f.consumerRow(consumers[0]).state, 'active', 'a desativação não para o consumidor');
  // Dentro do prazo, nada muda: um relato ainda pode chegar.
  f.advance(9999);
  f.store.retention();
  assert(ids.every(id => f.row(id).state === 'dispatching'));
  f.advance(1);
  f.store.retention();
  attempts.forEach((attempt, i) => {
    assert.deepEqual([f.row(ids[i]).state, f.row(ids[i]).state_reason], ['uncertain', 'lease_expired']);
    assert.deepEqual(f.transitions(ids[i]).at(-1), {
      from_state: 'dispatching',
      to_state: 'uncertain',
      reason: 'lease_expired',
      attempt_id: attempt.id,
      actor_id: null,
    });
    assert.equal(f.store.get('SELECT state FROM delivery_attempts WHERE id=?', attempt.id).state, 'expired');
    assert.equal(f.consumerRow(consumers[i]).state, 'active', 'o consumidor continua o mesmo');
  });
  // A linha horária vê a incerteza e, depois de 24 h, sobe a warn: a decisão fica com o administrador.
  f.advance(DAY);
  const stats = f.store.deliveryStats();
  assert.deepEqual([stats.open_attempts, stats.uncertain_over_24h, stats.level], [0, 2, 'warn']);
  // Reativada, a identidade volta ao mesmo consumidor.
  f.store.updatePrincipal(f.admin, disabled.id, { enabled: true });
  assert.equal(f.claim(consumers[0], f.store.authenticateToken(disabled.token)).attempt, null);
});

// QA-1131-03: a busca das tentativas abertas de consumidores parados ordenava por started_at e varria
// delivery_attempts inteira pelo índice de tempo (cerca de 100 ms com 500 mil tentativas, em todo lote).
test('poda: as tentativas abertas saem pelos índices parciais, sem varrer delivery_attempts', async t => {
  const f = setup(t);
  const seen = [],
    statement = f.store.statement.bind(f.store);
  t.mock.method(f.store, 'statement', sql => {
    seen.push(sql);
    return statement(sql);
  });
  f.store.tx(() => f.store.settleStoppedDeliveries(f.now(), 100));
  t.mock.restoreAll();
  const plans = [...new Set(seen)]
    .filter(sql => /^\s*SELECT/i.test(sql) && /\bdelivery_attempts\b/.test(sql))
    .map(sql => ({
      sql,
      plan: f.store.db
        .prepare('EXPLAIN QUERY PLAN ' + sql)
        .all()
        .map(row => row.detail),
    }));
  assert(plans.length > 0);
  for (const { sql, plan } of plans) {
    for (const step of plan) assert.doesNotMatch(step, /^SCAN (a|delivery_attempts)\b/, sql);
    assert(
      plan.some(step => /USING (COVERING )?INDEX delivery_attempts_(one_open|lease)\b/.test(step)),
      sql + '\n' + plan.join('\n'),
    );
  }
});

test('linha horária: incerteza de consumidor parado conta à parte e não eleva o nível', async t => {
  const f = setup(t);
  const stopped = f.open(),
    active = f.open();
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  f.claim(stopped, f.agent, { lease_ms: 10000 });
  f.store.stopDeliveryConsumer(f.agent, { consumer_id: stopped.id, reason: 'user' });
  f.advance(2 * DAY);
  let stats = f.store.deliveryStats();
  assert.deepEqual(
    [stats.level, stats.deliveries.uncertain, stats.uncertain_over_24h, stats.uncertain_stopped_consumers],
    ['info', 1, 0, 1],
  );
  // A incerteza do consumidor ativo com mais de 24 h segue levando a warn.
  const { attempt } = f.claim(active, f.agent, { lease_ms: 10000 });
  f.report(attempt, 'uncertain');
  f.advance(DAY);
  stats = f.store.deliveryStats();
  assert.deepEqual(
    [stats.level, stats.deliveries.uncertain, stats.uncertain_over_24h, stats.uncertain_stopped_consumers],
    ['warn', 2, 1, 1],
  );
});

// Entregas e tentativas plantadas direto (criação em massa sem 5000 publicações), com o instante dado;
// items: itens por tentativa (item_count, de 1 a 50).
function plant(f, consumer, { deliveries = 0, attempts = 0, items = 1, at = f.now() }) {
  f.store.tx(() => {
    for (let i = 0; i < deliveries; i++)
      f.store.run(
        `INSERT INTO deliveries(id,consumer_id,event_key,event,room_id,message_id,reference,state,state_reason,queued_at,
        updated_at,finished_at) VALUES(?,?,?,'room_activity',?,1,'{}','cancelled','superseded_by_newer',?,?,?)`,
        randomUUID(),
        consumer.id,
        'plantada:' + randomUUID(),
        f.free.id,
        at,
        at,
        at,
      );
    for (let i = 0; i < attempts; i++)
      f.store.run(
        `INSERT INTO delivery_attempts(id,consumer_id,holder_key,instance_id,state,outcome,item_count,started_at,
        lease_expires_at,reported_at) VALUES(?,?,'h','i','reported','not_sent',?,?,?,?)`,
        randomUUID(),
        consumer.id,
        items,
        at,
        at + 10000,
        at,
      );
  });
}

test('linha horária: vínculos que mais criaram entregas e tentativas na última hora, só com ids', async t => {
  const f = setup(t);
  const consumer = f.open(),
    helperConsumer = f.open(f.helper);
  for (let i = 0; i < 3; i++) f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const { attempt } = f.claim(consumer, f.agent, { max_items: 50 });
  f.report(attempt, 'accepted', { evidence: 'local_write' });
  f.post(f.agent, f.free, { mentions: [f.helper.id], notify: 'mentioned' });
  f.claim(helperConsumer, f.helper);
  // Fora da janela: criado há exatamente uma hora não conta.
  plant(f, consumer, { deliveries: 7, attempts: 7, at: f.now() - 3600000 });
  const stats = f.store.deliveryStats();
  assert.equal(stats.level, 'info');
  assert.deepEqual(stats.bond_hourly_limit, { deliveries: 5000, attempts: 5000, items: 50000 });
  assert.equal(stats.bonds_over_hourly_limit, 0);
  assert.deepEqual(stats.top_bonds_last_hour, [
    { principal_id: f.agent.id, connection_id: null, deliveries: 3, attempts: 1, items: 3 },
    { principal_id: f.helper.id, connection_id: null, deliveries: 1, attempts: 1, items: 1 },
  ]);
  assert.deepEqual(stats.created_last_hour, { deliveries: 4, attempts: 2, items: 4 });
  const text = JSON.stringify(stats);
  assert.doesNotMatch(text, /Mensagem |Agente|Ajudante/, 'só ids, sem nome nem conteúdo');
});

test('linha horária: warn quando um vínculo passa de 5000 entregas ou 5000 tentativas por hora; até 5 listados', async t => {
  const f = setup(t);
  const { deliveries: maxDeliveries, attempts: maxAttempts, top } = deliveryContract.limits.growthAlert;
  assert.deepEqual([maxDeliveries, maxAttempts, top], [5000, 5000, 5]);
  const consumer = f.open();
  // No limite exato, ainda info.
  plant(f, consumer, { deliveries: maxDeliveries, attempts: maxAttempts });
  let stats = f.store.deliveryStats();
  assert.deepEqual([stats.level, stats.bonds_over_hourly_limit], ['info', 0]);
  plant(f, consumer, { deliveries: 1 });
  stats = f.store.deliveryStats();
  assert.deepEqual([stats.level, stats.bonds_over_hourly_limit], ['warn', 1]);
  assert.deepEqual(stats.top_bonds_last_hour[0], {
    principal_id: f.agent.id,
    connection_id: null,
    deliveries: maxDeliveries + 1,
    attempts: maxAttempts,
    items: maxAttempts,
  });
  // Só tentativas acima do limite (giro de claim), em outro vínculo: conexão permanente, com o id dela.
  const durable = f.durableAgent('Permanente');
  f.store.setMember(f.admin, f.free.id, durable.id, 'speaker');
  const connection = f.connect(durable, [{ room_id: f.free.id, role: 'speaker' }]),
    durableConsumer = f.open(connection);
  plant(f, durableConsumer, { attempts: maxAttempts + 10 });
  stats = f.store.deliveryStats();
  // A ordem é pela razão ao limite: 5010 tentativas passam à frente de 5001 entregas.
  assert.equal(stats.bonds_over_hourly_limit, 2);
  assert.deepEqual(stats.top_bonds_last_hour[0], {
    principal_id: durable.id,
    connection_id: connection.connection_id,
    deliveries: 0,
    attempts: maxAttempts + 10,
    items: maxAttempts + 10,
  });
  // Uma hora depois, a janela esvazia e o nível volta a info.
  f.advance(3600000);
  stats = f.store.deliveryStats();
  assert.deepEqual([stats.level, stats.bonds_over_hourly_limit, stats.top_bonds_last_hour], ['info', 0, []]);
  // Até 5 vínculos na linha, os maiores primeiro.
  const agents = Array.from({ length: 6 }, (_, i) => f.sessionAgent('Volume ' + i));
  agents.forEach((p, i) => plant(f, f.open(p), { deliveries: 10 * (i + 1) }));
  stats = f.store.deliveryStats();
  assert.deepEqual(
    stats.top_bonds_last_hour.map(bond => [bond.principal_id, bond.deliveries]),
    agents
      .map((p, i) => [p.id, 10 * (i + 1)])
      .reverse()
      .slice(0, 5),
  );
  assert.equal(stats.created_last_hour.deliveries, 210);
});

// SEG-1131-04: a contagem por tentativas deixava passar até 50 itens por tentativa como um só (5000
// tentativas de 50 itens, cerca de 250 mil linhas de itens por hora, ficavam em info).
test('linha horária: warn quando um vínculo passa de 50000 itens de tentativa por hora, abaixo das 5000 tentativas', async t => {
  const f = setup(t);
  const { items: maxItems, attempts: maxAttempts } = deliveryContract.limits.growthAlert;
  assert.equal(maxItems, 50000);
  const consumer = f.open();
  // 1000 tentativas de 50 itens: no limite exato de itens, ainda info.
  plant(f, consumer, { attempts: 1000, items: 50 });
  let stats = f.store.deliveryStats();
  assert.deepEqual([stats.level, stats.bonds_over_hourly_limit], ['info', 0]);
  assert.deepEqual(stats.created_last_hour, { deliveries: 0, attempts: 1000, items: maxItems });
  plant(f, consumer, { attempts: 1, items: 1 });
  stats = f.store.deliveryStats();
  assert(stats.created_last_hour.attempts < maxAttempts);
  assert.deepEqual([stats.level, stats.bonds_over_hourly_limit], ['warn', 1]);
  assert.deepEqual(stats.top_bonds_last_hour, [
    { principal_id: f.agent.id, connection_id: null, deliveries: 0, attempts: 1001, items: maxItems + 1 },
  ]);
});
