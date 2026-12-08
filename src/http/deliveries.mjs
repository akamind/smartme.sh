import { inputs, allowedKeys } from '../contracts.mjs';
import { route } from './router.mjs';
import { searchQuery } from './query.mjs';

const id = '([a-zA-Z0-9-]+)';
// Corpos do administrador: o identificador vem do caminho; o recibo é do receptor, não do humano.
const fieldsOf = Object.freeze({
  resolve: allowedKeys(inputs.resolveDelivery, { omit: ['delivery_id', 'receipt'] }),
  stop: allowedKeys(inputs.stopDeliveryConsumer, { omit: ['consumer_id'] }),
});

// Diário de entregas pelo painel (1.13, B03/B08; dona: F1): consulta com a coluna stage, reconciliação
// de incerteza e parada de consumidor, só para o administrador humano (o Store confere).
export function createDeliveryRoutes({ store, io }) {
  const { json, sessionBody } = io;
  return [
    route('GET', '/api/deliveries', ({ res, url, p }) =>
      json(res, 200, store.adminDeliveries(p, searchQuery(url, inputs.adminDeliveries))),
    ),
    route('POST', new RegExp(`^/api/deliveries/${id}/resolve$`), async ({ req, res, params: [deliveryId] }) => {
      const { input, principal } = await sessionBody(req, fieldsOf.resolve);
      return json(res, 200, store.resolveDelivery(principal, { ...input, delivery_id: deliveryId }));
    }),
    route('POST', new RegExp(`^/api/delivery-consumers/${id}/stop$`), async ({ req, res, params: [consumerId] }) => {
      const { input, principal } = await sessionBody(req, fieldsOf.stop);
      return json(res, 200, store.stopDeliveryConsumer(principal, { ...input, consumer_id: consumerId }));
    }),
  ];
}
