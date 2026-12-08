import { inputs } from '../../contracts.mjs';
import { msg } from '../../i18n.mjs';

// Ciclo do pedido e da execução (1.13, B01): cancelar o próprio pedido e reabrir a própria execução.
// Reassociar e ampliar escopo são só do administrador humano, pelo HTTP.
export default [
  {
    name: 'cancel_response_request',
    description: msg('mcp.tools.cancelResponseRequest'),
    input: inputs.cancelResponseRequest,
    read: false,
    idempotent: true,
    destructive: true,
    handle: ({ store, p }, a) => store.cancelResponseRequest(p, a),
  },
  {
    name: 'reopen_execution',
    description: msg('mcp.tools.reopenExecution'),
    input: inputs.reopenExecution,
    read: false,
    handle: ({ store, p }, a) => store.reopenExecution(p, a),
  },
];
