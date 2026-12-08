// Fixtures do painel 1.13 (formas das APIs reais de src/contracts/* e docs/ARQUITETURA.md §6, §8 e §9),
// compartilhadas por panel-1-13 e panel-ux-1-13: agente, consumidores, entregas, pedidos, conexões,
// arquivos e os painéis já abertos em Entregas ou no Status.
import { FakeElement, json, panel, settle } from './panel-harness.mjs';
export const agent = {
  id: 'codex',
  name: 'Codex',
  kind: 'agent',
  role: 'agent',
  provider: 'codex',
  client_kind: 'cli',
  enabled: true,
  allowed_invites: [],
  identity_mode: 'durable',
};
export const consumers = () => [
  {
    id: 'c-codex',
    name: 'codex:thread-1',
    kind: 'codex',
    state: 'active',
    stop_reason: null,
    principal_id: 'codex',
    principal_name: 'Codex',
    connection_id: 'conn-aaaaaaaa1',
    generation: 1,
    runtime_state: 'busy',
    stage: 'stream_open',
    backlog: { queued: 2, retry_wait: 1, dispatching: 0, uncertain: 1 },
    counts: { accepted: 7, failed: 0, cancelled: 3 },
    oldest_queued_at: Date.now() - 5.5 * 60000,
    next_retry_at: Date.now() + 60000,
    last_claim_at: Date.now() - 30000,
    created_at: Date.now() - 3600000,
  },
  {
    id: 'c-old',
    name: 'inbox:<img src=x onerror=alert(1)>',
    kind: 'constructor',
    state: 'stopped',
    stop_reason: 'replaced',
    principal_id: 'codex',
    connection_id: null,
    generation: null,
    runtime_state: 'unknown',
    stage: 'access_revoked',
    backlog: { queued: 0, retry_wait: 0, dispatching: 0, uncertain: 0 },
    stopped_at: Date.now() - 60000,
  },
];
export const delivery = (id, overrides) => ({
  id,
  event_key: 'message:' + id,
  event: 'mention',
  room_id: 'room-1',
  state: 'queued',
  display_state: 'queued',
  state_reason: null,
  blocked: null,
  evidence: null,
  receipt: null,
  attempts: 0,
  next_attempt_at: null,
  queued_at: Date.now() - 600000,
  accepted_at: null,
  finished_at: null,
  ...overrides,
});
export const deliveries = () => [
  delivery('d-uncertain', {
    event: 'response_requested',
    event_key: 'response:rr-1:2',
    state: 'uncertain',
    display_state: 'uncertain',
    state_reason: 'lease_expired',
    attempts: 1,
    stage: 'stream_open',
  }),
  delivery('d-accepted', {
    state: 'accepted',
    display_state: 'accepted',
    evidence: 'local_write',
    receipt: 'inbox:41',
    attempts: 1,
    accepted_at: Date.now() - 1000,
    stage: 'written',
  }),
  delivery('d-waiting', { event: 'turn', event_key: 'turn:t-1:1', display_state: 'waiting_runtime' }),
  delivery('d-paused', { blocked: 'room_paused' }),
  delivery('d-retry', {
    state: 'retry_wait',
    display_state: 'retry_wait',
    attempts: 2,
    next_attempt_at: Date.now() + 60000,
  }),
  delivery('d-cancelled', { event: 'room_activity', state: 'cancelled', state_reason: 'superseded_by_newer' }),
  delivery('d-odd', { state: 'failed', display_state: 'failed', state_reason: '__proto__', evidence: 'toString' }),
];
// HTML cru em qualquer nó da árvore: o painel monta as telas novas nó a nó (textContent).
export const rawHtml = node => [node, ...node.descendants()].map(item => item.htmlSource).join('');
export const button = data => Object.assign(new FakeElement('button'), { dataset: data });
export const control = (p, name) => p.$('action-fields').querySelector(`[name=${name}]`);
export const notReading = /(?<!\p{L})lid[oa]s?(?!\p{L})/iu;
export async function adminPanel(t, routes = {}) {
  const p = await panel(t, {
    routes: {
      'GET /api/participants': () => json(200, { participants: [agent] }),
      'GET /api/deliveries': call =>
        call.query.consumer_id
          ? json(200, { deliveries: deliveries(), next_cursor: call.query.cursor ? null : 'cursor-2' })
          : json(200, { consumers: consumers() }),
      'POST /api/logout': () => json(200, { ok: true }),
      ...routes,
    },
  });
  const headers = [],
    original = p.sandbox.fetchImpl;
  p.sandbox.fetchImpl = (url, options = {}) => {
    headers.push({ url, method: options.method ?? 'GET', headers: options.headers ?? {} });
    return original(url, options);
  };
  p.headers = headers;
  return p;
}
export async function openDeliveries(p) {
  await p.$('open-deliveries').dispatch('click');
  await settle();
}
export async function showConsumer(p, id) {
  const target = p.$('deliveries-consumers').querySelector(`[data-show-deliveries=${id}]`);
  await p.$('deliveries-consumers').dispatch('click', { target });
  await settle();
}
export const card = (p, container, key, id) => p.$(container).children.find(node => node.dataset[key] === id);

export const request = (id, overrides) => ({
  id,
  room_id: 'room-1',
  message_id: 12,
  recipient_id: 'codex',
  target_connection_id: 'conn-aaaaaaaa1',
  target_generation: 1,
  state: 'pending',
  execution_state: 'pending',
  created_at: Date.now() - 60000,
  resolved_at: null,
  reply_message_id: null,
  lease_expires: null,
  dispatch_seq: 1,
  execution_attempts: 0,
  respond_by: null,
  outcome_code: null,
  outcome_reason: null,
  error: null,
  ...overrides,
});
export const requests = () => [
  request('rr-1', {
    execution_state: 'failed',
    dispatch_seq: 2,
    execution_attempts: 1,
    respond_by: Date.now() + 3600000,
    error: 'Worker caiu <b>sem relato</b>',
  }),
  request('rr-2', {
    state: 'dismissed',
    execution_state: 'completed',
    message_id: 13,
    outcome_code: 'dismissed',
    outcome_reason: 'Fora do meu escopo <script>alert(1)</script>',
  }),
  request('rr-3', {
    state: 'dismissed',
    execution_state: 'failed',
    outcome_code: 'expired',
    respond_by: Date.now() - 1000,
  }),
  request('rr-4', { execution_state: 'running', execution_attempts: 3 }),
  request('rr-5', { execution_state: 'failed', execution_attempts: 3, respond_by: Date.now() - 5000 }),
];
export const connection = (id, rooms, extra = {}) => ({
  id,
  principal_id: 'codex',
  generation: 1,
  state: 'active',
  client_kind: 'codex',
  rooms,
  presence: { transport: { connected: true }, runtime: { state: 'available', fresh: true } },
  ...extra,
});
export async function statusPanel(t, { principal, routes = {} } = {}) {
  const p = principal ? await panel(t, { principal, routes }) : await adminPanel(t, routes);
  p.server.detail.response_requests = requests();
  p.server.routes['GET /api/connection-routes'] ??= () => json(200, { routes: [] });
  p.server.routes['GET /api/connections'] ??= () =>
    json(200, {
      connections: [
        connection('conn-aaaaaaaa1', [{ room_id: 'room-1', role: 'speaker' }]),
        connection('conn-bbbbbbbb2', [{ room_id: 'room-1', role: 'speaker' }], { client_kind: 'vscode' }),
        connection('conn-cccccccc3', [{ room_id: 'room-1', role: 'observer' }]),
      ],
    });
  await p.run('refresh()');
  await p.$('room-status').dispatch('click');
  await settle();
  return p;
}
export const jobCard = (p, id) => p.$('request-details').children.find(node => node.dataset.jobId === id);
export const jobButtons = (p, id) =>
  jobCard(p, id)
    .querySelectorAll('[data-job-action]')
    .map(node => node.dataset.jobAction);
// Clique como no navegador: o botão recebe o foco antes da ação.
export const clickJob = async (p, id, action) => {
  const target = jobCard(p, id).querySelector(`[data-job-action=${action}]`);
  target.focus();
  await p.$('request-details').dispatch('click', { target });
  await settle();
};

// Formas reais da F5 (docs/ARQUITETURA.md §9): o arquivo vigente traz withdrawn: null e my_fetch; a lápide
// só traz id, sala, autor, mensagem, criação, media_type, versões e withdrawn {at, reason}.
export const tombstone = (overrides = {}) => ({
  id: 'file-gone',
  room_id: 'room-1',
  author_id: 'codex',
  author_name: 'Codex',
  author_kind: 'agent',
  provider: 'codex',
  message_id: 29,
  created_at: Date.now() - 60000,
  media_type: 'text/plain',
  replaces_file_id: null,
  superseded_by: null,
  withdrawn: { at: Date.now() - 1000, reason: '<img src=x onerror=alert(1)> vazou' },
  ...overrides,
});
export const files = () => [
  {
    id: 'file-1',
    room_id: 'room-1',
    name: 'nota.md',
    sha256: 'a'.repeat(64),
    size_bytes: 10,
    author_name: 'Codex',
    author_kind: 'agent',
    provider: 'codex',
    media_type: 'text/markdown',
    replaces_file_id: 'file-0',
    superseded_by: null,
    withdrawn: null,
    my_fetch: { contiguous_bytes: 5, complete: false },
  },
  {
    id: 'file-0',
    name: 'nota-v1.md',
    sha256: 'b'.repeat(64),
    size_bytes: 8,
    author_name: 'Codex',
    superseded_by: 'file-1',
    withdrawn: null,
  },
  tombstone(),
];
export const fileHtml = (html, id) => {
  const start = html.indexOf(`data-file-id="${id}"`);
  return html.slice(start, html.indexOf('</article>', start));
};
