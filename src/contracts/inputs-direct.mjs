// Entradas de mensagens diretas e da trilha privada (src/mcp/tools/direct.mjs).
import { text, int, operation } from './spec.mjs';
import { requestKey, cursor } from './fields.mjs';
import { msg } from '../i18n.mjs';

export const directInputs = Object.freeze({
  listDirectContacts: operation('list_direct_contacts', {}),
  sendDirectMessage: operation(
    'send_direct_message',
    {
      recipient_id: text(msg('contracts.labels.contact'), 80, { description: msg('contracts.direct.recipientId') }),
      body: text(msg('contracts.labels.directMessage'), 4000, { description: msg('contracts.direct.body') }),
      request_key: requestKey,
    },
    ['recipient_id', 'body', 'request_key'],
  ),
  listDirectMessages: operation(
    'list_direct_messages',
    {
      peer_id: text(msg('contracts.labels.contact'), 80, { description: msg('contracts.direct.peerId') }),
      after_id: cursor('Cursor'),
      limit: int(msg('contracts.labels.limit'), 1, 100),
    },
    ['peer_id'],
  ),
  listPrivateActivity: operation('list_private_activity', { after_id: cursor(msg('contracts.labels.privateCursor')) }),
});
