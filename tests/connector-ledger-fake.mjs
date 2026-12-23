// smartme.sh simulado com o diário de entregas da 1.13 (contrato: docs/CLIENT-CONTRACT.md,
// src/contracts/deliveries.mjs) para os testes do conector (F4): manifesto, whoami, as ferramentas do
// diário e o SSE protocolo 3, cujos quadros o teste empurra. Ferramentas de sala (get_room etc.)
// vêm de `tools`; o resto falha alto. Nada aqui toca globais (fetch, timers): tudo é injetado.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export const ORIGIN = 'https://smartme.example.test';
export const tick = () => new Promise(resolve => setImmediate(resolve));
// Espera por estado observável sem timers globais (outros arquivos simulam setTimeout e Date).
export async function until(predicate, label) {
  for (let i = 0; i < 20000; i++) {
    if (predicate()) return;
    await tick();
  }
  assert.fail('não aconteceu: ' + label);
}
export const frame = (event, data) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
// Fluxo SSE aberto até o teste encerrá-lo (ou o cliente cancelar), como o servidor real.
export function liveStream(signal, text = '') {
  let controller,
    open = true;
  const finish = () => {
    if (!open) return;
    open = false;
    controller.close();
  };
  const body = new ReadableStream({
    start(c) {
      controller = c;
      if (text) c.enqueue(new TextEncoder().encode(text));
    },
    cancel() {
      open = false;
    },
  });
  signal?.addEventListener('abort', finish, { once: true });
  return {
    response: new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }),
    push: chunk => open && controller.enqueue(new TextEncoder().encode(chunk)),
    end: finish,
    isOpen: () => open,
  };
}
const toolResult = (id, out) => ({
  jsonrpc: '2.0',
  id,
  result: { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out },
});
const toolError = (id, code, extra = {}) => ({
  jsonrpc: '2.0',
  id,
  result: {
    isError: true,
    content: [{ type: 'text', text: 'Recusado: ' + code }],
    structuredContent: { error: { code, ...extra } },
  },
});
class ToolError extends Error {
  constructor(code, extra) {
    super(code);
    this.code = code;
    this.extra = extra;
  }
}
export const refuse = (code, extra = {}) => {
  throw new ToolError(code, extra);
};

// Diário em memória: consumidores, entregas e tentativas com as transições do contrato.
function ledgerTools(smartme) {
  const consumerView = consumer => ({
    id: consumer.id,
    name: consumer.name,
    kind: consumer.kind,
    state: consumer.state,
    connection_id: smartme.identity.connection?.id ?? null,
    generation: smartme.identity.connection?.generation ?? null,
    after_id: consumer.after_id,
    private_after_id: consumer.private_after_id,
    outcome_after_id: 0,
    filters: {},
    runtime_state: 'unknown',
    backlog: smartme.backlog(consumer.id),
    created_at: 1,
  });
  return {
    open_delivery_consumer(args) {
      let consumer = [...smartme.consumers.values()].find(item => item.name === args.name);
      const created = !consumer;
      if (!consumer) {
        consumer = {
          id: randomUUID(),
          name: args.name,
          kind: args.kind ?? 'other',
          state: 'active',
          after_id: args.start === 'cursor' ? (args.after_id ?? 0) : 1000,
          private_after_id: args.start === 'cursor' ? (args.private_after_id ?? 0) : 1000,
        };
        smartme.consumers.set(consumer.id, consumer);
      }
      return { consumer: consumerView(consumer), created };
    },
    claim_deliveries(args) {
      const consumer = smartme.consumers.get(args.consumer_id) ?? refuse('consumer_not_found');
      if (consumer.state !== 'active') refuse('consumer_stopped');
      if (smartme.draining) return { attempt: null, reason: 'draining', retry_after_ms: 5000, backlog: {} };
      if ([...smartme.attempts.values()].some(item => item.consumer_id === consumer.id && item.state === 'open'))
        return { attempt: null, reason: 'attempt_open', retry_after_ms: 3000, backlog: {} };
      // retry_wait espera o backoff do servidor (5 s ou mais): aqui só volta com smartme.retryDue.
      const ready = smartme.deliveries
        .filter(
          item =>
            item.consumer_id === consumer.id &&
            (item.state === 'queued' || (smartme.retryDue && item.state === 'retry_wait')),
        )
        .slice(0, args.max_items ?? 10);
      if (!ready.length) return { attempt: null, reason: 'empty', backlog: smartme.backlog(consumer.id) };
      const attempt = {
        id: randomUUID(),
        consumer_id: consumer.id,
        instance_id: args.instance_id,
        items: ready.map(item => item.delivery_id),
        state: 'open',
        max_items: args.max_items,
      };
      smartme.attempts.set(attempt.id, attempt);
      for (const item of ready) item.state = 'dispatching';
      return {
        attempt: {
          id: attempt.id,
          consumer_id: consumer.id,
          lease_expires_at: 2000000,
          items: ready.map(item => ({ ...item.item, delivery_id: item.delivery_id, attempts: item.attempts })),
        },
        backlog: smartme.backlog(consumer.id),
        materialized: 0,
      };
    },
    report_delivery_attempt(args) {
      const attempt = smartme.attempts.get(args.attempt_id) ?? refuse('attempt_not_found');
      if (attempt.instance_id !== args.instance_id) refuse('attempt_holder_mismatch');
      const signature = JSON.stringify(args);
      if (attempt.state !== 'open') {
        if (attempt.signature === signature) return { attempt: { id: attempt.id, state: 'reported' }, duplicate: true };
        refuse('attempt_already_reported');
      }
      if ((args.outcome === 'accepted' || args.accepted_ids) && !args.evidence) refuse('invalid_evidence');
      if (args.not_sent_ids && !smartme.notSentIds)
        refuse('invalid_arguments', { field: 'arguments', expected_type: 'object' });
      attempt.state = 'reported';
      attempt.signature = signature;
      attempt.report = args;
      const accepted = args.outcome === 'accepted' ? attempt.items : (args.accepted_ids ?? []);
      for (const id of attempt.items) {
        const delivery = smartme.deliveries.find(item => item.delivery_id === id);
        if (accepted.includes(id)) Object.assign(delivery, { state: 'accepted', evidence: args.evidence });
        else if (args.not_sent_ids?.includes(id)) delivery.state = 'queued';
        else if (args.outcome === 'uncertain') delivery.state = 'uncertain';
        else if (args.error_code === 'delivery_deferred') delivery.state = 'queued';
        else if (args.error_code === 'inapplicable') delivery.state = 'cancelled';
        else {
          delivery.state = 'retry_wait';
          delivery.attempts++;
        }
        if (args.receipt && accepted.includes(id)) delivery.receipt = args.receipt;
      }
      return {
        attempt: { id: attempt.id, state: 'reported', outcome: args.outcome, late: false },
        deliveries: attempt.items.map(id => ({
          id,
          state: smartme.deliveries.find(item => item.delivery_id === id).state,
        })),
      };
    },
    list_deliveries(args) {
      if (!args.consumer_id) return { consumers: [...smartme.consumers.values()].map(consumerView) };
      return {
        deliveries: smartme.deliveries
          .filter(item => item.consumer_id === args.consumer_id && (!args.state || item.state === args.state))
          .map(item => ({ id: item.delivery_id, event_key: item.item.event_key, state: item.state })),
        next_cursor: null,
      };
    },
    resolve_delivery(args) {
      const delivery =
        smartme.deliveries.find(item => item.delivery_id === args.delivery_id) ?? refuse('delivery_not_found');
      if (delivery.state !== 'uncertain') refuse('delivery_not_resolvable');
      delivery.state = { mark_accepted: 'accepted', requeue: 'queued', abandon: 'cancelled' }[args.decision];
      return { delivery: { id: delivery.delivery_id, state: delivery.state } };
    },
  };
}

// identity: o whoami; ledger: o manifesto anuncia o diário (true), não anuncia (false) ou falha (null);
// notSentIds: o relato aceita not_sent_ids (1.40).
export function fakeLedgerSmartme({ identity, ledger = true, notSentIds = true, tools = {}, p2 } = {}) {
  const smartme = {
    identity,
    ledger,
    notSentIds,
    draining: false,
    retryDue: false,
    calls: [],
    paths: [],
    consumers: new Map(),
    deliveries: [],
    attempts: new Map(),
    streams: [],
    p2Streams: [],
    backlog(consumerId) {
      const count = state =>
        smartme.deliveries.filter(item => item.consumer_id === consumerId && item.state === state).length;
      return {
        queued: count('queued'),
        retry_wait: count('retry_wait'),
        dispatching: count('dispatching'),
        uncertain: count('uncertain'),
      };
    },
    // Entrega pronta para o consumidor (o primeiro, se não informado): item sem corpo, como no claim.
    queue(item, consumerId = [...smartme.consumers.keys()][0]) {
      const delivery = { delivery_id: randomUUID(), consumer_id: consumerId, state: 'queued', attempts: 0, item };
      smartme.deliveries.push(delivery);
      return delivery.delivery_id;
    },
    push(event, data) {
      for (const stream of smartme.streams) stream.push(frame(event, data));
    },
    ready(consumerId = [...smartme.consumers.keys()][0]) {
      smartme.push('delivery_ready', { queued: smartme.backlog(consumerId).queued, retry_due: 0 });
    },
    // Consumidor criado direto no servidor simulado (como uma execução anterior), e uma tentativa aberta.
    consumer(name = 'test-consumer') {
      return ledgerHandlers.open_delivery_consumer({ name }).consumer.id;
    },
    openAttempt(deliveryIds, instanceId) {
      const consumerId = smartme.deliveries.find(item => item.delivery_id === deliveryIds[0]).consumer_id,
        attempt = {
          id: randomUUID(),
          consumer_id: consumerId,
          instance_id: instanceId,
          items: deliveryIds,
          state: 'open',
        };
      smartme.attempts.set(attempt.id, attempt);
      for (const id of deliveryIds) smartme.deliveries.find(item => item.delivery_id === id).state = 'dispatching';
      return attempt.id;
    },
    reports: () => [...smartme.attempts.values()].filter(item => item.report).map(item => item.report),
    claims: () => smartme.calls.filter(call => call.name === 'claim_deliveries'),
  };
  const ledgerHandlers = ledgerTools(smartme);
  const handlers = {
    whoami: () => smartme.identity,
    set_presence: args => ({ presence: { runtime: { state: args.runtime, reason: args.reason ?? null } } }),
    ...ledgerHandlers,
    ...tools,
  };
  smartme.request = async (_state, path, { method, data, signal } = {}) => {
    if (signal?.aborted) throw signal.reason;
    smartme.paths.push(path);
    if (path === '/.well-known/smartme.json') {
      assert.equal(method ?? 'GET', 'GET');
      if (smartme.ledger === null)
        throw Object.assign(new Error('Não foi possível conectar ao smartme.sh.'), { clientSafe: true });
      return {
        notifications: {
          protocol_versions: smartme.ledger ? [1, 2, 3] : [1, 2],
          delivery_ledger_implemented: smartme.ledger,
        },
        delivery: { report_not_sent_ids: smartme.notSentIds },
      };
    }
    assert.equal(path, '/mcp');
    if (data.id === undefined) return null;
    if (data.method === 'initialize')
      return {
        jsonrpc: '2.0',
        id: data.id,
        result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, instructions: 'smartme.sh.' },
      };
    if (data.method === 'tools/list') return { jsonrpc: '2.0', id: data.id, result: { tools: [] } };
    const name = data.params.name,
      args = data.params.arguments ?? {};
    smartme.calls.push({ name, args: structuredClone(args) });
    const handler = handlers[name] ?? (() => assert.fail('ferramenta inesperada: ' + name));
    try {
      return toolResult(data.id, await handler(args, smartme));
    } catch (error) {
      if (error instanceof ToolError) return toolError(data.id, error.code, error.extra);
      throw error;
    }
  };
  smartme.fetchFn = async (input, options = {}) => {
    const url = new URL(String(input));
    assert.equal(url.origin, ORIGIN);
    assert.equal(url.pathname, '/api/agent/events');
    const protocol = url.searchParams.get('protocol');
    if (protocol === '3') {
      if (!smartme.ledger) return new Response('{"error":"protocolo"}', { status: 400 });
      const consumer = smartme.consumers.get(url.searchParams.get('consumer'));
      if (!consumer) return new Response('{"error":"consumidor"}', { status: 404 });
      const stream = liveStream(
        options.signal,
        frame('consumer', {
          protocol: 3,
          consumer_id: consumer.id,
          name: consumer.name,
          state: consumer.state,
          backlog: smartme.backlog(consumer.id),
          oldest_queued_at: null,
          server_time: 1,
        }),
      );
      smartme.streams.push(stream);
      return stream.response;
    }
    const stream = liveStream(options.signal, p2 ?? '');
    smartme.p2Streams.push({ url, stream });
    return stream.response;
  };
  return smartme;
}
