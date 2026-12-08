import { inputs } from '../../contracts.mjs';
import { msg } from '../../i18n.mjs';

// Diário de entregas (1.13, B03/B05): consumidor, tentativa exclusiva, relato e reconciliação.
// O trabalho chega por aqui; o SSE protocolo 3 só avisa que há entregas prontas.
export default [
  {
    name: 'open_delivery_consumer',
    description: msg('mcp.tools.openDeliveryConsumer'),
    input: inputs.openDeliveryConsumer,
    read: false,
    idempotent: true,
    handle: ({ store, p }, a) => store.openDeliveryConsumer(p, a),
  },
  {
    name: 'claim_deliveries',
    description: msg('mcp.tools.claimDeliveries'),
    input: inputs.claimDeliveries,
    read: false,
    handle: ({ store, p }, a) => store.claimDeliveries(p, a),
  },
  {
    name: 'report_delivery_attempt',
    description: msg('mcp.tools.reportDeliveryAttempt'),
    input: inputs.reportDeliveryAttempt,
    read: false,
    idempotent: true,
    handle: ({ store, p }, a) => store.reportDeliveryAttempt(p, a),
  },
  {
    name: 'list_deliveries',
    description: msg('mcp.tools.listDeliveries'),
    input: inputs.listDeliveries,
    read: true,
    idempotent: true,
    handle: ({ store, p }, a) => store.listDeliveries(p, a),
  },
  {
    name: 'resolve_delivery',
    description: msg('mcp.tools.resolveDelivery'),
    input: inputs.resolveDelivery,
    read: false,
    idempotent: true,
    destructive: true,
    handle: ({ store, p }, a) => store.resolveDelivery(p, a),
  },
  {
    name: 'stop_delivery_consumer',
    description: msg('mcp.tools.stopDeliveryConsumer'),
    input: inputs.stopDeliveryConsumer,
    read: false,
    idempotent: true,
    destructive: true,
    handle: ({ store, p }, a) => store.stopDeliveryConsumer(p, a),
  },
];
