// Ciclo do pedido de resposta e da execução (1.13, B01/B05; dona: F2, só descrições depois da F0):
// desfechos avisados ao autor, prazo do pedido, cancelamento, reabertura e reassociação. O prazo
// (respondWithin) é campo de send_message, ask_question e publish_room_file.
import { text, int, bool, choice, nullable, operation } from './spec.mjs';
import { msg } from '../i18n.mjs';

const frozen = values => Object.freeze([...values]);
export const requestContract = Object.freeze({
  // request_outcomes.outcome: o que o autor do pedido vê no aviso request_outcome.
  outcomes: frozen([
    'dismissed',
    'cancelled',
    'expired',
    'room_closed',
    'execution_failed',
    'execution_interrupted',
    'reassigned',
    'reopened',
  ]),
  // response_requests.outcome_code: por que um pedido saiu de pending sem resposta.
  outcomeCodes: frozen(['dismissed', 'cancelled', 'expired', 'room_closed']),
  // execution_events.action (histórico só de inserção).
  executionActions: frozen(['assigned', 'reassigned', 'reopened', 'cancelled', 'late_result_refused']),
  jobTypes: frozen(['turn', 'response_request']),
  uncertainDecisions: frozen(['abandon', 'keep']),
  limits: Object.freeze({
    respondWithinSeconds: Object.freeze({ min: 60, max: 2592000 }),
    reasonChars: 300,
    reopenMaxAttempts: 3,
  }),
});

// Prazo próprio do pedido de resposta, definido pelo autor (sem padrão).
export const respondWithin = int(msg('contracts.labels.replyDeadline'), 60, 2592000, {
  description: msg('contracts.requests.respondWithin'),
});
const reason = description => text(msg('contracts.labels.reason'), 300, { description });
// Exatamente um entre response_request_id e turn_id (regra do Store), medido como 'Execução'.
const job = {
  response_request_id: text(msg('contracts.labels.execution'), 80, {
    description: msg('contracts.fields.responseRequestId'),
  }),
  turn_id: text(msg('contracts.labels.execution'), 80, { description: msg('contracts.requests.legacyTurnId') }),
};

export const requestInputs = Object.freeze({
  cancelResponseRequest: operation(
    'cancel_response_request',
    {
      response_request_id: text(msg('contracts.labels.replyRequest'), 80, {
        description: msg('contracts.requests.cancelRequestId'),
      }),
      reason: reason(msg('contracts.requests.cancelReason')),
    },
    ['response_request_id', 'reason'],
  ),
  reopenExecution: operation('reopen_execution', { ...job, reason: reason(msg('contracts.requests.reopenReason')) }, [
    'reason',
  ]),
  // Só-HTTP (administrador humano). POST /api/executions/reassign.
  reassignExecution: operation(
    'reassign_execution',
    {
      ...job,
      connection_id: text(msg('contracts.labels.connection'), 80),
      interrupt: bool({ description: msg('contracts.requests.interrupt') }),
      uncertain_decision: choice(['abandon', 'keep'], { message: msg('contracts.refusals.uncertainDecision') }),
      reason: reason(msg('contracts.requests.reassignReason')),
    },
    ['connection_id', 'reason'],
  ),
  // Só-HTTP: consulta de GET /api/executions/events.
  executionEvents: operation(
    'execution_events',
    {
      job_type: choice(['turn', 'response_request'], { message: msg('contracts.refusals.jobType') }),
      job_id: text(msg('contracts.labels.execution'), 80),
    },
    ['job_type', 'job_id'],
  ),
  // Só-HTTP: POST /api/connections/:id/rooms; role null remove a sala do escopo da conexão.
  setConnectionRoom: operation(
    'set_connection_room',
    {
      room_id: text(msg('contracts.labels.room'), 80),
      role: nullable(choice(['speaker', 'observer'], { message: msg('contracts.refusals.roomRole') })),
    },
    ['room_id', 'role'],
  ),
});
