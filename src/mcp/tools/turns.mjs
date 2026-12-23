import { inputs } from '../../contracts.mjs';
import { msg } from '../../i18n.mjs';

// Licenças e execuções: pedidos de resposta, turnos legados e falhas.
export default [
  {
    name: 'list_response_requests',
    description: msg('mcp.tools.listResponseRequests'),
    input: inputs.listResponseRequests,
    read: true,
    handle: ({ store, p }, a) => store.listResponseRequests(p, a),
  },
  {
    name: 'dismiss_response_request',
    description: msg('mcp.tools.dismissResponseRequest'),
    input: inputs.dismissResponseRequest,
    read: false,
    idempotent: true,
    handle: ({ store, p }, a) => store.dismissResponseRequest(p, a),
  },
  {
    name: 'request_turn',
    description: msg('mcp.tools.requestTurn'),
    input: inputs.requestTurn,
    read: false,
    handle: ({ store, p }, a) => store.requestTurn(p, a.room_id, a),
  },
  {
    name: 'skip_turn',
    description: msg('mcp.tools.skipTurn'),
    input: inputs.skipTurn,
    read: false,
    handle: ({ store, p }, a) => store.skipTurn(p, a),
  },
  {
    name: 'claim_turn',
    description: msg('mcp.tools.claimTurn'),
    input: inputs.claimTurn,
    read: false,
    handle: ({ store, p }, a) =>
      store.claimTurn(p, a.room_id ?? null, {
        includeContext: a.include_context ?? true,
        responseRequestId: a.response_request_id ?? null,
        license: a.license ?? 'token',
      }),
  },
  {
    name: 'turn_status',
    description: msg('mcp.tools.turnStatus'),
    input: inputs.turnStatus,
    read: true,
    handle: ({ store, p }, a) => store.turnStatus(p, a.turn_id, a.turn_token, a.expected_dispatch_seq),
  },
  {
    name: 'fail_turn',
    description: msg('mcp.tools.failTurn'),
    input: inputs.failTurn,
    read: false,
    handle: ({ store, p }, a) => store.failTurn(p, a.turn_id, a.turn_token, a.error, a.expected_dispatch_seq),
  },
];
