// ── panel/delivery-actions.js
// Decisões do Chefe no diário de entregas, sempre pelo diálogo de ação: resolver uma entrega incerta
// (com a sala, a mensagem, o autor e o destinatário à vista) e parar um consumidor, dizendo o que
// acontece com a fila e que a parada não se desfaz (stop_delivery_consumer cancela o que está na fila
// e, desde a 1.13.1, deixa incerto o que estava em envio).
function stopConsumerSummary(consumer) {
  const queued = deliveryCount(consumer.backlog?.queued) + deliveryCount(consumer.backlog?.retry_wait);
  return (
    (queued === 0
      ? t('delivery-actions.stop.queueEmpty')
      : t('delivery-actions.stop.queueCancelled', { count: queued })) +
    ' ' +
    t('delivery-actions.stop.after')
  );
}
// Voltas à fila por decisão (1.13.1): o servidor aceita até 3 por entrega e recusa a quarta com
// requeue_limit_reached. A dica diz quantas já foram (requeue_count da vista); a recusa, o que fazer.
const requeueLimit = 3;
function requeueHint(item) {
  const count = item.requeue_count;
  if (!Number.isSafeInteger(count) || count < 0) return '';
  if (count >= requeueLimit) return ' ' + t('delivery-actions.requeue.limitReached', { limit: requeueLimit });
  if (count === 0) return ' ' + t('delivery-actions.requeue.never', { limit: requeueLimit });
  return ' ' + t('delivery-actions.requeue.count', { count, limit: requeueLimit });
}
const resolveRefusals = {
  requeue_limit_reached: t('delivery-actions.refusal.requeueLimit', { limit: requeueLimit }),
};
function resolveDeliveryAction(deliveryId) {
  const item = deliveryView.items.find(entry => entry.id === deliveryId);
  if (!item) throw new Error(t('delivery-actions.resolve.missing'));
  openActionDialog({
    eyebrow: t('delivery-actions.resolve.eyebrow'),
    title: t('delivery-actions.resolve.title'),
    summary: t('delivery-actions.resolve.summary', {
      details: [
        deliveryLabel('event', item.event) || t('delivery-actions.resolve.notice'),
        ...deliveryContext(item),
        validDate(item.queued_at) ? t('delivery-actions.resolve.queuedSince', { date: dateText(item.queued_at) }) : '',
      ]
        .filter(Boolean)
        .join(' · '),
    }),
    fields: [
      {
        name: 'decision',
        label: t('delivery-actions.resolve.decision'),
        type: 'select',
        required: true,
        options: [
          ['', t('delivery-actions.resolve.choose')],
          ['mark_accepted', t('delivery-actions.resolve.markAccepted')],
          ['requeue', t('delivery-actions.resolve.requeue')],
          ['abandon', t('delivery-actions.resolve.abandon')],
        ],
        // As consequências ficam na dica, sempre visível e ligada ao select: no texto da opção, o
        // select nativo cortava justamente o risco da duplicação.
        hint: t('delivery-actions.resolve.hint') + requeueHint(item) + ' ' + t('delivery-actions.resolve.hintAbandon'),
      },
      { name: 'reason', label: t('delivery-actions.reason'), type: 'textarea', required: true, maxLength: 300 },
    ],
    submitLabel: t('delivery-actions.resolve.submit'),
    fallbackFocus: () => $('deliveries-items-status'),
    onError: error => (Object.hasOwn(resolveRefusals, error.code ?? '') ? resolveRefusals[error.code] : ''),
    submit: async ({ decision, reason }) => {
      await api('/deliveries/' + encodeURIComponent(deliveryId) + '/resolve', {
        method: 'POST',
        data: { decision, reason },
      });
      return t('delivery-actions.resolve.done');
    },
    after: reloadDeliveries,
  });
}
function stopConsumerAction(consumerId) {
  const consumer = deliveryView.consumers.find(item => item.id === consumerId);
  if (!consumer) throw new Error(t('delivery-actions.stop.missing'));
  openActionDialog({
    eyebrow: t('delivery-actions.stop.eyebrow'),
    title: t('delivery-actions.stop.title', { name: consumer.name || t('delivery-actions.stop.consumerFallback') }),
    summary: stopConsumerSummary(consumer),
    fields: [
      {
        name: 'reason',
        label: t('delivery-actions.reason'),
        type: 'select',
        required: true,
        options: [
          ['', t('delivery-actions.stop.choose')],
          ['destination_closed', t('delivery-actions.stop.destinationClosed')],
          ['replaced', t('delivery-actions.stop.replaced')],
          ['user', t('delivery-actions.stop.user')],
        ],
      },
      {
        name: 'confirmed',
        label: t('delivery-actions.stop.confirm'),
        type: 'checkbox',
        required: true,
      },
    ],
    submitLabel: t('delivery-actions.stop.submit'),
    danger: true,
    fallbackFocus: () => $('deliveries-status'),
    submit: async ({ reason }) => {
      await api('/delivery-consumers/' + encodeURIComponent(consumerId) + '/stop', {
        method: 'POST',
        data: { reason },
      });
      return t('delivery-actions.stop.done');
    },
    after: reloadDeliveries,
  });
}
// 1.34: "Ver na conversa". Fecha a aba Entregas, abre a sala e carrega páginas anteriores até a mensagem
// aparecer (no máximo 20 páginas); achada, ela é centralizada e recebe o foco.
async function openDeliveryMessage(deliveryId) {
  const item = deliveryView.items.find(entry => entry.id === deliveryId);
  if (!item?.room_id || !Number.isSafeInteger(item.message_id)) return;
  const roomId = item.room_id,
    messageId = item.message_id,
    loaded = () => state.messages.some(message => message.id === messageId);
  $('deliveries-dialog').close();
  await loadRoom(roomId, { reset: true });
  for (let page = 0; page < 20 && state.selected?.id === roomId && !loaded() && state.hasOlder; page++)
    await loadRoom(roomId, { before: state.messages[0]?.id });
  const node = $('messages').querySelector(`[data-message-id="${messageId}"]`);
  if (state.selected?.id !== roomId || !node) return;
  node.classList.add('message-target');
  node.setAttribute('tabindex', '-1');
  node.scrollIntoView({ block: 'center' });
  node.focus({ preventScroll: true });
}
