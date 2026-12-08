// Textos do núcleo (src/validation.mjs, src/config.mjs, src/env.mjs, src/http.mjs, src/http/io.mjs), nas
// duas línguas (src/i18n.mjs).
export default {
  'core.validation.length': {
    en: '{field}: enter between {min} and {max} characters.',
    'pt-BR': '{field}: informe entre {min} e {max} caracteres.',
  },
  'core.validation.range': {
    en: '{field}: value out of range {min}–{max}.',
    'pt-BR': '{field}: valor fora do intervalo {min}–{max}.',
  },
  'core.validation.boolean': { en: 'Enter true or false.', 'pt-BR': 'Informe verdadeiro ou falso.' },
  'core.validation.fields': { en: 'Unknown or invalid arguments.', 'pt-BR': 'Argumentos desconhecidos ou inválidos.' },
  'core.http.badAddress': { en: 'Invalid address.', 'pt-BR': 'Endereço inválido.' },
  'core.http.badOrigin': { en: 'Origin not allowed.', 'pt-BR': 'Origem não autorizada.' },
  'core.http.draining': {
    en: 'The service is restarting. Try again in a moment.',
    'pt-BR': 'O serviço está reiniciando. Tente de novo em instantes.',
  },
  'core.http.notFound': { en: 'Page not found.', 'pt-BR': 'Página não encontrada.' },
  'core.http.loginRequired': { en: 'Sign in to continue.', 'pt-BR': 'Faça login para continuar.' },
  'core.http.internal': { en: 'An internal error occurred.', 'pt-BR': 'Ocorreu uma falha interna.' },
  'core.config.originInvalid': {
    en: 'Missing or invalid origin: give scheme, host and port, like {example}.',
    'pt-BR': 'Origem ausente ou inválida: informe esquema, host e porta, como {example}.',
  },
  'core.config.originMissing': {
    en: 'Set SMARTME_ORIGIN (e.g. {example}).',
    'pt-BR': 'Defina SMARTME_ORIGIN (ex.: {example}).',
  },
  'core.config.originEnvInvalid': {
    en: 'Invalid SMARTME_ORIGIN: give scheme, host and port, like {example}.',
    'pt-BR': 'SMARTME_ORIGIN inválida: informe esquema, host e porta, como {example}.',
  },
  'core.config.originNotCanonical': {
    en: 'Non-canonical SMARTME_ORIGIN: use {origin} (no path, trailing slash, default port, query, fragment or credentials).',
    'pt-BR':
      'SMARTME_ORIGIN não canônica: use {origin} (sem caminho, barra final, porta padrão, consulta, fragmento ou credencial).',
  },
  'core.config.originHostCharacters': {
    en: 'Non-canonical SMARTME_ORIGIN: the host only accepts lowercase letters, digits, dot, hyphen, brackets and colons.',
    'pt-BR':
      'SMARTME_ORIGIN não canônica: o host só aceita letras minúsculas, dígitos, ponto, hífen, colchetes e dois-pontos.',
  },
  'core.config.retentionInvalid': {
    en: 'Invalid SMARTME_STARTUP_RETENTION_MS: give milliseconds, from 0 to 3600000.',
    'pt-BR': 'SMARTME_STARTUP_RETENTION_MS inválida: informe milissegundos, de 0 a 3600000.',
  },
  'core.config.languageInvalid': {
    en: 'Invalid SMARTME_LANG ({value}): use en or pt-BR.',
    'pt-BR': 'SMARTME_LANG inválida ({value}): use en ou pt-BR.',
  },
  'core.config.databaseRenamed': {
    en:
      'Database with a previous-version name at {previous}, without {file}. With the service stopped, rename the database ' +
      '(and the -wal/-shm files, if any) to {file}, or set SMARTME_DATABASE. Nothing was created.',
    'pt-BR':
      'Base com o nome de uma versão anterior em {previous}, sem {file}. Com o serviço parado, renomeie a base ' +
      '(e os -wal/-shm, se houver) para {file}, ou defina SMARTME_DATABASE. Nada foi criado.',
  },
};
