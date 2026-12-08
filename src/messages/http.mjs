// Textos de src/http/** e src/files-http.mjs, nas duas línguas (src/i18n.mjs).
export default {
  'http.request.notFound': { en: 'Resource not found.', 'pt-BR': 'Recurso não encontrado.' },
  'http.request.sendJson': { en: 'Send JSON.', 'pt-BR': 'Envie JSON.' },
  'http.request.timeout': {
    en: 'Timed out while receiving the request. Try again.',
    'pt-BR': 'Tempo esgotado ao receber a requisição. Tente novamente.',
  },
  'http.request.tooLarge': { en: 'Message too large.', 'pt-BR': 'Mensagem muito grande.' },
  'http.request.interrupted': {
    en: 'The request was interrupted before the end.',
    'pt-BR': 'A requisição foi interrompida antes do fim.',
  },
  'http.request.invalidJson': { en: 'Invalid JSON.', 'pt-BR': 'JSON inválido.' },
  'http.request.sendJsonObject': { en: 'Send a JSON object.', 'pt-BR': 'Envie um objeto JSON.' },
  'http.request.csrf': { en: 'Reload the page and try again.', 'pt-BR': 'Atualize a página e tente novamente.' },
  'http.request.fieldsNotAllowed': {
    en: 'Some fields are not allowed in this operation.',
    'pt-BR': 'Há campos não permitidos nesta operação.',
  },
  'http.request.invalidCursor': { en: 'Invalid cursor.', 'pt-BR': 'Cursor inválido.' },
  'http.request.authRequired': { en: 'Authentication required.', 'pt-BR': 'Autenticação necessária.' },
  'http.files.octetStream': {
    en: 'Send the bytes as application/octet-stream.',
    'pt-BR': 'Envie os bytes como application/octet-stream.',
  },
  'http.files.contentLength': {
    en: 'Invalid Content-Length: send exactly the {size} bytes reserved for this upload.',
    'pt-BR': 'Content-Length inválido: envie exatamente os {size} bytes reservados neste upload.',
  },
  'http.files.unavailable': { en: 'File transfer unavailable.', 'pt-BR': 'Transferência de arquivos indisponível.' },
  'http.files.notFound': { en: 'File resource not found.', 'pt-BR': 'Recurso de arquivo não encontrado.' },
  'http.agent.mcpPostOnly': {
    en: 'This MCP serves JSON responses over POST.',
    'pt-BR': 'Este MCP oferece respostas JSON por POST.',
  },
  'http.agent.mcpVersion': { en: 'Unsupported MCP version.', 'pt-BR': 'Versão MCP não suportada.' },
  'http.agent.mcpAccept': {
    en: 'Accept must include application/json and text/event-stream.',
    'pt-BR': 'Accept deve incluir application/json e text/event-stream.',
  },
  'http.agent.requestFieldsNotAllowed': {
    en: 'Some fields are not allowed in this request.',
    'pt-BR': 'Há campos não permitidos nesta solicitação.',
  },
  'http.agent.closeOwnSession': {
    en: 'Closing only accepts your own session.',
    'pt-BR': 'O encerramento aceita somente a própria sessão.',
  },
  'http.events.consumerRequired': {
    en: 'Give the delivery ledger consumer (consumer).',
    'pt-BR': 'Informe o consumidor do diário (consumer).',
  },
  'http.events.consumerStopped': { en: 'Consumer stopped.', 'pt-BR': 'Consumidor parado.' },
  'http.events.protocolVersion': {
    en: 'Unsupported events protocol version.',
    'pt-BR': 'Versão do protocolo de eventos não suportada.',
  },
  'http.fields.password': { en: 'Password', 'pt-BR': 'Senha' },
  'http.fields.username': { en: 'Username', 'pt-BR': 'Usuário' },
  'http.login.tooManyAttempts': {
    en: 'Too many attempts. Wait fifteen minutes.',
    'pt-BR': 'Muitas tentativas. Aguarde quinze minutos.',
  },
  'http.login.busy': { en: 'Wait a moment and try again.', 'pt-BR': 'Aguarde um momento e tente novamente.' },
  'http.login.invalid': { en: 'Invalid username or password.', 'pt-BR': 'Usuário ou senha inválidos.' },
  'http.rooms.activityRoom': {
    en: 'The activity signal must belong to the room in the route.',
    'pt-BR': 'O sinal de atividade precisa pertencer à sala da rota.',
  },
};
