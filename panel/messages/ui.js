// ── panel/messages/ui.js
// Textos de panel/ui.js, nas duas línguas (public/i18n.js).
SmartmeI18n.messages({
  'ui.notInformed': { en: 'Not provided', 'pt-BR': 'Não informado' },
  'ui.origin.project': { en: 'Project: {path}', 'pt-BR': 'Projeto: {path}' },
  'ui.origin.session': { en: 'Session: {id}', 'pt-BR': 'Sessão: {id}' },
  'ui.origin.profile': { en: 'Profile: {profile}', 'pt-BR': 'Perfil: {profile}' },
  'ui.signal.none': { en: 'None since the server started', 'pt-BR': 'Nenhum nesta execução do servidor' },
  'ui.runtime.unknown': {
    en: 'Receiver state not reported by the server.',
    'pt-BR': 'Estado do receptor não informado pelo servidor.',
  },
  'ui.runtime.sseConnected': { en: 'SSE receiver connected', 'pt-BR': 'Receptor SSE conectado' },
  'ui.runtime.sseDisconnected': { en: 'SSE receiver disconnected', 'pt-BR': 'Receptor SSE desconectado' },
  'ui.runtime.connections': {
    en: { one: '{count} connection', other: '{count} connections' },
    'pt-BR': { one: '{count} conexão', other: '{count} conexões' },
  },
  'ui.runtime.lastSignal': { en: 'Last SSE signal: {time}', 'pt-BR': 'Último sinal SSE: {time}' },
  'ui.runtime.lastMcp': { en: 'Last MCP access: {time}', 'pt-BR': 'Último acesso MCP: {time}' },
  'ui.date.unavailable': { en: 'Date unavailable', 'pt-BR': 'Data indisponível' },
  'ui.toast.fallback': { en: 'Could not complete.', 'pt-BR': 'Não foi possível concluir.' },
  'ui.error.unexpectedFormat': {
    en: 'The server replied in an unexpected format (HTTP {status}). Reload the page and try again.',
    'pt-BR': 'O servidor respondeu em um formato inesperado (HTTP {status}). Recarregue a página e tente novamente.',
  },
  'ui.error.unavailable': {
    en: 'The server is unavailable right now (HTTP {status}). Try again in a moment.',
    'pt-BR': 'O servidor está indisponível no momento (HTTP {status}). Tente novamente em instantes.',
  },
  'ui.error.refused': {
    en: 'The server refused the request (HTTP {status}).',
    'pt-BR': 'O servidor recusou o pedido (HTTP {status}).',
  },
  'ui.error.offline': {
    en: 'No connection to the server. Check the network and try again.',
    'pt-BR': 'Sem conexão com o servidor. Verifique a rede e tente novamente.',
  },
});
