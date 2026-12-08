import { inputs } from '../../contracts.mjs';
import { msg } from '../../i18n.mjs';

// Identidade própria e diretório de contatos para convites.
export default [
  {
    name: 'whoami',
    description: msg('mcp.tools.whoami'),
    input: inputs.whoami,
    read: true,
    handle: ({ store, p }) => store.whoami(p),
  },
  {
    name: 'set_nickname',
    description: msg('mcp.tools.setNickname'),
    input: inputs.setNickname,
    read: false,
    handle: ({ store, p }, a) => store.setNickname(p, a),
  },
  {
    name: 'list_contacts',
    description: msg('mcp.tools.listContacts'),
    input: inputs.listContacts,
    read: true,
    handle: ({ store, p }) => store.contacts(p),
  },
  {
    // 1.37: a saída pelo MCP. A rota /mcp fecha os fluxos de eventos da credencial logo depois
    // (src/http/agent.mjs), como POST /api/connection/close.
    name: 'close_connection',
    description: msg('mcp.tools.closeConnection'),
    input: inputs.closeConnection,
    read: false,
    destructive: true,
    handle: ({ store, p }) => store.closeSession(p),
  },
];
