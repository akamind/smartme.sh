import { randomUUID } from 'node:crypto';
import { ensure, digest } from '../errors.mjs';
import { codedError, deliveryContract as contract, inputs, readInput, formats } from '../contracts.mjs';
import { msg } from '../i18n.mjs';
import {
  claimFor,
  closeConsumerAttempts,
  expireAttempt,
  expireAttempts,
  importLegacySeen,
  materializeConsumer,
  resumeOpenAttempt,
} from './delivery-claims.mjs';
import { backlog, ownedConsumer, readId, readiness } from './delivery-views.mjs';

// Diário de entregas (1.13, B03/B05; dona: F1): leitura das entradas das ferramentas, criação e
// retomada do consumidor, cancelamento da fila na parada e o claim na transação. Funções sobre o
// Store (sem this); só src/store/deliveries.mjs as chama.

const limits = contract.limits,
  day = 86400000,
  // Consumidores ativos por vínculo: cada um guarda a própria cópia dos avisos (até o teto).
  maxActiveConsumers = 32;
const shapes = {
  open: inputs.openDeliveryConsumer.fields,
  report: inputs.reportDeliveryAttempt.fields,
  next: inputs.reportDeliveryAttempt.fields.claim_next.fields,
};

// Mesmo vínculo do consumidor: participante, conexão e geração da credencial.
export const sameBond = (p, consumer) =>
  consumer.principal_id === p.id &&
  consumer.connection_id === (p.connection_id ?? null) &&
  consumer.connection_generation === (p.connection_generation ?? null);

const consumerName = new RegExp(formats.consumerName.pattern),
  receiptPattern = new RegExp(formats.receipt.pattern),
  uuidPattern = new RegExp(formats.uuid.pattern);
export function readName(value) {
  readInput(shapes.open.name, value);
  ensure(consumerName.test(value), 400, msg('store.deliveryConsumers.nameFormat'));
  return value;
}
export function readReceipt(field, value) {
  if (value === undefined) return undefined;
  readInput(field, value);
  ensure(receiptPattern.test(value), 400, msg('store.deliveryConsumers.receiptFormat'));
  return value;
}
// claim_next do relato (1.27): só max_items e lease_ms, com os limites do claim_deliveries.
export function readClaimNext(value) {
  ensure(
    value && typeof value === 'object' && !Array.isArray(value),
    400,
    msg('store.deliveryConsumers.invalidClaimNext'),
  );
  ensure(
    Object.keys(value).every(key => key === 'max_items' || key === 'lease_ms'),
    400,
    msg('store.deliveryConsumers.invalidClaimNext'),
  );
  return {
    maxItems: readInput(shapes.next.max_items, value.max_items, limits.defaultItems),
    leaseMs: readInput(shapes.next.lease_ms, value.lease_ms, limits.leaseMs.default),
  };
}
// Filtros do consumidor: salas (até 50 IDs) e eventos da lista do contrato; só restringem.
export function readFilters(value) {
  const message = msg('store.deliveryConsumers.invalidFilters');
  ensure(value && typeof value === 'object' && !Array.isArray(value), 400, message);
  ensure(
    Object.keys(value).every(key => key === 'rooms' || key === 'events'),
    400,
    message,
  );
  const out = {};
  if (value.rooms !== undefined) {
    ensure(
      Array.isArray(value.rooms) &&
        value.rooms.length <= limits.filterRooms &&
        value.rooms.every(id => typeof id === 'string' && id.length >= 1 && id.length <= 80),
      400,
      message,
    );
    out.rooms = [...new Set(value.rooms)];
  }
  if (value.events !== undefined) {
    ensure(Array.isArray(value.events) && value.events.every(event => contract.events.includes(event)), 400, message);
    out.events = [...new Set(value.events)];
  }
  return out;
}
function readDeliveryIds(value, message) {
  if (value === undefined) return undefined;
  ensure(
    Array.isArray(value) &&
      value.length <= limits.maxItems &&
      value.every(id => typeof id === 'string' && uuidPattern.test(id)),
    400,
    message,
  );
  return value;
}
// Relato coerente: o aceite traz evidência, e só ele; delivery_deferred e inapplicable dizem que
// nada saiu (not_sent).
export function readReport(input) {
  const report = {
    attemptId: readId(shapes.report.attempt_id, input.attempt_id),
    instanceId: readId(shapes.report.instance_id, input.instance_id),
    outcome: readInput(shapes.report.outcome, input.outcome),
    evidence: input.evidence === undefined ? undefined : readInput(shapes.report.evidence, input.evidence),
    receipt: readReceipt(shapes.report.receipt, input.receipt),
    error_code: input.error_code === undefined ? undefined : readInput(shapes.report.error_code, input.error_code),
    accepted_ids: readDeliveryIds(input.accepted_ids, msg('store.deliveryConsumers.acceptedIds')),
    not_sent_ids: readDeliveryIds(input.not_sent_ids, msg('store.deliveryConsumers.notSentIds')),
  };
  // Nos outros resultados, o resto do lote já tem um destino só.
  ensure(
    report.not_sent_ids === undefined || report.outcome === 'uncertain',
    400,
    msg('store.deliveryConsumers.notSentIds'),
  );
  const accepting = report.outcome === 'accepted' || report.accepted_ids?.length > 0;
  ensure(!accepting || report.evidence !== undefined, 400, msg('store.deliveryConsumers.evidenceRequired'));
  ensure(accepting || report.evidence === undefined, 400, msg('store.deliveryConsumers.evidenceOnlyAccepted'));
  ensure(
    report.outcome !== 'accepted' || report.error_code === undefined,
    400,
    msg('store.deliveryConsumers.errorCodeWithAccept'),
  );
  ensure(
    !['delivery_deferred', 'inapplicable'].includes(report.error_code) || report.outcome === 'not_sent',
    400,
    msg('store.deliveryConsumers.notSentOnly'),
  );
  return report;
}

// Antes da transação: prazos de sala e licenças vencidos e convites a resolver (abrem transação
// própria, que não pode ficar dentro da do diário).
export function prepare(store, p) {
  store.active(p);
  store.sweep();
  store.refreshInvitations();
}
// Marca de retenção da trilha privada: eventos até ela podem ter sido podados sem entrega.
function privateMark(store) {
  return store.get("SELECT max_deleted_id FROM retention_marks WHERE name='private_events'")?.max_deleted_id ?? 0;
}
export function cursorBehind(store, consumer) {
  if (consumer.connection_id) return null;
  const mark = privateMark(store);
  return consumer.private_after_id < mark
    ? { track: 'private', private_after_id: consumer.private_after_id, max_pruned_id: mark }
    : null;
}
export const bondConsumers = `SELECT * FROM delivery_consumers WHERE principal_id=? AND ifnull(connection_id,'')=ifnull(?,'')`;

// Criação de consumidores no vínculo (gate M2): no máximo consumerCreation.max por janela móvel,
// parados inclusive (cada um guarda a própria cópia dos avisos). Acima dele, rate_limited com o tempo
// até a mais antiga das que excedem sair da janela.
function assertCreationRate(store, p, connectionId, now) {
  const { max, windowMs } = limits.consumerCreation,
    since = now - windowMs,
    recent = `${bondConsumers} AND created_at>?`,
    count = store.get(`SELECT COUNT(*) AS n FROM (${recent})`, p.id, connectionId, since).n;
  if (count < max) return;
  const leaving = store.get(
    `${recent} ORDER BY created_at,rowid LIMIT 1 OFFSET ?`,
    p.id,
    connectionId,
    since,
    count - max,
  );
  throw codedError('rate_limited', msg('store.deliveryConsumers.creationLimit', { max }), {
    retry_after_ms: leaving.created_at + windowMs - now,
  });
}
// Piso da importação (start=cursor, gate M2): o cursor que deixa de fora tudo antes das cursorImport
// entradas mais recentes. Salas: as mensagens das salas do agente no escopo da conexão (as mesmas da
// cabeça); trilha privada: os eventos do participante. Turnos e pedidos pendentes não dependem do
// cursor (vêm do estado atual): o piso só corta avisos antigos. Abaixo da marca de retenção privada
// não há o que importar (foi podado); o cursor informado fica, para o claim avisar cursor_behind.
function importFloor(ids, cap) {
  if (ids.length < cap) return 0;
  ids.sort((a, b) => b - a);
  return ids[cap - 1] - 1;
}
function roomImportFloor(store, p) {
  const cap = limits.cursorImport,
    ids = [];
  for (const { room_id: roomId } of store.all(
    `SELECT member.room_id FROM members member WHERE member.principal_id=?
    AND (? IS NULL OR EXISTS(SELECT 1 FROM connection_rooms scope WHERE scope.connection_id=? AND scope.room_id=member.room_id))`,
    p.id,
    p.connection_id ?? null,
    p.connection_id ?? null,
  ))
    for (const { id } of store.all('SELECT id FROM messages WHERE room_id=? ORDER BY id DESC LIMIT ?', roomId, cap))
      ids.push(id);
  return importFloor(ids, cap);
}
function privateImportFloor(store, p) {
  const cap = limits.cursorImport,
    ids = store
      .all('SELECT id FROM private_events WHERE principal_id=? ORDER BY id DESC LIMIT ?', p.id, cap)
      .map(row => row.id);
  return importFloor(ids, cap);
}

// Consumidor novo: na cabeça (start=head) ou no cursor importado (start=cursor). Na cabeça, a trilha
// privada começa depois da marca de retenção (o que veio antes já é passado ou foi podado). No cursor,
// a posição nunca fica antes do piso da importação; o que o receptor antigo já tinha visto (até
// afterId) continua valendo para a importação dos turnos e pedidos (importLegacySeen).
export function createConsumer(store, p, { name, kind, start, afterId, privateAfterId, filters }, now) {
  const connectionId = p.connection_id ?? null,
    active = store.get(`SELECT COUNT(*) AS n FROM (${bondConsumers} AND state='active')`, p.id, connectionId).n;
  ensure(active < maxActiveConsumers, 409, msg('store.deliveryConsumers.activeLimit', { max: maxActiveConsumers }));
  assertCreationRate(store, p, connectionId, now);
  const heads = store.replayHead(p, { includePrivate: !connectionId }),
    outcomeHead = store.get('SELECT COALESCE(MAX(id),0) AS id FROM request_outcomes WHERE author_id=?', p.id).id,
    cursor = start === 'cursor',
    id = randomUUID();
  const room = cursor ? Math.max(afterId ?? 0, roomImportFloor(store, p)) : heads.head_after_id,
    privateCursor = connectionId
      ? 0
      : cursor
        ? Math.max(privateAfterId ?? 0, privateImportFloor(store, p))
        : Math.max(heads.head_private_after_id, privateMark(store));
  store.run(
    `INSERT INTO delivery_consumers(id,principal_id,connection_id,connection_generation,name,kind,room_after_id,private_after_id,
    outcome_after_id,filters,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    id,
    p.id,
    connectionId,
    p.connection_generation ?? null,
    name,
    kind ?? 'other',
    room,
    privateCursor,
    outcomeHead,
    JSON.stringify(filters ?? {}),
    now,
    now,
  );
  const consumer = store.get('SELECT * FROM delivery_consumers WHERE id=?', id);
  if (cursor) importLegacySeen(store, p, consumer, afterId ?? 0, now);
  return consumer;
}
// Retomada pelo mesmo name: tipo e filtros informados substituem os gravados; a posição é a do servidor.
export function resumeConsumer(store, p, existing, { kind, filters }, now) {
  ensure(
    existing.state === 'active' && sameBond(p, existing),
    409,
    msg('store.deliveryConsumers.stoppedForGood'),
    'consumer_stopped',
  );
  const nextKind = kind ?? existing.kind,
    nextFilters = filters === undefined ? existing.filters : JSON.stringify(filters);
  if (nextKind !== existing.kind || nextFilters !== existing.filters)
    store.run(
      'UPDATE delivery_consumers SET kind=?,filters=?,updated_at=? WHERE id=?',
      nextKind,
      nextFilters,
      now,
      existing.id,
    );
  return store.get('SELECT * FROM delivery_consumers WHERE id=?', existing.id);
}
function cancelQueued(store, consumerId, reason, now) {
  const queued = "consumer_id=? AND state IN ('queued','retry_wait')";
  store.run(
    `INSERT INTO delivery_transitions(delivery_id,attempt_id,from_state,to_state,reason,actor_id,created_at)
    SELECT id,NULL,state,'cancelled',?,NULL,? FROM deliveries WHERE ${queued} ORDER BY queued_at,rowid`,
    reason,
    now,
    consumerId,
  );
  return store.run(
    `UPDATE deliveries SET state='cancelled',state_reason=?,next_attempt_at=NULL,finished_at=?,updated_at=?,
    revision=revision+1 WHERE ${queued}`,
    reason,
    now,
    now,
    consumerId,
  ).changes;
}
// Parada de um consumidor ativo (stop_delivery_consumer, identidade de sessão convertida e, desde a
// 1.13.2, encerrada por close_session): a fila sai cancelada (consumer_stopped) e, desde a 1.13.1, a
// tentativa aberta vence na hora: os itens em voo ficam uncertain (consumer_stopped). Devolve quantas
// entregas da fila foram canceladas.
export function stopConsumer(store, consumerId, stopReason, now) {
  store.run(
    "UPDATE delivery_consumers SET state='stopped',stop_reason=?,stopped_at=?,updated_at=? WHERE id=?",
    stopReason,
    now,
    now,
    consumerId,
  );
  closeConsumerAttempts(store, consumerId, 'consumer_stopped', now);
  return cancelQueued(store, consumerId, 'consumer_stopped', now);
}
// Poda do diário (1.13.1; retention() chama antes das exclusões, na própria transação). Primeiro, as
// tentativas ainda abertas de consumidores parados (gravadas antes da 1.13.1, quando a parada não as
// vencia) vencem com consumer_stopped. Depois, as de prazo vencido de qualquer consumidor vencem com
// lease_expired, como o próximo claim ou uma listagem fariam: o consumidor de uma identidade de sessão
// desativada pelo administrador continua ativo, porque Reativar devolve o mesmo token, e ninguém mais o
// assume nem lista; sem este passo, os itens ficavam dispatching para sempre, fora do alerta. (O da
// identidade encerrada pelo próprio agente, close_session, para na hora desde a 1.13.2.) As duas buscas vão pelos índices parciais de state='open' (delivery_attempts_one_open e
// delivery_attempts_lease), sem varrer as tentativas encerradas; a ordem não importa, o lote vence
// todas. Por fim, a entrega uncertain de consumidor parado há mais de retentionDays.stoppedUncertain
// (14) dias é abandonada pelo sistema (transição sem ator, motivo abandoned_after_stop) e passa a
// seguir a regra das terminais. Até batchSize de cada; more quando sobra.
const staleUncertain = `state='uncertain' AND consumer_id IN
  (SELECT id FROM delivery_consumers WHERE state='stopped' AND stopped_at<?)`,
  stoppedOpen = `SELECT id FROM delivery_attempts WHERE state='open' AND consumer_id IN
  (SELECT id FROM delivery_consumers WHERE state='stopped') LIMIT ?`,
  dueOpen = "SELECT id FROM delivery_attempts WHERE state='open' AND lease_expires_at<=? LIMIT ?";
export function settleStoppedConsumers(store, now, batchSize) {
  const open = store.all(stoppedOpen, batchSize);
  for (const { id } of open) expireAttempt(store, id, 'consumer_stopped', now);
  const due = store.all(dueOpen, now, batchSize);
  for (const { id } of due) expireAttempt(store, id, 'lease_expired', now);
  const cutoff = now - limits.retentionDays.stoppedUncertain * day,
    batch = `SELECT rowid FROM deliveries WHERE ${staleUncertain} ORDER BY rowid LIMIT ?`;
  store.run(
    `INSERT INTO delivery_transitions(delivery_id,attempt_id,from_state,to_state,reason,actor_id,created_at)
    SELECT id,NULL,'uncertain','cancelled','abandoned_after_stop',NULL,? FROM deliveries WHERE rowid IN (${batch})
    ORDER BY rowid`,
    now,
    cutoff,
    batchSize,
  );
  const abandoned = store.run(
    `UPDATE deliveries SET state='cancelled',state_reason='abandoned_after_stop',next_attempt_at=NULL,finished_at=?,
    updated_at=?,revision=revision+1 WHERE rowid IN (${batch})`,
    now,
    now,
    cutoff,
    batchSize,
  ).changes;
  const more =
    open.length === batchSize ||
    due.length === batchSize ||
    (abandoned === batchSize && !!store.get(`SELECT 1 FROM deliveries WHERE ${staleUncertain} LIMIT 1`, cutoff));
  return { abandoned, more };
}
// Claim na transação: drenagem, materialização, tentativa aberta e, por fim, a tentativa nova.
// resume (1.27, só no claim_next do relato): a tentativa aberta do mesmo portador e da mesma instância
// volta inteira, como se o claim a tivesse assumido agora (resumeOpenAttempt).
export function claimInTransaction(store, p, { consumerId, instanceId, maxItems, leaseMs, resume = false }) {
  const now = store.clock(),
    consumer = ownedConsumer(store, p, consumerId);
  ensure(consumer.state === 'active', 409, msg('store.deliveryConsumers.stopped'), 'consumer_stopped');
  expireAttempts(store, consumer.id, now);
  const behind = cursorBehind(store, consumer),
    extra = behind ? { cursor_behind: behind } : {},
    draining = store.acceptingWork();
  if (draining)
    return {
      attempt: null,
      reason: 'draining',
      ...draining,
      backlog: backlog(store, consumer.id),
      materialized: 0,
      ...extra,
    };
  const first = materializeConsumer(store, p, consumer, now);
  let { materialized, blocked } = first;
  const open = store.get(
      "SELECT lease_expires_at FROM delivery_attempts WHERE consumer_id=? AND state='open'",
      consumer.id,
    ),
    holderKey = digest('attempt:' + store.connections.credentialKey(p)),
    resumed = open && resume ? resumeOpenAttempt(store, p, consumer, { holderKey, instanceId, now }) : null;
  if (resumed) return { attempt: resumed, backlog: backlog(store, consumer.id), materialized, ...extra };
  if (open)
    return {
      attempt: null,
      reason: 'attempt_open',
      retry_after_ms: Math.max(0, open.lease_expires_at - now),
      backlog: backlog(store, consumer.id),
      materialized,
      ...extra,
    };
  const claim = () => claimFor(store, p, consumer, { holderKey, instanceId, maxItems, leaseMs, now });
  let attempt = claim();
  // 1.19.1: no teto, o claim pode ter cancelado inaplicáveis e aberto vaga; materializa de novo e tenta uma
  // vez mais, para a menção que não coube sair neste claim, e não num backlog_full com a fila vazia.
  if (!attempt && blocked) {
    const again = materializeConsumer(store, p, first.consumer, now);
    materialized += again.materialized;
    blocked = again.blocked;
    if (again.materialized) attempt = claim();
  }
  store.run('UPDATE delivery_consumers SET last_claim_at=? WHERE id=?', now, consumer.id);
  if (attempt) return { attempt, backlog: backlog(store, consumer.id), materialized, ...extra };
  const next = readiness(store, consumer.id, now).next_retry_at;
  return {
    attempt: null,
    reason: blocked ? 'backlog_full' : 'empty',
    ...(next === null ? {} : { retry_after_ms: next - now }),
    backlog: backlog(store, consumer.id),
    materialized,
    ...extra,
  };
}
