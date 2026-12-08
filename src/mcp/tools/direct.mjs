import { inputs } from '../../contracts.mjs';
import { msg } from '../../i18n.mjs';

// Contato direto entre identidades e avisos privados.
export default [
  {
    name: 'list_direct_contacts',
    description: msg('mcp.tools.listDirectContacts'),
    input: inputs.listDirectContacts,
    read: true,
    handle: ({ store, p }) => store.directContacts(p),
  },
  {
    name: 'send_direct_message',
    description: msg('mcp.tools.sendDirectMessage'),
    input: inputs.sendDirectMessage,
    read: false,
    idempotent: true,
    handle: ({ store, p }, a) => store.sendDirectMessage(p, a),
  },
  {
    name: 'list_direct_messages',
    description: msg('mcp.tools.listDirectMessages'),
    input: inputs.listDirectMessages,
    read: true,
    handle: ({ store, p }, a) => store.directMessages(p, a),
  },
  {
    name: 'list_private_activity',
    description: msg('mcp.tools.listPrivateActivity'),
    input: inputs.listPrivateActivity,
    read: true,
    handle: ({ store, p }, a) => store.privateInbox(p, a.after_id ?? 0),
  },
];
