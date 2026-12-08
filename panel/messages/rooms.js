// ── panel/messages/rooms.js
// Textos de panel/rooms.js, nas duas línguas (public/i18n.js).
SmartmeI18n.messages({
  'rooms.fixed': { en: 'Fixed', 'pt-BR': 'Fixa' },
  'rooms.contributions': {
    en: { one: '{count} contribution', other: '{count} contributions' },
    'pt-BR': { one: '{count} contribuição', other: '{count} contribuições' },
  },
  'rooms.contributionsOf': { en: '{turns}/{max} contributions', 'pt-BR': '{turns}/{max} contribuições' },
  'rooms.empty': { en: 'No rooms here.', 'pt-BR': 'Nenhuma sala por aqui.' },
  'rooms.emptyHint': {
    en: 'A new conversation starts with a question.',
    'pt-BR': 'Uma nova conversa começa com uma pergunta.',
  },
  'rooms.mention.ambiguous': {
    en: 'More than one participant has this nickname. Pick the one you mean from the @ list.',
    'pt-BR': 'Há participantes com esse nickname. Selecione na lista de @ quem você quer mencionar.',
  },
  'rooms.mention.tooMany': {
    en: 'Mention up to 20 participants per message.',
    'pt-BR': 'Mencione até 20 participantes por mensagem.',
  },
  'rooms.mentioned': { en: 'Mentioned: {names}', 'pt-BR': 'Mencionados: {names}' },
  'rooms.replyingTo': { en: 'Replying to #{id} · {author}', 'pt-BR': 'Respondendo a #{id} · {author}' },
  'rooms.extension.unavailable': {
    en: 'The deadline of this room cannot be extended.',
    'pt-BR': 'Esta sala não está disponível para ampliar o prazo.',
  },
  'rooms.extension.current': {
    en: '{title} · current deadline: {deadline}',
    'pt-BR': '{title} · prazo atual: {deadline}',
  },
  'rooms.extension.notStarted': {
    en: '{title} · the deadline starts with the first participation.',
    'pt-BR': '{title} · o prazo começa na primeira participação.',
  },
  'rooms.extension.range': { en: 'Enter 1 to 1440 minutes.', 'pt-BR': 'Informe de 1 a 1440 minutos.' },
  'rooms.extension.done': {
    en: { one: 'Deadline extended by {count} minute.', other: 'Deadline extended by {count} minutes.' },
    'pt-BR': { one: 'Prazo ampliado em {count} minuto.', other: 'Prazo ampliado em {count} minutos.' },
  },
});
