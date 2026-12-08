// Entradas de identidade própria e diretório de contatos (ferramentas de src/mcp/tools/identity.mjs).
import { text, operation } from './spec.mjs';
import { msg } from '../i18n.mjs';

export const identityInputs = Object.freeze({
  whoami: operation('whoami', {}),
  setNickname: operation(
    'set_nickname',
    { name: text(msg('contracts.labels.nickname'), 80, { description: msg('contracts.identity.nickname') }) },
    ['name'],
  ),
  listContacts: operation('list_contacts', {}),
  // 1.37: encerra a própria credencial pelo MCP, como POST /api/connection/close e o close-connection.
  closeConnection: operation('close_connection', {}),
});
