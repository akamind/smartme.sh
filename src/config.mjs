// Configuração lida do ambiente pelos pontos de entrada (server.mjs e scripts/). Do projeto importa só
// src/i18n.mjs (fundação): vale para o servidor, o worker, o adaptador STDIO, o bootstrap e os testes.
import { defaultLanguage, languages, msg } from './i18n.mjs';

// sysexits EX_CONFIG: configuração ausente ou inválida. As unidades do systemd têm
// RestartPreventExitStatus=78, então o serviço não fica reiniciando com o ambiente errado.
export const EX_CONFIG = 78;
const originExample = 'https://smartme.exemplo.com';

// message: texto ou msg() de src/i18n.mjs (sai na língua do servidor).
export class ConfigError extends Error {
  name = 'ConfigError';
  constructor(message) {
    super(String(message));
  }
}

// Origem pública do serviço na forma canônica (esquema http ou https, host e porta; sem caminho,
// credenciais, consulta ou fragmento). É o valor comparado byte a byte com o cabeçalho Origin de
// cada pedido e a base das URLs públicas da descoberta.
export function parseOrigin(value) {
  let url = null;
  try {
    if (typeof value === 'string' && value) url = new URL(value);
  } catch {
    // Inválida: tratada abaixo junto com a ausente.
  }
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:'))
    throw new ConfigError(msg('core.config.originInvalid', { example: originExample }));
  return url.origin;
}

// Forma canônica, a mesma que o deploy/render.mjs exige: o texto é exatamente `new URL(v).origin`
// (host em minúsculas, porta só se não for a padrão; sem caminho, barra final, consulta, fragmento
// ou credencial) e o host só tem letras minúsculas, dígitos, ponto, hífen, colchetes e dois-pontos.
const canonicalHost = /^[a-z0-9.\-[\]:]+$/;

// SMARTME_ORIGIN é obrigatória: sem ela o serviço não sabe que Origin aceitar nem que URL anunciar.
// canonical: recusa também a forma não canônica em vez de canonicalizar em silêncio (o servidor,
// 1.13); a mensagem sugere a forma canônica, que nunca contém a credencial de uma URL com usuário.
export function originFromEnv(env = process.env, { canonical = false } = {}) {
  if (!env.SMARTME_ORIGIN) throw new ConfigError(msg('core.config.originMissing', { example: originExample }));
  let origin;
  try {
    origin = parseOrigin(env.SMARTME_ORIGIN);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    throw new ConfigError(msg('core.config.originEnvInvalid', { example: originExample }));
  }
  if (canonical && env.SMARTME_ORIGIN !== origin)
    throw new ConfigError(msg('core.config.originNotCanonical', { origin }));
  if (canonical && !canonicalHost.test(new URL(origin).host))
    throw new ConfigError(msg('core.config.originHostCharacters'));
  return origin;
}

// Orçamento da poda antes do listen (B17, 1.13): SMARTME_STARTUP_RETENTION_MS em milissegundos, de 0 a
// 1 hora; ausente ou vazia vale 10 s. Com 0 o servidor escuta já e toda a poda corre depois.
const defaultStartupRetentionMs = 10000;
export function startupRetentionMsFromEnv(env = process.env) {
  const value = env.SMARTME_STARTUP_RETENTION_MS;
  if (value === undefined || value === '') return defaultStartupRetentionMs;
  if (!/^\d{1,7}$/.test(value) || Number(value) > 3600000) throw new ConfigError(msg('core.config.retentionInvalid'));
  return Number(value);
}

// Língua da instalação (1.18): SMARTME_LANG, en ou pt-BR. Ausente ou vazia vale pt-BR, a língua das
// instalações anteriores (atualizar não muda a língua de ninguém); o modelo público traz en. Os textos
// para agentes (MCP, recusas, /llms.txt, skills, conector) e os registros saem nela; o painel usa a do
// navegador ou a escolhida no seletor.
export function languageFromEnv(env = process.env) {
  const value = env.SMARTME_LANG;
  if (value === undefined || value === '') return defaultLanguage;
  if (!languages.includes(value))
    throw new ConfigError(msg('core.config.languageInvalid', { value: String(value).slice(0, 40) }));
  return value;
}

// Pontos de entrada: o valor lido, ou uma linha em stderr e saída EX_CONFIG.
export function requireConfig(read) {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(error.message);
    process.exit(EX_CONFIG);
  }
}
export const requireOrigin = (env = process.env, options) => requireConfig(() => originFromEnv(env, options));
