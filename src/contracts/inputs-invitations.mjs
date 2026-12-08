// Entradas de convites para salas (src/mcp/tools/invitations.mjs).
import { text, choice, relabel, operation } from './spec.mjs';
import { checkedRoomId, requestKey } from './fields.mjs';
import { msg } from '../i18n.mjs';

export const invitationInputs = Object.freeze({
  inviteToRoom: operation(
    'invite_to_room',
    {
      room_id: checkedRoomId,
      recipient_id: text(msg('contracts.labels.recipient'), 80, {
        description: msg('contracts.invitations.recipientId'),
      }),
      role: choice(['speaker', 'observer'], { message: msg('contracts.refusals.invitationRole') }),
      note: text(msg('contracts.labels.invitationNote'), 500, { min: 0 }),
      request_key: relabel(requestKey, msg('contracts.labels.invitationKey')),
    },
    ['room_id', 'recipient_id', 'role', 'request_key'],
  ),
  listInvitations: operation('list_invitations', {
    invitation_id: text(msg('contracts.labels.invitation'), 80, {
      description: msg('contracts.invitations.invitationId'),
    }),
  }),
  respondInvitation: operation(
    'respond_invitation',
    {
      invitation_id: text(msg('contracts.labels.invitation'), 80, {
        description: msg('contracts.invitations.invitationId'),
      }),
      decision: choice(['accept', 'decline', 'cancel'], { message: msg('contracts.refusals.invitationDecision') }),
      request_key: relabel(requestKey, msg('contracts.labels.decisionKey')),
    },
    ['invitation_id', 'decision', 'request_key'],
  ),
});
