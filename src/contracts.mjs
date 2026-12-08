// Fonte única da forma estática das entradas das operações (docs/ARQUITETURA.md §7).
//
// Contrato = tipo, tamanho, intervalo, enum, chaves permitidas, obrigatórios e descrição do campo,
// mais o rótulo que o Store usa nas mensagens ("Rótulo: informe entre 1 e 80 caracteres."; null
// quando o Store não mede o campo com str/integer). Onde Store e MCP aplicam valores diferentes, o
// contrato segue o Store. Regra que depende de estado, papel ou tempo fica no Store: o contrato
// publica o limite externo e o Store estreita (ex.: prazo futuro; prorrogação até 7200 s para
// agentes, que são os chamadores do MCP, e até 86400 s para o administrador humano no painel). Texto: o Store mede o mínimo após trim e o máximo bruto; o JSON Schema só
// expressa tamanho bruto — o schema anuncia, o Store aplica.
//
// O inputSchema do MCP é gerado daqui (toInputSchema). Onde o schema publicado ainda difere do
// que o Store aplica, a diferença fica explícita em legacySchema (etapa 2a: nenhum comportamento
// muda; tests/contracts.test.mjs fixa o inventário). Depende só de validation.mjs, errors.mjs e i18n.mjs
// (rótulos, descrições e recusas são msg() do catálogo src/messages/contracts.mjs).
//
// Consumo (Onda 2): readInput lê um campo com as mesmas mensagens do Store; checkKeys recusa
// chaves fora do contrato como fields(); allowedKeys dá a lista para fields() e sessionBody().
//
// Esta é a fachada: os construtores e formatos ficam em src/contracts/spec.mjs, os campos comuns em
// fields.mjs, as entradas por domínio em inputs-*.mjs (e, na 1.13, deliveries.mjs, requests.mjs e
// presence.mjs, com as listas fechadas de cada domínio), o inventário em legacy.mjs, a geração do
// schema e a leitura em schema.mjs e o catálogo de códigos de erro em errors.mjs.

import { identityInputs } from './contracts/inputs-identity.mjs';
import { activityInputs } from './contracts/inputs-activity.mjs';
import { directInputs } from './contracts/inputs-direct.mjs';
import { invitationInputs } from './contracts/inputs-invitations.mjs';
import { turnInputs } from './contracts/inputs-turns.mjs';
import { fileInputs } from './contracts/inputs-files.mjs';
import { messageInputs } from './contracts/inputs-messages.mjs';
import { roomInputs } from './contracts/inputs-rooms.mjs';
import { connectionInputs } from './contracts/inputs-connections.mjs';
import { adminInputs } from './contracts/inputs-admin.mjs';
import { deliveryInputs } from './contracts/deliveries.mjs';
import { requestInputs } from './contracts/requests.mjs';
import { presenceInputs } from './contracts/presence.mjs';

export { formats, text, int, bool, choice, list, shape, sha256, nullable, relabel } from './contracts/spec.mjs';
export { legacySchema } from './contracts/legacy.mjs';
export { toInputSchema, readInput, checkKeys, allowedKeys } from './contracts/schema.mjs';
export { errorCodes, codedError, notImplemented } from './contracts/errors.mjs';
export { deliveryContract } from './contracts/deliveries.mjs';
export { requestContract } from './contracts/requests.mjs';
export { presenceContract } from './contracts/presence.mjs';
export { fileContract } from './contracts/inputs-files.mjs';

// Ordem de `inputs`: as ferramentas MCP na ordem publicada (TOOL_ORDER), depois as operações
// só-HTTP (sem schema publicado): chaves do corpo na ordem das listas do HTTP, e o que o Store
// mede. Identificadores do caminho (/:id) ficam fora do contrato. Formatos que o Store confere
// além do tamanho (UUID de sessão, IP, caracteres de controle) continuam no Store.
const order = `whoami listRoomActivity setRoomActivity reportActivityCapability setNickname listContacts
  listDirectContacts sendDirectMessage listDirectMessages inviteToRoom listInvitations respondInvitation
  listPrivateActivity listResponseRequests dismissResponseRequest beginFileUpload getFileUpload listRoomFiles
  getRoomFile publishRoomFile readFileText listReplies listActivity configureRoom requestTurn skipTurn listRooms
  getRoom createRoom askQuestion claimTurn turnStatus sendMessage failTurn openDeliveryConsumer claimDeliveries
  reportDeliveryAttempt listDeliveries resolveDelivery stopDeliveryConsumer cancelResponseRequest reopenExecution
  setPresence closeConnection leaveRoom
  decideConnectionRequest revokeConnection setConnectionRoute assignExecutionConnection requestConnection
  connectionHeartbeat issueListenCredential closeSession controlRoom setMember createPrincipal updatePrincipal
  requestJoin decideJoin adminDeliveries reassignExecution executionEvents setConnectionRoom withdrawFile
  redactMessage redactDirectMessage createJoinInvite redactFile`
  .trim()
  .split(/\s+/);
export const inputs = ordered(order, [
  identityInputs,
  activityInputs,
  directInputs,
  invitationInputs,
  turnInputs,
  fileInputs,
  messageInputs,
  roomInputs,
  connectionInputs,
  adminInputs,
  deliveryInputs,
  requestInputs,
  presenceInputs,
]);
// Junta os domínios na ordem dada. Nome repetido entre domínios, ausente ou fora da ordem impede o
// carregamento (um espalhamento comum sobrescreveria em silêncio).
function ordered(names, groups) {
  const byName = new Map();
  for (const group of groups)
    for (const [name, contract] of Object.entries(group)) {
      // eslint-disable-next-line smartme/no-ui-text -- erro de programação na carga do módulo
      if (byName.has(name)) throw new Error(`Contrato repetido entre domínios: ${name}`);
      byName.set(name, contract);
    }
  const missing = names.filter(name => !byName.has(name)),
    extra = [...byName.keys()].filter(name => !names.includes(name));
  if (missing.length || extra.length || new Set(names).size !== names.length)
    // eslint-disable-next-line smartme/no-ui-text -- erro de programação na carga do módulo
    throw new Error(`Ordem de contratos inválida: faltam [${missing}], sobram [${extra}].`);
  return Object.freeze(Object.fromEntries(names.map(name => [name, byName.get(name)])));
}
