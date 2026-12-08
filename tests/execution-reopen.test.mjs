// Reabertura explícita (1.13, B01.4): o destinatário, no próprio trabalho e pela conexão dele, ou o
// administrador humano levam failed ou interrupted de volta a pending, com dispatch_seq novo e até
// 3 vezes; a quarta é 409 reopen_limit_reached. Nunca automática.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { executionFixture, refusal } from './execution-fixture.mjs';

const reopen = (f, p, input) => f.store.reopenExecution(p, { reason: 'Tentar de novo', ...input });
// Assume e falha o pedido livre; devolve a linha.
function fail(f, p, requestId, error = 'Falhou') {
  const turn = f.claim(p, requestId);
  f.store.failTurn(p, requestId, turn.token, error);
  return f.row(requestId);
}

test('destinatário reabre a própria execução failed até 3 vezes; a quarta é reopen_limit_reached', t => {
  const f = executionFixture(t);
  const request = f.ask();
  for (let attempt = 1; attempt <= 3; attempt++) {
    fail(f, f.worker, request.id, 'Erro ' + attempt);
    const out = reopen(f, f.worker, { response_request_id: request.id });
    assert.deepEqual(
      [out.reopened, out.dispatch_seq, out.response_request.execution_state, out.response_request.execution_attempts],
      [true, attempt + 1, 'pending', attempt],
    );
    assert.equal(out.response_request.error, null);
  }
  fail(f, f.worker, request.id, 'Erro 4');
  assert.deepEqual(
    refusal(() => reopen(f, f.worker, { response_request_id: request.id })),
    [409, 'Limite de 3 reaberturas desta execução atingido.', 'reopen_limit_reached'],
  );
  // O administrador também respeita o teto.
  assert.deepEqual(refusal(() => reopen(f, f.admin, { response_request_id: request.id }))[2], 'reopen_limit_reached');
  const events = f.events('response_request', request.id);
  assert.deepEqual(
    events.map(event => [event.action, event.dispatch_seq, event.actor_id, event.reason, event.prior_error]),
    [1, 2, 3].map(n => ['reopened', n + 1, f.worker.id, 'Tentar de novo', `Erro ${n}`]),
  );
  assert.deepEqual(
    f.outcomes(request.id).map(out => out.outcome),
    [
      'execution_failed',
      'reopened',
      'execution_failed',
      'reopened',
      'execution_failed',
      'reopened',
      'execution_failed',
    ],
  );
  // Nunca automático: nada volta a pending sem a chamada.
  f.advance(3_600_000);
  f.store.listResponseRequests(f.worker, {});
  assert.equal(f.row(request.id).execution_state, 'failed');
});

test('só failed ou interrupted reabre; pedido encerrado, alheio ou de outra conexão é recusado', t => {
  const f = executionFixture(t);
  const pending = f.ask();
  assert.deepEqual(
    refusal(() => reopen(f, f.worker, { response_request_id: pending.id })),
    [409, 'Só uma execução failed ou interrupted pode ser reaberta.', 'execution_not_reopenable'],
  );
  f.claim(f.worker, pending.id);
  assert.equal(refusal(() => reopen(f, f.worker, { response_request_id: pending.id }))[2], 'execution_not_reopenable');
  // Trabalho de outro participante: inexistente para quem pede.
  const other = f.ask();
  fail(f, f.worker, other.id);
  assert.deepEqual(
    refusal(() => reopen(f, f.asker, { response_request_id: other.id })),
    [404, 'Execução não encontrada.', null],
  );
  f.store.dismissResponseRequest(f.worker, { response_request_id: other.id });
  assert.deepEqual(
    refusal(() => reopen(f, f.worker, { response_request_id: other.id })),
    [409, 'O pedido de resposta já foi encerrado.', 'request_not_pending'],
  );
  // Permanente: só a conexão executora reabre; a outra recebe a recusa de conexão alheia.
  const durable = f.ask(f.durable);
  fail(f, f.a, durable.id);
  assert.deepEqual(
    refusal(() => reopen(f, f.b, { response_request_id: durable.id })),
    [409, 'Este pedido pertence a outra conexão ou aguarda atribuição do administrador.', null],
  );
  assert.equal(
    reopen(f, f.a, { response_request_id: durable.id }).response_request.target_connection_id,
    f.a.connection_id,
  );
  // Interrompido pelo encerramento da conexão: só o administrador reabre (ou reassocia).
  const interrupted = f.ask(f.durable);
  f.store.revokeConnection(f.admin, f.a.connection_id);
  assert.deepEqual(
    [f.row(interrupted.id).execution_state, f.row(interrupted.id).error_code],
    ['interrupted', 'connection_closed'],
  );
  const out = reopen(f, f.admin, { response_request_id: interrupted.id });
  assert.deepEqual([out.response_request.execution_state, out.dispatch_seq], ['pending', 2]);
  // A volta a pending limpa o erro e o código; o histórico guarda os dois fora do motivo (1.24, L1).
  assert.deepEqual([f.row(interrupted.id).error, f.row(interrupted.id).error_code], [null, null]);
  const [event] = f.events('response_request', interrupted.id);
  assert.deepEqual(
    [event.reason, event.prior_error, event.prior_error_code],
    ['Tentar de novo', 'Conexão encerrada.', 'connection_closed'],
  );
  for (const job of [{}, { response_request_id: 'a', turn_id: 'b' }])
    assert.deepEqual(
      refusal(() => reopen(f, f.worker, job)),
      [400, 'Informe exatamente um entre response_request_id e turn_id.', null],
    );
  const reader = f.store.principal(
    f.store.createPrincipal(f.admin, { name: 'Leitora', kind: 'human', username: 'leitora' }, 'hash').participant.id,
  );
  assert.deepEqual(
    refusal(() => reopen(f, reader, { response_request_id: durable.id })),
    [403, 'Apenas o administrador pode realizar esta ação.', null],
  );
});

test('destinatário sem fala não reabre; o administrador reabre só com o destinatário autorizado', t => {
  const f = executionFixture(t);
  // No legado, perder a fala pausa a sala e deixa o turno interrompido (o pedido livre sairia dismissed).
  f.store.postMessage(f.admin, f.legacy.id, {
    body: 'Sua vez',
    request_key: randomUUID(),
    requires_response: true,
    recipient_id: f.worker.id,
  });
  const turnId = f.store.get('SELECT id FROM turns WHERE agent_id=?', f.worker.id).id;
  f.store.setMember(f.admin, f.legacy.id, f.worker.id, 'observer');
  assert.equal(f.store.get('SELECT state FROM turns WHERE id=?', turnId).state, 'interrupted');
  assert.deepEqual(
    refusal(() => reopen(f, f.worker, { turn_id: turnId })),
    [403, 'Você pode acompanhar esta sala, mas não enviar mensagens.', null],
  );
  assert.deepEqual(
    refusal(() => reopen(f, f.admin, { turn_id: turnId })),
    [409, 'O destinatário da execução precisa estar autorizado.', null],
  );
  f.store.setMember(f.admin, f.legacy.id, f.worker.id, 'speaker');
  assert.equal(reopen(f, f.admin, { turn_id: turnId }).turn.state, 'pending');
  assert.equal(f.events('turn', turnId)[0].actor_id, 'admin');
});

test('turno legado interrompido reabre com dispatch_seq novo; o teto conta pelo histórico', t => {
  const f = executionFixture(t);
  f.store.postMessage(f.admin, f.legacy.id, {
    body: 'Sua vez',
    request_key: randomUUID(),
    requires_response: true,
    recipient_id: f.worker.id,
  });
  const turnId = f.store.get('SELECT id FROM turns WHERE agent_id=?', f.worker.id).id;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const turn = f.store.claimTurn(f.worker, f.legacy.id, { includeContext: false }).turn;
    // Falha no legado pausa a sala; a reabertura volta o turno a pending e a sala segue pausada.
    assert.deepEqual(f.store.failTurn(f.worker, turn.id, turn.token, 'Falhou'), { paused: true });
    const out = reopen(f, f.worker, { turn_id: turnId });
    assert.deepEqual([out.turn.state, out.turn.dispatch_seq, out.dispatch_seq], ['pending', attempt + 1, attempt + 1]);
    assert.equal(f.store.get('SELECT state FROM rooms WHERE id=?', f.legacy.id).state, 'paused');
    assert.equal(f.store.claimTurn(f.worker, f.legacy.id).turn, null);
    f.store.control(f.admin, f.legacy.id, 'resume');
  }
  const turn = f.store.claimTurn(f.worker, f.legacy.id, { includeContext: false }).turn;
  f.store.failTurn(f.worker, turn.id, turn.token, 'Falhou');
  assert.equal(refusal(() => reopen(f, f.worker, { turn_id: turnId }))[2], 'reopen_limit_reached');
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM request_outcomes').n, 0);
  // Pelo MCP, o mesmo código no erro estruturado.
  const mcp = f.mcp(f.worker, 'reopen_execution', { turn_id: turnId, reason: 'De novo' });
  assert.deepEqual([mcp.isError, mcp.structuredContent?.error?.code], [true, 'reopen_limit_reached']);
});
