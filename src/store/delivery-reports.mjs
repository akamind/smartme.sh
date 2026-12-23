import { ensure } from '../errors.mjs';
import { codedError, deliveryContract as contract } from '../contracts.mjs';
import { msg } from '../i18n.mjs';
import { attemptDeliveries, move } from './delivery-claims.mjs';
import { deliveryById, requeueCount } from './delivery-views.mjs';

// Diário de entregas (1.13, B03/B05; dona: F1): relato da tentativa e reconciliação de incerteza.
// Funções sobre o Store (sem this), na transação de quem chama (src/store/deliveries.mjs), depois
// da posse (404) e do portador (403) conferidos e das tentativas vencidas expiradas.

const limits = contract.limits;

// Relato normalizado: accepted (ids aceitos), notSent (num envio incerto, os que não saíram), rest (o
// que vale para os demais itens) e o resultado da tentativa (accepted, partial, not_sent ou uncertain).
function normalizeReport(items, input) {
  const ids = new Set(items.map(d => d.id));
  for (const id of input.accepted_ids ?? []) ensure(ids.has(id), 400, msg('store.deliveryReports.acceptedOutside'));
  const accepted = new Set(input.outcome === 'accepted' ? ids : (input.accepted_ids ?? [])),
    notSent = new Set(input.not_sent_ids ?? []);
  for (const id of notSent) ensure(ids.has(id) && !accepted.has(id), 400, msg('store.deliveryReports.notSentOutside'));
  return {
    accepted,
    notSent,
    rest: input.outcome,
    outcome: accepted.size === ids.size ? 'accepted' : accepted.size ? 'partial' : input.outcome,
    evidence: input.evidence ?? null,
    receipt: input.receipt || null,
    errorCode: input.error_code ?? null,
  };
}

// Nada saiu (1.13.1): inapplicable cancela; os demais, inclusive o adiamento antes de chamar o runtime
// (delivery_deferred, ex.: pausa observada), contam como tentativa (d.attempts já inclui esta) e vão a
// retry_wait com a espera do contrato: 5 s, 10 s, 20 s, 40 s, 80 s, 160 s e 320 s, e daí 10 min. Na
// tentativa maxAttempts (151: as esperas programadas já somam as 24 h do orçamento), failed.
function notSent(store, consumer, d, errorCode, base) {
  if (errorCode === 'inapplicable') return move(store, d, 'cancelled', { ...base, stateReason: 'inapplicable' });
  if (consumer.state !== 'active')
    return move(store, d, 'cancelled', {
      ...base,
      stateReason: 'consumer_stopped',
      reason: errorCode ?? 'consumer_stopped',
    });
  if (d.attempts >= limits.maxAttempts)
    return move(store, d, 'failed', { ...base, stateReason: 'retry_budget_exhausted' });
  return move(store, d, 'retry_wait', {
    ...base,
    reason: errorCode,
    nextAttemptAt: base.now + contract.retryWaitMs(d.attempts),
  });
}
// Trabalho que o administrador reassociou para longe da conexão do consumidor (F2: reassigned a
// partir desta conexão e o destino atual é outro). O aceite da conexão antiga é recusado: a entrega
// não vira accepted, e quem chama grava late_result_refused numa transação própria.
const executionJobs = {
  turn: { table: 'turns', jobType: 'turn', column: 'turn_id' },
  response_requested: { table: 'response_requests', jobType: 'response_request', column: 'response_request_id' },
};
function movedAway(store, p, d) {
  const kind = executionJobs[d.event];
  if (!p.connection_id || !kind) return null;
  const job = store.get(`SELECT * FROM ${kind.table} WHERE id=?`, d[kind.column]);
  if (!job || (job.target_connection_id === p.connection_id && job.target_generation === p.connection_generation))
    return null;
  const moved = store.get(
    "SELECT 1 FROM execution_events WHERE job_type=? AND job_id=? AND action='reassigned' AND from_connection_id=? AND from_generation=? LIMIT 1",
    kind.jobType,
    job.id,
    p.connection_id,
    p.connection_generation,
  );
  return moved ? { jobType: kind.jobType, job } : null;
}

// Relato dentro do prazo: só os itens ainda em voo mudam; os cancelados enquanto isso (reassociação
// com abandon, settleJobDeliveries) ficam como estão. O aceite recusado (trabalho reassociado) deixa
// o item incerto, para a reconciliação.
function applyInTime(store, consumer, attempt, items, report, now, refused) {
  for (const d of items) {
    if (d.state !== 'dispatching') continue;
    const base = { now, attemptId: attempt.id };
    if (refused.has(d.id)) move(store, d, 'uncertain', { ...base, reason: 'job_superseded' });
    else if (report.accepted.has(d.id) || report.rest === 'accepted')
      move(store, d, 'accepted', { ...base, evidence: report.evidence, receipt: report.receipt });
    else if (report.notSent.has(d.id)) notSent(store, consumer, d, 'delivery_deferred', base);
    else if (report.rest === 'uncertain') move(store, d, 'uncertain', { ...base, reason: report.errorCode });
    else notSent(store, consumer, d, report.errorCode, base);
  }
}
function recordReport(store, attempt, report, now, late) {
  store.run(
    `UPDATE delivery_attempts SET state='reported',outcome=?,evidence=?,receipt=?,error_code=?,reported_at=?,
    late_report_at=? WHERE id=?`,
    report.outcome,
    report.evidence,
    report.receipt,
    report.errorCode,
    now,
    late ? now : null,
    attempt.id,
  );
}
// O mesmo relato de novo: campos gravados iguais e, no relato dentro do prazo, a mesma divisão.
function sameReport(store, attempt, report) {
  if (attempt.state !== 'reported') return false;
  if (
    attempt.outcome !== report.outcome ||
    attempt.evidence !== report.evidence ||
    attempt.receipt !== report.receipt ||
    attempt.error_code !== report.errorCode
  )
    return false;
  return attempt.late_report_at !== null || sameDivision(store, attempt, report);
}
// Cada item movido pelo relato dentro do prazo tem o mesmo destino neste (aceito ou não; incerto ou não).
function sameDivision(store, attempt, report) {
  return store
    .all(
      "SELECT delivery_id,to_state FROM delivery_transitions WHERE attempt_id=? AND from_state='dispatching'",
      attempt.id,
    )
    .every(
      ({ delivery_id: id, to_state: to }) =>
        (to === 'accepted') === report.accepted.has(id) &&
        (to === 'accepted' || (to === 'uncertain') === (report.rest === 'uncertain' && !report.notSent.has(id))),
    );
}

// Relato de uma tentativa. Dentro do prazo: aplica e fecha. Fora dele (tentativa vencida) ou depois
// de outro relato: o aceite com evidência leva os itens incertos desta tentativa a accepted
// (late_ack), e nada rebaixa um aceite nem ressuscita item cancelado; o relato tardio sem aceite só
// fica registrado na tentativa. Repetir o mesmo relato é duplicate; outro relato diferente, 409.
// O aceite de trabalho reassociado para longe desta conexão é recusado: fica late_report_at na
// tentativa, e refused lista os trabalhos para late_result_refused (gravado por quem chama, depois).
export function reportAttempt(store, p, consumer, attempt, input, now) {
  const items = attemptDeliveries(store, attempt.id),
    report = normalizeReport(items, input),
    refusals = items
      .filter(d => report.accepted.has(d.id) || report.rest === 'accepted')
      .flatMap(d => {
        const away = movedAway(store, p, d);
        return away ? [{ delivery: d, ...away }] : [];
      }),
    refused = new Set(refusals.map(r => r.delivery.id));
  let duplicate = false;
  if (attempt.state === 'open') {
    applyInTime(store, consumer, attempt, items, report, now, refused);
    recordReport(store, attempt, report, now, false);
    if (refused.size) store.run('UPDATE delivery_attempts SET late_report_at=? WHERE id=?', now, attempt.id);
  } else {
    const upgradable = items.filter(d => report.accepted.has(d.id) && d.state === 'uncertain' && !refused.has(d.id));
    for (const d of upgradable)
      move(store, d, 'accepted', {
        now,
        attemptId: attempt.id,
        stateReason: 'late_ack',
        evidence: report.evidence,
        receipt: report.receipt,
      });
    if (attempt.state === 'expired') recordReport(store, attempt, report, now, true);
    else if (upgradable.length || (refused.size && attempt.late_report_at === null))
      store.run('UPDATE delivery_attempts SET late_report_at=? WHERE id=?', now, attempt.id);
    else if (sameReport(store, attempt, report)) duplicate = true;
    else {
      // Os mesmos aceites, com outro código de erro ou recibo. Só depois de um relato tardio, que não guarda a
      // divisão dos demais itens, ela deixa de ser conferida.
      const repeated =
        report.accepted.size > 0 &&
        (attempt.late_report_at !== null || sameDivision(store, attempt, report)) &&
        items.every(d => !report.accepted.has(d.id) || (d.state === 'accepted' && d.evidence === report.evidence));
      ensure(repeated, 409, msg('store.deliveryReports.alreadyReported'), 'attempt_already_reported');
      duplicate = true;
    }
  }
  const current = store.get('SELECT * FROM delivery_attempts WHERE id=?', attempt.id),
    jobs = new Map(duplicate ? [] : refusals.map(r => [r.job.id, r]));
  return {
    refused: [...jobs.values()],
    out: reportView(store, current, duplicate),
  };
}
function reportView(store, current, duplicate) {
  return {
    attempt: { id: current.id, state: current.state, outcome: current.outcome, late: current.late_report_at !== null },
    deliveries: attemptDeliveries(store, current.id).map(d => ({
      id: d.id,
      state: d.state,
      ...(d.evidence ? { evidence: d.evidence } : {}),
      ...(d.next_attempt_at === null ? {} : { next_attempt_at: d.next_attempt_at }),
    })),
    ...(duplicate ? { duplicate: true } : {}),
  };
}

const decisionTargets = { mark_accepted: 'accepted', requeue: 'queued', abandon: 'cancelled' };
// Reconciliação de uma entrega uncertain, com motivo e ator na transição. mark_accepted: evidência
// reconciled (o agente dono) ou admin_decision (o administrador humano). requeue exige consumidor
// ativo e vale até requeueLimit (3) vezes por entrega; a quarta recusa com requeue_limit_reached, e a
// entrega fica uncertain para mark_accepted ou abandon. A mesma decisão repetida pelo mesmo ator, com
// o mesmo motivo, é duplicate.
export function resolveUncertain(store, actor, consumer, d, { decision, reason, receipt }, now) {
  const to = decisionTargets[decision],
    admin = actor.kind === 'human';
  if (d.state !== 'uncertain') {
    const last = store.get(
      "SELECT to_state,reason FROM delivery_transitions WHERE delivery_id=? AND from_state='uncertain' AND actor_id=? ORDER BY id DESC LIMIT 1",
      d.id,
      actor.id,
    );
    ensure(
      last?.to_state === to && last.reason === reason,
      409,
      msg('store.deliveryReports.notResolvable'),
      'delivery_not_resolvable',
    );
    return { delivery: deliveryById(store, consumer, d.id, { admin }), duplicate: true };
  }
  const base = { now, actorId: actor.id, reason };
  if (decision === 'mark_accepted')
    move(store, d, 'accepted', {
      ...base,
      evidence: admin ? 'admin_decision' : 'reconciled',
      receipt: receipt || null,
    });
  else if (decision === 'requeue') {
    ensure(consumer.state === 'active', 409, msg('store.deliveryReports.consumerStopped'), 'consumer_stopped');
    const { n } = store.get(`SELECT ${requeueCount} AS n FROM deliveries d WHERE d.id=?`, d.id);
    if (n >= limits.requeueLimit)
      throw codedError(
        'requeue_limit_reached',
        msg('store.deliveryReports.requeueLimit', { limit: limits.requeueLimit }),
      );
    move(store, d, 'queued', { ...base, stateReason: 'requeued_by_decision' });
  } else move(store, d, 'cancelled', { ...base, stateReason: 'abandoned_by_decision' });
  return { delivery: deliveryById(store, consumer, d.id, { admin }) };
}
