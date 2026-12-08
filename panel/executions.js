// ── panel/executions.js
// Ciclo do pedido de resposta e da execução (1.13, B01/B05) no Status da sala: desfecho, motivo,
// prazo e despacho (dispatch_seq) de cada pedido, e as ações do Chefe (reassociar, reabrir, cancelar
// e histórico). Execução e entrega são eixos separados: o diário técnico fica na aba Entregas.
// Também fica aqui o prazo opcional do compositor ("responder em").
// Erros que o próprio servidor grava quando a execução cai (response_requests.error e turns.error).
// Desde a 1.24 eles vêm com um código estável em error_code, que o Chefe lê sem jargão;
// sem código, o texto é de um agente (fail_turn) e passa como veio. A subida para a 1.24 dá o código às
// linhas antigas.
const systemErrors = {
  license_expired: t('executions.systemError.expired'),
  credential_changed: t('executions.systemError.credential'),
  connection_closed: t('executions.systemError.connectionClosed'),
  request_expired: t('executions.systemError.requestExpired'),
};
const errorText = (text, code) =>
  (code && Object.hasOwn(systemErrors, code) ? systemErrors[code] : String(text)).slice(0, 300);
// Histórico gravado antes da 1.24: o erro anterior vinha colado ao motivo, "(erro anterior: ...)", e só a
// frase inteira do sistema era reconhecida. As chaves são as frases exatas que o servidor gravava, só
// comparadas, nunca mostradas.
const legacySystemReasons = {
  'Licença expirada.': 'license_expired',
  'Credencial alterada.': 'credential_changed',
  'Conexão encerrada.': 'connection_closed',
  'License expired.': 'license_expired',
  'Credential changed.': 'credential_changed',
  'Connection closed.': 'connection_closed',
};
const legacyErrorText = text =>
  errorText(text, Object.hasOwn(legacySystemReasons, String(text)) ? legacySystemReasons[String(text)] : null);
const priorErrorSuffix = /^(.*) \((?:erro anterior|previous error): (.*)\)$/s;
const historyReasonText = event => {
  const text = String(event.reason ?? '');
  if (event.prior_error)
    return t('executions.history.priorError', {
      reason: text,
      error: errorText(event.prior_error, event.prior_error_code),
    }).slice(0, 300);
  const match = priorErrorSuffix.exec(text);
  return (
    match ? t('executions.history.priorError', { reason: match[1], error: legacyErrorText(match[2]) }) : text
  ).slice(0, 300);
};
const requestLabels = {
  state: {
    pending: t('executions.state.pending'),
    resolved: t('executions.state.resolved'),
    dismissed: t('executions.state.dismissed'),
  },
  execution: {
    pending: t('executions.execution.pending'),
    running: t('executions.execution.running'),
    completed: t('executions.execution.completed'),
    failed: t('executions.execution.failed'),
    interrupted: t('executions.execution.interrupted'),
  },
  outcome: {
    dismissed: t('executions.outcome.dismissed'),
    cancelled: t('executions.outcome.cancelled'),
    expired: t('executions.outcome.expired'),
    room_closed: t('executions.outcome.roomClosed'),
  },
  action: {
    assigned: t('executions.action.assigned'),
    reassigned: t('executions.action.reassigned'),
    reopened: t('executions.action.reopened'),
    cancelled: t('executions.action.cancelled'),
    late_result_refused: t('executions.action.lateResultRefused'),
  },
};
const requestLabel = (group, code) => knownLabel(requestLabels[group], code);
const emptyHistoryText = t('executions.history.empty');
const reopenLimit = 3,
  requestListLimit = 50;
// Histórico aberto por trabalho ('response_request:<id>' ou 'turn:<id>'), relido a cada abertura.
const executionHistory = new Map();
let requestDetailsText = null;
const jobKey = (type, id) => type + ':' + id;
const connectionShort = id => t('executions.connectionShort', { id: String(id).slice(0, 8) });
// Trabalhos da sala aberta: pedidos de resposta (chat livre) e o turno legado em curso.
function roomJobs(room = state.selected) {
  const requests = (room?.response_requests ?? []).slice(0, requestListLimit).map(request => ({
    type: 'response_request',
    id: request.id,
    personId: request.recipient_id,
    execution: request.execution_state,
    item: request,
  }));
  const turn = room?.current_turn;
  return turn
    ? [...requests, { type: 'turn', id: turn.id, personId: turn.agent_id, execution: turn.state, item: turn }]
    : requests;
}
function jobOf(type, id) {
  const job = roomJobs().find(item => item.type === type && item.id === id);
  if (!job) throw new Error(t('executions.jobGone'));
  return job;
}
const personName = id => state.selected?.participants.find(p => p.id === id)?.name ?? participantName(id);
// Despacho e reaberturas só quando dizem algo: pedido aberto, mais de um despacho ou alguma reabertura.
function requestMeta(job) {
  const item = job.item,
    open = job.type === 'turn' || item.state === 'pending',
    deadline = validDate(item.respond_by),
    late = deadline && item.state === 'pending' && deadline.getTime() <= Date.now(),
    seq = Number.isSafeInteger(item.dispatch_seq) ? item.dispatch_seq : null,
    used = Number.isSafeInteger(item.execution_attempts) ? item.execution_attempts : null;
  return [
    seq !== null && (open || seq > 1) ? t('executions.meta.dispatch', { seq }) : '',
    used !== null && (open || used > 0)
      ? used >= reopenLimit
        ? t('executions.meta.reopensLimit', { used, limit: reopenLimit })
        : t('executions.meta.reopens', { used, limit: reopenLimit })
      : '',
    deadline
      ? late
        ? t('executions.meta.deadlineLate', { date: dateText(item.respond_by) })
        : t('executions.meta.deadline', { date: dateText(item.respond_by) })
      : '',
    item.target_connection_id
      ? t('executions.meta.executor', { connection: connectionShort(item.target_connection_id) })
      : t('executions.meta.noExecutor'),
    item.reply_message_id ? t('executions.meta.reply', { id: item.reply_message_id }) : '',
  ].filter(Boolean);
}
function jobActions(job) {
  const item = job.item,
    pending = job.type === 'turn' || item.state === 'pending',
    actions = element('div', 'request-actions'),
    button = (text, action, extra = {}) => {
      const node = actionButton(text, { jobAction: action, jobType: job.type, jobId: job.id });
      Object.assign(node, extra);
      return node;
    };
  if (pending && item.target_connection_id && ['pending', 'running', 'failed', 'interrupted'].includes(job.execution))
    actions.append(button(t('executions.button.reassign'), 'reassign'));
  if (job.type === 'response_request' && pending && ['failed', 'interrupted'].includes(job.execution)) {
    const used = Number.isSafeInteger(item.execution_attempts) ? item.execution_attempts : 0;
    actions.append(
      button(t('executions.button.reopen'), 'reopen', {
        disabled: used >= reopenLimit,
        title: used >= reopenLimit ? t('executions.button.reopenLimit') : '',
      }),
    );
  }
  if (job.type === 'response_request' && pending) actions.append(button(t('executions.button.cancel'), 'cancel'));
  const history = button(
    executionHistory.has(jobKey(job.type, job.id))
      ? t('executions.button.hideHistory')
      : t('executions.button.history'),
    'history',
  );
  history.setAttribute('aria-expanded', String(executionHistory.has(jobKey(job.type, job.id))));
  actions.append(history);
  return actions;
}
function historyNode(job) {
  const entry = executionHistory.get(jobKey(job.type, job.id));
  if (!entry) return null;
  const box = element('div', 'execution-history');
  box.setAttribute('role', 'region');
  box.setAttribute('aria-label', t('executions.history.label'));
  if (entry.loading) box.append(element('p', 'muted small', t('executions.history.loading')));
  else if (entry.error) box.append(element('p', 'error', entry.error));
  // O histórico guarda só as ações sobre a execução; a falha gravada pelo sistema ou pelo agente (prazo,
  // conexão encerrada, credencial trocada, fail_turn) fica no próprio cartão, como "Erro da execução".
  else if (!entry.events.length) box.append(element('p', 'muted small', emptyHistoryText));
  for (const event of entry.events ?? [])
    box.append(
      element(
        'p',
        'status-row',
        [
          requestLabel('action', event.action) || t('executions.history.event'),
          dateText(event.created_at),
          Number.isSafeInteger(event.dispatch_seq) ? t('executions.history.dispatch', { seq: event.dispatch_seq }) : '',
          event.from_connection_id || event.to_connection_id
            ? [event.from_connection_id, event.to_connection_id]
                .map(id => (id ? connectionShort(id) : t('executions.history.noConnection')))
                .join(' → ')
            : '',
          event.actor_id
            ? t('executions.history.by', { name: event.actor_name || participantName(event.actor_id) })
            : '',
          event.reason || event.prior_error ? t('executions.history.reason', { reason: historyReasonText(event) }) : '',
        ]
          .filter(Boolean)
          .join(' · '),
      ),
    );
  return box;
}
function jobNode(job, admin) {
  const item = job.item,
    card = element('article', 'request-item'),
    head = element('div', 'delivery-head');
  card.dataset.jobId = job.id;
  head.append(
    element(
      'strong',
      '',
      job.type === 'turn'
        ? t('executions.job.turn', { name: personName(job.personId) })
        : item.message_id
          ? t('executions.job.requestMessage', { name: personName(job.personId), id: item.message_id })
          : t('executions.job.request', { name: personName(job.personId) }),
    ),
  );
  if (job.type === 'response_request') head.append(statusChip(requestLabel('state', item.state), item.state));
  head.append(statusChip(requestLabel('execution', job.execution), job.execution));
  card.append(head, element('small', '', requestMeta(job).join(' · ')));
  if (item.outcome_code)
    card.append(
      element(
        'p',
        'request-outcome',
        item.outcome_reason
          ? t('executions.job.outcomeReason', {
              outcome: requestLabel('outcome', item.outcome_code),
              reason: String(item.outcome_reason).slice(0, 300),
            })
          : t('executions.job.outcome', { outcome: requestLabel('outcome', item.outcome_code) }),
      ),
    );
  if (item.error)
    card.append(
      element('p', 'request-error', t('executions.job.error', { error: errorText(item.error, item.error_code) })),
    );
  if (admin) card.append(jobActions(job));
  const history = admin && historyNode(job);
  if (history) card.append(history);
  return card;
}
// Botão de um trabalho no Status; sem ele, o Histórico do mesmo trabalho e, por fim, o título da lista
// (tabindex=-1): o foco nunca cai no body depois de uma ação.
function jobFocus(type, id, action) {
  const box = $('request-details');
  return (
    findByData(box, { jobAction: action, jobType: type, jobId: id }) ??
    findByData(box, { jobAction: 'history', jobType: type, jobId: id }) ??
    box.querySelector('h3')
  );
}
// O Status relê a sala a cada evento: só redesenha quando algo visível mudou. O redesenho troca os
// botões; o foco volta ao equivalente (mesmo trabalho e mesma ação).
function renderRequestDetails({ force = false } = {}) {
  const box = $('request-details'),
    room = state.selected,
    admin = state.me?.role === 'admin',
    jobs = roomJobs(room);
  const text = JSON.stringify([
    room?.id,
    admin,
    jobs.map(job => [job.item, requestMeta(job)]),
    [...executionHistory.entries()],
  ]);
  if (!force && text === requestDetailsText) return;
  requestDetailsText = text;
  if (!room) return box.replaceChildren();
  const more = (room.response_requests?.length ?? 0) > requestListLimit,
    focused = focusData(box),
    title = element('h3', '', t('executions.title'));
  title.setAttribute('tabindex', '-1');
  box.replaceChildren(
    title,
    ...(jobs.length ? jobs.map(job => jobNode(job, admin)) : [element('p', 'muted small', t('executions.empty'))]),
    ...(more ? [element('p', 'muted small', t('executions.more', { limit: requestListLimit }))] : []),
  );
  if (focused) (findByData(box, focused) ?? title).focus();
}
// Depois de uma ação, o histórico aberto de cada trabalho que continua na sala é relido (a ação acabou
// de gravar um evento); o de um trabalho que saiu da lista é descartado.
async function reloadRoomStatus(roomId) {
  if (state.selected?.id !== roomId) return;
  await loadRoom(roomId);
  const jobs = roomJobs(),
    reloads = [];
  for (const key of [...executionHistory.keys()]) {
    const job = jobs.find(item => jobKey(item.type, item.id) === key);
    if (job) reloads.push(loadExecutionHistory(job.type, job.id));
    else executionHistory.delete(key);
  }
  renderRequestDetails({ force: true });
  await Promise.all([renderStatusActions(), ...reloads]);
}
async function toggleExecutionHistory(type, id) {
  if (!executionHistory.has(jobKey(type, id))) return loadExecutionHistory(type, id);
  executionHistory.delete(jobKey(type, id));
  renderRequestDetails();
}
async function loadExecutionHistory(type, id) {
  const key = jobKey(type, id),
    entry = { loading: true, error: null, events: [] },
    userId = state.me?.id;
  executionHistory.set(key, entry);
  renderRequestDetails();
  try {
    const out = await api('/executions/events?' + new URLSearchParams({ job_type: type, job_id: id }));
    if (!Array.isArray(out?.events)) throw new Error(t('executions.history.noEvents'));
    entry.events = out.events;
  } catch (error) {
    entry.error =
      error.status === 403
        ? t('executions.history.forbidden')
        : [404, 501].includes(error.status)
          ? t('executions.history.unsupported')
          : t('executions.history.failed', { error: error.message });
  } finally {
    entry.loading = false;
    if (state.me?.id === userId && executionHistory.get(key) === entry) renderRequestDetails();
  }
}
const reasonField = hint => ({
  name: 'reason',
  label: t('executions.field.reason'),
  type: 'textarea',
  required: true,
  maxLength: 300,
  hint,
});
// 1.23: o motivo de reassociar, reabrir e cancelar fica num histórico que só
// aceita inclusão e não passa pela remoção de trecho; a dica avisa para não colar credenciais.
const executionReasonField = hint =>
  reasonField([hint, t('executions.field.reasonPermanent')].filter(Boolean).join(' '));
const jobField = type => (type === 'turn' ? 'turn_id' : 'response_request_id');
// Opção curta (o select nativo corta texto longo no celular): conexão e cliente. O que é declarado
// (cliente e estado) fica por extenso na dica do campo.
const connectionOptionLabel = connection =>
  String(connection.id).slice(0, 8) + ' · ' + (connection.client_kind || t('executions.client.undeclared'));
const connectionOptionsHint = connections =>
  connections
    .map(
      connection =>
        `${String(connection.id).slice(0, 8)}: ${connection.client_kind ? t('executions.client.declared', { client: declaredValue(connection.client_kind) }) : t('executions.client.undeclared')}, ` +
        (presenceText(connection.presence?.runtime, { short: true }) || t('executions.client.stateUndeclared')) +
        '.',
    )
    .join(' ');
const interruptField = {
  name: 'interrupt',
  label: t('executions.field.interrupt'),
  type: 'checkbox',
  required: true,
};
// Recusas com code do catálogo (409/403): orientação própria, completa (substitui o texto do servidor,
// escrito para agentes) e, quando a vista ficou velha, o Status é relido por trás do diálogo. O code vem
// de api(), que o expõe em error.code (ui.js, responseError).
const executionRefusals = {
  execution_running: { hint: t('executions.refusal.running') },
  uncertain_decision_required: { hint: t('executions.refusal.uncertain') },
  reopen_limit_reached: { hint: t('executions.refusal.reopenLimit'), stale: true },
  execution_not_reopenable: { hint: t('executions.refusal.notReopenable'), stale: true },
  request_not_pending: { hint: t('executions.refusal.notPending'), stale: true },
  not_request_author: { hint: t('executions.refusal.notAuthor') },
};
function requireActionControl(name) {
  const entry = actionDialog.controls.get(name);
  if (!entry) return null;
  entry.spec.required = true;
  entry.control.required = true;
  entry.control.setAttribute('aria-required', 'true');
  entry.control.focus();
  return entry.control;
}
function executionRefused(error, roomId) {
  const refusal = Object.hasOwn(executionRefusals, error.code ?? '') ? executionRefusals[error.code] : null;
  if (!refusal) return '';
  if (error.code === 'execution_running') {
    // Interromper anula a execução em curso: o envio passa a ter a cor de perigo.
    $('action-submit').classList.add('danger');
    if (!requireActionControl('interrupt')) addActionField(interruptField, { before: 'uncertain_decision' }).focus();
  }
  if (error.code === 'uncertain_decision_required') requireActionControl('uncertain_decision');
  if (refusal.stale) reloadRoomStatus(roomId).catch(reload => toastError(reload.message));
  return refusal.hint + (refusal.stale ? ' ' + t('executions.refusal.reloaded') : '');
}
async function reassignAction(type, id) {
  const job = jobOf(type, id),
    roomId = state.selected.id,
    out = await api(`/connections?principal_id=${encodeURIComponent(job.personId)}`),
    options = speakerConnections(out.connections || [], roomId).filter(c => c.id !== job.item.target_connection_id);
  if (!options.length) throw new Error(t('executions.reassign.noOptions'));
  const seq = job.item.dispatch_seq,
    name = personName(job.personId),
    next = Number.isSafeInteger(seq) ? seq + 1 : null,
    turn = job.type === 'turn';
  openActionDialog({
    eyebrow: t('executions.eyebrow'),
    title: turn ? t('executions.reassign.titleTurn', { name }) : t('executions.reassign.titleRequest', { name }),
    summary:
      (turn
        ? next === null
          ? t('executions.reassign.summaryTurn')
          : t('executions.reassign.summaryTurnSeq', { seq: next })
        : next === null
          ? t('executions.reassign.summaryRequest')
          : t('executions.reassign.summaryRequestSeq', { seq: next })) +
      ' ' +
      t('executions.reassign.summaryTail'),
    fields: [
      {
        name: 'connection_id',
        label: t('executions.reassign.connection'),
        type: 'select',
        required: true,
        options: [
          ['', t('executions.reassign.chooseConnection')],
          ...options.map(c => [c.id, connectionOptionLabel(c)]),
        ],
        hint: connectionOptionsHint(options),
      },
      ...(job.execution === 'running' ? [interruptField] : []),
      {
        name: 'uncertain_decision',
        label: t('executions.reassign.uncertain'),
        type: 'select',
        options: [
          ['', t('executions.reassign.noDecision')],
          ['abandon', t('executions.reassign.abandon')],
          ['keep', t('executions.reassign.keep')],
        ],
        hint: t('executions.reassign.uncertainHint'),
      },
      executionReasonField(),
    ],
    submitLabel: t('executions.button.reassign'),
    danger: job.execution === 'running',
    fallbackFocus: () => jobFocus(type, id, 'reassign'),
    submit: async values => {
      const result = await api('/executions/reassign', {
        method: 'POST',
        data: {
          [jobField(type)]: id,
          connection_id: values.connection_id,
          ...(values.interrupt === true ? { interrupt: true } : {}),
          ...(values.uncertain_decision ? { uncertain_decision: values.uncertain_decision } : {}),
          reason: values.reason,
        },
      });
      const resultSeq = Number.isSafeInteger(result?.dispatch_seq) ? result.dispatch_seq : null,
        abandoned = Array.isArray(result?.deliveries?.changed) ? result.deliveries.changed.length : 0;
      if (result?.duplicate === true)
        return resultSeq === null
          ? t('executions.reassign.duplicate')
          : t('executions.reassign.duplicateSeq', { seq: resultSeq });
      return (
        (resultSeq === null ? t('executions.reassign.done') : t('executions.reassign.doneSeq', { seq: resultSeq })) +
        (abandoned ? ' ' + t('executions.reassign.abandoned', { count: abandoned }) : '')
      );
    },
    after: () => reloadRoomStatus(roomId),
    onError: error => executionRefused(error, roomId),
  });
}
function reopenAction(type, id) {
  const job = jobOf(type, id),
    roomId = state.selected.id,
    used = Number.isSafeInteger(job.item.execution_attempts) ? job.item.execution_attempts : 0,
    seq = job.item.dispatch_seq;
  if (used >= reopenLimit) throw new Error(t('executions.reopen.limit', { limit: reopenLimit }));
  const next = Number.isSafeInteger(seq) ? seq + 1 : null;
  openActionDialog({
    eyebrow: t('executions.eyebrow'),
    title: t('executions.reopen.title'),
    summary:
      (job.execution === 'interrupted'
        ? next === null
          ? t('executions.reopen.summaryInterrupted')
          : t('executions.reopen.summaryInterruptedSeq', { seq: next })
        : next === null
          ? t('executions.reopen.summaryFailed')
          : t('executions.reopen.summaryFailedSeq', { seq: next })) +
      ' ' +
      t('executions.reopen.summaryTail', { used, limit: reopenLimit }),
    fields: [executionReasonField()],
    submitLabel: t('executions.button.reopen'),
    fallbackFocus: () => jobFocus(type, id, 'reopen'),
    submit: async ({ reason }) => {
      const result = await api('/executions/reopen', { method: 'POST', data: { [jobField(type)]: id, reason } });
      return Number.isSafeInteger(result?.dispatch_seq)
        ? t('executions.reopen.doneSeq', { seq: result.dispatch_seq })
        : t('executions.reopen.done');
    },
    after: () => reloadRoomStatus(roomId),
    onError: error => executionRefused(error, roomId),
  });
}
function cancelRequestAction(id) {
  const job = jobOf('response_request', id),
    roomId = state.selected.id;
  openActionDialog({
    eyebrow: t('executions.cancel.eyebrow'),
    title: t('executions.cancel.title', { name: personName(job.personId) }),
    summary:
      (job.execution === 'running' ? t('executions.cancel.summaryRunning') : t('executions.cancel.summaryPending')) +
      ' ' +
      t('executions.cancel.summaryTail'),
    fields: [
      executionReasonField(t('executions.cancel.reasonHint')),
      { name: 'confirmed', label: t('executions.cancel.confirm'), type: 'checkbox', required: true },
    ],
    submitLabel: t('executions.button.cancel'),
    danger: true,
    fallbackFocus: () => jobFocus('response_request', id, 'cancel'),
    submit: async ({ reason }) => {
      const result = await api('/response-requests/' + encodeURIComponent(id) + '/cancel', {
        method: 'POST',
        data: { reason },
      });
      if (result?.cancelled === false)
        return t('executions.cancel.alreadyClosed', {
          state: requestLabel('state', result.state) || t('executions.cancel.stateUnknown'),
        });
      return result?.duplicate === true ? t('executions.cancel.duplicate') : t('executions.cancel.done');
    },
    after: () => reloadRoomStatus(roomId),
    onError: error => executionRefused(error, roomId),
  });
}
// Prazo opcional do compositor: só existe com "Pedir resposta" (chat livre), que abre os pedidos.
function respondWithinField(requiresResponse) {
  const seconds = Number($('message-respond-within').value);
  return requiresResponse && Number.isSafeInteger(seconds) && seconds >= 60 ? { respond_within_seconds: seconds } : {};
}
function syncRespondWithin() {
  const asking = $('message-ask-response').checked && !$('message-ask-response').disabled;
  $('message-respond-within').disabled = !asking;
  if (!asking) $('message-respond-within').value = '';
}
$('request-details').addEventListener(
  'click',
  guard(async event => {
    const button = event.target.closest('[data-job-action]');
    if (!button || button.disabled) return;
    const { jobAction: action, jobType: type, jobId: id } = button.dataset;
    if (action === 'history') await toggleExecutionHistory(type, id);
    if (action === 'reassign') await reassignAction(type, id);
    if (action === 'reopen') reopenAction(type, id);
    if (action === 'cancel') cancelRequestAction(id);
  }),
);
$('status-dialog').addEventListener('close', () => {
  executionHistory.clear();
  requestDetailsText = null;
  $('request-details').replaceChildren();
});
$('message-ask-response').addEventListener('change', syncRespondWithin);
$('message-notify').addEventListener('change', syncRespondWithin);
