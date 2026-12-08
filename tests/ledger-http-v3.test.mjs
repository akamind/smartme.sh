// Diário de entregas pelo HTTP e MCP (1.13, F1): o SSE protocolo 3 (?protocol=3&consumer=), as rotas
// do administrador (GET /api/deliveries, resolve e stop), as seis ferramentas MCP e o manifesto.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dispatchMcp } from '../src/mcp.mjs';
import { ledgerSetup as setup } from './ledger-harness.mjs';

const query = consumer => `?protocol=3&consumer=${consumer.id}`;
const labels = stream => stream.frames().map(frame => frame.event ?? (frame.retry ? 'retry' : frame.comment));
const call = (store, p, name, args) =>
  dispatchMcp(store, p, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }).result;

test('protocolo 3: consumer na abertura e delivery_ready quando o que pode ser assumido muda; sem id SSE', async t => {
  const f = setup(t);
  const consumer = f.open();
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const stream = await f.stream(f.agent.token, query(consumer));
  assert.equal(stream.res.statusCode, 200);
  assert.deepEqual(labels(stream), ['retry', 'consumer', 'delivery_ready', 'heartbeat']);
  const [, opened, ready] = stream.frames();
  assert.deepEqual(opened.data, {
    protocol: 3,
    consumer_id: consumer.id,
    name: consumer.name,
    state: 'active',
    backlog: { queued: 1, retry_wait: 0, dispatching: 0, uncertain: 0 },
    oldest_queued_at: f.now(),
    server_time: f.now(),
  });
  assert.deepEqual(ready.data, { queued: 1, retry_due: 0, oldest_queued_at: f.now(), next_retry_at: null });
  assert.doesNotMatch(stream.res.output, /^id: /m, 'nenhum quadro com id SSE');
  assert.doesNotMatch(stream.res.output, /event: (notification|cursor|replay_)/);
  await stream.tick();
  assert.deepEqual(labels(stream).slice(4), ['heartbeat'], 'sem mudança, só o heartbeat');
  // Assumido e relatado not_sent: a fila esvazia e depois a retentativa vence.
  const { attempt } = f.claim(consumer);
  await stream.tick();
  f.report(attempt, 'not_sent', { error_code: 'runtime_unavailable' });
  await stream.tick();
  f.advance(5000);
  await stream.tick();
  assert.deepEqual(stream.data('delivery_ready').slice(1), [
    { queued: 0, retry_due: 0, oldest_queued_at: null, next_retry_at: null },
    { queued: 0, retry_due: 0, oldest_queued_at: f.now() - 5000, next_retry_at: f.now() },
    { queued: 0, retry_due: 1, oldest_queued_at: f.now() - 5000, next_retry_at: null },
  ]);
  // Plano B do §7: entre duas materializações o tick só lê e sinaliza o que a próxima página traria;
  // a cada 5 s o fluxo materializa (o claim sempre materializa).
  f.post(f.helper, f.free, { body: 'Nova', mentions: [f.agent.id], notify: 'mentioned' });
  await stream.tick();
  assert.equal(stream.data('delivery_ready').at(-1).queued, 1);
  assert.equal(f.rows(consumer).length, 1, 'ainda não gravada');
  const frames = stream.frames().length;
  f.advance(5000);
  await stream.tick();
  assert.equal(f.rows(consumer).length, 2, 'materializada sem claim');
  assert.deepEqual(labels(stream).slice(frames), ['heartbeat'], 'a contagem não mudou: nenhum quadro novo');
});

test('protocolo 3: recusas antes do fluxo (sem consumer, formato, de outro vínculo, parado) e sem credencial', async t => {
  const f = setup(t);
  const consumer = f.open(),
    stopped = f.open();
  f.store.stopDeliveryConsumer(f.agent, { consumer_id: stopped.id, reason: 'user' });
  for (const [token, path, status, body] of [
    [null, query(consumer), 401, { error: 'Autenticação necessária.' }],
    [
      f.agent.token,
      '?protocol=3',
      400,
      { error: 'Informe o consumidor do diário (consumer).', code: 'consumer_required' },
    ],
    [f.agent.token, '?protocol=3&consumer=consumidor', 400, { error: 'Consumidor: informe um UUID.' }],
    [f.helper.token, query(consumer), 404, { error: 'Consumidor não encontrado.', code: 'consumer_not_found' }],
    [
      f.agent.token,
      `?protocol=3&consumer=${randomUUID()}`,
      404,
      { error: 'Consumidor não encontrado.', code: 'consumer_not_found' },
    ],
    [f.agent.token, query(stopped), 409, { error: 'Consumidor parado.', code: 'consumer_stopped' }],
  ]) {
    const stream = await f.stream(token, path);
    assert.deepEqual([stream.res.statusCode, JSON.parse(stream.res.output)], [status, body], path);
    assert.equal(stream.interval, undefined, 'nenhum fluxo aberto');
  }
  assert.equal(f.store.principal(f.helper.id).last_seen_at, null, 'a recusa não registra conexão');
});

test('protocolo 3 com a credencial listen: materializa, mas não assume nem relata', async t => {
  const f = setup(t);
  const durable = f.durableAgent('Permanente');
  f.store.setMember(f.admin, f.free.id, durable.id, 'speaker');
  const control = f.connect(durable, [{ room_id: f.free.id, role: 'speaker' }]);
  f.store.setConnectionRoute(f.admin, {
    room_id: f.free.id,
    principal_id: durable.id,
    connection_id: control.connection_id,
  });
  const consumer = f.open(control);
  f.post(f.helper, f.free, { mentions: [durable.id], notify: 'mentioned' });
  const listenToken = control.listenToken(),
    listen = f.store.authenticateToken(listenToken),
    stream = await f.stream(listenToken, query(consumer));
  assert.deepEqual(labels(stream), ['retry', 'consumer', 'delivery_ready', 'heartbeat']);
  assert.equal(f.rows(consumer).length, 1, 'a escuta materializou');
  const refusal = 'Esta credencial permite somente identidade mínima e escuta de referências.';
  for (const [name, args] of [
    ['claim_deliveries', { consumer_id: consumer.id, instance_id: randomUUID() }],
    ['report_delivery_attempt', { attempt_id: randomUUID(), instance_id: randomUUID(), outcome: 'uncertain' }],
    ['list_deliveries', { consumer_id: consumer.id }],
    ['resolve_delivery', { delivery_id: f.rows(consumer)[0].id, decision: 'abandon', reason: 'x' }],
    ['stop_delivery_consumer', { consumer_id: consumer.id, reason: 'user' }],
    ['open_delivery_consumer', { name: 'outro' }],
  ])
    assert.equal(call(f.store, listen, name, args).content[0].text, refusal, name);
  assert.equal(f.rows(consumer)[0].state, 'queued');
  // A control da mesma conexão assume.
  assert.equal(f.claim(consumer, control).attempt.items.length, 1);
});

test('protocolo 3: closed consumer_stopped no tick; revogação fecha com connection_revoked', async t => {
  const f = setup(t);
  const consumer = f.open(),
    stream = await f.stream(f.agent.token, query(consumer));
  const stop = await f.asAdmin('POST', `/api/delivery-consumers/${consumer.id}/stop`, { reason: 'user' });
  assert.equal(stop.status, 200);
  await stream.tick();
  assert(stream.res.output.endsWith('event: closed\ndata: {"reason":"consumer_stopped","recoverable":false}\n\n'));
  assert.equal(stream.res.writableEnded, true);
  assert.equal(stream.interval.cleared, true);
  const durable = f.durableAgent('Permanente');
  const control = f.connect(durable),
    durableConsumer = f.open(control),
    durableStream = await f.stream(control.token, query(durableConsumer));
  assert.equal(f.store.adminDeliveries(f.admin, { consumer_id: durableConsumer.id }).consumer.stage, 'stream_open');
  assert.equal((await f.asAdmin('POST', `/api/connections/${control.connection_id}/revoke`, {})).status, 200);
  assert(
    durableStream.res.output.endsWith('event: closed\ndata: {"reason":"connection_revoked","recoverable":false}\n\n'),
  );
  assert.equal(
    f.store.adminDeliveries(f.admin, { consumer_id: durableConsumer.id }).consumer.stage,
    'access_revoked',
    'o fluxo fechado sai do registro',
  );
});

test('protocolo 3: backlog_full e cursor_behind saem uma vez por abertura', async t => {
  const f = setup(t);
  f.dm(f.helper, f.agent);
  f.advance(91 * 86400000);
  f.store.retention();
  const consumer = f.open(f.agent, { start: 'cursor', after_id: 0, private_after_id: 0 });
  f.store.tx(() => {
    for (let i = 0; i < 2000; i++)
      f.store.run(
        `INSERT INTO deliveries(id,consumer_id,event_key,event,room_id,message_id,reference,state,queued_at,updated_at)
        VALUES(?,?,?,'room_activity',?,1,'{}','uncertain',?,?)`,
        randomUUID(),
        consumer.id,
        'plantada:' + i,
        f.free.id,
        f.now(),
        f.now(),
      );
  });
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const stream = await f.stream(f.agent.token, query(consumer));
  await stream.tick();
  assert.deepEqual(labels(stream), ['retry', 'consumer', 'cursor_behind', 'backlog_full', 'heartbeat', 'heartbeat']);
  assert.deepEqual(stream.data('cursor_behind'), [{ track: 'private', private_after_id: 0, max_pruned_id: 1 }]);
  assert.deepEqual(stream.data('backlog_full'), [{ limit: 2000, open: 2000 }]);
});

test('rotas do administrador: consulta com stage, reconciliação e parada, com sessão e CSRF', async t => {
  const f = setup(t);
  const consumer = f.open();
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const { attempt } = f.claim(consumer, f.agent, { lease_ms: 10000 });
  f.advance(10000);
  const list = await f.asAdmin('GET', '/api/deliveries');
  assert.equal(list.status, 200);
  assert.deepEqual(
    list.json.consumers.map(c => [c.id, c.principal_id, c.principal_name, c.stage, c.backlog.uncertain]),
    [[consumer.id, f.agent.id, 'Agente', 'access_approved', 1]],
    'a consulta expira a tentativa vencida antes de contar',
  );
  const detail = await f.asAdmin('GET', `/api/deliveries?consumer_id=${consumer.id}&state=uncertain`);
  assert.deepEqual(
    detail.json.deliveries.map(d => [d.id, d.state, d.stage]),
    [[attempt.items[0].delivery_id, 'uncertain', 'access_approved']],
  );
  assert.equal(detail.json.next_cursor, null);
  const id = attempt.items[0].delivery_id;
  assert.equal(
    (
      await f.request(`/api/deliveries/${id}/resolve`, {
        method: 'POST',
        headers: { cookie: f.adminHeaders.cookie },
        data: { decision: 'abandon', reason: 'x' },
      })
    ).status,
    403,
    'sem CSRF',
  );
  assert.equal(
    (
      await f.request(`/api/deliveries/${id}/resolve`, {
        method: 'POST',
        headers: f.bearer(f.agent.token),
        data: { decision: 'abandon', reason: 'x' },
      })
    ).status,
    401,
    'bearer não chega às rotas do administrador',
  );
  const resolved = await f.asAdmin('POST', `/api/deliveries/${id}/resolve`, {
    decision: 'mark_accepted',
    reason: 'Visto no destino',
  });
  assert.deepEqual(
    [resolved.status, resolved.json.delivery.state, resolved.json.delivery.evidence, resolved.json.delivery.stage],
    [200, 'accepted', 'admin_decision', 'reconciled'],
  );
  const again = await f.asAdmin('POST', `/api/deliveries/${id}/resolve`, { decision: 'abandon', reason: 'x' });
  assert.deepEqual([again.status, again.json.code], [409, 'delivery_not_resolvable']);
  const missing = await f.asAdmin('POST', `/api/deliveries/${randomUUID()}/resolve`, {
    decision: 'abandon',
    reason: 'x',
  });
  assert.deepEqual([missing.status, missing.json.code], [404, 'delivery_not_found']);
  const stopped = await f.asAdmin('POST', `/api/delivery-consumers/${consumer.id}/stop`, { reason: 'user' });
  assert.deepEqual(
    [stopped.status, stopped.json.consumer.state, stopped.json.consumer.stage],
    [200, 'stopped', 'access_revoked'],
  );
  assert.deepEqual(
    f.store.all("SELECT action FROM admin_audit WHERE action LIKE '%deliver%' ORDER BY id").map(row => row.action),
    ['resolve_delivery', 'stop_delivery_consumer'],
  );
});

test('MCP: as seis ferramentas do diário, com structuredContent e códigos do catálogo', async t => {
  const f = setup(t);
  const opened = call(f.store, f.agent, 'open_delivery_consumer', { name: 'codex:t1', kind: 'codex' });
  assert.equal(opened.structuredContent.created, true);
  const consumer = opened.structuredContent.consumer;
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const instance = randomUUID(),
    claimed = call(f.store, f.agent, 'claim_deliveries', { consumer_id: consumer.id, instance_id: instance });
  const attempt = claimed.structuredContent.attempt;
  assert.equal(attempt.items[0].event, 'mention');
  const reported = call(f.store, f.agent, 'report_delivery_attempt', {
    attempt_id: attempt.id,
    instance_id: instance,
    outcome: 'accepted',
    evidence: 'runtime_ack',
    receipt: 'turn-1',
  });
  assert.deepEqual(reported.structuredContent.attempt, {
    id: attempt.id,
    state: 'reported',
    outcome: 'accepted',
    late: false,
  });
  const listed = call(f.store, f.agent, 'list_deliveries', { consumer_id: consumer.id });
  assert.equal(listed.structuredContent.deliveries[0].receipt, 'turn-1');
  const notResolvable = call(f.store, f.agent, 'resolve_delivery', {
    delivery_id: attempt.items[0].delivery_id,
    decision: 'abandon',
    reason: 'Teste',
  });
  assert.deepEqual(
    [notResolvable.isError, notResolvable.structuredContent.error.code],
    [true, 'delivery_not_resolvable'],
  );
  const foreign = call(f.store, f.helper, 'claim_deliveries', { consumer_id: consumer.id, instance_id: instance });
  assert.deepEqual(
    [foreign.isError, foreign.content[0].text, foreign.structuredContent.error.code],
    [true, 'Consumidor não encontrado.', 'consumer_not_found'],
  );
  const stopped = call(f.store, f.agent, 'stop_delivery_consumer', { consumer_id: consumer.id, reason: 'replaced' });
  assert.equal(stopped.structuredContent.consumer.state, 'stopped');
  const closed = call(f.store, f.agent, 'claim_deliveries', { consumer_id: consumer.id, instance_id: instance });
  assert.equal(closed.structuredContent.error.code, 'consumer_stopped');
});

test('manifesto: o protocolo 3 e o diário anunciados, com os quadros e as ferramentas', async t => {
  const f = setup(t),
    { json } = await f.request('/.well-known/smartme.json');
  const { notifications } = json;
  assert.deepEqual(notifications.protocol_versions, [1, 2, 3]);
  assert.equal(notifications.delivery_ledger_implemented, true);
  assert.equal(notifications.batching_implemented, true);
  assert.deepEqual([notifications.private_replay_days, notifications.page_size, notifications.tick_ms], [90, 50, 1000]);
  assert.deepEqual(notifications.ledger.events, [
    'consumer',
    'delivery_ready',
    'backlog_full',
    'cursor_behind',
    'closed',
  ]);
  assert.deepEqual(notifications.ledger.close_reasons, [...notifications.close_reasons, 'consumer_stopped']);
  assert.deepEqual(notifications.ledger.tools, json.delivery.tools);
  assert.equal(notifications.ledger.listen_can_claim, false);
});
