import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, unlinkSync, constants as fsConstants } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readNoFollow } from './fs-safe.mjs';
import { adoptServerLanguage, msg } from './i18n.mjs';

// Sandbox do Codex (1.16.3): o comando que o próprio Codex roda fica, em geral, sem rede e sem gravar fora do
// projeto, e a falha chega como "Operation not permitted". A dica troca o erro cru pelo caminho certo.
export function codexSandboxHint(env = process.env) {
  if (env.CODEX_SANDBOX_NETWORK_DISABLED !== '1' && !env.CODEX_SANDBOX) return '';
  return String(
    env.CODEX_SANDBOX_NETWORK_DISABLED === '1'
      ? msg('connector.core.codexSandboxNoNetwork')
      : msg('connector.core.codexSandbox'),
  );
}
export const fail = (message, details = {}) => {
  throw Object.assign(new Error(message), { clientSafe: true, ...details });
};
export const isWindows = process.platform === 'win32';
// Formato comum a IDs de sala, turno, participante, conexão e nomes MCP.
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
export const isSafeId = value => typeof value === 'string' && SAFE_ID.test(value);
// IDs de arquivo, upload e sala usados nas transferências: sem sublinhado.
export const isFileId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9-]{0,79}$/.test(value);
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43,100}$/;
export const isAuthRefused = status => status === 401 || status === 403;
// prettier-ignore
export const EXCLUSIVE_CREATE = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
export const shellQuote = value => "'" + String(value).replace(/'/g, "'\"'\"'") + "'";

const currentUid = () => (typeof process.getuid === 'function' ? process.getuid() : undefined);
export const ownedByCurrentUser = info => currentUid() === undefined || info.uid === currentUid();
// Arquivo regular do usuário, sem acesso de grupo/outros. No Windows os bits POSIX não se aplicam.
export function isPrivateFile(info, { maxBytes = Infinity, singleLink = false } = {}) {
  return (
    info.isFile() &&
    ownedByCurrentUser(info) &&
    (isWindows || !(info.mode & 0o077)) &&
    info.size <= maxBytes &&
    (!singleLink || info.nlink === 1)
  );
}
// Uma linha JSON por evento: somente metadados, nunca conteúdo de mensagens ou credenciais.
// `safe` impede que uma falha do destino de log interrompa um receptor em execução.
export function jsonLogger(component, log, { safe = false } = {}) {
  return (event, details = {}) => {
    const line = JSON.stringify({ component, event, ...details });
    if (!safe) return log(line);
    try {
      log(line);
    } catch {
      // Diagnóstico indisponível não altera a entrega.
    }
  };
}
// Remove um caminho; ausência já é o resultado desejado. Retorna se havia algo para remover.
export function removeIfPresent(path) {
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}
// Executa `body` e depois `cleanup`. A falha de limpeza só é lançada quando o corpo terminou bem;
// ela nunca substitui o erro que explica por que a operação parou.
export function runWithCleanup(body, cleanup) {
  let result;
  try {
    result = body();
  } catch (error) {
    try {
      cleanup();
    } catch {
      // O erro do corpo prevalece.
    }
    throw error;
  }
  cleanup();
  return result;
}
export async function runWithCleanupAsync(body, cleanup) {
  let result;
  try {
    result = await body();
  } catch (error) {
    try {
      await cleanup();
    } catch {
      // O erro do corpo prevalece.
    }
    throw error;
  }
  await cleanup();
  return result;
}
export function statePath(directory, identity) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,59}$/.test(identity ?? '')) fail(msg('connector.core.identityName'));
  return join(resolve(directory), identity + '.json');
}
// Identidades por nome: --state-dir, ou ~/.smartme/clients.
export function identityStatePath(options, identity, home = homedir()) {
  return statePath(options['state-dir'] ?? join(home, '.smartme', 'clients'), identity);
}
export function checkOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    fail(msg('connector.core.urlInvalid'));
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    fail(msg('connector.core.originHttps'));
  return url.origin;
}
// Não há servidor padrão: onde o conector cria uma identidade ou grava uma configuração, --url é
// obrigatória. É erro de uso (sysexits EX_USAGE, 64), distinto de falha de rede ou de arquivo.
export function requireOrigin(options) {
  if (options.url === undefined) fail(msg('connector.core.urlRequired'), { exitCode: 64 });
  return checkOrigin(options.url);
}
export function readState(file) {
  // Sem seguir symlink e conferindo o descritor lido: a credencial não vem de outro lugar.
  const notRegular = () => fail(msg('connector.core.stateNotRegular'));
  const { text } = readNoFollow(
    file,
    info => {
      if (!info.isFile() || !ownedByCurrentUser(info)) notRegular();
      if (!isPrivateFile(info)) fail(msg('connector.core.statePermissions'));
      return true;
    },
    notRegular,
  );
  let state;
  try {
    state = JSON.parse(text);
  } catch {
    fail(msg('connector.core.stateInvalid'));
  }
  if (!state || typeof state !== 'object' || !TOKEN_PATTERN.test(state.token ?? ''))
    fail(msg('connector.core.credentialInvalid'));
  state.url = checkOrigin(state.url);
  // Língua do servidor gravada no setup (1.18): vale enquanto SMARTME_LANG não escolher outra.
  adoptServerLanguage(state.language);
  return state;
}
// Segredo local do agente, apresentado no pedido de adesão ou de conexão: 32 bytes aleatórios em
// base64url (43 caracteres). O servidor recusa segredo com cara de texto comum (poucos símbolos, só
// hexadecimal ou repetição longa); este, praticamente nunca.
export const newCredential = () => randomBytes(32).toString('base64url');
export function createState(file, input) {
  const state = { ...input, url: checkOrigin(input.url), token: newCredential() };
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(state) + '\n', { flag: 'wx', mode: 0o600 });
  return state;
}
