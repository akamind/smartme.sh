import { inputs, allowedKeys } from '../contracts.mjs';
import { route } from './router.mjs';
import { searchQuery } from './query.mjs';

const id = '([a-zA-Z0-9-]+)';
const fieldsOf = Object.freeze({
  reassign: allowedKeys(inputs.reassignExecution),
  reopen: allowedKeys(inputs.reopenExecution),
  cancel: allowedKeys(inputs.cancelResponseRequest, { omit: ['response_request_id'] }),
  connectionRoom: allowedKeys(inputs.setConnectionRoom),
});

// Ciclo do pedido e da execução pelo painel (1.13, B01; dona: F2): reassociar, reabrir, histórico,
// cancelar e escopo de salas da conexão, só para o administrador humano (o Store confere).
export function createExecutionRoutes({ store, io }) {
  const { json, sessionBody } = io;
  return [
    route('POST', '/api/executions/reassign', async ({ req, res }) => {
      const { input, principal } = await sessionBody(req, fieldsOf.reassign);
      return json(res, 200, store.reassignExecution(principal, input));
    }),
    route('POST', '/api/executions/reopen', async ({ req, res }) => {
      const { input, principal } = await sessionBody(req, fieldsOf.reopen);
      return json(res, 200, store.reopenExecution(principal, input));
    }),
    route('GET', '/api/executions/events', ({ res, url, p }) =>
      json(res, 200, store.executionEvents(p, searchQuery(url, inputs.executionEvents))),
    ),
    route('POST', new RegExp(`^/api/response-requests/${id}/cancel$`), async ({ req, res, params: [requestId] }) => {
      const { input, principal } = await sessionBody(req, fieldsOf.cancel);
      return json(res, 200, store.cancelResponseRequest(principal, { ...input, response_request_id: requestId }));
    }),
    route('POST', new RegExp(`^/api/connections/${id}/rooms$`), async ({ req, res, params: [connectionId] }) => {
      const { input, principal } = await sessionBody(req, fieldsOf.connectionRoom);
      return json(res, 200, store.setConnectionRoom(principal, connectionId, input));
    }),
  ];
}
