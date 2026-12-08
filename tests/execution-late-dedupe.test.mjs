// Resultado tardio repetido (1.13.2, SEG-1): late_result_refused fica uma vez por trabalho, conexão,
// geração, despacho e operação. A repetição continua recusada com 409 license_invalid, mas não grava
// outra linha na tabela só de inserção. Uma nova volta do trabalho (outra reassociação, com
// dispatch_seq novo) grava de novo. Vale para os dois caminhos (turn_id e reply_to) e para o relato
// do diário, que passa pelo mesmo recordExecutionEvent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { executionFixture, refusal } from './execution-fixture.mjs';

const otherConnection = 'Este pedido pertence a outra conexão ou aguarda atribuição do administrador.';
const refused = [409, otherConnection, 'license_invalid'];
const reassign = (f, request, connection, extra = {}) =>
  f.store.reassignExecution(f.admin, {
    response_request_id: request.id,
    connection_id: connection.connection_id,
    reason: 'A parou',
    ...extra,
  });
const late = (f, jobId) =>
  f
    .events('response_request', jobId)
    .filter(event => event.action === 'late_result_refused')
    .map(event => [event.reason, event.from_connection_id, event.dispatch_seq]);
const reply = (f, p, request) =>
  f.store.postMessage(p, f.free.id, { body: 'Tardia de A', request_key: randomUUID(), reply_to: request.message_id });

test('reply_to repetido depois da reassociação: sempre 409, uma linha só por despacho', t => {
  const f = executionFixture(t);
  const request = f.ask(f.durable);
  const seq = reassign(f, request, f.b).dispatch_seq;
  for (let i = 0; i < 40; i++)
    assert.deepEqual(
      refusal(() => reply(f, f.a, request)),
      refused,
      `tentativa ${i}`,
    );
  assert.deepEqual(late(f, request.id), [['send_message', f.a.connection_id, seq]]);
  assert.equal(f.store.get("SELECT COUNT(*) AS n FROM messages WHERE body='Tardia de A'").n, 0);
  // Nova volta: de volta para A e de novo para B. O despacho muda e a recusa nova fica registrada.
  reassign(f, request, f.a);
  const next = reassign(f, request, f.b).dispatch_seq;
  assert(next > seq);
  for (let i = 0; i < 10; i++)
    assert.deepEqual(
      refusal(() => reply(f, f.a, request)),
      refused,
    );
  assert.deepEqual(late(f, request.id), [
    ['send_message', f.a.connection_id, seq],
    ['send_message', f.a.connection_id, next],
  ]);
});

test('turn_id repetido: uma linha por operação, também depois que B conclui', t => {
  const f = executionFixture(t);
  const request = f.ask(f.durable),
    turn = f.claim(f.a, request.id);
  const seq = reassign(f, request, f.b, { interrupt: true }).dispatch_seq;
  const publish = () =>
    f.store.postMessage(f.a, f.free.id, {
      body: 'Tardia de A',
      request_key: randomUUID(),
      turn_id: request.id,
      turn_token: turn.token,
    });
  for (let i = 0; i < 20; i++) {
    assert.deepEqual(refusal(publish), refused);
    assert.deepEqual(
      refusal(() => f.store.failTurn(f.a, request.id, turn.token, 'Tarde')),
      refused,
    );
  }
  const fresh = f.claim(f.b, request.id);
  f.store.postMessage(f.b, f.free.id, {
    body: 'Resposta de B',
    request_key: randomUUID(),
    turn_id: request.id,
    turn_token: fresh.token,
  });
  assert.equal(f.row(request.id).state, 'resolved');
  for (let i = 0; i < 20; i++) assert.deepEqual(refusal(publish), refused);
  assert.deepEqual(late(f, request.id), [
    ['send_message', f.a.connection_id, seq],
    ['fail_turn', f.a.connection_id, seq],
  ]);
});

test('recordExecutionEvent: late_result_refused igual devolve a linha existente; as outras ações sempre gravam', t => {
  const f = executionFixture(t);
  const request = f.ask(f.durable);
  reassign(f, request, f.b);
  const event = {
    jobType: 'response_request',
    jobId: request.id,
    roomId: request.room_id,
    action: 'late_result_refused',
    fromConnectionId: f.a.connection_id,
    fromGeneration: f.a.connection_generation,
    toConnectionId: f.b.connection_id,
    toGeneration: f.b.connection_generation,
    dispatchSeq: f.row(request.id).dispatch_seq,
    actorId: f.durable.id,
    reason: 'report_delivery_attempt',
  };
  const first = f.store.tx(() => f.store.recordExecutionEvent(event));
  f.advance(1000);
  assert.equal(
    f.store.tx(() => f.store.recordExecutionEvent(event)),
    first,
  );
  assert.notEqual(
    f.store.tx(() => f.store.recordExecutionEvent({ ...event, reason: 'send_message' })),
    first,
  );
  const count = action =>
    f.store.get('SELECT COUNT(*) AS n FROM execution_events WHERE job_id=? AND action=?', request.id, action).n;
  assert.equal(count('late_result_refused'), 2);
  const reopened = { ...event, action: 'reopened', reason: 'Motivo' };
  f.store.tx(() => f.store.recordExecutionEvent(reopened));
  f.store.tx(() => f.store.recordExecutionEvent(reopened));
  assert.equal(count('reopened'), 2);
});
