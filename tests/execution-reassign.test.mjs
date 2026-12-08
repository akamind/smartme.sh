// Reassociação deliberada de execução (1.13, B01; docs/ARQUITETURA.md §6): só o administrador
// humano move um pedido ou turno para outra conexão do mesmo participante; dispatch_seq sobe, o
// histórico e o desfecho registram, entrega em voo ou incerta exige decisão, e o resultado tardio
// da conexão anterior é recusado e registrado (late_result_refused) numa transação própria. As recusas
// de licença de outra conexão levam 409 license_invalid (DOC-01).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { executionFixture, refusal } from './execution-fixture.mjs';

const otherConnection = 'Este pedido pertence a outra conexão ou aguarda atribuição do administrador.';
const reassign = (f, job, input) => f.store.reassignExecution(f.admin, { ...job, reason: 'A parou', ...input });
const late = (f, jobId) =>
  f
    .events('response_request', jobId)
    .filter(event => event.action === 'late_result_refused')
    .map(event => [event.reason, event.from_connection_id, event.to_connection_id, event.actor_id]);

test('pendente: B assume com dispatch_seq 2; histórico, desfecho e auditoria; repetir é duplicado', t => {
  const f = executionFixture(t);
  const request = f.ask(f.durable);
  assert.deepEqual([request.target_connection_id, request.dispatch_seq], [f.a.connection_id, 1]);
  const out = reassign(f, { response_request_id: request.id }, { connection_id: f.b.connection_id });
  assert.deepEqual(
    [out.reassigned, out.dispatch_seq, out.deliveries, out.response_request.target_connection_id],
    [true, 2, { decision: null, changed: [] }, f.b.connection_id],
  );
  assert.equal(out.response_request.execution_state, 'pending');
  assert.equal(f.claim(f.a, request.id), null);
  const turn = f.claim(f.b, request.id);
  assert.deepEqual([turn.id, turn.dispatch_seq], [request.id, 2]);
  const [event] = f.events('response_request', request.id);
  assert.deepEqual(
    [event.action, event.from_connection_id, event.to_connection_id, event.dispatch_seq, event.actor_id, event.reason],
    ['reassigned', f.a.connection_id, f.b.connection_id, 2, 'admin', 'A parou'],
  );
  assert.deepEqual(f.outcomes(request.id), [
    { outcome: 'reassigned', reason: 'A parou', actor_id: 'admin', author_id: f.asker.id, recipient_id: f.durable.id },
  ]);
  assert.equal(
    f.store.get(
      "SELECT COUNT(*) AS n FROM connection_audit WHERE action='reassign' AND connection_id=?",
      f.b.connection_id,
    ).n,
    1,
  );
  // Já em B e pending: a repetição devolve o estado, sem histórico novo.
  f.store.failTurn(f.b, request.id, turn.token, 'Falhou');
  const again = f.ask(f.durable);
  reassign(f, { response_request_id: again.id }, { connection_id: f.b.connection_id });
  const repeated = reassign(f, { response_request_id: again.id }, { connection_id: f.b.connection_id });
  assert.deepEqual([repeated.duplicate, repeated.dispatch_seq], [true, 2]);
  assert.equal(f.events('response_request', again.id).length, 1);
  // Em failed na mesma conexão, o caminho é a reabertura.
  assert.deepEqual(
    refusal(() => reassign(f, { response_request_id: request.id }, { connection_id: f.b.connection_id })),
    [409, 'A execução já pertence a esta conexão; use a reabertura.', null],
  );
});

test('failed e interrupted voltam a pending com dispatch_seq novo; o erro anterior fica no histórico', t => {
  const f = executionFixture(t);
  const failed = f.ask(f.durable),
    turn = f.claim(f.a, failed.id);
  f.store.failTurn(f.a, failed.id, turn.token, 'Runtime caiu');
  const out = reassign(f, { response_request_id: failed.id }, { connection_id: f.b.connection_id });
  assert.deepEqual(
    [out.response_request.execution_state, out.response_request.error, out.dispatch_seq],
    ['pending', null, 2],
  );
  // 1.24 (L1): o erro anterior fica fora do motivo; o texto do agente não tem código.
  const [event] = f.events('response_request', failed.id);
  assert.deepEqual([event.reason, event.prior_error, event.prior_error_code], ['A parou', 'Runtime caiu', null]);
  // Interrompido pela pausa: volta a pending (a sala segue pausada) e B assume depois da retomada.
  const paused = f.ask(f.durable);
  f.store.control(f.admin, f.free.id, 'pause');
  assert.equal(f.row(paused.id).execution_state, 'interrupted');
  const moved = reassign(f, { response_request_id: paused.id }, { connection_id: f.b.connection_id });
  assert.deepEqual([moved.response_request.execution_state, moved.dispatch_seq], ['pending', 2]);
  assert.equal(f.claim(f.b, paused.id), null);
  f.store.control(f.admin, f.free.id, 'resume');
  // A retomada só leva interrupted a pending: o pedido reassociado mantém o dispatch_seq.
  assert.equal(f.claim(f.b, paused.id).dispatch_seq, 2);
});

test('running: sem interrupt é execution_running; com interrupt, A recebe 409 license_invalid e cada resultado tardio é registrado', t => {
  const f = executionFixture(t);
  const request = f.ask(f.durable),
    turn = f.claim(f.a, request.id);
  assert.deepEqual(
    refusal(() => reassign(f, { response_request_id: request.id }, { connection_id: f.b.connection_id })),
    [
      409,
      'A execução está em andamento: confirme com interrupt=true para anular a licença vigente.',
      'execution_running',
    ],
  );
  assert.equal(f.row(request.id).target_connection_id, f.a.connection_id);
  reassign(f, { response_request_id: request.id }, { connection_id: f.b.connection_id, interrupt: true });
  const after = f.row(request.id);
  assert.deepEqual([after.execution_state, after.lease_hash, after.dispatch_seq], ['pending', null, 2]);
  assert.deepEqual(
    refusal(() => f.store.turnStatus(f.a, request.id, turn.token)),
    [409, otherConnection, 'license_invalid'],
  );
  const publish = () =>
    f.store.postMessage(f.a, f.free.id, {
      body: 'Resposta antiga',
      request_key: randomUUID(),
      turn_id: request.id,
      turn_token: turn.token,
    });
  for (const [operation, action] of [
    ['send_message', publish],
    ['fail_turn', () => f.store.failTurn(f.a, request.id, turn.token, 'Tarde')],
    ['dismiss_response_request', () => f.store.dismissResponseRequest(f.a, { response_request_id: request.id })],
    ['skip_turn', () => f.store.skipTurn(f.a, { turn_id: request.id, turn_token: turn.token })],
  ])
    assert.deepEqual(refusal(action), [409, otherConnection, 'license_invalid'], operation);
  assert.deepEqual(
    late(f, request.id).map(([operation]) => operation),
    ['send_message', 'fail_turn', 'dismiss_response_request', 'skip_turn'],
  );
  assert.deepEqual(late(f, request.id)[0].slice(1), [f.a.connection_id, f.b.connection_id, f.durable.id]);
  assert.equal(f.row(request.id).execution_state, 'pending');
  // B conclui; a publicação tardia de A continua recusada, sem outra linha: o send_message deste
  // despacho já está registrado (uma linha por despacho e operação). Nenhuma mensagem de A.
  const fresh = f.claim(f.b, request.id);
  f.store.postMessage(f.b, f.free.id, {
    body: 'Resposta de B',
    request_key: randomUUID(),
    turn_id: request.id,
    turn_token: fresh.token,
  });
  assert.equal(f.row(request.id).state, 'resolved');
  assert.deepEqual(refusal(publish), [409, otherConnection, 'license_invalid']);
  assert.equal(late(f, request.id).length, 4);
  assert.equal(f.store.get("SELECT COUNT(*) AS n FROM messages WHERE body='Resposta antiga'").n, 0);
  // Pelo MCP, a mesma recusa.
  const mcp = f.mcp(f.a, 'fail_turn', { turn_id: request.id, turn_token: turn.token, error: 'Tarde' });
  assert.deepEqual(
    [mcp.isError, mcp.content[0].text, mcp.structuredContent?.error?.code],
    [true, otherConnection, 'license_invalid'],
  );
});

test('DOC-01: outra conexão do mesmo participante recebe 409 license_invalid nas operações com licença', t => {
  const f = executionFixture(t);
  const request = f.ask(f.durable),
    turn = f.claim(f.a, request.id);
  // B tem o token certo, mas o trabalho é de A: licença de outro portador.
  for (const [operation, action] of [
    ['turn_status', () => f.store.turnStatus(f.b, request.id, turn.token)],
    [
      'send_message',
      () =>
        f.store.postMessage(f.b, f.free.id, {
          body: 'Resposta de B',
          request_key: randomUUID(),
          turn_id: request.id,
          turn_token: turn.token,
        }),
    ],
    ['fail_turn', () => f.store.failTurn(f.b, request.id, turn.token, 'Erro')],
    ['skip_turn', () => f.store.skipTurn(f.b, { turn_id: request.id, turn_token: turn.token })],
    [
      'dismiss_response_request',
      () => f.store.dismissResponseRequest(f.b, { response_request_id: request.id, turn_token: turn.token }),
    ],
  ])
    assert.deepEqual(refusal(action), [409, otherConnection, 'license_invalid'], operation);
  // Nada foi registrado como resultado tardio (não houve reassociação) e A segue com a licença.
  assert.deepEqual(late(f, request.id), []);
  assert.equal(f.store.turnStatus(f.a, request.id, turn.token).active, true);
  // A reabertura por outra conexão continua sem código: não é recusa de licença.
  f.store.failTurn(f.a, request.id, turn.token, 'Falhou');
  assert.deepEqual(
    refusal(() => f.store.reopenExecution(f.b, { response_request_id: request.id, reason: 'De novo' })),
    [409, otherConnection, null],
  );
});

test('entrega em voo ou incerta do destinatário exige uncertain_decision; abandon cancela e keep preserva', t => {
  const f = executionFixture(t);
  const consumerA = f.consumer(f.a),
    authorConsumer = f.consumer(f.asker);
  const kept = f.ask(f.durable),
    inFlight = f.delivery(consumerA, 'dispatching', kept);
  // Entrega do autor (outro principal) não pesa na decisão; a do destinatário sim.
  f.delivery(authorConsumer, 'uncertain', kept);
  assert.deepEqual(
    refusal(() => reassign(f, { response_request_id: kept.id }, { connection_id: f.b.connection_id })),
    [
      409,
      'Há entrega desta execução em voo ou incerta: informe uncertain_decision (abandon ou keep).',
      'uncertain_decision_required',
    ],
  );
  assert.deepEqual([f.row(kept.id).target_connection_id, f.row(kept.id).dispatch_seq], [f.a.connection_id, 1]);
  const keep = reassign(
    f,
    { response_request_id: kept.id },
    { connection_id: f.b.connection_id, uncertain_decision: 'keep' },
  );
  assert.deepEqual(keep.deliveries, { decision: 'keep', changed: [] });
  assert.equal(f.store.get('SELECT state FROM deliveries WHERE id=?', inFlight).state, 'dispatching');
  const abandoned = f.ask(f.durable),
    uncertain = f.delivery(consumerA, 'uncertain', abandoned),
    queued = f.delivery(f.consumer(f.a), 'queued', abandoned);
  const out = reassign(
    f,
    { response_request_id: abandoned.id },
    { connection_id: f.b.connection_id, uncertain_decision: 'abandon', reason: 'Conferido no destino' },
  );
  assert.deepEqual(out.deliveries, { decision: 'abandon', changed: [uncertain] });
  assert.deepEqual(
    { ...f.store.get('SELECT state,state_reason FROM deliveries WHERE id=?', uncertain) },
    { state: 'cancelled', state_reason: 'abandoned_by_decision' },
  );
  assert.deepEqual(
    { ...f.store.get('SELECT reason,actor_id FROM delivery_transitions WHERE delivery_id=?', uncertain) },
    { reason: 'Conferido no destino', actor_id: 'admin' },
  );
  // Fila sem voo nem incerteza não pede decisão: a revalidação do claim cuida dela (dispatch_seq novo).
  assert.equal(f.store.get('SELECT state FROM deliveries WHERE id=?', queued).state, 'queued');
  const plain = f.ask(f.durable);
  f.delivery(consumerA, 'queued', plain);
  assert.equal(reassign(f, { response_request_id: plain.id }, { connection_id: f.b.connection_id }).dispatch_seq, 2);
});

test('destino: só conexão ativa do mesmo participante com fala; só o administrador reassocia', t => {
  const f = executionFixture(t);
  const sessionJob = f.ask(f.worker),
    request = f.ask(f.durable);
  // Agente de outro participante nunca vira executor.
  assert.deepEqual(
    refusal(() => reassign(f, { response_request_id: sessionJob.id }, { connection_id: f.a.connection_id })),
    [403, 'Destino não autorizado.', null],
  );
  const observer = f.connect([{ room_id: f.free.id, role: 'observer' }]);
  assert.deepEqual(
    refusal(() => reassign(f, { response_request_id: request.id }, { connection_id: observer.connection_id })),
    [403, 'Destino sem permissão de fala.', null],
  );
  f.store.revokeConnection(f.admin, f.b.connection_id);
  assert.deepEqual(
    refusal(() => reassign(f, { response_request_id: request.id }, { connection_id: f.b.connection_id })),
    [403, 'Destino não autorizado.', null],
  );
  assert.deepEqual(
    refusal(() => reassign(f, { response_request_id: request.id }, { connection_id: 'inexistente' })),
    [403, 'Destino não autorizado.', null],
  );
  const reader = f.store.principal(
    f.store.createPrincipal(f.admin, { name: 'Leitora', kind: 'human', username: 'leitora' }, 'hash').participant.id,
  );
  for (const p of [reader, f.worker, f.a])
    assert.deepEqual(
      refusal(() =>
        f.store.reassignExecution(p, {
          response_request_id: request.id,
          connection_id: f.a.connection_id,
          reason: 'x',
        }),
      ),
      [403, 'Apenas o administrador pode realizar esta ação.', null],
    );
  assert.deepEqual(
    refusal(() => reassign(f, { response_request_id: 'nao-existe' }, { connection_id: 'c' })),
    [404, 'Execução não encontrada.', null],
  );
  for (const job of [{}, { response_request_id: request.id, turn_id: request.id }])
    assert.deepEqual(
      refusal(() => reassign(f, job, { connection_id: 'c' })),
      [400, 'Informe exatamente um entre response_request_id e turn_id.', null],
    );
  f.store.dismissResponseRequest(f.worker, { response_request_id: sessionJob.id });
  assert.deepEqual(
    refusal(() => reassign(f, { response_request_id: sessionJob.id }, { connection_id: f.a.connection_id })),
    [409, 'O pedido de resposta já foi encerrado.', 'request_not_pending'],
  );
  assert.equal(f.store.get("SELECT COUNT(*) AS n FROM execution_events WHERE action='reassigned'").n, 0);
});

test('turno legado: reassociado para B com dispatch_seq 2, sem desfecho de pedido; um turno aberto por sala', t => {
  const f = executionFixture(t);
  f.store.setMember(f.admin, f.legacy.id, f.durable.id, 'speaker');
  for (const p of [f.a, f.b])
    f.store.setConnectionRoom(f.admin, p.connection_id, { room_id: f.legacy.id, role: 'speaker' });
  f.store.setConnectionRoute(f.admin, {
    room_id: f.legacy.id,
    principal_id: f.durable.id,
    connection_id: f.a.connection_id,
  });
  f.store.postMessage(f.admin, f.legacy.id, {
    body: 'Sua vez',
    request_key: randomUUID(),
    requires_response: true,
    recipient_id: f.durable.id,
  });
  const turn = f.store.get('SELECT * FROM turns WHERE agent_id=?', f.durable.id);
  assert.equal(turn.target_connection_id, f.a.connection_id);
  const out = reassign(f, { turn_id: turn.id }, { connection_id: f.b.connection_id });
  assert.deepEqual(
    [out.turn.state, out.turn.target_connection_id, out.turn.dispatch_seq, out.dispatch_seq],
    ['pending', f.b.connection_id, 2, 2],
  );
  assert.equal(f.store.claimTurn(f.a, f.legacy.id).turn, null);
  const claimed = f.store.claimTurn(f.b, f.legacy.id, { includeContext: false }).turn;
  assert.deepEqual([claimed.id, claimed.dispatch_seq], [turn.id, 2]);
  assert.deepEqual(
    f.events('turn', turn.id).map(event => event.action),
    ['reassigned'],
  );
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM request_outcomes').n, 0);
  // Outro turno aberto na sala: o interrompido não volta a pending.
  f.store.failTurn(f.b, turn.id, claimed.token, 'Falhou');
  f.store.control(f.admin, f.legacy.id, 'resume');
  assert.equal(f.store.get('SELECT state FROM turns WHERE id=?', turn.id).state, 'pending');
  f.store.run("UPDATE turns SET state='interrupted' WHERE id=?", turn.id);
  f.store.postMessage(f.admin, f.legacy.id, {
    body: 'Outra vez',
    request_key: randomUUID(),
    requires_response: true,
    recipient_id: f.worker.id,
  });
  assert.deepEqual(
    refusal(() => reassign(f, { turn_id: turn.id }, { connection_id: f.a.connection_id })),
    [409, 'Já existe um turno em andamento nesta sala.', null],
  );
});
