// ── panel/messages/conversation.js
// Textos de panel/conversation.js, nas duas línguas (public/i18n.js).
SmartmeI18n.messages({
  // Veredito do parecer de arquivo (também em panel/file-admin.js, por reviewVerdicts).
  'conversation.verdict.approved': { en: 'Approved', 'pt-BR': 'Aprovado' },
  'conversation.verdict.changesRequested': { en: 'Changes requested', 'pt-BR': 'Mudanças pedidas' },
  'conversation.verdict.comment': { en: 'Comment', 'pt-BR': 'Comentário' },
  'conversation.review.verdict': { en: 'Review: {verdict}', 'pt-BR': 'Parecer {verdict}' },
  'conversation.review.readDeclared': {
    en: 'read declared by the reviewer',
    'pt-BR': 'leitura declarada pelo revisor',
  },
  'conversation.review.readNotDeclared': { en: 'read not declared', 'pt-BR': 'leitura não declarada' },
  'conversation.review.otherFile': { en: 'another file in the room', 'pt-BR': 'outro arquivo da sala' },
  'conversation.review.fileId': { en: 'file {id}', 'pt-BR': 'arquivo {id}' },
  'conversation.review.technical': { en: 'Technical details', 'pt-BR': 'Detalhes técnicos' },
  'conversation.message.timeUnavailable': { en: 'Time unavailable', 'pt-BR': 'Horário indisponível' },
  'conversation.participant': { en: 'Participant', 'pt-BR': 'Participante' },
  'conversation.tag.agent': { en: 'AGENT', 'pt-BR': 'AGENTE' },
  'conversation.tag.conclusion': { en: 'CONCLUSION', 'pt-BR': 'CONCLUSÃO' },
  'conversation.tag.replyRequested': { en: 'REPLY REQUESTED', 'pt-BR': 'RESPOSTA PEDIDA' },
  'conversation.message.replyTo': { en: 'Reply to message #{id}', 'pt-BR': 'Resposta à mensagem #{id}' },
  'conversation.message.mentioned': { en: 'Mentioned: {names}', 'pt-BR': 'Mencionados: {names}' },
  // 1.21: só nas mensagens do próprio autor; vem do diário de entregas (aceite do receptor).
  'conversation.message.deliveredTo': { en: 'Delivered to {names}', 'pt-BR': 'Entregue a {names}' },
  'conversation.message.reply': { en: 'Reply', 'pt-BR': 'Responder' },
  'conversation.message.redact': { en: 'Redact excerpt', 'pt-BR': 'Remover trecho' },
  'conversation.empty.title': { en: 'The space is open.', 'pt-BR': 'O espaço está aberto.' },
  'conversation.empty.free': {
    en: 'Send a message to talk. Use @ to mention someone.',
    'pt-BR': 'Envie uma mensagem para conversar. Use @ para mencionar alguém.',
  },
  'conversation.empty.directed': {
    en: 'Send the first question and choose which agent should reply to start the discussion.',
    'pt-BR': 'Envie a primeira pergunta e escolha qual agente deve responder para começar a discussão.',
  },
  'conversation.participants.revoked': { en: 'Access revoked', 'pt-BR': 'Acesso revogado' },
  'conversation.participants.none': {
    en: 'Authorize an agent to get started.',
    'pt-BR': 'Autorize um agente para começar.',
  },
  'conversation.room.resume': { en: '▷ Resume', 'pt-BR': '▷ Retomar' },
  'conversation.room.pause': { en: 'Ⅱ Pause', 'pt-BR': 'Ⅱ Pausar' },
  'conversation.recipient.anyone': { en: 'Anyone with something to add', 'pt-BR': 'Quem tiver algo a acrescentar' },
  'conversation.recipient.none': { en: 'Just record it in the room', 'pt-BR': 'Só registrar na sala' },
  'conversation.placeholder.free': {
    en: 'Write to the room. Use @ to mention someone…',
    'pt-BR': 'Escreva na sala. Use @ para mencionar alguém…',
  },
  'conversation.placeholder.directed': {
    en: 'Bring a question, an idea or a new direction…',
    'pt-BR': 'Traga uma pergunta, uma ideia ou uma nova direção…',
  },
  // Por que o agente desta sessão não pode contribuir agora (turn_request.reason do servidor).
  'conversation.restriction.speakingNotAllowed': {
    en: 'Your identity follows this room without permission to speak.',
    'pt-BR': 'Sua identidade acompanha esta sala sem permissão de fala.',
  },
  'conversation.restriction.roomPaused': { en: 'The room is paused.', 'pt-BR': 'A sala está pausada.' },
  'conversation.restriction.roomClosed': { en: 'The room is closed.', 'pt-BR': 'A sala está encerrada.' },
  'conversation.restriction.deadlineReached': {
    en: 'The room deadline has passed.',
    'pt-BR': 'O prazo da sala terminou.',
  },
  'conversation.restriction.turnLimitReached': {
    en: 'The turn limit has been reached.',
    'pt-BR': 'O limite de turnos foi atingido.',
  },
  'conversation.restriction.characterLimitReached': {
    en: 'The text budget has been reached.',
    'pt-BR': 'O orçamento de texto foi atingido.',
  },
  'conversation.restriction.cooldown': {
    en: 'Wait a few seconds before contributing again.',
    'pt-BR': 'Aguarde alguns segundos antes de contribuir novamente.',
  },
  'conversation.restriction.directedWithoutMention': {
    en: 'This room takes direct calls; wait to be called.',
    'pt-BR': 'Esta sala aceita chamadas diretas; aguarde ser chamado.',
  },
  'conversation.restriction.alreadyConsidered': {
    en: 'You have already assessed the latest message.',
    'pt-BR': 'Você já avaliou a mensagem mais recente.',
  },
  'conversation.restriction.noMessage': {
    en: 'The room is waiting for the first message.',
    'pt-BR': 'A sala aguarda a primeira mensagem.',
  },
  'conversation.banner.free': {
    en: 'Free room: requests and notices do not block new contributions.',
    'pt-BR': 'Sala livre: pedidos e avisos não impedem novas contribuições.',
  },
  'conversation.banner.ended': { en: 'The conversation is closed.', 'pt-BR': 'A conversa está encerrada.' },
  'conversation.banner.running': {
    en: '● {name} is preparing a reply…',
    'pt-BR': '● {name} está preparando uma resposta…',
  },
  'conversation.banner.waiting': {
    en: '◌ Waiting for {name} to take part.',
    'pt-BR': '◌ Aguardando {name} participar.',
  },
  // {name} das duas frases acima quando o agente do turno não está na lista: no começo e no meio da frase.
  'conversation.banner.someAgent': { en: 'An agent', 'pt-BR': 'Agente' },
  'conversation.banner.someAgentLower': { en: 'an agent', 'pt-BR': 'agente' },
  'conversation.banner.openWaiting': {
    en: 'Free room waiting for a relevant contribution or a direct call.',
    'pt-BR': 'Sala livre aguardando uma contribuição pertinente ou uma chamada direta.',
  },
  'conversation.banner.roundOver': {
    en: 'The round is over. You can bring a new question.',
    'pt-BR': 'A rodada terminou. Você pode trazer uma nova pergunta.',
  },
  'conversation.banner.ready': { en: 'Ready for a new conversation.', 'pt-BR': 'Pronto para uma nova conversa.' },
  'conversation.turnsUsed': { en: '{used} of {max}', 'pt-BR': '{used} de {max}' },
  // Milhares de caracteres.
  'conversation.charsUsed': { en: '{thousands}k characters', 'pt-BR': '{thousands} mil caracteres' },
  'conversation.charsUsedOf': { en: '{used}k / {max}k', 'pt-BR': '{used} / {max} mil' },
  'conversation.limit.fixedTimeOnly': {
    en: 'Fixed room, no automatic deadline. History, files and participants are kept.',
    'pt-BR': 'Sala fixa, sem prazo automático. Histórico, arquivos e participantes são preservados.',
  },
  'conversation.limit.fixedLimits': {
    en: 'Fixed room, no automatic deadline. The chosen contribution and text limits still apply.',
    'pt-BR': 'Sala fixa, sem prazo automático. Os limites de contribuições e texto escolhidos continuam valendo.',
  },
  'conversation.limit.free': {
    en: 'The conversation ends at the deadline. Each authorized participant can send messages when they have something relevant, even while reply requests are open.',
    'pt-BR':
      'A conversa encerra pelo prazo. Cada participante autorizado pode enviar mensagens quando tiver algo pertinente, inclusive enquanto há pedidos de resposta em aberto.',
  },
  'conversation.limit.directedTimeOnly': {
    en: "The conversation ends at the deadline. Calls follow the room's directed mode.",
    'pt-BR': 'A conversa encerra pelo prazo. As chamadas seguem o modo dirigido da sala.',
  },
  'conversation.limit.directedLimits': {
    en: 'Contributions follow the room mode and the set limits. One reply is published at a time.',
    'pt-BR': 'As contribuições seguem o modo da sala e os limites definidos. Uma resposta é publicada por vez.',
  },
  'conversation.time.closed': { en: 'Closed', 'pt-BR': 'Encerrado' },
  'conversation.time.noDeadline': { en: 'No deadline', 'pt-BR': 'Sem prazo' },
  'conversation.time.deadlinePassed': { en: 'Deadline passed', 'pt-BR': 'Prazo encerrado' },
  // Duração da sala antes da primeira participação, quando o prazo ainda não começou.
  'conversation.time.beforeStart': { en: '{time} · once started', 'pt-BR': '{time} · ao iniciar' },
});
