// Diário de entregas por consumidor (1.13, B03/B05; dona: F1, só descrições depois da F0). Listas
// fechadas e limites do diário, publicados no manifesto (seção delivery) e aplicados pelo Store, e
// as entradas das seis ferramentas MCP e da consulta administrativa GET /api/deliveries.
import { formats, text, int, choice, list, shape, operation } from './spec.mjs';
import { msg } from '../i18n.mjs';

const frozen = values => Object.freeze([...values]);
const consumerKinds = frozen(['codex', 'claude_channel', 'inbox', 'export', 'conformance', 'other']);
const events = frozen([
  'turn',
  'response_requested',
  'consultation_result',
  'mention',
  'room_activity',
  'direct_message',
  'room_invitation',
  'invitation_resolved',
  'request_outcome',
]);
const states = frozen(['queued', 'dispatching', 'accepted', 'retry_wait', 'uncertain', 'failed', 'cancelled']);
// Evidência que o receptor declara no relato; reconciled e admin_decision vêm de resolve_delivery.
const reportEvidence = frozen(['runtime_ack', 'local_write', 'channel_write']);
const reportErrorCodes = frozen([
  'runtime_unavailable',
  'runtime_rejected',
  'transport_error',
  'timeout',
  'write_failed',
  'delivery_deferred',
  'inapplicable',
  'other',
]);
const stopReasons = frozen(['destination_closed', 'replaced', 'user']);

// Nova tentativa (1.13.1). not_sent (salvo inapplicable) e delivery_deferred vão a
// retry_wait e contam como tentativa, com espera min(base × 2^(n-1), teto) depois da n-ésima tentativa
// sem sucesso: 5, 10, 20, 40, 80, 160 e 320 s, e daí 10 min. O orçamento é de 24 h de espera
// programada pelo servidor: enquanto a soma das esperas já programadas não chega a ele, a falha
// seguinte espera de novo; a primeira falha depois disso vai a failed (retry_budget_exhausted). A regra
// conta tentativas, então o tempo na fila sem ninguém assumir (receptor fora do ar) não gasta orçamento.
const backoffMs = frozen([5000, 600000]),
  retryBudgetMs = 24 * 3600000;
const retryWaitMs = attempts => Math.min(backoffMs[1], backoffMs[0] * 2 ** Math.max(0, attempts - 1));
// Tentativas sem sucesso até failed, derivadas da espera e do orçamento (151 com os padrões: 150
// esperas somam 24 h e 35 s; a 151ª falha não espera mais).
function attemptsWithinBudget() {
  let waits = 0,
    total = 0;
  while (total < retryBudgetMs) total += retryWaitMs(++waits);
  return waits + 1;
}

export const deliveryContract = Object.freeze({
  consumerKinds,
  events,
  states,
  // waiting_runtime: queued com o runtime do consumidor em busy (a espera não gasta tentativa).
  displayStates: frozen(['waiting_runtime']),
  evidence: frozen([...reportEvidence, 'reconciled', 'admin_decision']),
  reportEvidence,
  reportOutcomes: frozen(['accepted', 'not_sent', 'uncertain']),
  attemptStates: frozen(['open', 'reported', 'expired']),
  attemptOutcomes: frozen(['accepted', 'partial', 'not_sent', 'uncertain']),
  stateReasons: frozen([
    'request_resolved',
    'request_dismissed',
    'request_cancelled',
    'request_expired',
    'job_superseded',
    'room_closed',
    'access_lost',
    'connection_ended',
    'consumer_stopped',
    'superseded_by_newer',
    'retry_budget_exhausted',
    'legacy_seen_unverified',
    'lease_expired',
    'late_ack',
    'invalid_record',
    'abandoned_by_decision',
    'requeued_by_decision',
    'inapplicable',
    // 1.13.1: a poda abandona a incerteza de consumidor parado há mais de 14 dias.
    'abandoned_after_stop',
  ]),
  // Bloqueio não terminal: a entrega fica queued e não é despachada. room_paused: sala pausada.
  // scope_removed e scope_observer: o turno ou o pedido segue pendente para a conexão, mas a sala saiu
  // do escopo dela ou ficou só para leitura; motivo reversível não consome a chave do trabalho.
  blockReasons: frozen(['room_paused', 'scope_removed', 'scope_observer']),
  reportErrorCodes,
  resolveDecisions: frozen(['mark_accepted', 'requeue', 'abandon']),
  // Decisão sobre entrega em voo ou incerta de um trabalho reassociado (settleJobDeliveries).
  settleDecisions: frozen(['abandon', 'keep']),
  // stop_delivery_consumer; o servidor grava connection_closed ou connection_revoked ao encerrar a
  // conexão, connection_closed também ao encerrar a identidade de sessão (close_session, 1.13.2) e
  // credential_replaced ao convertê-la em permanente.
  stopReasons,
  serverStopReasons: frozen(['connection_closed', 'connection_revoked', 'credential_replaced']),
  // Formatos de chave publicados no manifesto: código do protocolo, iguais nas duas línguas.
  /* eslint-disable smartme/no-ui-text -- formatos de chave (código), não texto */
  keyFormats: Object.freeze({
    message: 'message:<message_id>',
    reply: 'reply:<message_id>',
    response: 'response:<response_request_id>:<dispatch_seq>',
    turn: 'turn:<turn_id>:<dispatch_seq>',
    private: 'private:<private_event_id>',
    outcome: 'outcome:<outcome_id>',
  }),
  /* eslint-enable smartme/no-ui-text */
  // Espera depois da n-ésima tentativa sem sucesso (o Store a programa em retry_wait).
  retryWaitMs,
  limits: Object.freeze({
    maxItems: 50,
    defaultItems: 10,
    leaseMs: Object.freeze({ min: 10000, max: 600000, default: 120000 }),
    maxAttempts: attemptsWithinBudget(),
    backoffMs,
    retryBudgetMs,
    backlogLimit: 2000,
    // Fluxo do diário (agent-events v3): grava a fila no máximo a cada materializeMs; o manifesto publica o mesmo valor.
    materializeMs: 5000,
    // resolve_delivery requeue (1.13.1): no máximo 3 voltas à fila por entrega, contadas pelas
    // transições uncertain → queued dela; a quarta recusa com requeue_limit_reached.
    requeueLimit: 3,
    referenceBytes: 1024,
    // stoppedUncertain (1.13.1): a entrega uncertain de consumidor parado há mais disso é abandonada
    // na poda (abandoned_after_stop) e daí segue a regra das terminais.
    retentionDays: Object.freeze({ terminal: 14, outcomes: 90, stoppedConsumers: 90, stoppedUncertain: 14 }),
    // Fila cancelada na parada (consumer_stopped) de um consumidor parado: sai depois de 24 h.
    stoppedQueueHours: 24,
    // Consumidores criados por vínculo (participante e conexão), parados inclusive, numa janela móvel.
    consumerCreation: Object.freeze({ max: 64, windowMs: 86400000 }),
    // Alerta de crescimento da linha horária delivery_ledger (1.13.1): entregas, tentativas e itens de
    // tentativa (item_count, até 50 por tentativa) criados por vínculo (participante e conexão) na
    // última hora. Acima de qualquer dos três limites, a linha sai em warn com os ids do vínculo; nada
    // é recusado. 5000 por hora (~1,4 por segundo) cobre o uso
    // legítimo com folga: um vínculo cria uma entrega por aviso e por consumidor, e uma importação
    // inteira (start=cursor) traz no máximo cursorImport (2000) de uma vez, o teto da fila. Já os
    // abusos medidos na 1.13.0 passam dele: 64 consumidores por dia com 2000 cada (128 mil entregas) e
    // o giro de adiamentos e requeue (~9 mil voltas por hora). items: cada item é uma linha de
    // delivery_attempt_items e uma transição; 50000 por hora (dez vezes as entregas) deixa a cada
    // entrega legítima folga para as novas tentativas da hora, e 5000 tentativas de 50 itens (250 mil
    // linhas), que passavam como 5000, sobem a warn. top: vínculos listados na linha.
    growthAlert: Object.freeze({ windowMs: 3600000, deliveries: 5000, attempts: 5000, items: 50000, top: 5 }),
    // start=cursor: no máximo as 2000 entradas mais recentes de cada trilha (mensagens das salas do
    // agente e eventos privados), o teto da fila de um consumidor. Turnos e pedidos pendentes não
    // dependem do cursor; a trilha privada já para na marca de retenção (o que veio antes foi podado).
    cursorImport: 2000,
    listLimit: Object.freeze({ max: 100, default: 50 }),
    filterRooms: 50,
  }),
});

const consumerId = text(msg('contracts.labels.consumer'), 80, {
    description: msg('contracts.deliveries.consumerId'),
    format: formats.uuid,
  }),
  instanceId = text(msg('contracts.labels.instance'), 80, {
    description: msg('contracts.deliveries.instanceId'),
    format: formats.uuid,
  }),
  receipt = text(msg('contracts.labels.receipt'), 200, {
    min: 0,
    description: msg('contracts.deliveries.receipt'),
    format: formats.receipt,
  });

export const deliveryInputs = Object.freeze({
  openDeliveryConsumer: operation(
    'open_delivery_consumer',
    {
      name: text(msg('contracts.labels.consumerName'), 64, {
        description: msg('contracts.deliveries.consumerName'),
        format: formats.consumerName,
      }),
      kind: choice(consumerKinds, {
        message: msg('contracts.refusals.consumerKind'),
        description: msg('contracts.deliveries.consumerKind'),
      }),
      start: choice(['head', 'cursor'], {
        message: msg('contracts.refusals.consumerStart'),
        description: msg('contracts.deliveries.start'),
      }),
      after_id: int(msg('contracts.labels.roomCursor'), 0, Number.MAX_SAFE_INTEGER, {
        description: msg('contracts.deliveries.afterId'),
      }),
      private_after_id: int(msg('contracts.labels.privateCursor'), 0, Number.MAX_SAFE_INTEGER, {
        description: msg('contracts.deliveries.privateAfterId'),
      }),
      filters: shape({
        rooms: list(text(null, 80, { description: msg('contracts.deliveries.filterRoom') }), 50),
        events: list(choice(events), events.length),
      }),
    },
    ['name'],
  ),
  claimDeliveries: operation(
    'claim_deliveries',
    {
      consumer_id: consumerId,
      instance_id: instanceId,
      max_items: int(msg('contracts.labels.itemsPerAttempt'), 1, 50, {
        description: msg('contracts.deliveries.maxItems'),
      }),
      lease_ms: int(msg('contracts.labels.attemptDeadline'), 10000, 600000, {
        description: msg('contracts.deliveries.leaseMs'),
      }),
    },
    ['consumer_id', 'instance_id'],
  ),
  reportDeliveryAttempt: operation(
    'report_delivery_attempt',
    {
      attempt_id: text(msg('contracts.labels.attempt'), 80, {
        description: msg('contracts.deliveries.attemptId'),
        format: formats.uuid,
      }),
      instance_id: instanceId,
      outcome: choice(['accepted', 'not_sent', 'uncertain'], {
        message: msg('contracts.refusals.attemptOutcome'),
        description: msg('contracts.deliveries.outcome'),
      }),
      evidence: choice(reportEvidence, {
        message: msg('contracts.refusals.deliveryEvidence'),
        description: msg('contracts.deliveries.evidence'),
      }),
      receipt,
      error_code: choice(reportErrorCodes, {
        message: msg('contracts.refusals.attemptErrorCode'),
        description: msg('contracts.deliveries.errorCode'),
      }),
      accepted_ids: list(
        text(null, 80, { description: msg('contracts.deliveries.acceptedId'), format: formats.uuid }),
        50,
      ),
      // 1.40: num envio incerto, os itens que o receptor sabe que não saíram.
      not_sent_ids: list(
        text(null, 80, { description: msg('contracts.deliveries.notSentId'), format: formats.uuid }),
        50,
      ),
      // 1.27: relato e claim seguinte numa só transação (um COMMIT por entrega em vez de dois).
      claim_next: shape({
        max_items: int(msg('contracts.labels.itemsPerAttempt'), 1, 50, {
          description: msg('contracts.deliveries.maxItems'),
        }),
        lease_ms: int(msg('contracts.labels.attemptDeadline'), 10000, 600000, {
          description: msg('contracts.deliveries.leaseMs'),
        }),
      }),
    },
    ['attempt_id', 'instance_id', 'outcome'],
  ),
  listDeliveries: operation('list_deliveries', {
    consumer_id: consumerId,
    state: choice(states, { message: msg('contracts.refusals.deliveryState') }),
    cursor: text(null, 512, { description: msg('contracts.fields.pageCursor'), format: formats.base64url }),
    limit: int(msg('contracts.labels.deliveryLimit'), 1, 100, { description: msg('contracts.deliveries.listLimit') }),
  }),
  resolveDelivery: operation(
    'resolve_delivery',
    {
      delivery_id: text(msg('contracts.labels.delivery'), 80, {
        description: msg('contracts.deliveries.deliveryId'),
        format: formats.uuid,
      }),
      decision: choice(['mark_accepted', 'requeue', 'abandon'], {
        message: msg('contracts.refusals.deliveryDecision'),
        description: msg('contracts.deliveries.decision'),
      }),
      reason: text(msg('contracts.labels.reason'), 300, { description: msg('contracts.deliveries.resolveReason') }),
      receipt,
    },
    ['delivery_id', 'decision', 'reason'],
  ),
  stopDeliveryConsumer: operation(
    'stop_delivery_consumer',
    {
      consumer_id: consumerId,
      reason: choice(stopReasons, { message: msg('contracts.refusals.stopReason') }),
    },
    ['consumer_id', 'reason'],
  ),
  // Só-HTTP: consulta de GET /api/deliveries (administrador humano), na ordem da query string.
  adminDeliveries: operation('admin_deliveries', {
    principal_id: text(msg('contracts.labels.participant'), 80),
    consumer_id: consumerId,
    state: choice(states, { message: msg('contracts.refusals.deliveryState') }),
    cursor: text(null, 512, { format: formats.base64url }),
  }),
});
