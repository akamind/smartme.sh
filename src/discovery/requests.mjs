import { requestContract as contract } from '../contracts.mjs';

// Seção `requests` do manifesto (1.13, B01/B05; dona: F2): prazo do pedido de resposta, desfechos
// avisados ao autor, cancelamento, reabertura e reassociação.
export function requestsSection() {
  return {
    respond_within_seconds: { ...contract.limits.respondWithinSeconds },
    outcome_codes: [...contract.outcomeCodes],
    outcome_events: [...contract.outcomes],
    cancel_tool: 'cancel_response_request',
    reopen: { tool: 'reopen_execution', max_attempts: contract.limits.reopenMaxAttempts, automatic: false },
    reassignment: 'admin',
  };
}
