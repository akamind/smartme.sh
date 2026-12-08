// Diário de entregas no Store (1.13, F1): consumidor, materialização atômica, claim exclusivo,
// revalidação, prioridade e fusão, relato parcial e tardio, reconciliação, teto, retenção e disco
// cheio. Os desfechos de pedido são plantados direto em request_outcomes (a gravação real é da F2).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { deliveryContract } from '../src/contracts.mjs';
import { ledgerSetup as setup } from './ledger-harness.mjs';

const DAY = 86400000;

test('abrir consumidor: cabeça sem passado, retomada pelo name, filtros, parado não volta e teto de ativos', async t => {
  const f = setup(t);
  f.post(f.helper, f.free, { body: 'Antes', mentions: [f.agent.id], notify: 'mentioned' });
  const first = f.store.openDeliveryConsumer(f.agent, { name: 'codex:thread-1', kind: 'codex' });
  assert.equal(first.created, true);
  assert.equal(first.consumer.kind, 'codex');
  assert.equal(first.consumer.after_id, 1, 'start=head começa na cabeça legível');
  assert.equal(f.claim(first.consumer).reason, 'empty', 'a menção anterior é passado');
  const again = f.store.openDeliveryConsumer(f.agent, { name: 'codex:thread-1', filters: { events: ['mention'] } });
  assert.deepEqual(
    [again.created, again.consumer.id, again.consumer.kind, again.consumer.filters],
    [false, first.consumer.id, 'codex', { events: ['mention'] }],
  );
  assert.throws(() => f.store.openDeliveryConsumer(f.agent, { name: 'x', after_id: 3 }), {
    status: 400,
    message: 'after_id e private_after_id só valem com start=cursor.',
  });
  assert.throws(() => f.store.openDeliveryConsumer(f.agent, { name: 'x', filters: { rooms: 'sala' } }), {
    status: 400,
    message: 'Filtros do consumidor inválidos.',
  });
  // Outra identidade com o mesmo name tem consumidor próprio.
  const other = f.store.openDeliveryConsumer(f.helper, { name: 'codex:thread-1' });
  assert.equal(other.created, true);
  assert.notEqual(other.consumer.id, first.consumer.id);
  f.store.stopDeliveryConsumer(f.agent, { consumer_id: first.consumer.id, reason: 'replaced' });
  assert.throws(() => f.store.openDeliveryConsumer(f.agent, { name: 'codex:thread-1' }), {
    status: 409,
    code: 'consumer_stopped',
  });
  for (let i = 0; i < 32; i++) f.open();
  assert.throws(() => f.open(), { status: 409, message: /Limite de 32 consumidores ativos/ });
});

test('start=cursor importa a posição; pedidos que o receptor antigo já passou entram legacy_seen_unverified', async t => {
  const f = setup(t);
  const seen = f.ask(f.helper, f.free, f.agent);
  const cursor = f.store.get('SELECT MAX(id) AS id FROM messages').id;
  const later = f.ask(f.helper, f.free, f.agent);
  f.post(f.helper, f.free, { body: 'Depois' });
  const { consumer } = f.store.openDeliveryConsumer(f.agent, { name: 'inbox', start: 'cursor', after_id: cursor });
  assert.equal(consumer.after_id, cursor);
  const legacy = f.byKey(consumer, `response:${seen.id}:1`);
  assert.deepEqual([legacy.state, legacy.state_reason, legacy.evidence], ['cancelled', 'legacy_seen_unverified', null]);
  const { attempt } = f.claim(consumer);
  assert.deepEqual(
    attempt.items.map(item => item.event_key),
    [`response:${later.id}:1`, `message:${cursor + 2}`],
    'o pedido novo e a mensagem depois do cursor; o já visto nunca é reenviado',
  );
});

test('materialização atômica: queda antes do COMMIT não grava pendência nem avança o cursor', async t => {
  const f = setup(t);
  const consumer = f.open();
  f.post(f.helper, f.free, { body: 'Um' });
  f.post(f.helper, f.free, { body: 'Dois', mentions: [f.agent.id], notify: 'mentioned' });
  const before = f.consumerRow(consumer).room_after_id;
  // store.run instrumentado: queda no ponto escolhido da transação de materialização.
  const run = f.store.run.bind(f.store);
  let failOn = null;
  t.mock.method(f.store, 'run', (sql, ...args) => {
    if (failOn && sql.startsWith(failOn)) throw new Error('queda simulada: ' + failOn);
    return run(sql, ...args);
  });
  // Queda depois das inserções e antes do avanço do cursor (mesma transação).
  failOn = 'UPDATE delivery_consumers SET room_after_id';
  assert.throws(() => f.claim(consumer), /queda simulada/);
  assert.equal(f.rows(consumer).length, 0, 'nenhuma pendência sem o cursor');
  assert.equal(f.consumerRow(consumer).room_after_id, before);
  // Queda na primeira inserção: idem.
  failOn = 'INSERT INTO deliveries';
  assert.throws(() => f.claim(consumer), /queda simulada/);
  assert.equal(f.rows(consumer).length, 0);
  failOn = null;
  const { attempt, materialized } = f.claim(consumer);
  assert.equal(materialized, 2);
  assert.deepEqual(
    attempt.items.map(item => item.event),
    ['mention', 'room_activity'],
  );
  assert.equal(f.consumerRow(consumer).room_after_id, before + 2);
});

test('claim exclusivo: tentativa aberta recusa outra; vencida deixa os itens uncertain e nunca os redespacha', async t => {
  const f = setup(t);
  const consumer = f.open();
  for (let i = 0; i < 3; i++) f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const first = f.claim(consumer, f.agent, { max_items: 2, lease_ms: 10000 });
  assert.equal(first.attempt.items.length, 2);
  const busy = f.claim(consumer);
  assert.deepEqual([busy.attempt, busy.reason, busy.retry_after_ms], [null, 'attempt_open', 10000]);
  f.advance(10000);
  const second = f.claim(consumer);
  assert.deepEqual(
    second.attempt.items.map(item => item.message_id),
    [3],
    'só o item que não estava em voo',
  );
  for (const item of first.attempt.items)
    assert.deepEqual(
      [f.row(item.delivery_id).state, f.row(item.delivery_id).state_reason],
      ['uncertain', 'lease_expired'],
    );
  assert.equal(f.store.get('SELECT state FROM delivery_attempts WHERE id=?', first.attempt.id).state, 'expired');
  // Portador: outro processo (instance_id) ou outra identidade não relatam.
  assert.throws(
    () =>
      f.store.reportDeliveryAttempt(f.agent, {
        attempt_id: second.attempt.id,
        instance_id: randomUUID(),
        outcome: 'uncertain',
      }),
    { status: 403, code: 'attempt_holder_mismatch' },
  );
  assert.throws(() => f.report(second.attempt, 'uncertain', {}, f.helper), { status: 404, code: 'attempt_not_found' });
  assert.throws(() => f.claim(consumer, f.helper), { status: 404, code: 'consumer_not_found' });
});

test('token rotacionado: a tentativa fica presa à credencial antiga (403) e vence uncertain', async t => {
  const f = setup(t);
  const consumer = f.open();
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const { attempt } = f.claim(consumer, f.agent, { lease_ms: 10000 });
  const rotated = f.store.authenticateToken(f.store.rotateToken(f.admin, f.agent.id).token);
  assert.throws(() => f.report(attempt, 'accepted', { evidence: 'local_write' }, rotated), {
    status: 403,
    code: 'attempt_holder_mismatch',
  });
  assert.equal(f.claim(consumer, rotated).reason, 'attempt_open');
  f.advance(10000);
  assert.equal(f.claim(consumer, rotated).reason, 'empty');
  assert.equal(f.row(attempt.items[0].delivery_id).state, 'uncertain');
});

test('revalidação no claim: resolvido, dispensado, sequência nova, acesso perdido, sala encerrada e pausada', async t => {
  const f = setup(t);
  const consumer = f.open();
  const resolved = f.ask(f.helper, f.free, f.agent),
    dismissed = f.ask(f.helper, f.free, f.agent),
    reseq = f.ask(f.helper, f.free, f.agent),
    cancelled = f.ask(f.helper, f.free, f.agent);
  // Materializa sem despachar (o tick do protocolo 3), pausa e depois muda o mundo.
  assert.equal(f.store.deliveryStreamState(f.agent, consumer.id).ready.queued, 4);
  f.store.control(f.admin, f.free.id, 'pause');
  assert.equal(f.claim(consumer).reason, 'empty', 'sala pausada: nada despachado');
  const page = f.store.listDeliveries(f.agent, { consumer_id: consumer.id });
  assert.deepEqual(
    page.deliveries.map(d => [d.state, d.blocked]),
    Array(4).fill(['queued', 'room_paused']),
  );
  f.store.control(f.admin, f.free.id, 'resume');
  f.post(f.agent, f.free, {
    body: 'Resposta',
    reply_to: f.store.get('SELECT message_id FROM response_requests WHERE id=?', resolved.id).message_id,
  });
  f.store.dismissResponseRequest(f.agent, { response_request_id: dismissed.id });
  // Sequência nova de despacho (reabertura ou reassociação, F2); a retomada da F2 também a sobe.
  f.store.run('UPDATE response_requests SET dispatch_seq=dispatch_seq+1 WHERE id=?', reseq.id);
  f.store.run("UPDATE response_requests SET state='dismissed',outcome_code='cancelled' WHERE id=?", cancelled.id);
  const seq = f.store.get('SELECT dispatch_seq FROM response_requests WHERE id=?', reseq.id).dispatch_seq;
  const { attempt } = f.claim(consumer);
  assert.deepEqual(
    attempt.items.map(item => item.event_key),
    [`response:${reseq.id}:${seq}`],
    'só a sequência nova sai',
  );
  const reason = request =>
    f.rows(consumer).find(d => d.response_request_id === request.id && d.dispatch_seq === 1).state_reason;
  assert.equal(reason(resolved), 'request_resolved');
  assert.equal(reason(dismissed), 'request_dismissed');
  assert.equal(reason(reseq), 'job_superseded');
  assert.equal(reason(cancelled), 'request_cancelled');
  // Acesso perdido (rebaixado a observador) e sala encerrada.
  f.report(attempt, 'accepted', { evidence: 'local_write' });
  const other = f.room('Outra', [f.agent.id, f.helper.id]);
  f.post(f.helper, other, { mentions: [f.agent.id], notify: 'mentioned' });
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const queued = f.claim(consumer, f.agent, { max_items: 1 });
  f.report(queued.attempt, 'not_sent', { error_code: 'delivery_deferred' });
  // O adiado espera (retry_wait) e só é revalidado depois do prazo.
  f.advance(deliveryContract.retryWaitMs(1));
  f.store.setMember(f.admin, f.free.id, f.agent.id, 'observer');
  f.store.control(f.admin, other.id, 'close');
  assert.equal(f.claim(consumer).reason, 'empty');
  const states = Object.fromEntries(
    f
      .rows(consumer)
      .filter(d => d.event === 'mention')
      .map(d => [d.room_id === other.id ? 'other' : 'free', d.state_reason]),
  );
  assert.deepEqual(states, { other: 'room_closed', free: 'access_lost' });
});

test('prioridade e fusão do lote: trabalho primeiro, atividade por último; só room_activity se funde', async t => {
  const f = setup(t);
  const consumer = f.open();
  f.post(f.helper, f.free, { body: 'Atividade 1' });
  f.post(f.helper, f.free, { body: 'Menção 1', mentions: [f.agent.id], notify: 'mentioned' });
  f.post(f.helper, f.free, { body: 'Atividade 2' });
  const request = f.ask(f.helper, f.free, f.agent);
  f.post(f.helper, f.free, { body: 'Menção 2', mentions: [f.agent.id], notify: 'mentioned' });
  f.post(f.helper, f.free, { body: 'Atividade 3' });
  f.dm(f.helper, f.agent);
  const { attempt } = f.claim(consumer, f.agent, { max_items: 50 });
  assert.deepEqual(
    attempt.items.map(item => [item.event, item.message_id]),
    [
      ['response_requested', 4],
      ['mention', 2],
      ['mention', 5],
      ['direct_message', 1],
      ['room_activity', 6],
    ],
  );
  assert.equal(attempt.items[0].response_request_id, request.id);
  assert.deepEqual(
    f
      .rows(consumer)
      .filter(d => d.state === 'cancelled')
      .map(d => [d.message_id, d.state_reason]),
    [
      [1, 'superseded_by_newer'],
      [3, 'superseded_by_newer'],
    ],
  );
});

test('lote parcial: o ACK vale só para os ids da tentativa; o que não coube fica na fila', async t => {
  const f = setup(t);
  const consumer = f.open();
  for (let i = 0; i < 4; i++) f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const { attempt } = f.claim(consumer, f.agent, { max_items: 3 });
  const [a, b, c] = attempt.items.map(item => item.delivery_id);
  const out = f.report(attempt, 'not_sent', {
    accepted_ids: [a],
    evidence: 'channel_write',
    error_code: 'runtime_unavailable',
  });
  assert.deepEqual(out.attempt, { id: attempt.id, state: 'reported', outcome: 'partial', late: false });
  assert.deepEqual(
    out.deliveries.map(d => [d.state, d.evidence ?? null, d.next_attempt_at ?? null]),
    [
      ['accepted', 'channel_write', null],
      ['retry_wait', null, f.now() + 5000],
      ['retry_wait', null, f.now() + 5000],
    ],
  );
  assert.equal(f.rows(consumer)[3].state, 'queued', 'o quarto item não entrou na tentativa');
  assert.throws(() => f.report(attempt, 'accepted', { evidence: 'local_write', accepted_ids: [randomUUID()] }), {
    status: 400,
  });
  // Repetir o mesmo relato é duplicate; outro relato, 409.
  assert.equal(
    f.report(attempt, 'not_sent', { accepted_ids: [a], evidence: 'channel_write', error_code: 'runtime_unavailable' })
      .duplicate,
    true,
  );
  assert.throws(() => f.report(attempt, 'not_sent', { accepted_ids: [a, b], evidence: 'channel_write' }), {
    status: 409,
    code: 'attempt_already_reported',
  });
  // Retentativa: só depois do prazo; espera crescente até o orçamento (delivery.retry.max_attempts).
  const next = f.claim(consumer, f.agent, { max_items: 3 });
  assert.deepEqual(
    next.attempt.items.map(item => item.delivery_id),
    [f.rows(consumer)[3].id],
  );
  f.report(next.attempt, 'accepted', { evidence: 'local_write' });
  let attempts = 1;
  while (f.row(b).state === 'retry_wait') {
    f.advance(f.row(b).next_attempt_at - f.now());
    const retry = f.claim(consumer, f.agent, { max_items: 2 });
    attempts = retry.attempt.items[0].attempts;
    f.report(retry.attempt, 'not_sent', { error_code: 'transport_error' });
  }
  assert.equal(attempts, deliveryContract.limits.maxAttempts);
  assert.deepEqual([f.row(b).state, f.row(b).state_reason], ['failed', 'retry_budget_exhausted']);
  assert.equal(f.row(c).state, 'failed');
});

test('not_sent: delivery_deferred conta como tentativa e espera como os demais; inapplicable cancela', async t => {
  const f = setup(t);
  const consumer = f.open();
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  f.post(f.helper, f.free, { body: 'Outra', mentions: [f.agent.id], notify: 'mentioned' });
  const first = f.claim(consumer, f.agent, { max_items: 1 });
  const [reported] = f.report(first.attempt, 'not_sent', { error_code: 'delivery_deferred' }).deliveries;
  const deferred = f.row(first.attempt.items[0].delivery_id);
  assert.deepEqual(
    [deferred.state, deferred.attempts, deferred.next_attempt_at, reported.next_attempt_at],
    ['retry_wait', 1, f.now() + 5000, f.now() + 5000],
    'o adiamento gasta a tentativa e espera 5 s, como os demais códigos',
  );
  assert.equal(f.transitions(deferred.id).at(-1).reason, 'delivery_deferred');
  // Antes do prazo, o claim leva a outra entrega; o adiado não gira de novo.
  const other = f.claim(consumer, f.agent, { max_items: 1 });
  assert.notEqual(other.attempt.items[0].delivery_id, deferred.id);
  f.report(other.attempt, 'accepted', { evidence: 'local_write' });
  assert.deepEqual([f.claim(consumer).reason, f.claim(consumer).retry_after_ms], ['empty', 5000]);
  f.advance(5000);
  const again = f.claim(consumer, f.agent, { max_items: 1 });
  assert.equal(again.attempt.items[0].delivery_id, deferred.id, 'o mesmo delivery_id volta');
  assert.equal(again.attempt.items[0].attempts, 2);
  f.report(again.attempt, 'not_sent', { error_code: 'delivery_deferred' });
  assert.equal(f.row(deferred.id).next_attempt_at, f.now() + 10000, 'a segunda espera dobra');
  f.advance(10000);
  const third = f.claim(consumer, f.agent, { max_items: 1 });
  f.report(third.attempt, 'not_sent', { error_code: 'inapplicable' });
  assert.deepEqual([f.row(deferred.id).state, f.row(deferred.id).state_reason], ['cancelled', 'inapplicable']);
  for (const [input, message] of [
    [{ outcome: 'accepted' }, 'Informe a evidência do aceite.'],
    [{ outcome: 'uncertain', evidence: 'local_write' }, 'Evidência só acompanha um aceite.'],
    [
      { outcome: 'accepted', evidence: 'local_write', error_code: 'other' },
      'Código de erro não acompanha um aceite completo.',
    ],
    [
      { outcome: 'uncertain', error_code: 'delivery_deferred' },
      'delivery_deferred e inapplicable só valem com not_sent.',
    ],
  ])
    assert.throws(
      () => f.store.reportDeliveryAttempt(f.agent, { attempt_id: randomUUID(), instance_id: f.instance, ...input }),
      { status: 400, message },
    );
});

test('relato tardio: aceite com evidência leva uncertain a accepted (late_ack), nunca rebaixa nem ressuscita', async t => {
  const f = setup(t);
  const consumer = f.open();
  const request = f.ask(f.helper, f.free, f.agent);
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const { attempt } = f.claim(consumer, f.agent, { lease_ms: 10000 });
  const [job, mention] = attempt.items.map(item => item.delivery_id);
  f.advance(10001);
  // A reassociação (F2) abandona o pedido em voo antes do ACK tardio.
  f.store.tx(() =>
    f.store.settleJobDeliveries('response_request', request.id, { decision: 'abandon', actorId: 'admin' }),
  );
  const late = f.report(attempt, 'accepted', { evidence: 'runtime_ack', receipt: 'turn-9' });
  assert.deepEqual(late.attempt, { id: attempt.id, state: 'reported', outcome: 'accepted', late: true });
  assert.deepEqual(
    [f.row(job).state, f.row(job).state_reason],
    ['cancelled', 'abandoned_by_decision'],
    'cancelado pela decisão continua cancelado',
  );
  assert.deepEqual(
    [f.row(mention).state, f.row(mention).state_reason, f.row(mention).evidence, f.row(mention).receipt],
    ['accepted', 'late_ack', 'runtime_ack', 'turn-9'],
  );
  assert.equal(
    f.store.get('SELECT late_report_at FROM delivery_attempts WHERE id=?', attempt.id).late_report_at,
    f.now(),
  );
  assert.equal(f.report(attempt, 'accepted', { evidence: 'runtime_ack', receipt: 'turn-9' }).duplicate, true);
  assert.throws(() => f.report(attempt, 'uncertain'), { status: 409, code: 'attempt_already_reported' });
  assert.equal(f.row(mention).state, 'accepted', 'nada rebaixa o aceite');
  // Relato uncertain dentro do prazo e o ACK depois: o mesmo caminho.
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const second = f.claim(consumer);
  f.report(second.attempt, 'uncertain', { error_code: 'timeout' });
  const upgraded = f.report(second.attempt, 'accepted', { evidence: 'runtime_ack' });
  assert.deepEqual(
    [upgraded.attempt.late, upgraded.deliveries[0].state, f.row(second.attempt.items[0].delivery_id).state_reason],
    [true, 'accepted', 'late_ack'],
  );
});

test('reconciliação de uncertain: o agente dono e o administrador, com motivo e transição registrada', async t => {
  const f = setup(t);
  const consumer = f.open();
  for (let i = 0; i < 3; i++) f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const { attempt } = f.claim(consumer, f.agent, { lease_ms: 10000 });
  f.advance(10000);
  const [a, b, c] = attempt.items.map(item => item.delivery_id);
  const resolve = (p, id, decision, extra = {}) =>
    f.store.resolveDelivery(p, { delivery_id: id, decision, reason: 'Conferido no destino', ...extra });
  const marked = resolve(f.agent, a, 'mark_accepted', { receipt: 'turn-1' });
  assert.deepEqual(
    [marked.delivery.state, marked.delivery.evidence, marked.delivery.receipt],
    ['accepted', 'reconciled', 'turn-1'],
  );
  assert.equal(resolve(f.agent, a, 'mark_accepted', { receipt: 'turn-1' }).duplicate, true);
  assert.throws(() => resolve(f.agent, a, 'abandon'), { status: 409, code: 'delivery_not_resolvable' });
  assert.throws(() => resolve(f.helper, b, 'abandon'), { status: 404, code: 'delivery_not_found' });
  assert.equal(resolve(f.admin, b, 'mark_accepted').delivery.evidence, 'admin_decision');
  assert.deepEqual(f.transitions(b).at(-1), {
    from_state: 'uncertain',
    to_state: 'accepted',
    reason: 'Conferido no destino',
    attempt_id: null,
    actor_id: 'admin',
  });
  const audit = f.store.get("SELECT * FROM admin_audit WHERE action='resolve_delivery'");
  assert.deepEqual(JSON.parse(audit.details), { consumer_id: consumer.id, decision: 'mark_accepted' });
  assert.equal(resolve(f.agent, c, 'requeue').delivery.state_reason, 'requeued_by_decision');
  const retry = f.claim(consumer);
  assert.deepEqual(
    retry.attempt.items.map(item => [item.delivery_id, item.attempts]),
    [[c, 2]],
  );
});

test('teto de 2000 não terminais: a materialização para sem avançar o cursor e o claim diz backlog_full', async t => {
  const f = setup(t);
  const consumer = f.open();
  const limit = deliveryContract.limits.backlogLimit;
  f.store.tx(() => {
    for (let i = 0; i < limit - 1; i++)
      f.store.run(
        `INSERT INTO deliveries(id,consumer_id,event_key,event,room_id,message_id,reference,state,queued_at,updated_at)
        VALUES(?,?,?,'room_activity',?,?,'{}','uncertain',?,?)`,
        randomUUID(),
        consumer.id,
        'plantada:' + i,
        f.free.id,
        1,
        f.now(),
        f.now(),
      );
  });
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const cursor = f.consumerRow(consumer).room_after_id;
  const full = f.claim(consumer);
  assert.deepEqual([full.attempt, full.reason, full.materialized], [null, 'backlog_full', 0]);
  assert.equal(f.consumerRow(consumer).room_after_id, cursor, 'o cursor não passa da página que não coube');
  // Abaixo do teto de novo, a mesma página entra inteira.
  f.store.run(
    "UPDATE deliveries SET state='cancelled',state_reason='inapplicable',finished_at=? WHERE event_key='plantada:0'",
    f.now(),
  );
  f.store.run(
    "UPDATE deliveries SET state='cancelled',state_reason='inapplicable',finished_at=? WHERE event_key='plantada:1'",
    f.now(),
  );
  const resumed = f.claim(consumer);
  assert.equal(resumed.materialized, 2);
  assert.equal(resumed.attempt.items.length, 2);
});

test('registro ilegível vai a failed/invalid_record sem travar o claim dos demais', async t => {
  const f = setup(t);
  const consumer = f.open();
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  f.post(f.helper, f.free, { body: 'Outra', mentions: [f.agent.id], notify: 'mentioned' });
  f.claim(consumer, f.agent, { max_items: 1 }).attempt;
  // Materializadas; estraga a segunda (JSON inválido) e planta uma de evento sem as referências.
  const second = f.rows(consumer)[1];
  f.store.run("UPDATE delivery_attempts SET state='expired'");
  f.store.run("UPDATE deliveries SET reference='{quebrado' WHERE id=?", second.id);
  f.store.run(
    `INSERT INTO deliveries(id,consumer_id,event_key,event,room_id,message_id,reference,state,queued_at,updated_at)
    VALUES(?,?,'private:999','direct_message',NULL,NULL,?,'queued',?,?)`,
    randomUUID(),
    consumer.id,
    'x'.repeat(2000),
    f.now(),
    f.now(),
  );
  f.post(f.helper, f.free, { body: 'Terceira', mentions: [f.agent.id], notify: 'mentioned' });
  const { attempt } = f.claim(consumer);
  assert.deepEqual(
    attempt.items.map(item => item.message_id),
    [3],
  );
  assert.deepEqual(
    f
      .rows(consumer)
      .filter(d => d.state === 'failed')
      .map(d => d.state_reason),
    ['invalid_record', 'invalid_record'],
  );
});

test('retenção: terminal sai depois de 14 dias, salvo chave viva; uncertain nunca; consumidor parado e desfechos', async t => {
  const f = setup(t);
  const consumer = f.open();
  const pending = f.ask(f.helper, f.free, f.agent);
  for (let i = 0; i < 2; i++) f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const { attempt } = f.claim(consumer, f.agent, { lease_ms: 10000 });
  const [job, mention, lost] = attempt.items.map(item => item.delivery_id);
  f.report(attempt, 'uncertain', { accepted_ids: [job, mention], evidence: 'local_write' });
  assert.deepEqual(
    [job, mention, lost].map(id => f.row(id).state),
    ['accepted', 'accepted', 'uncertain'],
  );
  const stopped = f.open();
  f.store.stopDeliveryConsumer(f.agent, { consumer_id: stopped.id, reason: 'user' });
  const outcomeId = f.outcome(pending);
  f.advance(15 * DAY);
  const pruned = f.store.retention();
  assert.equal(pruned.deliveries, 1, 'só a menção aceita sai');
  assert(f.row(job), 'o pedido segue pendente na mesma sequência: a chave pode reaparecer');
  assert(f.row(lost), 'uncertain nunca sai');
  assert.equal(f.claim(consumer).materialized, 0, 'nada reaparece');
  assert.equal(pruned.delivery_attempts, 0, 'a tentativa ainda tem itens');
  // Resolvido o pedido, a chave não volta: a entrega terminal pode sair.
  f.post(f.agent, f.free, {
    body: 'Resposta',
    reply_to: f.store.get('SELECT message_id FROM response_requests WHERE id=?', pending.id).message_id,
  });
  assert.equal(f.store.retention().deliveries, 1);
  f.advance(76 * DAY);
  const late = f.store.retention();
  assert.deepEqual([late.delivery_consumers, late.request_outcomes], [1, 1]);
  assert.equal(f.consumerRow(stopped), undefined);
  assert.equal(f.store.get('SELECT 1 FROM request_outcomes WHERE id=?', outcomeId), undefined);
  assert(f.consumerRow(consumer), 'consumidor ativo nunca sai');
});

test('retenção da trilha privada grava a marca; o consumidor atrás dela recebe cursor_behind', async t => {
  const f = setup(t);
  f.dm(f.helper, f.agent);
  f.dm(f.helper, f.agent);
  f.advance(91 * DAY);
  const recent = f.dm(f.helper, f.agent);
  assert.equal(f.store.retention().private_events, 2);
  assert.equal(f.store.get("SELECT max_deleted_id FROM retention_marks WHERE name='private_events'").max_deleted_id, 2);
  const behind = f.open(f.agent, { start: 'cursor', after_id: 0, private_after_id: 0 });
  const out = f.claim(behind);
  assert.deepEqual(out.cursor_behind, { track: 'private', private_after_id: 0, max_pruned_id: 2 });
  assert.deepEqual(
    out.attempt.items.map(item => item.private_event_id),
    [recent],
  );
  const head = f.open();
  assert.equal(head.private_after_id, recent, 'na cabeça, depois da marca e do próprio último');
  assert.equal(f.claim(head).cursor_behind, undefined);
});

test('disco cheio (max_page_count): a materialização falha inteira, o cursor não anda e nada se perde', async t => {
  const f = setup(t);
  const consumer = f.open();
  for (let i = 0; i < 40; i++)
    f.post(f.helper, f.free, { body: 'x'.repeat(2000), mentions: [f.agent.id], notify: 'mentioned' });
  const cursor = f.consumerRow(consumer).room_after_id;
  const pages = f.store.get('PRAGMA page_count').page_count;
  f.store.db.exec(`PRAGMA max_page_count=${pages}`);
  // SQLITE_FULL desfaz a transação inteira no próprio SQLite; Store.tx não tenta outro ROLLBACK e o
  // erro que sobe é o original (disco cheio), não "no transaction is active". Nada fica gravado.
  assert.throws(
    () => f.claim(consumer),
    error => /full/i.test(error.message) && !/no transaction/i.test(error.message),
  );
  assert.equal(f.store.db.isTransaction, false);
  assert.equal(f.rows(consumer).length, 0);
  assert.equal(f.consumerRow(consumer).room_after_id, cursor);
  f.store.db.exec('PRAGMA max_page_count=1073741823');
  const keys = new Set();
  const out = f.claim(consumer, f.agent, { max_items: 50 });
  for (const item of out.attempt.items) keys.add(item.message_id);
  assert.equal(keys.size, 40, 'todas as menções, sem buraco');
  assert.equal(f.consumerRow(consumer).room_after_id, cursor + 40);
});

test('parar o consumidor: fila cancelada e tentativa aberta vencida na hora; conexão encerrada para os consumidores dela', async t => {
  const f = setup(t);
  const consumer = f.open();
  for (let i = 0; i < 3; i++) f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const { attempt } = f.claim(consumer, f.agent, { max_items: 2 });
  const out = f.store.stopDeliveryConsumer(f.agent, { consumer_id: consumer.id, reason: 'destination_closed' });
  assert.deepEqual([out.consumer.state, out.consumer.stop_reason], ['stopped', 'destination_closed']);
  assert.equal(f.rows(consumer)[2].state_reason, 'consumer_stopped');
  assert.equal(
    f.store.stopDeliveryConsumer(f.agent, { consumer_id: consumer.id, reason: 'user' }).consumer.stop_reason,
    'destination_closed',
  );
  assert.throws(() => f.claim(consumer), { status: 409, code: 'consumer_stopped' });
  const [a, b] = attempt.items.map(item => item.delivery_id);
  // 1.13.1: a tentativa aberta vence na parada; os itens em voo ficam uncertain (consumer_stopped).
  assert.deepEqual(
    [a, b].map(id => [f.row(id).state, f.row(id).state_reason]),
    [
      ['uncertain', 'consumer_stopped'],
      ['uncertain', 'consumer_stopped'],
    ],
  );
  assert.equal(f.store.get('SELECT state FROM delivery_attempts WHERE id=?', attempt.id).state, 'expired');
  // O ACK atrasado com evidência ainda leva o aceito a accepted (late_ack); o resto segue incerto.
  f.report(attempt, 'not_sent', { accepted_ids: [a], evidence: 'local_write' });
  assert.deepEqual(
    [f.row(a).state, f.row(a).state_reason, f.row(b).state, f.row(b).state_reason],
    ['accepted', 'late_ack', 'uncertain', 'consumer_stopped'],
  );
  // Conexão permanente: revogar para os consumidores dela.
  const durable = f.durableAgent('Permanente');
  f.store.setMember(f.admin, f.free.id, durable.id, 'speaker');
  const connection = f.connect(durable, [{ room_id: f.free.id, role: 'speaker' }]);
  f.store.setConnectionRoute(f.admin, {
    room_id: f.free.id,
    principal_id: durable.id,
    connection_id: connection.connection_id,
  });
  const durableConsumer = f.open(connection);
  assert.deepEqual([durableConsumer.connection_id, durableConsumer.private_after_id], [connection.connection_id, 0]);
  f.post(f.helper, f.free, { mentions: [durable.id], notify: 'mentioned' });
  f.post(f.helper, f.free, { body: 'Outra', mentions: [durable.id], notify: 'mentioned' });
  const inFlight = f.claim(durableConsumer, connection, { max_items: 1 });
  f.store.revokeConnection(f.admin, connection.connection_id);
  assert.deepEqual(
    [f.consumerRow(durableConsumer).state, f.consumerRow(durableConsumer).stop_reason],
    ['stopped', 'connection_revoked'],
  );
  assert.deepEqual(
    f.rows(durableConsumer).map(d => [d.state, d.state_reason]),
    [
      ['uncertain', 'connection_ended'],
      ['cancelled', 'connection_ended'],
    ],
  );
  assert.equal(f.store.get('SELECT state FROM delivery_attempts WHERE id=?', inFlight.attempt.id).state, 'expired');
  assert.throws(() => f.report(inFlight.attempt, 'accepted', { evidence: 'local_write' }, connection), { status: 401 });
});

test('sessão convertida em permanente: os consumidores dela param (credential_replaced) e o em voo fica uncertain', async t => {
  const f = setup(t);
  const consumer = f.open(),
    helperConsumer = f.open(f.helper);
  for (let i = 0; i < 3; i++) f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const { attempt } = f.claim(consumer, f.agent, { max_items: 2 });
  f.store.updatePrincipal(f.admin, f.agent.id, { identity_mode: 'durable' });
  assert.deepEqual(
    [f.consumerRow(consumer).state, f.consumerRow(consumer).stop_reason],
    ['stopped', 'credential_replaced'],
  );
  assert.deepEqual(
    f.rows(consumer).map(d => [d.state, d.state_reason]),
    [
      ['uncertain', 'consumer_stopped'],
      ['uncertain', 'consumer_stopped'],
      ['cancelled', 'consumer_stopped'],
    ],
    'a fila sai cancelada; a tentativa aberta vence na hora (1.13.1)',
  );
  assert.equal(f.store.get('SELECT state FROM delivery_attempts WHERE id=?', attempt.id).state, 'expired');
  assert.deepEqual(f.transitions(f.rows(consumer)[2].id).at(-1), {
    from_state: 'queued',
    to_state: 'cancelled',
    reason: 'consumer_stopped',
    attempt_id: null,
    actor_id: null,
  });
  assert.equal(f.consumerRow(helperConsumer).state, 'active', 'outra identidade não muda');
  assert.equal(attempt.items.length, 2);
  // A credencial da sessão não volta: o consumidor não é assumido nem reaberto por ninguém.
  assert.throws(() => f.store.authenticateToken(f.agent.token), { status: 401 });
});

test('desfecho de pedido vai ao autor, pela conexão de autoria; filtros por sala e evento só restringem', async t => {
  const f = setup(t);
  const authorConsumer = f.open(f.helper),
    filtered = f.open(f.helper, { filters: { events: ['mention'] } }),
    otherRoom = f.room('Outra', [f.agent.id, f.helper.id]),
    byRoom = f.open(f.helper, { filters: { rooms: [otherRoom.id] } });
  const request = f.ask(f.helper, f.free, f.agent);
  const outcomeId = f.outcome(request, { outcome: 'dismissed', reason: 'Sem contribuição' });
  f.post(f.agent, otherRoom, { mentions: [f.helper.id], notify: 'mentioned' });
  const { attempt } = f.claim(authorConsumer, f.helper, { max_items: 50 });
  assert.deepEqual(attempt.items[0], {
    delivery_id: attempt.items[0].delivery_id,
    event_key: 'outcome:' + outcomeId,
    event: 'request_outcome',
    room_id: f.free.id,
    outcome_id: outcomeId,
    outcome: 'dismissed',
    reason: 'Sem contribuição',
    response_request_id: request.id,
    message_id: f.store.get('SELECT message_id FROM response_requests WHERE id=?', request.id).message_id,
    created_at: f.now() - 2100,
    attempts: 1,
    queued_at: f.now(),
  });
  assert.deepEqual(
    f.claim(filtered, f.helper).attempt.items.map(item => item.event),
    ['mention'],
  );
  assert.deepEqual(
    f.claim(byRoom, f.helper).attempt.items.map(item => item.room_id),
    [otherRoom.id],
  );
  const recipient = f.claim(f.open(f.agent), f.agent).attempt.items.map(item => item.event);
  assert.deepEqual(recipient, ['response_requested'], 'o destinatário recebe o pedido, nunca o desfecho');
});

test('vistas: list_deliveries pagina, waiting_runtime com runtime ocupado e a coluna stage do administrador', async t => {
  const f = setup(t);
  const consumer = f.open();
  const request = f.ask(f.helper, f.free, f.agent);
  for (let i = 0; i < 3; i++) f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  f.claim(consumer, f.agent, { max_items: 0 + 1 });
  f.store.run("UPDATE principals SET runtime_state='busy',runtime_reported_at=? WHERE id=?", f.now(), f.agent.id);
  const first = f.store.listDeliveries(f.agent, { consumer_id: consumer.id, limit: 2 });
  assert.deepEqual(
    first.deliveries.map(d => [d.state, d.display_state]),
    [
      ['dispatching', 'dispatching'],
      ['queued', 'waiting_runtime'],
    ],
  );
  const second = f.store.listDeliveries(f.agent, { consumer_id: consumer.id, limit: 2, cursor: first.next_cursor });
  assert.equal(second.deliveries.length, 2);
  assert.equal(second.next_cursor, null);
  assert.throws(() => f.store.listDeliveries(f.agent, { consumer_id: consumer.id, cursor: 'e30' }), {
    status: 400,
    message: 'Cursor de entregas inválido.',
  });
  assert.deepEqual(
    f.store.listDeliveries(f.agent, {}).consumers.map(c => [c.id, c.runtime_state, c.backlog]),
    [[consumer.id, 'busy', { queued: 3, retry_wait: 0, dispatching: 1, uncertain: 0 }]],
  );
  const admin = () => f.store.adminDeliveries(f.admin, { consumer_id: consumer.id });
  assert.deepEqual(
    admin().deliveries.map(d => d.stage),
    Array(4).fill('access_approved'),
  );
  f.store.trackDeliveryStream(consumer.id, 1);
  assert.equal(admin().consumer.stage, 'stream_open');
  const attemptId = f.store.get("SELECT id FROM delivery_attempts WHERE state='open'").id;
  f.report({ id: attemptId }, 'accepted', { evidence: 'runtime_ack' });
  f.post(f.agent, f.free, {
    body: 'Resposta',
    reply_to: f.store.get('SELECT message_id FROM response_requests WHERE id=?', request.id).message_id,
  });
  const view = admin();
  assert.deepEqual(
    view.deliveries.map(d => d.stage),
    ['responded', 'stream_open', 'stream_open', 'stream_open'],
  );
  assert.equal(typeof view.deliveries[0].reply_message_id, 'number');
  f.store.trackDeliveryStream(consumer.id, -1);
  f.store.updatePrincipal(f.admin, f.agent.id, { enabled: false });
  assert.deepEqual(
    f.store.adminDeliveries(f.admin, {}).consumers.map(c => [c.id, c.stage, c.streams]),
    [[consumer.id, 'access_revoked', 0]],
  );
});

test('deliveryStats: contagens por estado, incerteza com mais de 24 h e consumidor no teto em warn', async t => {
  const f = setup(t);
  const consumer = f.open();
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const { attempt } = f.claim(consumer, f.agent, { lease_ms: 10000 });
  let stats = f.store.deliveryStats();
  assert.deepEqual(
    [stats.level, stats.kind, stats.deliveries.dispatching, stats.open_attempts, stats.consumers.active],
    ['info', 'delivery_ledger', 1, 1, 1],
  );
  f.advance(DAY + 10000);
  f.report(attempt, 'uncertain');
  f.advance(DAY);
  stats = f.store.deliveryStats();
  assert.deepEqual([stats.level, stats.uncertain_over_24h, stats.consumers_at_limit], ['warn', 1, 0]);
});

test('sala pausada: a mensagem ainda não materializada entra bloqueada, e o cursor não passa por ela', async t => {
  const f = setup(t);
  const consumer = f.open();
  f.post(f.helper, f.free, { body: 'Antes da pausa', mentions: [f.agent.id], notify: 'mentioned' });
  f.store.control(f.admin, f.free.id, 'pause');
  assert.equal(f.claim(consumer).reason, 'empty');
  const [queued] = f.store.listDeliveries(f.agent, { consumer_id: consumer.id }).deliveries;
  assert.deepEqual([queued.event, queued.state, queued.blocked], ['mention', 'queued', 'room_paused']);
  f.store.control(f.admin, f.free.id, 'resume');
  assert.deepEqual(
    f.claim(consumer).attempt.items.map(item => item.delivery_id),
    [queued.id],
  );
});

test('costuras da reassociação: só as entregas de execução; o desfecho ao autor (mesmo pedido) fica de fora', async t => {
  const f = setup(t);
  const author = f.open(f.helper),
    recipient = f.open();
  const request = f.ask(f.helper, f.free, f.agent);
  f.outcome(request, { outcome: 'execution_failed' });
  const job = f.claim(recipient, f.agent, { lease_ms: 10000 }),
    notice = f.claim(author, f.helper, { lease_ms: 10000 });
  assert.equal(notice.attempt.items[0].response_request_id, request.id, 'o desfecho leva o id do pedido');
  assert.deepEqual(
    f.store.jobDeliveryStates('response_request', request.id).map(d => d.id),
    [job.attempt.items[0].delivery_id],
  );
  f.store.tx(() =>
    f.store.settleJobDeliveries('response_request', request.id, { decision: 'abandon', actorId: 'admin' }),
  );
  assert.equal(f.row(job.attempt.items[0].delivery_id).state, 'cancelled');
  assert.equal(f.row(notice.attempt.items[0].delivery_id).state, 'dispatching', 'o aviso ao autor segue em voo');
  // Autor sem consumidor (o administrador humano): o desfecho não vai a ninguém, sem erro.
  const adminRequest = f.ask(f.admin, f.free, f.agent);
  f.outcome(adminRequest, { outcome: 'dismissed' });
  f.report(notice.attempt, 'accepted', { evidence: 'local_write' }, f.helper);
  assert.equal(f.claim(author, f.helper).reason, 'empty');
  assert(
    !f.store.all("SELECT event FROM deliveries WHERE consumer_id=? AND event='request_outcome'", recipient.id).length,
  );
});

test('ACK da conexão antiga depois da reassociação: recusado, late_report_at e late_result_refused à parte', async t => {
  const f = setup(t);
  const durable = f.durableAgent('Permanente');
  f.store.setMember(f.admin, f.free.id, durable.id, 'speaker');
  const scope = [{ room_id: f.free.id, role: 'speaker' }],
    oldConnection = f.connect(durable, scope),
    newConnection = f.connect(durable, scope);
  f.store.setConnectionRoute(f.admin, {
    room_id: f.free.id,
    principal_id: durable.id,
    connection_id: oldConnection.connection_id,
  });
  const consumer = f.open(oldConnection);
  const requests = [f.ask(f.helper, f.free, durable), f.ask(f.helper, f.free, durable)];
  const recorded = [];
  t.mock.method(f.store, 'recordExecutionEvent', event => {
    assert.equal(f.store.db.isTransaction, true, 'numa transação própria');
    recorded.push(event);
  });
  const { attempt } = f.claim(consumer, oldConnection, { lease_ms: 10000 });
  // Reassociação (F2) do primeiro pedido: destino novo, sequência nova e o histórico.
  const [moved, kept] = attempt.items;
  f.store.tx(() => {
    f.store.run(
      'UPDATE response_requests SET target_connection_id=?,target_generation=1,dispatch_seq=dispatch_seq+1 WHERE id=?',
      newConnection.connection_id,
      moved.response_request_id,
    );
    f.store.run(
      `INSERT INTO execution_events(job_type,job_id,room_id,action,from_connection_id,from_generation,to_connection_id,
      to_generation,dispatch_seq,actor_id,reason,created_at) VALUES('response_request',?,?,'reassigned',?,1,?,1,2,'admin','x',?)`,
      moved.response_request_id,
      f.free.id,
      oldConnection.connection_id,
      newConnection.connection_id,
      f.now(),
    );
    f.store.settleJobDeliveries('response_request', moved.response_request_id, { decision: 'keep', actorId: 'admin' });
  });
  const out = f.report(attempt, 'accepted', { evidence: 'runtime_ack' }, oldConnection);
  assert.equal(out.attempt.late, true, 'o ACK tardio fica na tentativa');
  assert.deepEqual(
    out.deliveries.map(d => [d.id, d.state]),
    [
      [moved.delivery_id, 'uncertain'],
      [kept.delivery_id, 'accepted'],
    ],
  );
  assert.deepEqual(recorded, [
    {
      jobType: 'response_request',
      jobId: moved.response_request_id,
      roomId: f.free.id,
      action: 'late_result_refused',
      fromConnectionId: oldConnection.connection_id,
      fromGeneration: 1,
      toConnectionId: newConnection.connection_id,
      toGeneration: 1,
      dispatchSeq: 2,
      actorId: durable.id,
      reason: 'report_delivery_attempt',
    },
  ]);
  assert.equal(f.report(attempt, 'accepted', { evidence: 'runtime_ack' }, oldConnection).duplicate, true);
  assert.equal(recorded.length, 1, 'o relato repetido não grava de novo');
  assert.equal(requests.length, 2);
});

test('drenagem (SIGTERM): o claim devolve draining com retry_after_ms e não materializa nem assume', async t => {
  const f = setup(t);
  const consumer = f.open();
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  f.store.draining = true;
  const out = f.claim(consumer);
  assert.deepEqual([out.attempt, out.reason, out.retry_after_ms, out.materialized], [null, 'draining', 5000, 0]);
  assert.equal(f.rows(consumer).length, 0);
  f.store.draining = false;
  assert.equal(f.claim(consumer).attempt.items.length, 1);
});

test('tick do protocolo 3: grava numa janela synchronous=NORMAL e devolve o nível; o claim fica em FULL', async t => {
  const f = setup(t);
  const consumer = f.open();
  f.store.db.exec('PRAGMA synchronous=FULL');
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const commands = [],
    exec = f.store.db.exec.bind(f.store.db);
  t.mock.method(f.store.db, 'exec', sql => {
    commands.push(sql);
    return exec(sql);
  });
  // Sem materialize, só lê: nenhum comando e a fila conta o que ainda não foi gravado.
  assert.equal(f.store.deliveryStreamState(f.agent, consumer.id, { materialize: false }).ready.queued, 1);
  assert.deepEqual(commands, []);
  assert.equal(f.rows(consumer).length, 0);
  f.store.deliveryStreamState(f.agent, consumer.id);
  assert.deepEqual(commands.splice(0), [
    'PRAGMA synchronous=NORMAL',
    'BEGIN IMMEDIATE',
    'COMMIT',
    'PRAGMA synchronous=FULL',
  ]);
  assert.equal(f.rows(consumer).length, 1);
  f.claim(consumer);
  assert.deepEqual(commands, ['BEGIN IMMEDIATE', 'COMMIT'], 'o claim grava a tentativa com o nível da conexão');
});

test('reassociação real (F2) com entrega em voo: keep exige decisão, o ACK antigo é recusado e registrado', async t => {
  const f = setup(t);
  const durable = f.durableAgent('Permanente');
  f.store.setMember(f.admin, f.free.id, durable.id, 'speaker');
  const scope = [{ room_id: f.free.id, role: 'speaker' }],
    oldConnection = f.connect(durable, scope),
    newConnection = f.connect(durable, scope);
  f.store.setConnectionRoute(f.admin, {
    room_id: f.free.id,
    principal_id: durable.id,
    connection_id: oldConnection.connection_id,
  });
  const oldConsumer = f.open(oldConnection),
    newConsumer = f.open(newConnection);
  const request = f.ask(f.helper, f.free, durable);
  const { attempt } = f.claim(oldConsumer, oldConnection, { lease_ms: 10000 });
  const reassign = extra =>
    f.store.reassignExecution(f.admin, {
      response_request_id: request.id,
      connection_id: newConnection.connection_id,
      reason: 'Outra conexão',
      ...extra,
    });
  assert.throws(() => reassign(), { status: 409, code: 'uncertain_decision_required' });
  reassign({ uncertain_decision: 'keep' });
  const out = f.report(attempt, 'accepted', { evidence: 'runtime_ack' }, oldConnection);
  assert.deepEqual([out.attempt.late, out.deliveries[0].state], [true, 'uncertain']);
  assert.deepEqual(
    f.store
      .all(
        "SELECT action,reason,from_connection_id FROM execution_events WHERE job_id=? AND action<>'assigned' ORDER BY id",
        request.id,
      )
      .map(row => [row.action, row.reason, row.from_connection_id]),
    [
      ['reassigned', 'Outra conexão', oldConnection.connection_id],
      ['late_result_refused', 'report_delivery_attempt', oldConnection.connection_id],
    ],
  );
  // A conexão nova recebe o pedido na sequência nova.
  const fresh = f.claim(newConsumer, newConnection);
  assert.deepEqual(
    fresh.attempt.items.map(item => item.event_key),
    [`response:${request.id}:2`],
  );
});

// 1.19.1: a vista do consumidor leva runtime_reported_at (null sem declaração), para o painel separar
// "nunca declarou" de "declaração vencida", que no runtime_state são os dois unknown.
test('vista do consumidor: runtime_reported_at null sem declaração; com a declaração vencida, a data dela', async t => {
  const f = setup(t);
  const consumer = f.open();
  const view = () => f.store.listDeliveries(f.agent, {}).consumers.find(c => c.id === consumer.id);
  assert.deepEqual([view().runtime_state, view().runtime_reported_at], ['unknown', null]);
  const at = f.now();
  f.store.setPresence(f.agent, { runtime: 'available' });
  assert.deepEqual([view().runtime_state, view().runtime_reported_at], ['available', at]);
  f.advance(24 * 3600 * 1000);
  assert.deepEqual([view().runtime_state, view().runtime_reported_at], ['unknown', at]);
});
