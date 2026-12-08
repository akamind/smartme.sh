// ── panel/delivery-render.js
// Aba "Entregas" (1.13): o desenho de cada consumidor e de cada entrega, separado de panel/deliveries.js
// (estado, carga e selo) em 1.32 para ficar longe do teto de linhas. Mesmas regras de lá: rótulos de
// lista fechada, nada de "lido", e os textos saem do catálogo panel/messages/deliveries.js.
function deliveryAge(value) {
  const at = validDate(value);
  if (!at) return '';
  const seconds = Math.max(0, Math.floor((Date.now() - at.getTime()) / 1000));
  if (seconds < 60) return t('deliveries.age.seconds', { seconds });
  if (seconds < 3600) return t('deliveries.age.minutes', { minutes: Math.floor(seconds / 60) });
  if (seconds < 172800) return t('deliveries.age.hours', { hours: Math.floor(seconds / 3600) });
  return t('deliveries.age.days', { days: Math.floor(seconds / 86400) });
}
const deliveryCount = value => (Number.isSafeInteger(value) && value > 0 ? value : 0);
// Contagens por estado: backlog (as quatro abertas, contrato de open_delivery_consumer) e, se vierem,
// as terminais em counts. A fila aguardando o runtime aparece à parte, sem somar duas vezes.
function consumerCounts(consumer) {
  const counts = { ...(consumer.backlog ?? {}), ...(consumer.counts ?? {}) };
  return [...openDeliveryStates, 'waiting_runtime', ...closedDeliveryStates]
    .filter(code => Object.hasOwn(counts, code))
    .map(code => ({ code, label: deliveryLabel('state', code), count: deliveryCount(counts[code]) }));
}
const consumerOpen = consumer =>
  openDeliveryStates.reduce((sum, code) => sum + deliveryCount(consumer.backlog?.[code]), 0);
// Ordem por atenção: entrega incerta, consumidor no teto, ativo e, por último, parado.
const consumerRank = consumer =>
  deliveryCount(consumer.backlog?.uncertain)
    ? 0
    : consumerOpen(consumer) >= deliveryBacklogLimit
      ? 1
      : consumer.state === 'active'
        ? 2
        : 3;
const consumersByAttention = consumers =>
  consumers
    .map((consumer, index) => ({ consumer, index }))
    .sort((a, b) => consumerRank(a.consumer) - consumerRank(b.consumer) || a.index - b.index)
    .map(item => item.consumer);
function consumerNode(consumer) {
  const card = element('article', 'delivery-card'),
    head = element('div', 'delivery-head'),
    active = consumer.state === 'active',
    expanded = deliveryView.consumerId === consumer.id;
  card.dataset.consumerId = consumer.id;
  head.append(
    element('strong', '', consumer.name || t('deliveries.consumer.unnamed')),
    statusChip(
      active ? t('deliveries.consumer.active') : t('deliveries.consumer.stopped'),
      active ? 'active' : 'stopped',
    ),
  );
  const owner = consumer.principal_name || participantName(consumer.principal_id);
  card.append(
    head,
    element(
      'small',
      '',
      [
        deliveryLabel('kind', consumer.kind || 'other'),
        t('deliveries.consumer.owner', { name: owner }),
        consumer.connection_id
          ? t('deliveries.consumer.connection', { id: String(consumer.connection_id).slice(0, 8) })
          : t('deliveries.consumer.sessionIdentity'),
        // 'unknown' vale para quem nunca declarou e para a declaração vencida; runtime_reported_at (1.19.1)
        // separa os dois.
        consumer.runtime_state && consumer.runtime_state !== 'unknown'
          ? t('deliveries.consumer.declaredState', {
              state: knownLabel(presenceLabels.state, consumer.runtime_state),
            })
          : Number.isSafeInteger(consumer.runtime_reported_at)
            ? t('deliveries.consumer.declarationExpired', {
                time: new Date(consumer.runtime_reported_at).toLocaleString(uiLang),
              })
            : t('deliveries.consumer.neverDeclared'),
        consumer.stage ? t('deliveries.stageLabel', { stage: deliveryLabel('stage', consumer.stage) }) : '',
      ]
        .filter(Boolean)
        .join(' · '),
    ),
  );
  if (!active)
    card.append(
      element(
        'small',
        '',
        t('deliveries.consumer.stoppedReason', {
          reason: deliveryLabel('stop', consumer.stop_reason) || t('deliveries.consumer.stopReasonMissing'),
        }) + (validDate(consumer.stopped_at) ? ' · ' + dateText(consumer.stopped_at) : ''),
      ),
    );
  const counts = element('ul', 'delivery-counts');
  counts.setAttribute('aria-label', t('deliveries.consumer.countsLabel'));
  for (const item of consumerCounts(consumer)) {
    const chip = element('li', '', item.label + ': ');
    chip.dataset.state = item.code;
    if (item.code === 'uncertain' && item.count) chip.dataset.attention = 'true';
    chip.append(element('strong', '', String(item.count)));
    counts.append(chip);
  }
  if (counts.childElementCount) card.append(counts);
  const timing = [
    validDate(consumer.oldest_queued_at)
      ? t('deliveries.consumer.oldestQueued', { age: deliveryAge(consumer.oldest_queued_at) })
      : '',
    validDate(consumer.next_retry_at)
      ? t('deliveries.consumer.nextRetry', { date: dateText(consumer.next_retry_at) })
      : '',
    validDate(consumer.last_claim_at)
      ? t('deliveries.consumer.lastClaim', { age: deliveryAge(consumer.last_claim_at) })
      : '',
  ].filter(Boolean);
  if (timing.length) card.append(element('small', '', timing.join(' · ')));
  // 1.34: o resultado das enfileiradas nas últimas 24 h e o aviso das entregas presas numa sala que saiu do
  // escopo da conexão (a entrega espera até o escopo voltar ou o trabalho ser encerrado ou reassociado).
  const day = consumer.last_day;
  if (day)
    card.append(
      element(
        'small',
        '',
        t('deliveries.consumer.lastDay', {
          accepted: deliveryCount(day.accepted),
          failed: deliveryCount(day.failed),
          cancelled: deliveryCount(day.cancelled),
        }),
      ),
    );
  if (deliveryCount(consumer.scope_blocked))
    card.append(
      element(
        'p',
        'delivery-warning',
        t('deliveries.consumer.scopeBlocked', { count: deliveryCount(consumer.scope_blocked) }),
      ),
    );
  if (consumerOpen(consumer) >= deliveryBacklogLimit)
    card.append(element('p', 'delivery-warning', t('deliveries.consumer.full', { limit: deliveryBacklogLimit })));
  const actions = element('div', 'request-actions'),
    show = actionButton(expanded ? t('deliveries.consumer.hideItems') : t('deliveries.consumer.showItems'), {
      showDeliveries: consumer.id,
    });
  show.setAttribute('aria-expanded', String(expanded));
  show.setAttribute('aria-controls', 'deliveries-items-section');
  actions.append(show);
  if (active) actions.append(actionButton(t('deliveries.consumer.stop'), { stopConsumer: consumer.id }));
  card.append(actions);
  return card;
}
// Os cinco eixos da v1.1 lado a lado: fila, espera, tentativa, resultado técnico e resposta.
function deliveryAxes(item) {
  const display = item.display_state || item.state,
    reason = deliveryLabel('reason', item.state_reason),
    blocked = knownLabel(deliveryLabels.blocked, item.blocked, t('deliveries.blocked.unknown'));
  const wait =
    display === 'waiting_runtime'
      ? t('deliveries.wait.runtime')
      : blocked
        ? t('deliveries.wait.blocked', { reason: blocked })
        : item.state === 'retry_wait'
          ? validDate(item.next_attempt_at)
            ? t('deliveries.wait.retryAt', { date: dateText(item.next_attempt_at) })
            : t('deliveries.wait.retryScheduled')
          : item.state === 'queued'
            ? t('deliveries.wait.ready')
            : '—';
  // Sem máximo: o servidor tenta até esgotar o orçamento de 24 h (max_attempts no manifesto); a próxima vem no eixo Espera.
  const attempts = t('deliveries.axis.attempts', { attempts: deliveryCount(item.attempts) });
  const result = {
    accepted:
      t('deliveries.result.accepted', {
        evidence: deliveryLabel('evidence', item.evidence) || t('deliveries.result.evidenceMissing'),
      }) +
      (validDate(item.accepted_at) ? ' · ' + dateText(item.accepted_at) : '') +
      (item.receipt ? ' · ' + t('deliveries.result.receipt', { receipt: String(item.receipt).slice(0, 80) }) : ''),
    uncertain: reason ? t('deliveries.result.uncertainReason', { reason }) : t('deliveries.result.uncertain'),
    failed: reason ? t('deliveries.result.failedReason', { reason }) : t('deliveries.result.failed'),
    cancelled: reason ? t('deliveries.result.cancelledReason', { reason }) : t('deliveries.result.cancelled'),
    dispatching: t('deliveries.result.dispatching'),
  };
  // Só o pedido de resposta liga a entrega à resposta (stage responded); o turno não tem esse vínculo.
  const asks = item.event === 'response_requested';
  return [
    [
      t('deliveries.axis.queue'),
      validDate(item.queued_at)
        ? t('deliveries.axis.queuedSince', { date: dateText(item.queued_at), age: deliveryAge(item.queued_at) })
        : '—',
    ],
    [t('deliveries.axis.wait'), wait],
    [t('deliveries.axis.attempt'), attempts],
    [t('deliveries.axis.result'), result[item.state] ?? t('deliveries.result.none')],
    [
      t('deliveries.axis.reply'),
      asks
        ? item.stage === 'responded'
          ? t('deliveries.reply.answered')
          : t('deliveries.reply.none')
        : t('deliveries.reply.notApplicable'),
    ],
  ];
}
// Sala, mensagem (com o autor, quando a mensagem está carregada ou vem na vista) e destinatário, o
// dono do consumidor aberto. message_id, response_request_id e turn_id vêm nulos quando não se aplicam.
function deliveryContext(item) {
  const consumer = deliveryView.consumers.find(entry => entry.id === deliveryView.consumerId),
    recipient = consumer ? consumer.principal_name || participantName(consumer.principal_id) : '',
    author = item.author_name || deliveryMessageAuthor(item);
  return [
    item.room_id ? t('deliveries.context.room', { room: roomTitle(item.room_id) }) : '',
    Number.isSafeInteger(item.message_id) ? deliveryMessageText(item, author) : '',
    recipient ? t('deliveries.context.recipient', { name: recipient }) : '',
  ].filter(Boolean);
}
function deliveryMessageText(item, author) {
  const id = item.message_id;
  if (item.event === 'direct_message')
    return author
      ? t('deliveries.context.directMessageFrom', { id, author })
      : t('deliveries.context.directMessage', { id });
  return author ? t('deliveries.context.messageFrom', { id, author }) : t('deliveries.context.message', { id });
}
function deliveryMessageAuthor(item) {
  if (item.event === 'direct_message' || item.room_id !== state.selected?.id) return '';
  return state.messages.find(message => message.id === item.message_id)?.author_name ?? '';
}
function deliveryNode(item) {
  const card = element('article', 'delivery-card delivery-item'),
    head = element('div', 'delivery-head'),
    display = item.display_state || item.state;
  card.dataset.deliveryId = item.id;
  head.append(
    element('strong', '', deliveryLabel('event', item.event) || t('deliveries.item.notice')),
    statusChip(deliveryLabel('state', display) || t('deliveries.item.stateMissing'), display),
  );
  card.append(head);
  const where = [
    ...deliveryContext(item),
    item.stage ? t('deliveries.stageLabel', { stage: deliveryLabel('stage', item.stage) }) : '',
  ].filter(Boolean);
  if (where.length) card.append(element('small', '', where.join(' · ')));
  const axes = element('dl', 'delivery-axes');
  for (const [term, value] of deliveryAxes(item)) axes.append(element('dt', '', term), element('dd', '', value));
  card.append(axes);
  // A chave do diário é detalhe técnico: a mensagem, o autor e o destinatário identificam o aviso.
  if (item.event_key) {
    const details = element('details', 'delivery-tech');
    details.append(
      element('summary', '', t('deliveries.item.technicalDetails')),
      element('small', '', t('deliveries.item.eventKey', { key: String(item.event_key).slice(0, 120) })),
    );
    card.append(details);
  }
  // 1.34: abrir a sala na mensagem do aviso, também com a sala fechada (mensagem direta não tem sala).
  const actions = element('div', 'request-actions');
  if (item.room_id && Number.isSafeInteger(item.message_id) && item.event !== 'direct_message')
    actions.append(actionButton(t('deliveries.item.openMessage'), { openDeliveryMessage: item.id }));
  if (item.state === 'uncertain')
    actions.append(actionButton(t('deliveries.item.resolve'), { resolveDelivery: item.id }));
  if (actions.childElementCount) card.append(actions);
  return card;
}
