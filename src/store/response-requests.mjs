import { ensure } from '../errors.mjs';
import { readInput, checkKeys, inputs, codedError } from '../contracts.mjs';
import { msg } from '../i18n.mjs';
import { responseRequest } from './views.mjs';

// Campos, rótulos e limites vêm dos contratos (src/contracts.mjs).
const listShape = inputs.listResponseRequests.fields,
  dismissShape = inputs.dismissResponseRequest.fields;
const requestNotFound = msg('store.common.requestNotFound');
// Sala visível a p: participante (ou administrador) e dentro do escopo da conexão. Sem acesso, a
// recusa é a do item procurado, sem oráculo de existência.
function visibleRoom(store, p, roomId) {
  try {
    store.member(p, roomId);
    return true;
  } catch (error) {
    if ([403, 404].includes(error.status)) return false;
    throw error;
  }
}
// Filtros medidos uma vez: o mesmo valor aparado filtra e confere. state vale pending por padrão,
// salvo na consulta de um pedido específico; authored=false é o mesmo que omitir.
function listFilters(input) {
  return {
    roomId: input.room_id === undefined ? undefined : readInput(listShape.room_id, input.room_id),
    requestId:
      input.response_request_id === undefined
        ? undefined
        : readInput(listShape.response_request_id, input.response_request_id),
    messageId: input.message_id === undefined ? undefined : readInput(listShape.message_id, input.message_id),
    state: input.state === undefined ? undefined : readInput(listShape.state, input.state),
    authored: readInput(listShape.authored, input.authored, false),
  };
}
// Um pedido específico: sala e mensagem informadas precisam coincidir (404); estado e autoria
// filtram (lista vazia).
function oneRequest(store, p, filters) {
  const request = store.get(
    'SELECT request.*,message.author_id AS message_author_id FROM response_requests request JOIN messages message ON message.id=request.message_id WHERE request.id=?',
    filters.requestId,
  );
  ensure(request && visibleRoom(store, p, request.room_id), 404, requestNotFound);
  ensure(filters.roomId === undefined || filters.roomId === request.room_id, 404, requestNotFound);
  ensure(filters.messageId === undefined || filters.messageId === request.message_id, 404, requestNotFound);
  const matches =
    (filters.state === undefined || filters.state === request.state) &&
    (!filters.authored || request.message_author_id === p.id);
  return matches ? store.responseRequestViews(p, [request]) : [];
}
// O erro da execução de um pedido (L1, 1.13) aparece ao destinatário, ao autor da mensagem e ao
// administrador humano, e só quando gravado com um desfecho de mesmo texto (request_outcomes): a
// partir da 1.13, depois da guarda de conteúdo. O texto gravado antes fica oculto para todos.
function errorVisible(store, p, row) {
  if (row.error === null || row.error === undefined) return false;
  const author =
    row.message_author_id ?? store.get('SELECT author_id FROM messages WHERE id=?', row.message_id)?.author_id;
  const admin = p.kind === 'human' && p.role === 'admin';
  if (!admin && p.id !== row.recipient_id && p.id !== author) return false;
  return !!store.get(
    'SELECT 1 FROM request_outcomes WHERE author_id=? AND response_request_id=? AND reason=? LIMIT 1',
    author,
    row.id,
    row.error,
  );
}
export class ResponseRequestMethods {
  // Vista pública de linhas de response_requests para p (o erro, só para quem pode vê-lo).
  responseRequestViews(p, rows) {
    return rows.map(row => responseRequest(row, errorVisible(this, p, row)));
  }
  listResponseRequests(p, input = {}) {
    checkKeys(inputs.listResponseRequests, input);
    this.active(p);
    const filters = listFilters(input);
    this.sweep();
    if (filters.requestId !== undefined) return { response_requests: oneRequest(this, p, filters) };
    const state = filters.state ?? 'pending';
    if (filters.messageId !== undefined) {
      const message = this.get('SELECT room_id,author_id FROM messages WHERE id=?', filters.messageId);
      ensure(
        message &&
          visibleRoom(this, p, message.room_id) &&
          (filters.roomId === undefined || filters.roomId === message.room_id),
        404,
        msg('store.common.messageNotFound'),
      );
      if (filters.authored && message.author_id !== p.id) return { response_requests: [] };
      return {
        response_requests: this.responseRequestViews(
          p,
          this.all(
            'SELECT * FROM response_requests WHERE message_id=? AND state=? ORDER BY (recipient_id=?) DESC,created_at,id LIMIT 200',
            filters.messageId,
            state,
            p.id,
          ),
        ),
      };
    }
    if (filters.roomId !== undefined) {
      this.member(p, filters.roomId);
      return {
        response_requests: this.responseRequestViews(
          p,
          this.all(
            `SELECT request.* FROM response_requests request JOIN messages message ON message.id=request.message_id
            WHERE request.room_id=? AND request.state=? AND (?=0 OR message.author_id=?)
            ORDER BY (request.recipient_id=?) DESC,request.created_at,request.id LIMIT 200`,
            filters.roomId,
            state,
            +filters.authored,
            p.id,
            p.id,
          ),
        ),
      };
    }
    // Sem sala nem mensagem: pedidos destinados a p ou, com authored, os pedidos sobre mensagens de
    // p, nas salas em que participa e dentro do escopo da conexão.
    const owner = filters.authored ? 'message.author_id' : 'request.recipient_id';
    return {
      response_requests: this.responseRequestViews(
        p,
        this.all(
          `SELECT request.* FROM response_requests request JOIN members member ON member.room_id=request.room_id AND member.principal_id=?
          JOIN messages message ON message.id=request.message_id WHERE ${owner}=? AND request.state=?
          AND (? IS NULL OR EXISTS(SELECT 1 FROM connection_rooms scope WHERE scope.connection_id=? AND scope.room_id=request.room_id))
          ORDER BY request.created_at,request.id LIMIT 200`,
          p.id,
          p.id,
          state,
          p.connection_id ?? null,
          p.connection_id ?? null,
        ),
      ),
    };
  }
  // Dispensa pelo destinatário (§3.6): dismissed/completed, motivo opcional visível ao autor no
  // desfecho. Uma execução running exige a licença vigente.
  dismissResponseRequest(p, input) {
    checkKeys(inputs.dismissResponseRequest, input);
    this.authorizeOperation(p, 'dismiss_response_request');
    const id = readInput(dismissShape.response_request_id, input.response_request_id),
      reason = input.reason === undefined ? null : readInput(dismissShape.reason, input.reason);
    if (input.expected_dispatch_seq !== undefined)
      readInput(dismissShape.expected_dispatch_seq, input.expected_dispatch_seq);
    if (reason !== null) this.guardContent(p, { reason });
    this.sweep();
    this.refuseLateResult(p, id, 'dismiss_response_request');
    return this.tx(() => {
      this.active(p);
      const request = this.get('SELECT * FROM response_requests WHERE id=? AND recipient_id=?', id, p.id);
      ensure(request, 404, requestNotFound);
      this.member(p, request.room_id);
      this.connections.assertJob(p, request, 'license_invalid');
      // Cancelado, vencido ou de sala encerrada: não foi esta dispensa que o encerrou. Sem outcome_code
      // (dispensa anterior à 1.13), segue como repetição.
      if (request.state === 'dismissed')
        return (request.outcome_code ?? 'dismissed') === 'dismissed'
          ? { dismissed: true, duplicate: true }
          : { dismissed: false, state: request.state, outcome_code: request.outcome_code };
      if (request.state === 'resolved') return { dismissed: false, state: 'resolved' };
      if (
        (request.execution_state === 'running' || input.expected_dispatch_seq !== undefined) &&
        !(
          this.leaseHeld(p, request, input.turn_token, input.expected_dispatch_seq) &&
          request.lease_expires > this.clock()
        )
      )
        throw codedError('license_invalid', msg('store.responseRequests.leaseRequired'));
      this.run(
        `UPDATE response_requests SET state='dismissed',execution_state='completed',outcome_code='dismissed',
        outcome_reason=?,outcome_by=?,lease_hash=NULL,lease_holder=NULL,resolved_at=? WHERE id=?`,
        reason,
        p.id,
        this.clock(),
        id,
      );
      this.recordRequestOutcome(id, 'dismissed', { reason, actorId: p.id });
      this.event(request.room_id, 'response_request');
      return { dismissed: true };
    });
  }
}
