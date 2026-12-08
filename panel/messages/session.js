// ── panel/messages/session.js
// Textos de panel/session.js, nas duas línguas (public/i18n.js).
SmartmeI18n.messages({
  'session.role.admin': { en: 'Admin', 'pt-BR': 'Chefe · administrador' },
  'session.role.observer': { en: 'Observer', 'pt-BR': 'Observador' },
  'session.events.connected': { en: 'Panel connected', 'pt-BR': 'Painel conectado' },
  'session.events.reconnecting': { en: 'Reconnecting…', 'pt-BR': 'Reconectando…' },
  // Pedido de entrada: a lista "Conexões pendentes" e o popup (panel/join-prompt.js).
  'session.request.server': { en: 'Server: {name}', 'pt-BR': 'Servidor: {name}' },
  'session.request.declaredIp': { en: 'Reported IP: {ip}', 'pt-BR': 'IP informado: {ip}' },
  'session.request.connectionIp': { en: 'Connection IP: {ip}', 'pt-BR': 'IP da conexão: {ip}' },
  'session.request.notInformed': { en: 'Not provided', 'pt-BR': 'Não informado' },
  'session.request.unavailable': { en: 'Unavailable', 'pt-BR': 'Indisponível' },
  'session.request.confirmCode': {
    en: 'I checked this code with the person responsible for the client',
    'pt-BR': 'Conferi este código com o responsável pelo cliente',
  },
  'session.request.rooms': { en: 'Authorize in these rooms', 'pt-BR': 'Autorizar nestas salas' },
  'session.request.noRooms': {
    en: 'You can create a room and authorize access later.',
    'pt-BR': 'Você pode criar uma sala e autorizar o acesso depois.',
  },
  'session.request.role': { en: 'Permission in the selected rooms', 'pt-BR': 'Permissão nas salas selecionadas' },
  'session.request.roleObserver': { en: 'Observer · read-only', 'pt-BR': 'Observador · somente leitura' },
  'session.request.roleSpeaker': {
    en: 'Can reply · when given a turn',
    'pt-BR': 'Pode responder · quando receber um turno',
  },
  'session.request.identityOnly': {
    en: 'With no rooms selected, you approve only the identity.',
    'pt-BR': 'Sem selecionar salas, você aprova somente a identidade.',
  },
  'session.request.approve': { en: 'Approve connection', 'pt-BR': 'Aprovar conexão' },
  'session.request.reject': { en: 'Reject', 'pt-BR': 'Recusar' },
  'session.request.none': { en: 'No clients waiting for approval.', 'pt-BR': 'Nenhum cliente aguardando aprovação.' },
});
