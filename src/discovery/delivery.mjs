import { deliveryContract as contract } from '../contracts.mjs';
import { msg } from '../i18n.mjs';

// Seção `delivery` do manifesto (1.13, B03/B05; dona: F1): o contrato do diário de entregas, das
// listas fechadas aos limites. Se o diário já atende, quem diz é notifications.delivery_ledger_implemented.
export function deliverySection() {
  return {
    tools: [
      'open_delivery_consumer',
      'claim_deliveries',
      'report_delivery_attempt',
      'list_deliveries',
      'resolve_delivery',
      'stop_delivery_consumer',
    ],
    consumer_kinds: [...contract.consumerKinds],
    events: [...contract.events],
    states: [...contract.states],
    display_states: [...contract.displayStates],
    evidence: [...contract.evidence],
    state_reasons: [...contract.stateReasons],
    block_reasons: [...contract.blockReasons],
    report_error_codes: [...contract.reportErrorCodes],
    // 1.27: report_delivery_attempt aceita claim_next e devolve a próxima tentativa em next.
    report_claim_next: true,
    // 1.40: com outcome uncertain, aceita not_sent_ids, os itens da tentativa que não saíram.
    report_not_sent_ids: true,
    // Nova tentativa (1.13.1): espera que dobra de backoff_ms[0] até o teto backoff_ms[1], com
    // delivery_deferred contando como tentativa; failed na tentativa max_attempts, derivada do
    // orçamento de budget_hours de espera programada. max_attempts segue com o valor novo.
    retry: {
      max_attempts: contract.limits.maxAttempts,
      backoff_ms: [...contract.limits.backoffMs],
      budget_hours: contract.limits.retryBudgetMs / 3600000,
    },
    lease_ms: { ...contract.limits.leaseMs },
    max_items: contract.limits.maxItems,
    default_items: contract.limits.defaultItems,
    backlog_limit: contract.limits.backlogLimit,
    // resolve_delivery requeue: voltas à fila por entrega (a vista traz requeue_count).
    requeue_limit: contract.limits.requeueLimit,
    // Criação por vínculo (participante e conexão), parados inclusive; acima, rate_limited com
    // retry_after_ms. Retomar pelo mesmo name não conta.
    consumer_creation: {
      max: contract.limits.consumerCreation.max,
      window_ms: contract.limits.consumerCreation.windowMs,
    },
    // start=cursor: no máximo as entradas mais recentes de cada trilha (mensagens das salas e eventos
    // privados); turnos e pedidos pendentes não dependem do cursor.
    cursor_import_max: contract.limits.cursorImport,
    retention_days: {
      terminal: contract.limits.retentionDays.terminal,
      outcomes: contract.limits.retentionDays.outcomes,
      // Incerteza de consumidor parado: abandonada (abandoned_after_stop) depois disso.
      stopped_uncertain: contract.limits.retentionDays.stoppedUncertain,
    },
    stopped_queue_retention_hours: contract.limits.stoppedQueueHours,
    key_formats: { ...contract.keyFormats },
    guarantees: { exactly_once: false, accepted_means: String(msg('services.discovery.acceptedMeans')) },
  };
}
