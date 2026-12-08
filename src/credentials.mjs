// Um segredo de agente identifica uma só credencial. Ele é credencial como token de identidade de
// sessão (principals.token_hash, que inclui o de adesão aprovada), de pedido de adesão
// (join_requests.token_hash), de pedido de conexão (connection_requests.token_hash, que vira o
// control_hash na aprovação) e de conexão (control_hash, mesmo encerrada, e listen_hash enquanto
// existir). Pedido recusado ou expirado conta: o conector gera um segredo novo a cada pedido.
// Fica fora de src/store/ porque a adesão (Store) e o pedido de conexão (src/connections) a usam,
// e src/store/** só é importado pela fachada.
import { msg } from './i18n.mjs';

export function credentialInUse(store, hash) {
  return (
    !!store.get('SELECT 1 FROM principals WHERE token_hash=?', hash) ||
    !!store.get('SELECT 1 FROM join_requests WHERE token_hash=?', hash) ||
    !!store.get('SELECT 1 FROM connection_requests WHERE token_hash=?', hash) ||
    !!store.get('SELECT 1 FROM principal_connections WHERE control_hash=? OR listen_hash=?', hash, hash)
  );
}

// Segredo escolhido pelo cliente num pedido de adesão ou de conexão (já no formato base64url de 43 a
// 100 caracteres) com cara de texto comum: menos de 16 símbolos distintos (separador, repetição),
// só dígitos hexadecimais (um SHA-256 escrito em hex) ou o mesmo caractere mais de 8 vezes seguidas.
// O pedido é recusado: um pedido pendente faz a guarda de conteúdo recusar o próprio segredo, e um
// segredo comum assim bloquearia texto comum. O conector gera 32 bytes aleatórios em base64url (43
// caracteres); a chance de um deles cair aqui é menor que 3,5e-13 (conta em
// tests/content-guard-pending.test.mjs). Não vale para credencial já emitida nem para a consulta
// do estado do pedido.
const DISTINCT_MIN = 16,
  RUN_MAX = 8;
// A recusa diz qual pedido foi: adesão (POST /api/join) ou conexão. Texto na língua da instalação,
// fixado na carga: os dois pedidos chegam por Bearer, que já responde nela, e os testes comparam a string.
export const weakCredentialMessage = String(msg('services.credentials.weakConnection'));
export const weakJoinCredentialMessage = String(msg('services.credentials.weakJoin'));
export function weakCredential(token) {
  if (new Set(token).size < DISTINCT_MIN || /^[0-9A-Fa-f]+$/.test(token)) return true;
  let run = 1;
  for (let i = 1; i < token.length; i++) {
    run = token[i] === token[i - 1] ? run + 1 : 1;
    if (run > RUN_MAX) return true;
  }
  return false;
}

// Motivos do quadro `closed` do SSE de agentes (protocolo 2), na ordem publicada, e se são
// recuperáveis: o receptor volta sem credencial nem conexão nova (reativação no painel, renovação da
// listen pela control ou nova tentativa). O Store escolhe o motivo (streamClosure, em
// src/store/http-reads.mjs) e o manifesto publica as listas (src/discovery/notifications.mjs).
export const streamCloseReasons = Object.freeze({
  connection_revoked: false,
  connection_closed: false,
  credential_replaced: false,
  disabled: true,
  credential_expired: true,
  refused: true,
});
