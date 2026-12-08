// Transições do pedido (docs/ARQUITETURA.md §6): cada linha da tabela deixa o pedido no estado certo, sem
// licença, com o request_outcomes certo para o autor e o dispatch_seq certo. A resposta não grava
// desfecho (o autor já recebe consultation_result).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { executionFixture } from './execution-fixture.mjs';

// Linha da tabela: estado, execução, outcome_code, desfechos (outcome, reason) e dispatch_seq.
function row(f, id) {
  const request = f.row(id);
  return {
    state: request.state,
    execution_state: request.execution_state,
    outcome_code: request.outcome_code,
    lease_hash: request.lease_hash,
    outcomes: f.outcomes(id).map(out => [out.outcome, out.reason]),
    dispatch_seq: request.dispatch_seq,
  };
}
const expected = (state, executionState, outcomeCode, outcomes, dispatchSeq) => ({
  state,
  execution_state: executionState,
  outcome_code: outcomeCode,
  lease_hash: null,
  outcomes,
  dispatch_seq: dispatchSeq,
});

test('§3.6: dispensa, cancelamento, prazo vencido e sala encerrada encerram o pedido com desfecho', t => {
  const f = executionFixture(t);
  const dismissed = f.ask();
  f.claim(f.worker, dismissed.id);
  assert.equal(f.row(dismissed.id).execution_state, 'running');
  // A dispensa de uma execução running exige a licença vigente.
  const other = f.ask(),
    turn = f.claim(f.worker, other.id);
  f.store.dismissResponseRequest(f.worker, {
    response_request_id: other.id,
    turn_token: turn.token,
    reason: 'Fora do meu escopo',
  });
  assert.deepEqual(
    row(f, other.id),
    expected('dismissed', 'completed', 'dismissed', [['dismissed', 'Fora do meu escopo']], 1),
  );
  assert.equal(f.row(other.id).outcome_reason, 'Fora do meu escopo');
  // Sem motivo, o desfecho vai sem reason.
  const plain = f.ask();
  f.store.dismissResponseRequest(f.worker, { response_request_id: plain.id });
  assert.deepEqual(row(f, plain.id), expected('dismissed', 'completed', 'dismissed', [['dismissed', null]], 1));
  // Cancelamento: running → interrupted; pending → completed.
  f.store.cancelResponseRequest(f.asker, { response_request_id: dismissed.id, reason: 'Desisti' });
  assert.deepEqual(
    row(f, dismissed.id),
    expected('dismissed', 'interrupted', 'cancelled', [['cancelled', 'Desisti']], 1),
  );
  const pending = f.ask();
  f.store.cancelResponseRequest(f.asker, { response_request_id: pending.id, reason: 'Desisti' });
  assert.deepEqual(row(f, pending.id), expected('dismissed', 'completed', 'cancelled', [['cancelled', 'Desisti']], 1));
  // Prazo vencido pela varredura.
  const due = f.ask(f.worker, { respond_within_seconds: 60 });
  f.claim(f.worker, due.id);
  f.advance(60_000);
  f.store.listResponseRequests(f.worker, {});
  assert.deepEqual(
    row(f, due.id),
    expected('dismissed', 'failed', 'expired', [['expired', 'Prazo do pedido vencido.']], 1),
  );
  assert.equal(f.row(due.id).error, 'Prazo do pedido vencido.');
  // Sala encerrada.
  const closed = f.ask();
  f.store.control(f.admin, f.free.id, 'close');
  assert.deepEqual(
    row(f, closed.id),
    expected('dismissed', 'failed', 'room_closed', [['room_closed', 'Encerrada pelo administrador.']], 1),
  );
});

test('§3.6: fail_turn, licença vencida e conexão encerrada mantêm o pedido pending com desfecho', t => {
  const f = executionFixture(t);
  const failed = f.ask(),
    turn = f.claim(f.worker, failed.id);
  f.store.failTurn(f.worker, failed.id, turn.token, 'Runtime caiu');
  assert.deepEqual(row(f, failed.id), expected('pending', 'failed', null, [['execution_failed', 'Runtime caiu']], 1));
  const lapsed = f.ask();
  f.claim(f.worker, lapsed.id);
  f.advance(120_000);
  f.store.listResponseRequests(f.worker, {});
  assert.deepEqual(
    row(f, lapsed.id),
    expected('pending', 'failed', null, [['execution_failed', 'Licença expirada.']], 1),
  );
  const ended = f.ask(f.durable),
    waiting = f.ask(f.durable);
  f.claim(f.a, ended.id);
  f.store.revokeConnection(f.admin, f.a.connection_id);
  for (const id of [ended.id, waiting.id])
    assert.deepEqual(
      row(f, id),
      expected('pending', 'interrupted', null, [['execution_interrupted', 'Conexão encerrada.']], 1),
    );
  assert.equal(f.outcomes(ended.id)[0].actor_id, 'admin');
});

test('§3.6: pausa sem desfecho e retomada com dispatch_seq + 1; reabrir e reassociar sobem e avisam', t => {
  const f = executionFixture(t);
  const paused = f.ask(),
    running = f.ask();
  f.claim(f.worker, running.id);
  f.store.control(f.admin, f.free.id, 'pause');
  for (const id of [paused.id, running.id])
    assert.deepEqual(row(f, id), expected('pending', 'interrupted', null, [], 1));
  f.store.control(f.admin, f.free.id, 'resume');
  for (const id of [paused.id, running.id]) assert.deepEqual(row(f, id), expected('pending', 'pending', null, [], 2));
  const reopened = f.ask(),
    turn = f.claim(f.worker, reopened.id);
  f.store.failTurn(f.worker, reopened.id, turn.token, 'Falhou');
  f.store.reopenExecution(f.worker, { response_request_id: reopened.id, reason: 'De novo' });
  assert.deepEqual(
    row(f, reopened.id),
    expected(
      'pending',
      'pending',
      null,
      [
        ['execution_failed', 'Falhou'],
        ['reopened', 'De novo'],
      ],
      2,
    ),
  );
  const moved = f.ask(f.durable);
  f.store.reassignExecution(f.admin, {
    response_request_id: moved.id,
    connection_id: f.b.connection_id,
    reason: 'Troca',
  });
  assert.deepEqual(row(f, moved.id), expected('pending', 'pending', null, [['reassigned', 'Troca']], 2));
});

test('§3.6: a resposta resolve sem desfecho; o desfecho vai ao autor da mensagem, não a quem pediu', t => {
  const f = executionFixture(t);
  const answered = f.ask();
  f.store.postMessage(f.worker, f.free.id, {
    body: 'Resposta',
    request_key: randomUUID(),
    reply_to: answered.message_id,
  });
  assert.deepEqual(
    { ...row(f, answered.id), reply: f.row(answered.id).reply_message_id !== null },
    { ...expected('resolved', 'completed', null, [], 1), reply: true },
  );
  // Pedido aberto pelo administrador: o autor do desfecho é ele (sem consumidor; a F1 decide a entrega).
  const out = f.store.postMessage(f.admin, f.free.id, {
    body: 'Pergunta do painel',
    request_key: randomUUID(),
    mentions: [f.worker.id],
    requires_response: true,
  });
  f.store.dismissResponseRequest(f.worker, { response_request_id: out.response_requests[0].id, reason: 'Não sei' });
  const [outcome] = f.outcomes(out.response_requests[0].id);
  assert.deepEqual([outcome.author_id, outcome.recipient_id, outcome.actor_id], ['admin', f.worker.id, f.worker.id]);
  // A vista do pedido traz os campos novos.
  const [view] = f.store.listResponseRequests(f.asker, {
    message_id: answered.message_id,
    state: 'resolved',
  }).response_requests;
  assert.deepEqual(Object.keys(view).slice(-7), [
    'dispatch_seq',
    'execution_attempts',
    'respond_by',
    'outcome_code',
    'outcome_reason',
    'error',
    'error_code',
  ]);
});
