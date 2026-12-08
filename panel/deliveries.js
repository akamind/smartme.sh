// ── panel/deliveries.js
// Aba "Entregas" (1.13, B03/B05/B08/B09), só para o administrador humano: o diário técnico dos avisos
// por consumidor, separado em fila, espera, tentativa, resultado técnico e resposta. Nenhum estado se
// chama "lido"; "aceita" mostra a evidência e não indica leitura. Códigos do servidor aparecem só
// pelos rótulos de lista fechada (motivo seguro): o que não estiver na lista vira "não reconhecido".
// Os rótulos saem do catálogo (panel/messages/deliveries.js), que carrega antes deste fragmento.
const deliveryLabels = {
  state: {
    queued: t('deliveries.state.queued'),
    waiting_runtime: t('deliveries.state.waitingRuntime'),
    retry_wait: t('deliveries.state.retryWait'),
    dispatching: t('deliveries.state.dispatching'),
    uncertain: t('deliveries.state.uncertain'),
    accepted: t('deliveries.state.accepted'),
    failed: t('deliveries.state.failed'),
    cancelled: t('deliveries.state.cancelled'),
  },
  event: {
    turn: t('deliveries.event.turn'),
    response_requested: t('deliveries.event.responseRequested'),
    consultation_result: t('deliveries.event.consultationResult'),
    mention: t('deliveries.event.mention'),
    room_activity: t('deliveries.event.roomActivity'),
    direct_message: t('deliveries.event.directMessage'),
    room_invitation: t('deliveries.event.roomInvitation'),
    invitation_resolved: t('deliveries.event.invitationResolved'),
    request_outcome: t('deliveries.event.requestOutcome'),
  },
  kind: {
    codex: 'Codex',
    claude_channel: t('deliveries.kind.claudeChannel'),
    inbox: t('deliveries.kind.inbox'),
    export: t('deliveries.kind.export'),
    conformance: t('deliveries.kind.conformance'),
    other: t('deliveries.kind.other'),
  },
  evidence: {
    runtime_ack: t('deliveries.evidence.runtimeAck'),
    local_write: t('deliveries.evidence.localWrite'),
    channel_write: t('deliveries.evidence.channelWrite'),
    reconciled: t('deliveries.evidence.reconciled'),
    admin_decision: t('deliveries.evidence.adminDecision'),
  },
  reason: {
    request_resolved: t('deliveries.reason.requestResolved'),
    request_dismissed: t('deliveries.reason.requestDismissed'),
    request_cancelled: t('deliveries.reason.requestCancelled'),
    request_expired: t('deliveries.reason.requestExpired'),
    job_superseded: t('deliveries.reason.jobSuperseded'),
    room_closed: t('deliveries.reason.roomClosed'),
    access_lost: t('deliveries.reason.accessLost'),
    connection_ended: t('deliveries.reason.connectionEnded'),
    consumer_stopped: t('deliveries.reason.consumerStopped'),
    superseded_by_newer: t('deliveries.reason.supersededByNewer'),
    retry_budget_exhausted: t('deliveries.reason.retryBudgetExhausted'),
    legacy_seen_unverified: t('deliveries.reason.legacySeenUnverified'),
    lease_expired: t('deliveries.reason.leaseExpired'),
    late_ack: t('deliveries.reason.lateAck'),
    invalid_record: t('deliveries.reason.invalidRecord'),
    abandoned_by_decision: t('deliveries.reason.abandonedByDecision'),
    requeued_by_decision: t('deliveries.reason.requeuedByDecision'),
    inapplicable: t('deliveries.reason.inapplicable'),
    room_paused: t('deliveries.reason.roomPaused'),
  },
  stop: {
    destination_closed: t('deliveries.stop.destinationClosed'),
    replaced: t('deliveries.stop.replaced'),
    user: t('deliveries.stop.user'),
    connection_closed: t('deliveries.stop.connectionClosed'),
    connection_revoked: t('deliveries.stop.connectionRevoked'),
    credential_replaced: t('deliveries.stop.credentialReplaced'),
  },
  // Bloqueio reversível de uma entrega na fila (blocked): ela espera, sem gastar tentativa.
  blocked: {
    room_paused: t('deliveries.blocked.roomPaused'),
    scope_removed: t('deliveries.blocked.scopeRemoved'),
    scope_observer: t('deliveries.blocked.scopeObserver'),
  },
  // Estágio no caminho até a resposta, códigos do servidor (delivery-views.mjs, stages): na entrega,
  // do mais avançado ao primeiro; no consumidor, só acesso e fluxo.
  stage: {
    access_revoked: t('deliveries.stage.accessRevoked'),
    access_approved: t('deliveries.stage.accessApproved'),
    stream_open: t('deliveries.stage.streamOpen'),
    written: t('deliveries.stage.written'),
    runtime_ack: t('deliveries.stage.runtimeAck'),
    reconciled: t('deliveries.stage.reconciled'),
    responded: t('deliveries.stage.responded'),
  },
};
const deliveryLabel = (group, code) => knownLabel(deliveryLabels[group], code);
const openDeliveryStates = ['queued', 'retry_wait', 'dispatching', 'uncertain'],
  closedDeliveryStates = ['accepted', 'failed', 'cancelled'],
  deliveryBacklogLimit = 2000;
const deliveryView = {
  userId: null,
  available: null,
  forbidden: false,
  consumers: [],
  loading: false,
  error: null,
  revision: 0,
  loadedAt: null,
  consumerId: null,
  items: [],
  cursor: null,
  itemsLoading: false,
  itemsError: null,
  itemsRevision: 0,
};
function deliveryStatusText() {
  const view = deliveryView,
    count = view.consumers.length;
  if (view.loading) return t('deliveries.status.loading');
  if (view.forbidden) return t('deliveries.status.forbidden');
  if (view.available === false) return t('deliveries.status.unavailable') + (view.error ? ' ' + view.error : '');
  if (view.error)
    return (
      t('deliveries.status.loadFailed', { error: view.error }) +
      (count ? ' ' + t('deliveries.status.showingPrevious') : '') +
      ' ' +
      t('deliveries.status.retryHint')
    );
  if (view.available !== true) return '';
  if (!count) {
    const select = $('deliveries-principal'),
      filtered = select.value ? [...select.options].find(option => option.value === select.value) : null;
    return filtered ? t('deliveries.status.noneFor', { name: filtered.textContent }) : t('deliveries.status.none');
  }
  return (
    t('deliveries.status.consumers', { count }) +
    (view.loadedAt ? ' · ' + t('deliveries.status.updatedAt', { time: view.loadedAt.toLocaleTimeString(uiLang) }) : '')
  );
}
function paintDeliveryItems() {
  const view = deliveryView,
    status = $('deliveries-items-status'),
    consumer = view.consumers.find(item => item.id === view.consumerId);
  $('deliveries-items-section').hidden = !consumer;
  if (!consumer) {
    $('deliveries-items').replaceChildren();
    status.textContent = '';
    return;
  }
  $('deliveries-items-title').textContent = t('deliveries.items.title', {
    name: consumer.name || t('deliveries.items.consumerFallback'),
  });
  $('deliveries-items').replaceChildren(...view.items.map(deliveryNode));
  status.textContent = view.itemsLoading
    ? t('deliveries.items.loading')
    : view.itemsError
      ? t('deliveries.items.loadFailed', { error: view.itemsError })
      : view.items.length
        ? t('deliveries.items.loaded', { count: view.items.length }) +
          (view.cursor ? '' : ' ' + t('deliveries.items.end'))
        : t('deliveries.items.none');
  status.classList.toggle('error', !!view.itemsError && !view.itemsLoading);
  $('deliveries-more').hidden = !view.cursor;
  $('deliveries-more').disabled = view.itemsLoading;
}
// Com o diálogo fechado só o selo muda: a consulta periódica não deixa a lista no DOM.
function paintDeliveries() {
  const view = deliveryView;
  paintDeliveryBadge();
  if (!$('deliveries-dialog').open) return;
  $('deliveries-consumers').replaceChildren(...consumersByAttention(view.consumers).map(consumerNode));
  $('deliveries-status').textContent = deliveryStatusText();
  $('deliveries-status').classList.toggle('error', !!view.error && !view.loading && view.available !== false);
  $('deliveries-refresh').disabled = view.loading;
  paintDeliveryItems();
}
// Selo da barra lateral: entregas incertas e consumidores no teto pedem atenção do administrador.
function paintDeliveryBadge() {
  const badge = $('deliveries-badge'),
    uncertain = deliveryView.consumers.reduce((sum, item) => sum + deliveryCount(item.backlog?.uncertain), 0),
    full = deliveryView.consumers.filter(item => consumerOpen(item) >= deliveryBacklogLimit).length,
    admin = state.me?.role === 'admin' && deliveryView.available === true;
  badge.hidden = !admin || !(uncertain + full);
  badge.textContent = String(uncertain + full);
  // No celular a barra lateral fica recolhida: o botão que a abre também sinaliza a atenção pendente.
  $('sidebar-attention').hidden = badge.hidden;
  $('toggle-sidebar').setAttribute(
    'aria-label',
    badge.hidden ? t('deliveries.sidebar.open') : t('deliveries.sidebar.openAttention'),
  );
  $('deliveries-badge-note').textContent = admin ? deliveryBadgeNote(uncertain, full) : '';
}
function deliveryBadgeNote(uncertain, full) {
  const uncertainText = t('deliveries.badge.uncertain', { count: uncertain }),
    fullText = t('deliveries.badge.full', { count: full });
  if (uncertain && full) return t('deliveries.badge.both', { uncertain: uncertainText, full: fullText });
  return uncertain ? uncertainText : full ? fullText : '';
}
function deliveryFailure(view, error) {
  // Sem permissão, nada do que foi carregado antes continua à vista.
  if (error.status === 403)
    Object.assign(view, { forbidden: true, consumers: [], consumerId: null, items: [], cursor: null });
  else if ([404, 501].includes(error.status)) view.available = false;
  view.error = error.message;
}
function deliveriesUser() {
  const userId = state.me?.id ?? null;
  if (deliveryView.userId !== userId) {
    Object.assign(deliveryView, { userId, available: null, forbidden: false, consumers: [], consumerId: null });
    Object.assign(deliveryView, { items: [], cursor: null, error: null, itemsError: null, loadedAt: null });
    deliveryView.revision++;
    deliveryView.itemsRevision++;
    paintDeliveryBadge();
  }
  return userId;
}
async function loadDeliveryConsumers() {
  const view = deliveryView,
    userId = deliveriesUser(),
    revision = ++view.revision,
    principal = $('deliveries-principal').value,
    current = () => state.me?.id === userId && view.revision === revision;
  Object.assign(view, { loading: true, error: null, forbidden: false });
  paintDeliveries();
  try {
    const out = await api('/deliveries' + (principal ? '?' + new URLSearchParams({ principal_id: principal }) : ''));
    if (!current()) return;
    if (!Array.isArray(out?.consumers)) throw new Error(t('deliveries.error.consumersFormat'));
    Object.assign(view, { consumers: out.consumers, available: true, loadedAt: new Date() });
    if (!view.consumers.some(item => item.id === view.consumerId)) view.consumerId = null;
  } catch (error) {
    if (!current()) return;
    deliveryFailure(view, error);
  } finally {
    if (current()) {
      view.loading = false;
      paintDeliveries();
    }
  }
}
async function loadConsumerDeliveries({ append = false } = {}) {
  const view = deliveryView,
    consumerId = view.consumerId,
    userId = state.me?.id;
  if (!consumerId || (append && (!view.cursor || view.itemsLoading))) return;
  const revision = ++view.itemsRevision,
    query = new URLSearchParams({ consumer_id: consumerId }),
    current = () => state.me?.id === userId && view.itemsRevision === revision && view.consumerId === consumerId;
  if ($('deliveries-state').value) query.set('state', $('deliveries-state').value);
  if (append) query.set('cursor', view.cursor);
  Object.assign(view, { itemsLoading: true, itemsError: null });
  if (!append) Object.assign(view, { items: [], cursor: null });
  paintDeliveryItems();
  try {
    const out = await api('/deliveries?' + query);
    if (!current()) return;
    if (!Array.isArray(out?.deliveries)) throw new Error(t('deliveries.error.itemsFormat'));
    const merged = new Map([...(append ? view.items : []), ...out.deliveries].map(item => [item.id, item]));
    Object.assign(view, { items: [...merged.values()], cursor: out.next_cursor ?? null });
  } catch (error) {
    if (current()) view.itemsError = error.message;
  } finally {
    if (current()) {
      view.itemsLoading = false;
      paintDeliveryItems();
    }
  }
}
async function openDeliveries() {
  if (state.me?.role !== 'admin' || state.me.kind !== 'human') throw new Error(t('deliveries.error.adminOnly'));
  deliveriesUser();
  $('deliveries-dialog').showModal();
  // Os nomes (filtro e consumidores) chegam depois e repintam; a lista não espera por eles.
  const names = loadParticipants().then(
    () => {
      fillDeliveryPrincipals();
      paintDeliveries();
    },
    error => toastError(t('deliveries.error.names', { error: error.message })),
  );
  await Promise.all([loadDeliveryConsumers(), names]);
}
function fillDeliveryPrincipals() {
  const select = $('deliveries-principal'),
    current = select.value;
  select.replaceChildren(new Option(t('deliveries.filter.allAgents'), ''));
  for (const p of state.participants.filter(item => item.kind === 'agent'))
    select.append(new Option(p.enabled ? p.name : t('deliveries.filter.revoked', { name: p.name }), p.id));
  select.value = [...select.options].some(option => option.value === current) ? current : '';
  showSelectedPrincipal();
}
// 1.34: o select nativo corta um nome longo; o nome inteiro vai no title e, se for longo, numa linha logo
// abaixo da barra.
function showSelectedPrincipal() {
  const select = $('deliveries-principal'),
    name = select.value ? ([...select.options].find(option => option.value === select.value)?.textContent ?? '') : '';
  select.title = name;
  let hint = $('deliveries-principal-full');
  if (!hint) {
    hint = element('p', 'muted small delivery-select-full');
    hint.id = 'deliveries-principal-full';
    select.closest('.deliveries-toolbar').after(hint);
  }
  hint.textContent = name.length > 28 ? name : '';
  hint.hidden = !hint.textContent;
}
async function toggleConsumerDeliveries(consumerId) {
  const view = deliveryView;
  view.consumerId = view.consumerId === consumerId ? null : consumerId;
  for (const button of $('deliveries-consumers').querySelectorAll('[data-show-deliveries]')) {
    const expanded = button.dataset.showDeliveries === view.consumerId;
    button.setAttribute('aria-expanded', String(expanded));
    button.textContent = expanded ? t('deliveries.consumer.hideItems') : t('deliveries.consumer.showItems');
  }
  if (!view.consumerId) {
    view.itemsRevision++;
    Object.assign(view, { items: [], cursor: null, itemsLoading: false, itemsError: null });
    paintDeliveryItems();
    return;
  }
  const loading = loadConsumerDeliveries(),
    title = $('deliveries-items-title');
  revealDeliveryItems();
  title.focus({ preventScroll: true });
  await loading;
  // A lista carregada cresce: com o foco ainda no título, rola de novo para mostrá-la desde o início.
  if (view.consumerId === consumerId && document.activeElement === title) revealDeliveryItems();
}
// A lista fica depois de todos os consumidores: ao expandir, rola até ela (sem animação com
// prefers-reduced-motion) e o foco vai ao título "Entregas de <consumidor>" (tabindex=-1).
function revealDeliveryItems() {
  const section = $('deliveries-items-section');
  if (section.hidden) return;
  const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  section.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
}
async function reloadDeliveries() {
  await loadDeliveryConsumers();
  if (deliveryView.consumerId) await loadConsumerDeliveries();
}
// Selo logo depois do login do Chefe, sem esperar a primeira volta da consulta periódica (60 s).
function primeDeliveryBadge() {
  if (state.me?.role === 'admin' && state.me.kind === 'human') void loadDeliveryConsumers();
}
// Selo periódico só para o Chefe e só enquanto o servidor oferece o diário (404/501/403 param a consulta).
let deliveriesPolling = false;
setInterval(async () => {
  deliveriesUser();
  const admin = state.me?.role === 'admin' && state.me.kind === 'human';
  if (!admin || deliveriesPolling || deliveryView.loading || deliveryView.available === false) {
    if (!admin) paintDeliveryBadge();
    return;
  }
  if (deliveryView.forbidden || $('deliveries-dialog').open) return;
  deliveriesPolling = true;
  try {
    await loadDeliveryConsumers();
  } finally {
    deliveriesPolling = false;
  }
}, 60000);
$('open-deliveries').addEventListener('click', guard(openDeliveries));
$('deliveries-refresh').addEventListener('click', guard(reloadDeliveries));
$('deliveries-principal').addEventListener(
  'change',
  guard(async () => {
    deliveryView.consumerId = null;
    showSelectedPrincipal();
    await loadDeliveryConsumers();
  }),
);
$('deliveries-state').addEventListener(
  'change',
  guard(() => loadConsumerDeliveries()),
);
$('deliveries-more').addEventListener(
  'click',
  guard(async () => {
    await loadConsumerDeliveries({ append: true });
    if ($('deliveries-more').hidden) $('deliveries-items-status').focus();
  }),
);
$('deliveries-consumers').addEventListener(
  'click',
  guard(async event => {
    const show = event.target.closest('[data-show-deliveries]'),
      stop = event.target.closest('[data-stop-consumer]');
    if (show) await toggleConsumerDeliveries(show.dataset.showDeliveries);
    if (stop) stopConsumerAction(stop.dataset.stopConsumer);
  }),
);
$('deliveries-items').addEventListener(
  'click',
  guard(async event => {
    const resolve = event.target.closest('[data-resolve-delivery]'),
      open = event.target.closest('[data-open-delivery-message]');
    if (resolve) resolveDeliveryAction(resolve.dataset.resolveDelivery);
    if (open) await openDeliveryMessage(open.dataset.openDeliveryMessage);
  }),
);
// Fechar (inclusive no logout, que fecha todos os diálogos) descarta a lista: nada do diário fica no DOM.
$('deliveries-dialog').addEventListener('close', () => {
  deliveryView.revision++;
  deliveryView.itemsRevision++;
  Object.assign(deliveryView, { consumerId: null, items: [], cursor: null, loading: false, itemsLoading: false });
  $('deliveries-consumers').replaceChildren();
  $('deliveries-items').replaceChildren();
  $('deliveries-items-section').hidden = true;
  $('deliveries-status').textContent = '';
});
