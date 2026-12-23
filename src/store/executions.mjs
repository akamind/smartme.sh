import { AppError, ensure } from '../errors.mjs';
import { flag } from '../validation.mjs';
import { msg } from '../i18n.mjs';
import { assertInTransaction } from './db.mjs';
import { freeRoom } from './rules.mjs';
import { readInput, checkKeys, inputs, codedError, requestContract } from '../contracts.mjs';

// Ciclo do pedido e da execução (1.13, B01/B05; dona: F2): cancelamento, reabertura, reassociação,
// escopo de salas da conexão, histórico e desfechos.
//
// Transições do pedido (docs/ARQUITETURA.md §6). dispatch_seq sobe a cada volta a pending (retomada, reabertura,
// reassociação): é a parte da chave do diário que faz o trabalho reaparecer para o receptor. Cada
// encerramento sem resposta grava uma linha em request_outcomes (aviso ao autor); reabrir e
// reassociar também. execution_events é o histórico só de inserção da execução (pedido ou turno).
const cancelShape = inputs.cancelResponseRequest.fields,
  reopenShape = inputs.reopenExecution.fields,
  reassignShape = inputs.reassignExecution.fields,
  eventsShape = inputs.executionEvents.fields,
  scopeShape = inputs.setConnectionRoom.fields;
const jobTables = Object.freeze({ response_request: 'response_requests', turn: 'turns' }),
  recipientColumns = Object.freeze({ response_request: 'recipient_id', turn: 'agent_id' });
const notFound = msg('store.common.executionNotFound'),
  requestNotFound = msg('store.common.requestNotFound'),
  // Mesma recusa de connections.assertJob: o trabalho é de outra conexão.
  otherConnection = msg('store.executions.otherConnection'),
  expiredError = msg('store.executions.requestExpired'),
  { reopenMaxAttempts } = requestContract.limits;

// Exatamente um entre response_request_id e turn_id (regra do Store; o contrato mede cada um).
function jobInput(shape, input) {
  const asRequest = input.response_request_id !== undefined;
  ensure(asRequest !== (input.turn_id !== undefined), 400, msg('store.executions.oneJob'));
  return asRequest
    ? { type: 'response_request', id: readInput(shape.response_request_id, input.response_request_id) }
    : { type: 'turn', id: readInput(shape.turn_id, input.turn_id) };
}
const jobRow = (store, job) => store.get(`SELECT * FROM ${jobTables[job.type]} WHERE id=?`, job.id);
// Estado da execução nos dois modelos: pedido livre (state + execution_state) e turno legado.
// 'closed': resolvido, dispensado, concluído ou cancelado.
function executionState(type, row) {
  if (type === 'turn') return ['pending', 'running', 'interrupted'].includes(row.state) ? row.state : 'closed';
  return row.state === 'pending' ? row.execution_state : 'closed';
}
const recipientOf = row => row.recipient_id ?? row.agent_id;
const executionTurn = t => ({
  id: t.id,
  room_id: t.room_id,
  request_message_id: t.request_message_id,
  agent_id: t.agent_id,
  state: t.state,
  target_connection_id: t.target_connection_id ?? null,
  target_generation: t.target_generation ?? null,
  dispatch_seq: t.dispatch_seq,
  lease_expires: t.lease_expires ?? null,
  error: t.error ?? null,
  error_code: t.error_code ?? null,
  created_at: t.created_at,
  completed_at: t.completed_at ?? null,
});
// O erro do pedido sai só para quem pode vê-lo (responseRequestViews, em response-requests.mjs).
const jobView = (store, p, type, row) =>
  type === 'turn' ? { turn: executionTurn(row) } : { response_request: store.responseRequestViews(p, [row])[0] };
const executionEventView = e => ({
  id: e.id,
  job_type: e.job_type,
  job_id: e.job_id,
  room_id: e.room_id,
  action: e.action,
  from_connection_id: e.from_connection_id,
  from_generation: e.from_generation,
  to_connection_id: e.to_connection_id,
  to_generation: e.to_generation,
  dispatch_seq: e.dispatch_seq,
  actor_id: e.actor_id,
  reason: e.reason,
  // 1.24 (L1): o erro anterior, antes acrescentado ao motivo como "(erro anterior: ...)".
  prior_error: e.prior_error ?? null,
  prior_error_code: e.prior_error_code ?? null,
  created_at: e.created_at,
});

function assertNotClosed(type, state) {
  if (state !== 'closed') return;
  if (type === 'response_request') throw codedError('request_not_pending', msg('store.executions.requestClosed'));
  throw new AppError(409, msg('store.executions.turnClosed'));
}
// Um turno volta a pending só com a sala sem outro turno aberto (índice one_open_turn).
function assertTurnSlot(store, type, row) {
  if (type !== 'turn') return;
  ensure(
    !store.get("SELECT 1 FROM turns WHERE room_id=? AND id<>? AND state IN ('pending','running')", row.room_id, row.id),
    409,
    msg('store.executions.turnInProgress'),
  );
}
// O destinatário continua habilitado e com fala na sala (a execução reaberta precisa de executor).
function assertRecipientSpeaks(store, row) {
  const recipient = recipientOf(row);
  ensure(
    store.principal(recipient)?.enabled &&
      store.get("SELECT 1 FROM members WHERE room_id=? AND principal_id=? AND role='speaker'", row.room_id, recipient),
    409,
    msg('store.executions.recipientNotAuthorized'),
  );
}
// Volta a pending com dispatch_seq novo e sem licença; devolve a linha atualizada. O turno acorda a
// sala legada que aguardava (o claim de turnos exige a sala ativa); a pausada continua pausada.
function backToPending(store, type, row, { target = null, reopened = false } = {}) {
  const connection = target ?? { id: row.target_connection_id ?? null, generation: row.target_generation ?? null };
  if (type === 'turn') {
    store.run(
      `UPDATE turns SET state='pending',dispatch_seq=dispatch_seq+1,lease_hash=NULL,lease_holder=NULL,error=NULL,error_code=NULL,
      target_connection_id=?,target_generation=? WHERE id=?`,
      connection.id,
      connection.generation,
      row.id,
    );
    store.run(
      "UPDATE rooms SET state='active',updated_at=? WHERE id=? AND state='waiting'",
      store.clock(),
      row.room_id,
    );
  } else
    store.run(
      `UPDATE response_requests SET execution_state='pending',dispatch_seq=dispatch_seq+1,
      execution_attempts=execution_attempts+?,lease_hash=NULL,lease_holder=NULL,error=NULL,error_code=NULL,
      target_connection_id=?,target_generation=? WHERE id=?`,
      reopened ? 1 : 0,
      connection.id,
      connection.generation,
      row.id,
    );
  return jobRow(store, { type, id: row.id });
}
// Reaberturas já feitas: o pedido conta em execution_attempts; o turno, no histórico.
function reopenCount(store, type, row) {
  if (type === 'response_request') return row.execution_attempts;
  return store.get(
    "SELECT COUNT(*) AS n FROM execution_events WHERE job_type='turn' AND job_id=? AND action='reopened'",
    row.id,
  ).n;
}
// Destino da reassociação: conexão ativa do mesmo participante, habilitado, com fala na sala pelo
// escopo da conexão e pela participação. Nunca outro agente nem o administrador.
function reassignTarget(store, row, connectionId) {
  const recipient = recipientOf(row),
    c = store.get('SELECT * FROM principal_connections WHERE id=?', connectionId);
  ensure(
    c && c.state === 'active' && c.principal_id === recipient && store.principal(recipient)?.enabled,
    403,
    msg('store.executions.targetNotAuthorized'),
  );
  ensure(
    store.get(
      "SELECT 1 FROM connection_rooms s JOIN members m ON m.room_id=s.room_id AND m.principal_id=? WHERE s.connection_id=? AND s.room_id=? AND s.role='speaker' AND m.role='speaker'",
      recipient,
      c.id,
      row.room_id,
    ),
    403,
    msg('store.executions.targetCannotReply'),
  );
  return c;
}
// Entregas desta execução ainda em voo (dispatching) ou incertas nos receptores do destinatário:
// sem decisão explícita, a reassociação não segue (B01 × B03).
function settleInFlight(store, p, type, row, decision, reason) {
  const open = store
    .jobDeliveryStates(type, row.id)
    .filter(d => d.principal_id === recipientOf(row) && ['dispatching', 'uncertain'].includes(d.state));
  if (open.length && decision === null)
    throw codedError('uncertain_decision_required', msg('store.executions.uncertainDecisionRequired'));
  if (decision === null) return { decision: null, changed: [] };
  const { changed } = store.settleJobDeliveries(type, row.id, { decision, actorId: p.id, reason });
  return { decision, changed };
}
// Pedido visível ao agente: participante da sala e dentro do escopo da conexão. Sem acesso, a
// mesma recusa de pedido inexistente (sem oráculo de existência).
function visibleRequest(store, p, request) {
  return (
    !!request &&
    (p.kind === 'human' ||
      (!!store.get('SELECT 1 FROM members WHERE room_id=? AND principal_id=?', request.room_id, p.id) &&
        store.connections.roomAllowed(p, request.room_id)))
  );
}
// Trabalho de p que o administrador reassociou para longe desta conexão (resultado tardio).
function movedAway(store, p, jobId) {
  for (const type of ['response_request', 'turn']) {
    const row = store.get(`SELECT * FROM ${jobTables[type]} WHERE id=? AND ${recipientColumns[type]}=?`, jobId, p.id);
    if (!row) continue;
    if (row.target_connection_id === p.connection_id && row.target_generation === p.connection_generation) return null;
    const moved = store.get(
      "SELECT 1 FROM execution_events WHERE job_type=? AND job_id=? AND action='reassigned' AND from_connection_id=? AND from_generation=? LIMIT 1",
      type,
      jobId,
      p.connection_id,
      p.connection_generation,
    );
    return moved ? { type, row } : null;
  }
  return null;
}

export class ExecutionMethods {
  // MCP (autor da mensagem, pela conexão de autoria) e POST /api/response-requests/:id/cancel
  // (administrador humano). O pedido sai dismissed/cancelled; uma execução running é interrompida
  // (turn_status.active=false) e não publica mais.
  cancelResponseRequest(p, input) {
    this.authorizeOperation(p, 'cancel_response_request');
    if (p.kind === 'human') this.admin(p);
    checkKeys(inputs.cancelResponseRequest, input);
    const id = readInput(cancelShape.response_request_id, input.response_request_id),
      reason = readInput(cancelShape.reason, input.reason);
    this.guardContent(p, { reason });
    this.sweep();
    return this.tx(() => {
      this.active(p);
      const request = this.get(
        `SELECT request.*,message.author_id AS message_author_id,message.author_connection_id,
        message.author_connection_generation FROM response_requests request JOIN messages message ON message.id=request.message_id
        WHERE request.id=?`,
        id,
      );
      ensure(visibleRequest(this, p, request), 404, requestNotFound);
      if (p.kind !== 'human') {
        ensure(request.message_author_id === p.id, 403, msg('store.executions.cancelAuthorOnly'), 'not_request_author');
        ensure(
          (request.author_connection_id ?? null) === (p.connection_id ?? null) &&
            (request.author_connection_generation ?? null) === (p.connection_generation ?? null),
          403,
          msg('store.executions.cancelAuthorConnection'),
          'not_request_author',
        );
      }
      if (request.outcome_code === 'cancelled')
        return { cancelled: true, duplicate: true, response_request: this.responseRequestViews(p, [request])[0] };
      if (request.state !== 'pending') return { cancelled: false, state: request.state };
      this.run(
        `UPDATE response_requests SET state='dismissed',execution_state=?,outcome_code='cancelled',outcome_reason=?,
        outcome_by=?,lease_hash=NULL,lease_holder=NULL,resolved_at=? WHERE id=?`,
        request.execution_state === 'running' ? 'interrupted' : 'completed',
        reason,
        p.id,
        this.clock(),
        id,
      );
      this.recordRequestOutcome(id, 'cancelled', { reason, actorId: p.id });
      this.recordExecutionEvent({
        jobType: 'response_request',
        jobId: id,
        roomId: request.room_id,
        action: 'cancelled',
        fromConnectionId: request.target_connection_id,
        fromGeneration: request.target_generation,
        toConnectionId: request.target_connection_id,
        toGeneration: request.target_generation,
        dispatchSeq: request.dispatch_seq,
        actorId: p.id,
        reason,
      });
      this.event(request.room_id, 'response_request');
      return {
        cancelled: true,
        response_request: this.responseRequestViews(p, [jobRow(this, { type: 'response_request', id })])[0],
      };
    });
  }
  // MCP (destinatário, no próprio trabalho e pela conexão dele) e POST /api/executions/reopen
  // (administrador humano). Só de failed ou interrupted, até 3 vezes; nunca automático.
  reopenExecution(p, input) {
    this.authorizeOperation(p, 'reopen_execution');
    if (p.kind === 'human') this.admin(p);
    checkKeys(inputs.reopenExecution, input);
    const job = jobInput(reopenShape, input),
      reason = readInput(reopenShape.reason, input.reason);
    this.guardContent(p, { reason });
    this.sweep();
    return this.tx(() => {
      this.active(p);
      const row =
        p.kind === 'human'
          ? jobRow(this, job)
          : this.get(
              `SELECT * FROM ${jobTables[job.type]} WHERE id=? AND ${recipientColumns[job.type]}=?`,
              job.id,
              p.id,
            );
      ensure(row, 404, notFound);
      if (p.kind === 'human') this.member(p, row.room_id);
      else {
        this.member(p, row.room_id, true);
        this.connections.assertJob(p, row);
      }
      const state = executionState(job.type, row);
      assertNotClosed(job.type, state);
      if (!['failed', 'interrupted'].includes(state))
        throw codedError('execution_not_reopenable', msg('store.executions.notReopenable'));
      if (reopenCount(this, job.type, row) >= reopenMaxAttempts)
        throw codedError('reopen_limit_reached', msg('store.executions.reopenLimit', { max: reopenMaxAttempts }));
      assertTurnSlot(this, job.type, row);
      assertRecipientSpeaks(this, row);
      const current = backToPending(this, job.type, row, { reopened: true });
      this.recordExecutionEvent({
        jobType: job.type,
        jobId: job.id,
        roomId: row.room_id,
        action: 'reopened',
        fromConnectionId: row.target_connection_id,
        fromGeneration: row.target_generation,
        toConnectionId: current.target_connection_id,
        toGeneration: current.target_generation,
        dispatchSeq: current.dispatch_seq,
        actorId: p.id,
        reason,
        priorError: row.error ?? null,
        priorErrorCode: row.error_code ?? null,
      });
      if (job.type === 'response_request') this.recordRequestOutcome(job.id, 'reopened', { reason, actorId: p.id });
      this.event(row.room_id, job.type);
      return { reopened: true, dispatch_seq: current.dispatch_seq, ...jobView(this, p, job.type, current) };
    });
  }
  // Remoção de texto (redactions.mjs), na transação dela: o contexto que o claim entregou pode trazer o
  // trecho. As execuções em andamento na sala voltam a pending com despacho novo: a licença antiga não
  // publica mais e o próximo claim lê o texto atual. Não gasta reabertura, e a sala por turnos devolve a
  // contagem que o claim somou (senão, o último turno não recomeçaria).
  restartRunningInternal(roomId) {
    assertInTransaction(this, 'restartRunningInternal');
    const bounded = !freeRoom(this.get('SELECT * FROM rooms WHERE id=?', roomId));
    for (const row of this.all("SELECT * FROM turns WHERE room_id=? AND state='running'", roomId)) {
      backToPending(this, 'turn', row);
      if (bounded) this.run('UPDATE rooms SET turn_count=MAX(0,turn_count-1) WHERE id=?', roomId);
      this.event(roomId, 'turn');
    }
    for (const row of this.all(
      "SELECT * FROM response_requests WHERE room_id=? AND state='pending' AND execution_state='running'",
      roomId,
    )) {
      backToPending(this, 'response_request', row);
      this.event(roomId, 'response_request');
    }
  }
  // POST /api/executions/reassign: só o administrador humano move uma execução para outra conexão
  // do mesmo participante. pending, interrupted e failed; running só com interrupt (anula a
  // licença). Entrega em voo ou incerta exige uncertain_decision. Resultados tardios da conexão
  // anterior passam a ser recusados (refuseLateResult).
  reassignExecution(p, input) {
    this.admin(p);
    checkKeys(inputs.reassignExecution, input);
    const job = jobInput(reassignShape, input),
      connectionId = readInput(reassignShape.connection_id, input.connection_id),
      reason = readInput(reassignShape.reason, input.reason),
      interrupt = flag(input.interrupt),
      decision =
        input.uncertain_decision === undefined
          ? null
          : readInput(reassignShape.uncertain_decision, input.uncertain_decision);
    this.guardContent(p, { reason });
    this.sweep();
    return this.tx(() => {
      this.admin(p);
      const row = jobRow(this, job);
      ensure(row, 404, notFound);
      this.member(p, row.room_id);
      const state = executionState(job.type, row);
      assertNotClosed(job.type, state);
      if (state === 'running' && !interrupt) throw codedError('execution_running', msg('store.executions.running'));
      const c = reassignTarget(this, row, connectionId);
      if (row.target_connection_id === c.id && row.target_generation === c.generation) {
        ensure(state === 'pending', 409, msg('store.executions.sameConnection'));
        return {
          reassigned: true,
          duplicate: true,
          dispatch_seq: row.dispatch_seq,
          ...jobView(this, p, job.type, row),
        };
      }
      assertTurnSlot(this, job.type, row);
      const deliveries = settleInFlight(this, p, job.type, row, decision, reason);
      const current = backToPending(this, job.type, row, { target: c });
      this.recordExecutionEvent({
        jobType: job.type,
        jobId: job.id,
        roomId: row.room_id,
        action: 'reassigned',
        fromConnectionId: row.target_connection_id,
        fromGeneration: row.target_generation,
        toConnectionId: c.id,
        toGeneration: c.generation,
        dispatchSeq: current.dispatch_seq,
        actorId: p.id,
        reason,
        priorError: row.error ?? null,
        priorErrorCode: row.error_code ?? null,
      });
      if (job.type === 'response_request') this.recordRequestOutcome(job.id, 'reassigned', { reason, actorId: p.id });
      this.run(
        "INSERT INTO connection_audit(actor_id,connection_id,action,room_id,created_at) VALUES(?,?,'reassign',?,?)",
        p.id,
        c.id,
        row.room_id,
        this.clock(),
      );
      this.event(row.room_id, 'connection_assignment');
      this.event(row.room_id, job.type);
      return {
        reassigned: true,
        dispatch_seq: current.dispatch_seq,
        deliveries,
        ...jobView(this, p, job.type, current),
      };
    });
  }
  // POST /api/connections/:id/rooms: o administrador amplia ou reduz o escopo de salas de uma
  // conexão ativa (role null remove a sala). Nunca além da participação atual do principal.
  setConnectionRoom(p, connectionId, input) {
    this.admin(p);
    checkKeys(inputs.setConnectionRoom, input);
    const id = readInput(reassignShape.connection_id, connectionId),
      roomId = readInput(scopeShape.room_id, input.room_id),
      role = readInput(scopeShape.role, input.role);
    return this.tx(() => {
      this.admin(p);
      const c = this.get('SELECT * FROM principal_connections WHERE id=?', id);
      ensure(c, 404, msg('store.executions.connectionNotFound'));
      ensure(c.state === 'active', 409, msg('store.executions.connectionClosed'));
      const room = this.member(p, roomId),
        current = this.get('SELECT role FROM connection_rooms WHERE connection_id=? AND room_id=?', c.id, roomId);
      const scope = () => ({
        connection_id: c.id,
        room_id: roomId,
        role,
        rooms: this.all('SELECT room_id,role FROM connection_rooms WHERE connection_id=? ORDER BY room_id', c.id).map(
          row => ({ ...row }),
        ),
      });
      // A participação atual é conferida antes do atalho duplicate (1.13.2, I5): com o membro rebaixado
      // a observador, pedir speaker é recusado mesmo que connection_rooms ainda guarde o papel antigo.
      if (role !== null) {
        const member = this.get('SELECT role FROM members WHERE room_id=? AND principal_id=?', roomId, c.principal_id);
        ensure(
          this.principal(c.principal_id)?.enabled && member && !['closed', 'archived'].includes(room.state),
          409,
          msg('store.executions.scopeNeedsAccess'),
        );
        ensure(role !== 'speaker' || member.role === 'speaker', 403, msg('store.executions.scopeBeyondRole'));
      }
      if ((current?.role ?? null) === role) return { ...scope(), duplicate: true };
      if (role === null) this.run('DELETE FROM connection_rooms WHERE connection_id=? AND room_id=?', c.id, roomId);
      else
        this.run(
          'INSERT INTO connection_rooms(connection_id,room_id,role) VALUES(?,?,?) ON CONFLICT(connection_id,room_id) DO UPDATE SET role=excluded.role',
          c.id,
          roomId,
          role,
        );
      if (role !== null) this.connections.restoreReplies(roomId, c);
      this.run(
        'INSERT INTO connection_audit(actor_id,connection_id,action,room_id,created_at) VALUES(?,?,?,?,?)',
        p.id,
        c.id,
        role === null ? 'scope_removed' : 'scope_' + role,
        roomId,
        this.clock(),
      );
      this.event(null, 'participants');
      this.event(roomId, 'presence');
      return scope();
    });
  }
  // GET /api/executions/events: histórico da execução, em ordem.
  executionEvents(p, query) {
    this.admin(p);
    checkKeys(inputs.executionEvents, query);
    const jobType = readInput(eventsShape.job_type, query.job_type),
      jobId = readInput(eventsShape.job_id, query.job_id);
    return {
      job_type: jobType,
      job_id: jobId,
      events: this.all(
        'SELECT * FROM execution_events WHERE job_type=? AND job_id=? ORDER BY id LIMIT 500',
        jobType,
        jobId,
      ).map(executionEventView),
    };
  }
  // Linha só de inserção em request_outcomes, na transação de quem encerra, reabre ou reassocia o
  // pedido: o aviso ao autor da mensagem (o diário o materializa como request_outcome).
  recordRequestOutcome(requestId, outcome, details = {}) {
    if (!requestContract.outcomes.includes(outcome))
      throw new Error(msg('store.executions.unknownOutcome', { outcome }));
    assertInTransaction(this, 'recordRequestOutcome');
    const { reason = null, actorId = null } = details;
    const request = this.get(
      `SELECT request.room_id,request.message_id,request.recipient_id,message.author_id FROM response_requests request
      JOIN messages message ON message.id=request.message_id WHERE request.id=?`,
      requestId,
    );
    if (!request) throw new Error(msg('store.executions.outcomeRequestMissing', { requestId }));
    this.deliverySignals.notify(request.author_id);
    return Number(
      this.run(
        `INSERT INTO request_outcomes(response_request_id,room_id,message_id,author_id,recipient_id,outcome,reason,actor_id,created_at)
        VALUES(?,?,?,?,?,?,?,?,?)`,
        requestId,
        request.room_id,
        request.message_id,
        request.author_id,
        request.recipient_id,
        outcome,
        reason,
        actorId,
        this.clock(),
      ).lastInsertRowid,
    );
  }
  // Linha só de inserção em execution_events. late_result_refused vem de refuseLateResult e do relato
  // do diário, numa transação própria; as demais, na transação da mudança que registram. O resultado
  // tardio fica uma vez por trabalho, conexão, geração, despacho e operação (SEG-1 da 1.13.2): a
  // repetição devolve a linha que já existe, e uma nova volta do trabalho (dispatch_seq novo) grava.
  recordExecutionEvent(event) {
    const { jobType, jobId, roomId, action, dispatchSeq, actorId = null, reason = null } = event,
      { priorError = null, priorErrorCode = null } = event;
    if (!requestContract.jobTypes.includes(jobType))
      throw new Error(msg('store.executions.unknownJobType', { jobType }));
    if (!requestContract.executionActions.includes(action))
      throw new Error(msg('store.executions.unknownAction', { action }));
    assertInTransaction(this, 'recordExecutionEvent');
    const repeated =
      action === 'late_result_refused' &&
      this.get(
        `SELECT id FROM execution_events WHERE job_type=? AND job_id=? AND action='late_result_refused'
        AND from_connection_id IS ? AND from_generation IS ? AND dispatch_seq=? AND reason IS ? LIMIT 1`,
        jobType,
        jobId,
        event.fromConnectionId ?? null,
        event.fromGeneration ?? null,
        dispatchSeq,
        reason,
      );
    if (repeated) return Number(repeated.id);
    return Number(
      this.run(
        `INSERT INTO execution_events(job_type,job_id,room_id,action,from_connection_id,from_generation,to_connection_id,
        to_generation,dispatch_seq,actor_id,reason,prior_error,prior_error_code,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        jobType,
        jobId,
        roomId,
        action,
        event.fromConnectionId ?? null,
        event.fromGeneration ?? null,
        event.toConnectionId ?? null,
        event.toGeneration ?? null,
        dispatchSeq,
        actorId,
        reason,
        priorError,
        priorErrorCode,
        this.clock(),
      ).lastInsertRowid,
    );
  }
  // Resultado tardio (publicação, falha, dispensa ou pulo) de uma conexão de quem o administrador
  // tirou a execução: registra late_result_refused numa transação própria, já que a do chamador seria
  // desfeita pelo 409, e recusa com license_invalid (a reassociação anulou a licença). A repetição só
  // recusa, sem outra linha (recordExecutionEvent). Chamado depois da autorização, fora de transação.
  // A conexão de destino continua sendo a única que conclui o trabalho.
  refuseLateResult(p, jobId, operation) {
    if (this.db.isTransaction) throw new Error(msg('store.executions.lateResultInTransaction'));
    if (!p?.connection_id || typeof jobId !== 'string') return;
    const late = movedAway(this, p, jobId);
    if (!late) return;
    this.tx(() =>
      this.recordExecutionEvent({
        jobType: late.type,
        jobId,
        roomId: late.row.room_id,
        action: 'late_result_refused',
        fromConnectionId: p.connection_id,
        fromGeneration: p.connection_generation,
        toConnectionId: late.row.target_connection_id,
        toGeneration: late.row.target_generation,
        dispatchSeq: late.row.dispatch_seq,
        actorId: p.id,
        reason: operation,
      }),
    );
    throw codedError('license_invalid', otherConnection);
  }
  // Varredura dos pedidos com respond_by vencido (na transação do sweep): dismissed, failed e
  // expired, sem licença, com o desfecho ao autor.
  expireRequests(now) {
    assertInTransaction(this, 'expireRequests');
    const due = this.all(
      "SELECT id,room_id FROM response_requests WHERE state='pending' AND respond_by IS NOT NULL AND respond_by<=? ORDER BY respond_by,id",
      now,
    );
    const error = String(expiredError);
    for (const request of due) {
      this.run(
        `UPDATE response_requests SET state='dismissed',execution_state='failed',outcome_code='expired',error=?,error_code='request_expired',
        lease_hash=NULL,lease_holder=NULL,resolved_at=? WHERE id=?`,
        error,
        now,
        request.id,
      );
      this.recordRequestOutcome(request.id, 'expired', { reason: error });
    }
    for (const roomId of new Set(due.map(request => request.room_id))) this.event(roomId, 'response_request');
    return due.length;
  }
  // Pedidos pendentes encerrados porque o destinatário perdeu o acesso (desativação, sessão encerrada,
  // perda de fala) ou porque a sala deixou o chat livre: dismissed/failed com o desfecho ao autor, para
  // que ele saiba por quê. Dentro da transação de quem chama.
  dismissRequestsInternal(where, params, { reason, actorId = null, error = null }) {
    assertInTransaction(this, 'dismissRequestsInternal');
    const open = this.all(
      `SELECT id,room_id FROM response_requests WHERE state='pending' AND ${where} ORDER BY created_at,id`,
      ...params,
    );
    const now = this.clock();
    for (const request of open) {
      this.run(
        `UPDATE response_requests SET state='dismissed',execution_state='failed',outcome_code='dismissed',outcome_reason=?,
        error=COALESCE(?,error),lease_hash=NULL,lease_holder=NULL,resolved_at=? WHERE id=?`,
        reason,
        error,
        now,
        request.id,
      );
      this.recordRequestOutcome(request.id, 'dismissed', { reason, actorId });
    }
    for (const roomId of new Set(open.map(request => request.room_id))) this.event(roomId, 'response_request');
    return open.length;
  }
}
