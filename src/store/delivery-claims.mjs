import { randomUUID } from 'node:crypto';
import { deliveryContract as contract } from '../contracts.mjs';
import { msg } from '../i18n.mjs';
import { contactEnabled, freeRoom } from './rules.mjs';
import { openCount, scopeBlock } from './delivery-views.mjs';

// Diário de entregas (1.13, B03/B05; dona: F1): transições, expiração de tentativas, materialização
// das trilhas do consumidor e o claim com revalidação, prioridade e fusão. Funções sobre o Store
// (sem this), chamadas por src/store/deliveries.mjs dentro da transação de quem chama, salvo
// quando o nome diz o contrário.

const limits = contract.limits,
  terminal = new Set(['accepted', 'failed', 'cancelled']),
  pageSize = 50,
  // Páginas por materialização (cada uma de até 50 mensagens, 50 eventos privados e 50 desfechos).
  pagesPerRun = 4,
  // Candidatos lidos por consulta do claim (os de sala pausada ou com bloqueio de escopo nem entram):
  // o claim segue página a página até encher a tentativa ou esgotar a fila, limitada ao teto.
  claimScan = 200;

// Muda o estado de uma entrega e registra a transição (ordem total pela sequência própria). O
// UPDATE confere o estado de origem: transição sobre estado alheio é falha, não sobrescrita.
// reason vai à transição (código do motivo, código de erro do relato ou texto de quem decidiu);
// stateReason, à entrega (lista fechada do contrato).
export function move(store, d, to, options) {
  const { now, attemptId = null, actorId = null, stateReason = null, evidence = null, receipt = null } = options,
    { reason = stateReason, nextAttemptAt = null, attemptsDelta = 0 } = options;
  const changed = store.run(
    `UPDATE deliveries SET state=?,state_reason=?,evidence=?,receipt=?,next_attempt_at=?,attempts=attempts+?,accepted_at=?,
    finished_at=?,updated_at=?,revision=revision+1 WHERE id=? AND state=?`,
    to,
    stateReason,
    to === 'accepted' ? evidence : null,
    to === 'accepted' ? receipt : null,
    nextAttemptAt,
    attemptsDelta,
    to === 'accepted' ? now : null,
    terminal.has(to) ? now : null,
    now,
    d.id,
    d.state,
  ).changes;
  if (changed !== 1) throw new Error(msg('store.deliveryClaims.stateChanged', { deliveryId: d.id, state: d.state }));
  store.run(
    'INSERT INTO delivery_transitions(delivery_id,attempt_id,from_state,to_state,reason,actor_id,created_at) VALUES(?,?,?,?,?,?,?)',
    d.id,
    attemptId,
    d.state,
    to,
    reason,
    actorId,
    now,
  );
  return { ...d, state: to };
}

// Tentativas abertas com prazo vencido: os itens ainda em voo ficam uncertain (lease_expired) e
// nunca voltam sozinhos à fila. consumerId null expira as de todos os consumidores.
const dueAttempts =
  "SELECT id FROM delivery_attempts WHERE state='open' AND lease_expires_at<=? AND (? IS NULL OR consumer_id=?)";
export function attemptsDue(store, consumerId, now) {
  return !!store.get(dueAttempts + ' LIMIT 1', now, consumerId, consumerId);
}
export function expireAttempts(store, consumerId, now) {
  const due = store.all(dueAttempts, now, consumerId, consumerId);
  for (const { id } of due) expireAttempt(store, id, 'lease_expired', now);
  return due.length;
}
// Vence uma tentativa aberta: os itens ainda em voo ficam uncertain com o motivo (nunca voltam
// sozinhos; um ACK atrasado com evidência ainda os leva a accepted, late_ack) e ela fecha (expired).
export function expireAttempt(store, attemptId, reason, now) {
  for (const d of attemptDeliveries(store, attemptId))
    if (d.state === 'dispatching') move(store, d, 'uncertain', { now, attemptId, stateReason: reason });
  store.run("UPDATE delivery_attempts SET state='expired' WHERE id=? AND state='open'", attemptId);
}
// Parada do consumidor (1.13.1): a tentativa aberta vence na hora, sem esperar o prazo, com o motivo
// da parada (consumer_stopped ou connection_ended). Antes, os itens dela ficavam dispatching até uma
// listagem os vencer.
export function closeConsumerAttempts(store, consumerId, reason, now) {
  const open = store.all("SELECT id FROM delivery_attempts WHERE consumer_id=? AND state='open'", consumerId);
  for (const { id } of open) expireAttempt(store, id, reason, now);
  return open.length;
}
export function attemptDeliveries(store, attemptId) {
  return store.all(
    'SELECT d.* FROM delivery_attempt_items i JOIN deliveries d ON d.id=i.delivery_id WHERE i.attempt_id=? ORDER BY i.position',
    attemptId,
  );
}

// ---------- Materialização ----------

function parseFilters(text) {
  const filters = JSON.parse(text);
  return {
    rooms: Array.isArray(filters.rooms) ? new Set(filters.rooms) : null,
    events: Array.isArray(filters.events) ? new Set(filters.events) : null,
  };
}
// Interseção com a ACL: o que o consumidor já pode ler (as trilhas) e só as salas e eventos do filtro.
// Com filtro de salas, avisos sem sala (DMs, convite cuja sala não é visível) ficam de fora.
const passes = (filters, row) =>
  (!filters.rooms || (row.room_id !== null && filters.rooms.has(row.room_id))) &&
  (!filters.events || filters.events.has(row.event));

function roomRow({ notice: n, seq }) {
  const base = { event: n.event, room_id: n.room_id, message_id: n.message_id, reference: {} };
  if (n.event === 'turn')
    return { ...base, event_key: `turn:${n.turn_id}:${seq}`, turn_id: n.turn_id, dispatch_seq: seq };
  if (n.event === 'response_requested')
    return {
      ...base,
      event_key: `response:${n.response_request_id}:${seq}`,
      response_request_id: n.response_request_id,
      dispatch_seq: seq,
    };
  if (n.event === 'consultation_result')
    return { ...base, event_key: n.key, reference: { in_reply_to: n.in_reply_to } };
  return { ...base, event_key: n.key };
}
function privateRow(n) {
  return {
    event_key: n.key,
    event: n.event,
    room_id: n.room_id ?? null,
    message_id: n.message_id ?? null,
    private_event_id: n.event_id,
    reference: n.event === 'direct_message' ? { peer_id: n.peer_id } : { invitation_id: n.invitation_id },
  };
}
// Desfechos dos pedidos sobre mensagens do próprio agente, pela mesma conexão de autoria (a sessão,
// sem conexão, recebe os da sessão), em salas de que ainda é membro e no escopo da conexão.
function outcomeRows(store, p, after) {
  const rows = store.all(
    `SELECT o.id,o.response_request_id,o.room_id,o.message_id FROM request_outcomes o JOIN messages m ON m.id=o.message_id
    WHERE o.author_id=? AND o.id>? AND m.author_connection_id IS ? AND m.author_connection_generation IS ? ORDER BY o.id LIMIT ${pageSize}`,
    p.id,
    after,
    p.connection_id ?? null,
    p.connection_generation ?? null,
  );
  const visible = rows.filter(
    o =>
      store.get('SELECT 1 FROM members WHERE room_id=? AND principal_id=?', o.room_id, p.id) &&
      store.connections.roomAllowed(p, o.room_id),
  );
  return {
    rows: visible.map(o => ({
      event_key: 'outcome:' + o.id,
      event: 'request_outcome',
      room_id: o.room_id,
      message_id: o.message_id,
      response_request_id: o.response_request_id,
      outcome_id: o.id,
      reference: {},
    })),
    after_id: rows.at(-1)?.id ?? after,
    full: rows.length === pageSize,
  };
}
// Pendências por execução não têm cursor. As chaves já gravadas são excluídas no SQL antes do
// limite, inclusive para turnos e pedidos de uma sequência nova. A página das trilhas com cursor
// só entra inteira: se não couber, as pendências ainda aproveitam as vagas sem pular a página.
function plan(store, p, consumer) {
  const slots = Math.max(0, limits.backlogLimit - openCount(store, consumer.id)),
    filters = parseFilters(consumer.filters),
    room = store.ledgerRoomPage(p, consumer.room_after_id, { consumerId: consumer.id, filters, limit: slots + 1 }),
    priv = consumer.connection_id ? null : store.privateRows(p, consumer.private_after_id),
    outcomes = outcomeRows(store, p, consumer.outcome_after_id),
    jobs = room.entries.filter(entry => entry.seq !== undefined).map(roomRow);
  const rows = [
    ...room.entries.filter(entry => entry.seq === undefined).map(roomRow),
    ...(priv?.notifications ?? []).map(privateRow),
    ...outcomes.rows,
  ].filter(row => passes(filters, row));
  const seen = new Set(
    rows.length
      ? store
          .all(
            'SELECT event_key FROM deliveries WHERE consumer_id=? AND event_key IN (SELECT value FROM json_each(?))',
            consumer.id,
            JSON.stringify(rows.map(row => row.event_key)),
          )
          .map(row => row.event_key)
      : [],
  );
  const page = rows.filter(row => !seen.has(row.event_key)),
    blocked = jobs.length + page.length > slots;
  const cursors = {
    room_after_id: room.after_id,
    private_after_id: priv?.after_id ?? consumer.private_after_id,
    outcome_after_id: outcomes.after_id,
  };
  return {
    fresh: blocked ? jobs.slice(0, slots) : [...jobs, ...page],
    blocked,
    cursors,
    moved: !blocked && Object.entries(cursors).some(([key, value]) => value !== consumer[key]),
    full: room.full || !!priv?.full || outcomes.full,
  };
}
function insertDelivery(store, consumerId, row, now, { state = 'queued', stateReason = null } = {}) {
  const id = randomUUID();
  store.run(
    `INSERT INTO deliveries(id,consumer_id,event_key,event,room_id,message_id,response_request_id,turn_id,private_event_id,
    outcome_id,dispatch_seq,reference,state,state_reason,queued_at,updated_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id,
    consumerId,
    row.event_key,
    row.event,
    row.room_id ?? null,
    row.message_id ?? null,
    row.response_request_id ?? null,
    row.turn_id ?? null,
    row.private_event_id ?? null,
    row.outcome_id ?? null,
    row.dispatch_seq ?? null,
    JSON.stringify(row.reference),
    state,
    stateReason,
    now,
    now,
    terminal.has(state) ? now : null,
  );
  return id;
}

// Entregas na fila que não saem mais: o turno ou pedido terminou ou mudou de despacho, ou o participante
// deixou a sala. Numa sala pausada, o claim nem as lê, e elas ocupariam o teto até a retomada. O motivo
// é o da revalidação; o que ainda pode voltar (pausa, escopo) fica.
const ended = `SELECT d.* FROM deliveries d LEFT JOIN response_requests q ON q.id=d.response_request_id
  LEFT JOIN turns t ON t.id=d.turn_id LEFT JOIN members m ON m.room_id=d.room_id AND m.principal_id=?
  WHERE d.consumer_id=? AND d.state IN ('queued','retry_wait') AND d.private_event_id IS NULL AND (m.principal_id IS NULL
    OR (d.event='response_requested' AND (q.state<>'pending' OR q.dispatch_seq<>d.dispatch_seq))
    OR (d.event='turn' AND (t.state='completed' OR t.dispatch_seq<>d.dispatch_seq)))
  ORDER BY d.queued_at,d.rowid LIMIT ?`,
  endedPerRun = 500;
function settleEnded(store, p, consumer, now) {
  let settled = 0;
  for (const d of store.all(ended, p.id, consumer.id, endedPerRun)) {
    const verdict = revalidate(store, p, d);
    if (verdict.cancel) move(store, d, 'cancelled', { now, stateReason: verdict.cancel });
    else if (verdict.fail) move(store, d, 'failed', { now, stateReason: verdict.fail });
    else continue;
    settled++;
  }
  return settled;
}
// Leitura barata, fora da transação: quantas linhas novas a próxima página traria (e quantas delas
// poderiam ser assumidas agora, fora de sala pausada, como em readiness), se algum cursor avançaria e se
// a fila cheia tem o que liberar (o tick do protocolo 3 só pede o bloqueio de escrita quando há o que gravar).
export function materializationPending(store, p, consumer) {
  const next = plan(store, p, consumer),
    rooms = JSON.stringify([...new Set(next.fresh.map(row => row.room_id))]),
    paused = new Set(
      next.fresh.length
        ? store
            .all("SELECT id FROM rooms WHERE state='paused' AND id IN (SELECT value FROM json_each(?))", rooms)
            .map(room => room.id)
        : [],
    ),
    ready = next.fresh.filter(row => !paused.has(row.room_id));
  return {
    fresh: next.fresh.length,
    ready: ready.length,
    moved: next.moved,
    blocked: next.blocked,
    ended: next.blocked && !!store.get(ended, p.id, consumer.id, 1),
    lastKey: ready.at(-1)?.event_key ?? null,
  };
}
// Materializa até pagesPerRun páginas na transação de quem chama: as entregas novas entram queued
// (UNIQUE(consumer_id,event_key) evita repetir) e os cursores do consumidor avançam junto, no mesmo
// COMMIT. As pendências sem cursor cabem até o teto, mesmo quando a página seguinte fica bloqueada. No
// teto, uma vez por passagem, sai antes o que já terminou (settleEnded).
export function materializeConsumer(store, p, consumer, now) {
  let current = consumer,
    materialized = 0,
    blocked = false,
    settled = false;
  for (let page = 0; page < pagesPerRun; page++) {
    const next = plan(store, p, current);
    blocked = next.blocked;
    if (blocked && !settled) {
      settled = true;
      if (settleEnded(store, p, current, now)) continue;
    }
    if (!next.fresh.length && !next.moved) break;
    for (const row of next.fresh) insertDelivery(store, current.id, row, now);
    if (next.moved)
      store.run(
        'UPDATE delivery_consumers SET room_after_id=?,private_after_id=?,outcome_after_id=?,updated_at=? WHERE id=?',
        next.cursors.room_after_id,
        next.cursors.private_after_id,
        next.cursors.outcome_after_id,
        now,
        current.id,
      );
    materialized += next.fresh.length;
    if (blocked) break;
    current = { ...current, ...next.cursors };
    if (!next.full) break;
  }
  return { materialized, blocked, consumer: current };
}
// Importação de um cursor antigo (start=cursor): turnos e pedidos pendentes cuja mensagem o receptor
// antigo já tinha passado (message_id ≤ seenAfterId, o after_id informado, mesmo abaixo do piso da
// importação) entram cancelados (legacy_seen_unverified): o resultado é desconhecido, então nem
// aceitos nem reenviados. Os filtros não contam aqui: podem mudar depois, e o que já foi visto não
// volta. Os demais seguem a materialização.
export function importLegacySeen(store, p, consumer, seenAfterId, now) {
  let imported = 0;
  for (const entry of store.ledgerRoomPage(p, consumer.room_after_id).entries) {
    if (entry.seq === undefined || entry.notice.message_id > seenAfterId) continue;
    insertDelivery(store, consumer.id, roomRow(entry), now, {
      state: 'cancelled',
      stateReason: 'legacy_seen_unverified',
    });
    imported++;
  }
  return imported;
}

// ---------- Claim ----------

// Registro legível: reference é um objeto JSON de até 1 KiB e o evento traz as referências que o
// identificam. Fora disso a entrega vai a failed/invalid_record, sem travar o claim.
const hasText = value => typeof value === 'string' && value.length > 0,
  hasId = value => Number.isSafeInteger(value) && value > 0;
const recordShapes = {
  turn: d => hasText(d.turn_id) && hasText(d.room_id) && hasId(d.dispatch_seq),
  response_requested: d => hasText(d.response_request_id) && hasText(d.room_id) && hasId(d.dispatch_seq),
  consultation_result: (d, r) => hasText(d.room_id) && hasId(d.message_id) && hasId(r.in_reply_to),
  mention: d => hasText(d.room_id) && hasId(d.message_id),
  room_activity: d => hasText(d.room_id) && hasId(d.message_id),
  direct_message: (d, r) => hasId(d.private_event_id) && hasId(d.message_id) && hasText(r.peer_id),
  room_invitation: (d, r) => hasId(d.private_event_id) && hasText(r.invitation_id),
  invitation_resolved: (d, r) => hasId(d.private_event_id) && hasText(r.invitation_id),
  request_outcome: d => hasId(d.outcome_id) && hasText(d.room_id),
};
function readableRecord(d) {
  if (typeof d.reference !== 'string' || Buffer.byteLength(d.reference) > limits.referenceBytes) return null;
  let reference;
  try {
    reference = JSON.parse(d.reference);
  } catch {
    // JSON ilegível: a entrega vai a failed/invalid_record (quem chama registra).
    return null;
  }
  if (!reference || typeof reference !== 'object' || Array.isArray(reference)) return null;
  return Object.hasOwn(recordShapes, d.event) && recordShapes[d.event](d, reference) ? reference : null;
}

const dismissedReasons = {
  dismissed: 'request_dismissed',
  cancelled: 'request_cancelled',
  expired: 'request_expired',
  room_closed: 'room_closed',
};
// Escopo da conexão na sala: fora dele (scope_removed) ou, num trabalho, sem fala (scope_observer).
function scopeOf(store, p, roomId, job) {
  if (!store.connections.roomAllowed(p, roomId)) return 'scope_removed';
  if (job && !store.connections.roomAllowed(p, roomId, true)) return 'scope_observer';
  return null;
}
// Sala de um aviso de sala: membro (falante, salvo nos desfechos) e escopo da conexão; pausada
// bloqueia sem cancelar; encerrada cancela (o desfecho ainda sai: pode ser o próprio encerramento).
// Num trabalho (job), o escopo não cancela: volta em scope, e o trabalho decide (motivo reversível).
function roomVerdict(store, p, d, { speaker = true, closedAllowed = false, job = false } = {}) {
  const room = store.get('SELECT * FROM rooms WHERE id=?', d.room_id);
  if (!room) return { fail: 'invalid_record' };
  const member = store.get('SELECT role FROM members WHERE room_id=? AND principal_id=?', d.room_id, p.id),
    scope = scopeOf(store, p, d.room_id, job);
  if (!member || (speaker && member.role !== 'speaker') || (scope && !job)) return { cancel: 'access_lost' };
  if (room.state === 'paused') return { block: 'room_paused' };
  if (!closedAllowed && !['active', 'waiting'].includes(room.state)) return { cancel: 'room_closed' };
  return { room, scope };
}
// Turno e pedido (gate QA-1): o motivo final do trabalho (encerrado, superado) vem antes do acesso à
// sala; com o trabalho ainda despachável, o escopo da conexão só bloqueia, sem consumir a chave.
function turnVerdict(store, p, d) {
  const t = store.get('SELECT * FROM turns WHERE id=?', d.turn_id);
  if (!t || t.room_id !== d.room_id) return { fail: 'invalid_record' };
  if (t.agent_id !== p.id) return { cancel: 'access_lost' };
  if (t.dispatch_seq !== d.dispatch_seq) return { cancel: 'job_superseded' };
  if (t.state === 'completed') return { cancel: 'request_resolved' };
  const { room, scope, ...place } = roomVerdict(store, p, d, { job: true });
  if (!room) return place;
  if (t.state !== 'pending') return { cancel: 'inapplicable' };
  if (room.limit_policy !== 'time_only' && room.turn_count >= room.max_turns) return { cancel: 'inapplicable' };
  if (scope) return { block: scope };
  if (!store.connections.matches(p, t)) return { cancel: 'job_superseded' };
  return { fields: { turn_id: t.id, message_id: t.request_message_id, created_at: t.created_at } };
}
function requestVerdict(store, p, d) {
  const q = store.get('SELECT * FROM response_requests WHERE id=?', d.response_request_id);
  if (!q || q.room_id !== d.room_id) return { fail: 'invalid_record' };
  if (q.recipient_id !== p.id) return { cancel: 'access_lost' };
  if (q.state === 'resolved') return { cancel: 'request_resolved' };
  if (q.state === 'dismissed') return { cancel: dismissedReasons[q.outcome_code] ?? 'request_dismissed' };
  if (q.dispatch_seq !== d.dispatch_seq) return { cancel: 'job_superseded' };
  const { room, scope, ...place } = roomVerdict(store, p, d, { job: true });
  if (!room) return place;
  if (q.execution_state !== 'pending' || !freeRoom(room)) return { cancel: 'inapplicable' };
  if (scope) return { block: scope };
  if (!store.connections.matches(p, q)) return { cancel: 'job_superseded' };
  return {
    fields: {
      response_request_id: q.id,
      message_id: q.message_id,
      ...(q.respond_by === null || q.respond_by === undefined ? {} : { respond_by: q.respond_by }),
      created_at: q.created_at,
    },
  };
}
function messageVerdict(store, d, reference) {
  const m = store.get('SELECT id,created_at FROM messages WHERE id=? AND room_id=?', d.message_id, d.room_id);
  if (!m) return { fail: 'invalid_record' };
  return {
    fields: {
      message_id: m.id,
      ...(d.event === 'consultation_result' ? { in_reply_to: reference.in_reply_to } : {}),
      created_at: m.created_at,
    },
  };
}
function outcomeVerdict(store, p, d) {
  const o = store.get('SELECT * FROM request_outcomes WHERE id=?', d.outcome_id);
  if (!o) return { cancel: 'inapplicable' };
  if (o.author_id !== p.id || o.room_id !== d.room_id) return { cancel: 'access_lost' };
  return {
    fields: {
      outcome_id: o.id,
      outcome: o.outcome,
      ...(o.reason === null ? {} : { reason: o.reason }),
      response_request_id: o.response_request_id,
      message_id: o.message_id,
      created_at: o.created_at,
    },
  };
}
function privateVerdict(store, p, d, reference) {
  const event = store.get('SELECT * FROM private_events WHERE id=? AND principal_id=?', d.private_event_id, p.id);
  if (!event || event.type !== d.event) return { cancel: 'inapplicable' };
  const base = { private_event_id: event.id, created_at: event.created_at };
  if (d.event === 'direct_message') {
    const m = store.get('SELECT * FROM direct_messages WHERE id=? AND recipient_id=?', d.message_id, p.id);
    if (!m || m.author_id !== reference.peer_id) return { cancel: 'inapplicable' };
    if (!contactEnabled(store.principal(p.id)) || !contactEnabled(store.principal(m.author_id)))
      return { cancel: 'access_lost' };
    return { fields: { ...base, peer_id: m.author_id, message_id: m.id } };
  }
  const invitation = store.get(
    'SELECT * FROM room_invitations WHERE id=? AND (inviter_id=? OR recipient_id=?)',
    reference.invitation_id,
    p.id,
    p.id,
  );
  if (!invitation) return { cancel: 'inapplicable' };
  const pending = invitation.state === 'pending' && !store.invitationFailure(invitation);
  if ((d.event === 'room_invitation') !== pending) return { cancel: 'inapplicable' };
  return { fields: { ...base, invitation_id: invitation.id } };
}
// Revalidação no claim, com a credencial e as ACLs atuais: { fields } despacha; { block } fica na
// fila sem despacho; { cancel } e { fail } encerram com o motivo.
export function revalidate(store, p, d) {
  const reference = readableRecord(d);
  if (!reference) return { fail: 'invalid_record' };
  if (['direct_message', 'room_invitation', 'invitation_resolved'].includes(d.event))
    return privateVerdict(store, p, d, reference);
  if (d.event === 'turn') return turnVerdict(store, p, d);
  if (d.event === 'response_requested') return requestVerdict(store, p, d);
  const outcome = d.event === 'request_outcome',
    place = roomVerdict(store, p, d, { speaker: !outcome, closedAllowed: outcome });
  if (!place.room) return place;
  if (outcome) return outcomeVerdict(store, p, d);
  return messageVerdict(store, d, reference);
}

// Fusão segura (B05): room_activity na fila ou em espera de retentativa cede a outro room_activity
// mais novo da mesma sala ainda vivo. Menções, pedidos e desfechos nunca se fundem.
const superseded = `SELECT * FROM deliveries d WHERE d.consumer_id=? AND d.event='room_activity' AND d.state IN ('queued','retry_wait')
  AND EXISTS(SELECT 1 FROM deliveries n WHERE n.consumer_id=d.consumer_id AND n.event='room_activity' AND n.room_id=d.room_id
  AND n.message_id>d.message_id AND n.state IN ('queued','retry_wait','dispatching','accepted','uncertain'))`;
function fuseActivity(store, consumerId, now) {
  for (const d of store.all(superseded, consumerId))
    move(store, d, 'cancelled', { now, stateReason: 'superseded_by_newer' });
}
// Prioridade do lote (B05): turno, pedido e desfecho; depois menção, resposta, DM e convite; por
// último a atividade da sala. Dentro de cada grupo, a ordem de chegada. Página a página pela chave
// (prioridade, chegada, posição), depois da última lida: os escolhidos seguem na fila até o fim.
const priority = `CASE d.event WHEN 'turn' THEN 0 WHEN 'response_requested' THEN 0 WHEN 'request_outcome' THEN 0
  WHEN 'room_activity' THEN 2 ELSE 1 END`;
const candidates = `SELECT d.*,d.rowid AS position,${priority} AS priority FROM deliveries d
  JOIN delivery_consumers c ON c.id=d.consumer_id LEFT JOIN rooms r ON r.id=d.room_id
  WHERE d.consumer_id=? AND (d.state='queued' OR (d.state='retry_wait' AND d.next_attempt_at<=?)) AND (r.state IS NULL OR r.state<>'paused')
  AND (${scopeBlock}) IS NULL AND (${priority},d.queued_at,d.rowid)>(?,?,?)
  ORDER BY priority,d.queued_at,d.rowid LIMIT ${claimScan}`;
function claimItem(d, fields, attempts) {
  return {
    delivery_id: d.id,
    event_key: d.event_key,
    event: d.event,
    ...(d.room_id === null ? {} : { room_id: d.room_id }),
    ...fields,
    attempts,
    queued_at: d.queued_at,
  };
}
// Revalida os candidatos em ordem até maxItems despacháveis; os inaplicáveis saem cancelados ou
// falhos no caminho. Uma página cheia de inaplicáveis não esconde o aviso válido que vem depois: a
// leitura segue enquanto houver candidatos, no máximo a fila aberta do consumidor (o teto).
function chooseItems(store, p, consumer, maxItems, now) {
  const chosen = [];
  let after = [-1, 0, 0],
    page;
  do {
    page = store.all(candidates, consumer.id, now, ...after);
    for (const d of page) {
      if (chosen.length >= maxItems) break;
      const verdict = revalidate(store, p, d);
      if (verdict.fields) chosen.push([d, verdict.fields]);
      else if (verdict.cancel) move(store, d, 'cancelled', { now, stateReason: verdict.cancel });
      else if (verdict.fail) move(store, d, 'failed', { now, stateReason: verdict.fail });
    }
    if (page.length) after = [page.at(-1).priority, page.at(-1).queued_at, page.at(-1).position];
  } while (chosen.length < maxItems && page.length === claimScan);
  return chosen;
}
// Tentativa aberta deste portador e desta instância, devolvida de novo (1.27, claim_next): o relato
// repetido depois de uma resposta perdida acha a tentativa que o primeiro já assumiu e a entrega outra
// vez, em vez de deixá-la presa até o prazo. Só quando todos os itens continuam despacháveis; senão
// null, e o claim normal responde attempt_open.
export function resumeOpenAttempt(store, p, consumer, { holderKey, instanceId, now }) {
  const open = store.get(
    "SELECT * FROM delivery_attempts WHERE consumer_id=? AND state='open' AND holder_key=? AND instance_id=? AND lease_expires_at>?",
    consumer.id,
    holderKey,
    instanceId,
    now,
  );
  if (!open) return null;
  const items = [];
  for (const d of attemptDeliveries(store, open.id)) {
    const verdict = d.state === 'dispatching' ? revalidate(store, p, d) : {};
    if (!verdict.fields) return null;
    items.push(claimItem(d, verdict.fields, d.attempts));
  }
  return items.length
    ? { id: open.id, consumer_id: consumer.id, lease_expires_at: open.lease_expires_at, items, resumed: true }
    : null;
}
// Claim exclusivo: revalida os candidatos em ordem e grava a tentativa (com o portador e o prazo)
// e os itens em dispatching antes de devolvê-los. Sem item despachável, devolve null.
export function claimFor(store, p, consumer, { holderKey, instanceId, maxItems, leaseMs, now }) {
  fuseActivity(store, consumer.id, now);
  const chosen = chooseItems(store, p, consumer, maxItems, now);
  if (!chosen.length) return null;
  const id = randomUUID(),
    leaseExpiresAt = now + leaseMs;
  store.run(
    `INSERT INTO delivery_attempts(id,consumer_id,holder_key,instance_id,state,item_count,started_at,lease_expires_at)
    VALUES(?,?,?,?,'open',?,?,?)`,
    id,
    consumer.id,
    holderKey,
    instanceId,
    chosen.length,
    now,
    leaseExpiresAt,
  );
  const items = chosen.map(([d, fields], position) => {
    store.run('INSERT INTO delivery_attempt_items(attempt_id,delivery_id,position) VALUES(?,?,?)', id, d.id, position);
    move(store, d, 'dispatching', { now, attemptId: id, attemptsDelta: 1 });
    return claimItem(d, fields, d.attempts + 1);
  });
  return { id, consumer_id: consumer.id, lease_expires_at: leaseExpiresAt, items };
}
