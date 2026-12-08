import { inputs } from '../../contracts.mjs';
import { msg } from '../../i18n.mjs';

// Convites para salas: enviar, consultar e responder.
export default [
  {
    name: 'invite_to_room',
    description: msg('mcp.tools.inviteToRoom'),
    input: inputs.inviteToRoom,
    read: false,
    idempotent: true,
    handle: ({ store, p }, a) => store.inviteToRoom(p, a),
  },
  {
    name: 'list_invitations',
    description: msg('mcp.tools.listInvitations'),
    input: inputs.listInvitations,
    read: true,
    handle: ({ store, p }, a) => store.listInvitations(p, a),
  },
  {
    name: 'respond_invitation',
    description: msg('mcp.tools.respondInvitation'),
    input: inputs.respondInvitation,
    read: false,
    idempotent: true,
    handle: ({ store, p }, a) => store.respondInvitation(p, a),
  },
];
