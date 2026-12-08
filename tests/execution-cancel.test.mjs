// Cancelamento do pedido pelo solicitante (1.13, B01.6 e lacuna B03): o autor da mensagem, pela
// mesma conexão quando permanente, ou o administrador humano (HTTP). O pedido sai dismissed com
// outcome_code=cancelled; a execução em andamento é interrompida e não publica mais.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { executionFixture, refusal } from './execution-fixture.mjs';

const cancel = (f, p, requestId, reason = 'Já resolvi') =>
  f.store.cancelResponseRequest(p, { response_request_id: requestId, reason });

test('autor cancela o pedido pendente: desfecho, histórico e repetição idempotente', t => {
  const f = executionFixture(t);
  const request = f.ask();
  const out = cancel(f, f.asker, request.id, '  Já resolvi  ');
  assert.equal(out.cancelled, true);
  assert.deepEqual(
    [
      out.response_request.state,
      out.response_request.execution_state,
      out.response_request.outcome_code,
      out.response_request.outcome_reason,
      out.response_request.dispatch_seq,
    ],
    ['dismissed', 'completed', 'cancelled', 'Já resolvi', 1],
  );
  assert.deepEqual(f.outcomes(request.id), [
    {
      outcome: 'cancelled',
      reason: 'Já resolvi',
      actor_id: f.asker.id,
      author_id: f.asker.id,
      recipient_id: f.worker.id,
    },
  ]);
  assert.deepEqual(
    f.events('response_request', request.id).map(event => [event.action, event.actor_id, event.reason]),
    [['cancelled', f.asker.id, 'Já resolvi']],
  );
  const again = cancel(f, f.asker, request.id);
  assert.deepEqual([again.cancelled, again.duplicate], [true, true]);
  assert.equal(f.outcomes(request.id).length, 1);
  // Já respondido: nada muda e o estado atual volta.
  const answered = f.ask();
  f.store.postMessage(f.worker, f.free.id, {
    body: 'Resposta',
    request_key: randomUUID(),
    reply_to: answered.message_id,
  });
  assert.deepEqual(cancel(f, f.asker, answered.id), { cancelled: false, state: 'resolved' });
  // Pelo MCP: mesma forma.
  const third = f.ask();
  const mcp = f.mcp(f.asker, 'cancel_response_request', { response_request_id: third.id, reason: 'Sem uso' });
  assert.equal(mcp.structuredContent.cancelled, true);
});

test('execução em andamento é interrompida: turn_status inativo e nenhuma resposta publicável', t => {
  const f = executionFixture(t);
  const request = f.ask(),
    turn = f.claim(f.worker, request.id);
  assert.equal(f.store.turnStatus(f.worker, request.id, turn.token).active, true);
  const out = cancel(f, f.asker, request.id);
  assert.deepEqual([out.response_request.execution_state, f.row(request.id).lease_hash], ['interrupted', null]);
  assert.equal(f.store.turnStatus(f.worker, request.id, turn.token).active, false);
  assert.deepEqual(
    refusal(() =>
      f.store.postMessage(f.worker, f.free.id, {
        body: 'Resposta tardia',
        request_key: randomUUID(),
        turn_id: request.id,
        turn_token: turn.token,
      }),
    ),
    [409, 'Execução inválida, expirada ou interrompida.', 'license_invalid'],
  );
  assert.deepEqual(
    refusal(() => f.store.failTurn(f.worker, request.id, turn.token, 'x')),
    [409, 'Este turno já foi interrompido.', 'license_invalid'],
  );
  assert.equal(f.row(request.id).reply_message_id, null);
});

test('só o autor, pela conexão de autoria; sem acesso à sala, a recusa de pedido inexistente', t => {
  const f = executionFixture(t);
  const request = f.ask();
  assert.deepEqual(
    refusal(() => cancel(f, f.worker, request.id)),
    [403, 'Somente o autor da mensagem cancela o pedido.', 'not_request_author'],
  );
  const outsider = f.store.authenticateToken(f.store.createPrincipal(f.admin, { name: 'Fora' }).token);
  for (const id of [request.id, 'nao-existe'])
    assert.deepEqual(
      refusal(() => cancel(f, outsider, id)),
      [404, 'Pedido de resposta não encontrado.', null],
    );
  // Autor permanente: a mensagem pela conexão A só é cancelada por A.
  const out = f.store.postMessage(f.a, f.free.id, {
    body: 'Pergunta da conexão A',
    request_key: randomUUID(),
    mentions: [f.worker.id],
    requires_response: true,
  });
  const durableRequest = out.response_requests[0].id;
  assert.deepEqual(
    refusal(() => cancel(f, f.b, durableRequest)),
    [403, 'O pedido só pode ser cancelado pela conexão que publicou a mensagem.', 'not_request_author'],
  );
  // Conexão sem a sala no escopo: sem oráculo.
  const elsewhere = f.connect([]);
  assert.deepEqual(
    refusal(() => cancel(f, elsewhere, durableRequest)),
    [404, 'Pedido de resposta não encontrado.', null],
  );
  assert.equal(cancel(f, f.a, durableRequest).cancelled, true);
  // A credencial de escuta não cancela.
  const listen = f.store.authenticateToken(f.store.issueListenCredential(f.a).token);
  assert.equal(refusal(() => cancel(f, listen, request.id))[0], 403);
  // Motivo obrigatório, medido antes de procurar o pedido.
  for (const reason of ['   ', 'x'.repeat(301)])
    assert.deepEqual(
      refusal(() => cancel(f, f.asker, 'nao-existe', reason)),
      [400, 'Motivo: informe entre 1 e 300 caracteres.', null],
    );
});

test('administrador cancela pelo HTTP qualquer pedido; a observadora humana não', async t => {
  const f = executionFixture(t);
  const request = f.ask(),
    turn = f.claim(f.worker, request.id);
  const out = await f.http('POST', `/api/response-requests/${request.id}/cancel`, { reason: 'Encerrado pelo painel' });
  assert.equal(out.status, 200);
  assert.deepEqual(
    [out.json.cancelled, out.json.response_request.execution_state, out.json.response_request.outcome_code],
    [true, 'interrupted', 'cancelled'],
  );
  assert.equal(f.store.turnStatus(f.worker, request.id, turn.token).active, false);
  assert.deepEqual(f.outcomes(request.id)[0], {
    outcome: 'cancelled',
    reason: 'Encerrado pelo painel',
    actor_id: 'admin',
    author_id: f.asker.id,
    recipient_id: f.worker.id,
  });
  assert.deepEqual(await f.http('POST', '/api/response-requests/nao-existe/cancel', { reason: 'x' }), {
    status: 404,
    json: { error: 'Pedido de resposta não encontrado.' },
  });
  const reader = f.store.principal(
    f.store.createPrincipal(f.admin, { name: 'Leitora', kind: 'human', username: 'leitora' }, 'hash').participant.id,
  );
  assert.deepEqual(
    refusal(() => cancel(f, reader, f.ask().id)),
    [403, 'Apenas o administrador pode realizar esta ação.', null],
  );
});
