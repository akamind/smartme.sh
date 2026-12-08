// ── panel/messages/delivery-actions.js
// Textos de panel/delivery-actions.js, nas duas línguas (public/i18n.js).
SmartmeI18n.messages({
  'delivery-actions.stop.queueEmpty': {
    en: 'This consumer has no deliveries in its queue.',
    'pt-BR': 'Não há entregas na fila deste consumidor.',
  },
  'delivery-actions.stop.queueCancelled': {
    en: {
      one: 'The delivery that is queued or waiting to retry is cancelled and does not go to another consumer.',
      other:
        'The {count} deliveries that are queued or waiting to retry are cancelled and do not go to another consumer.',
    },
    'pt-BR': {
      one: 'A entrega na fila ou aguardando nova tentativa é cancelada e não passa a outro consumidor.',
      other: 'As {count} entregas na fila ou aguardando nova tentativa são canceladas e não passam a outro consumidor.',
    },
  },
  'delivery-actions.stop.after': {
    en: 'Whatever was being sent becomes uncertain, to be resolved here, and whatever was already accepted stays accepted. The stopped consumer does not come back: the receiver must open another one, with a new name, to receive the next notices.',
    'pt-BR':
      'O que estava em envio fica incerto, para resolver aqui, e o que já foi aceito continua aceito. O consumidor parado não volta: o receptor precisa abrir outro, com nome novo, para receber os avisos seguintes.',
  },
  'delivery-actions.requeue.limitReached': {
    en: 'This delivery has already been requeued {limit} of {limit} times: requeuing it again is refused.',
    'pt-BR': 'Esta entrega já voltou à fila {limit} de {limit} vezes: recolocar de novo é recusado.',
  },
  'delivery-actions.requeue.never': {
    en: 'This delivery has not been requeued yet (up to {limit} times).',
    'pt-BR': 'Esta entrega ainda não voltou à fila (até {limit} vezes).',
  },
  'delivery-actions.requeue.count': {
    en: 'This delivery has already been requeued {count} of {limit} times.',
    'pt-BR': 'Esta entrega já voltou à fila {count} de {limit} vezes.',
  },
  'delivery-actions.refusal.requeueLimit': {
    en: 'This delivery has already been requeued {limit} times, the limit. Mark it as accepted, if there is evidence it was received outside smartme.sh, or abandon it.',
    'pt-BR':
      'Esta entrega já voltou à fila {limit} vezes, o limite. Marque como aceita, se houver evidência de recebimento fora do smartme.sh, ou abandone.',
  },
  'delivery-actions.resolve.missing': {
    en: 'This delivery is no longer in the list. Refresh and try again.',
    'pt-BR': 'Esta entrega não está mais na lista. Atualize e tente de novo.',
  },
  'delivery-actions.resolve.eyebrow': { en: 'UNCERTAIN DELIVERY', 'pt-BR': 'ENTREGA INCERTA' },
  'delivery-actions.resolve.title': { en: 'Resolve uncertainty', 'pt-BR': 'Resolver incerteza' },
  'delivery-actions.resolve.summary': {
    en: 'It is unknown whether the destination received this notice: {details}. The decision is recorded in the delivery transition, with your reason.',
    'pt-BR':
      'Não se sabe se o destino recebeu este aviso: {details}. A decisão fica registrada na transição da entrega, com o seu motivo.',
  },
  'delivery-actions.resolve.notice': { en: 'Notice', 'pt-BR': 'Aviso' },
  'delivery-actions.resolve.queuedSince': { en: 'queued since {date}', 'pt-BR': 'na fila desde {date}' },
  'delivery-actions.resolve.decision': { en: 'Decision', 'pt-BR': 'Decisão' },
  'delivery-actions.resolve.choose': { en: 'Choose a decision', 'pt-BR': 'Escolha uma decisão' },
  'delivery-actions.resolve.markAccepted': { en: 'Mark as accepted', 'pt-BR': 'Marcar como aceita' },
  'delivery-actions.resolve.requeue': { en: 'Requeue', 'pt-BR': 'Recolocar na fila' },
  'delivery-actions.resolve.abandon': { en: 'Abandon', 'pt-BR': 'Abandonar' },
  'delivery-actions.resolve.hint': {
    en: 'Mark as accepted: there is evidence it was received outside smartme.sh. Requeue: tries again and may duplicate the notice at the destination.',
    'pt-BR':
      'Marcar como aceita: há evidência de recebimento fora do smartme.sh. Recolocar na fila: tenta de novo e pode duplicar o aviso no destino.',
  },
  'delivery-actions.resolve.hintAbandon': {
    en: 'Abandon: does not try again.',
    'pt-BR': 'Abandonar: não tenta de novo.',
  },
  'delivery-actions.reason': { en: 'Reason', 'pt-BR': 'Motivo' },
  'delivery-actions.resolve.submit': { en: 'Record decision', 'pt-BR': 'Registrar decisão' },
  'delivery-actions.resolve.done': {
    en: 'Decision recorded on the delivery.',
    'pt-BR': 'Decisão registrada na entrega.',
  },
  'delivery-actions.stop.missing': {
    en: 'This consumer is no longer in the list. Refresh and try again.',
    'pt-BR': 'Este consumidor não está mais na lista. Atualize e tente de novo.',
  },
  'delivery-actions.stop.eyebrow': { en: 'DELIVERY LOG CONSUMER', 'pt-BR': 'CONSUMIDOR DO DIÁRIO' },
  'delivery-actions.stop.title': { en: 'Stop {name}', 'pt-BR': 'Parar {name}' },
  'delivery-actions.stop.consumerFallback': { en: 'consumer', 'pt-BR': 'consumidor' },
  'delivery-actions.stop.choose': { en: 'Choose the reason', 'pt-BR': 'Escolha o motivo' },
  'delivery-actions.stop.destinationClosed': { en: 'The destination was closed', 'pt-BR': 'O destino foi fechado' },
  'delivery-actions.stop.replaced': { en: 'Replaced by another consumer', 'pt-BR': 'Substituído por outro consumidor' },
  'delivery-actions.stop.user': {
    en: 'Requested by the user or the admin',
    'pt-BR': 'Pedido do usuário ou do administrador',
  },
  'delivery-actions.stop.confirm': {
    en: 'I understand that the queue is cancelled and that this consumer does not come back',
    'pt-BR': 'Entendo que a fila é cancelada e que este consumidor não volta',
  },
  'delivery-actions.stop.submit': { en: 'Stop consumer', 'pt-BR': 'Parar consumidor' },
  'delivery-actions.stop.done': { en: 'Consumer stopped.', 'pt-BR': 'Consumidor parado.' },
});
