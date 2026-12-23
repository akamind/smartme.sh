import { ensure } from '../errors.mjs';
import { deliveryContract as contract, presenceContract, formats, readInput } from '../contracts.mjs';
import { msg } from '../i18n.mjs';

// Diário de entregas (1.13, B03/B08/B09; dona: F1): leituras e vistas. Consumidor do vínculo,
// contagens da fila, presença do runtime (waiting_runtime), vistas do agente e do administrador
// (coluna stage), cursor opaco das listagens e a linha horária delivery_ledger. Funções sobre o
// Store (sem this); só src/store/deliveries.mjs as chama.

const uuidPattern = new RegExp(formats.uuid.pattern);
const day = 86400000;

// Identificador do diário: rótulo e tamanho do contrato (readInput) e, no valor bruto, o formato UUID
// que o schema MCP publica (mesmo critério: sem aparar).
export function readId(field, value) {
  readInput(field, value);
  ensure(uuidPattern.test(value), 400, msg('store.deliveryViews.uuidRequired', { field: field.label }));
  return value;
}

// Fluxos do protocolo 3 abertos neste processo, por consumidor (estágio stream_open da vista do
// administrador). Informativo, como a presença de transporte: não prova leitura nem entrega.
const streamsByStore = new WeakMap();
export function openStreams(store) {
  let streams = streamsByStore.get(store);
  if (!streams) streamsByStore.set(store, (streams = new Map()));
  return streams;
}

// Consumidor do vínculo de p (participante, conexão e geração). De outro vínculo ou inexistente:
// 404 sem oráculo de existência.
export function ownedConsumer(store, p, id) {
  const c = store.get('SELECT * FROM delivery_consumers WHERE id=?', id);
  ensure(
    c &&
      c.principal_id === p.id &&
      c.connection_id === (p.connection_id ?? null) &&
      c.connection_generation === (p.connection_generation ?? null),
    404,
    msg('store.deliveries.consumerNotFound'),
    'consumer_not_found',
  );
  return c;
}

// Bloqueio reversível de um trabalho (gate QA-1): turno ou pedido ainda pendente na sequência da
// entrega, numa sala que saiu do escopo da conexão do consumidor (scope_removed) ou ficou só para
// leitura (scope_observer). A chave não é consumida: a entrega espera na fila, fora do claim e da
// contagem do protocolo 3, e sai quando o escopo volta. Encerrado ou superado o trabalho, o bloqueio
// deixa de valer e o claim cancela pelo motivo final. Expressão SQL sobre d (deliveries) e c
// (delivery_consumers): o motivo ou NULL.
export const scopeBlock = `CASE WHEN d.event IN ('turn','response_requested') AND c.connection_id IS NOT NULL
  AND (EXISTS(SELECT 1 FROM response_requests jq WHERE jq.id=d.response_request_id AND jq.state='pending'
    AND jq.execution_state='pending' AND jq.dispatch_seq=d.dispatch_seq)
  OR EXISTS(SELECT 1 FROM turns jt WHERE jt.id=d.turn_id AND jt.state='pending' AND jt.dispatch_seq=d.dispatch_seq))
  THEN (SELECT CASE WHEN js.role IS NULL THEN 'scope_removed' WHEN js.role<>'speaker' THEN 'scope_observer' END
    FROM (SELECT 1) LEFT JOIN connection_rooms js ON js.connection_id=c.connection_id AND js.room_id=d.room_id) END`;

export function openCount(store, consumerId) {
  return store.get(
    "SELECT COUNT(*) AS n FROM deliveries WHERE consumer_id=? AND state IN ('queued','retry_wait','dispatching','uncertain')",
    consumerId,
  ).n;
}

export function backlog(store, consumerId) {
  const counts = { queued: 0, retry_wait: 0, dispatching: 0, uncertain: 0 };
  for (const row of store.all(
    `SELECT state,COUNT(*) AS n FROM deliveries WHERE consumer_id=? AND state IN ('queued','retry_wait','dispatching','uncertain')
    GROUP BY state`,
    consumerId,
  ))
    counts[row.state] = row.n;
  return counts;
}

// O que pode ser assumido agora (fila e retentativas vencidas fora de sala pausada e de bloqueio de
// escopo), a mais antiga e a próxima retentativa: o quadro delivery_ready do protocolo 3 e o
// retry_after_ms do claim vazio.
export function readiness(store, consumerId, now) {
  const row = store.get(
    `SELECT summary.queued,summary.retry_due,summary.oldest_queued_at,summary.next_retry_at,
      latest.event_key AS last_key FROM (
      SELECT COALESCE(SUM(d.state='queued'),0) AS queued,
      MAX(CASE WHEN d.state='queued' THEN d.rowid END) AS last_position,
      COALESCE(SUM(d.state='retry_wait' AND d.next_attempt_at<=?),0) AS retry_due,
      MIN(d.queued_at) AS oldest_queued_at,
      MIN(CASE WHEN d.state='retry_wait' AND d.next_attempt_at>? THEN d.next_attempt_at END) AS next_retry_at
    FROM deliveries d JOIN delivery_consumers c ON c.id=d.consumer_id LEFT JOIN rooms r ON r.id=d.room_id
    WHERE d.consumer_id=? AND d.state IN ('queued','retry_wait') AND (r.state IS NULL OR r.state<>'paused')
    AND (${scopeBlock}) IS NULL
    ) summary LEFT JOIN deliveries latest ON latest.rowid=summary.last_position`,
    now,
    now,
    consumerId,
  );
  return { ...row };
}

// Runtime do consumidor: o declarado pela conexão (heartbeat) ou pela identidade de sessão
// (set_presence), dentro do prazo da presença; fora dele, unknown. Só exibição (waiting_runtime).
export function runtimeState(store, consumer) {
  return runtimeOf(store, consumer).state;
}
// 1.19.1: com a data da última declaração (null se nunca houve), para a vista separar "nunca declarou" de
// "declaração vencida", que no runtime_state são os dois unknown.
function runtimeOf(store, consumer) {
  const source = consumer.connection_id
    ? store.get(
        'SELECT runtime_state,runtime_reported_at FROM principal_connections WHERE id=?',
        consumer.connection_id,
      )
    : store.get('SELECT runtime_state,runtime_reported_at FROM principals WHERE id=?', consumer.principal_id);
  const fresh =
    source?.runtime_reported_at !== null &&
    source?.runtime_reported_at !== undefined &&
    store.clock() - source.runtime_reported_at < presenceContract.ttlMs;
  return { state: fresh ? source.runtime_state : 'unknown', reportedAt: source?.runtime_reported_at ?? null };
}

const openStates = ['queued', 'retry_wait', 'dispatching', 'uncertain'],
  terminalStates = ['accepted', 'failed', 'cancelled'];

// 1.34: das entregas enfileiradas nas últimas 24 h, quantas terminaram em cada estado (busca pelo índice
// deliveries_open, que começa por consumidor, estado e queued_at), e quantas abertas esperam uma sala que
// saiu do escopo da conexão ou ficou só para leitura: o aviso ao administrador na aba Entregas.
function recentOutcomes(store, consumerId, now) {
  const counts = Object.fromEntries(terminalStates.map(state => [state, 0]));
  for (const state of terminalStates)
    counts[state] = store.get(
      'SELECT COUNT(*) AS n FROM deliveries WHERE consumer_id=? AND state=? AND queued_at>?',
      consumerId,
      state,
      now - day,
    ).n;
  return counts;
}
function scopeBlocked(store, consumerId) {
  return store.get(
    `SELECT COUNT(*) AS n FROM deliveries d JOIN delivery_consumers c ON c.id=d.consumer_id
    WHERE d.consumer_id=? AND d.state IN ('queued','retry_wait') AND (${scopeBlock}) IS NOT NULL`,
    consumerId,
  ).n;
}

export function consumerView(store, c) {
  const counts = backlog(store, c.id),
    ready = readiness(store, c.id, store.clock()),
    runtime = runtimeOf(store, c);
  return {
    id: c.id,
    name: c.name,
    kind: c.kind,
    state: c.state,
    stop_reason: c.stop_reason,
    connection_id: c.connection_id,
    generation: c.connection_generation,
    after_id: c.room_after_id,
    private_after_id: c.private_after_id,
    outcome_after_id: c.outcome_after_id,
    filters: JSON.parse(c.filters),
    runtime_state: runtime.state,
    runtime_reported_at: runtime.reportedAt,
    backlog: counts,
    last_day: recentOutcomes(store, c.id, store.clock()),
    scope_blocked: scopeBlocked(store, c.id),
    oldest_queued_at: ready.oldest_queued_at,
    next_retry_at: ready.next_retry_at,
    last_claim_at: c.last_claim_at,
    created_at: c.created_at,
    stopped_at: c.stopped_at,
  };
}

// Cursor opaco das listagens: a posição (rowid) da última entrega devolvida.
const encodeCursor = position => Buffer.from(JSON.stringify({ after: position })).toString('base64url');
export function decodeCursor(value) {
  if (value === undefined) return 0;
  const message = msg('store.deliveryViews.invalidCursor');
  ensure(
    typeof value === 'string' && value.length <= 512 && new RegExp(formats.base64url.pattern).test(value),
    400,
    message,
  );
  let parsed = null;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    // Texto que não é JSON: a mesma recusa do cursor malformado, logo abaixo.
  }
  ensure(parsed && Number.isSafeInteger(parsed.after) && parsed.after >= 0, 400, message);
  return parsed.after;
}

// Estágio da entrega no caminho até a resposta (B08), do mais avançado ao primeiro: resposta
// publicada ao pedido, aceite com evidência (runtime_ack, escrita local ou de canal, decisão),
// fluxo do protocolo 3 aberto, acesso aprovado (identidade e conexão habilitadas) ou revogado.
export const stages = Object.freeze([
  'access_revoked',
  'access_approved',
  'stream_open',
  'written',
  'runtime_ack',
  'reconciled',
  'responded',
]);
function stageOf(row, { access, streaming }) {
  if (row.reply_message_id !== null && row.reply_message_id !== undefined) return 'responded';
  if (row.evidence === 'runtime_ack') return 'runtime_ack';
  if (row.evidence === 'local_write' || row.evidence === 'channel_write') return 'written';
  if (row.evidence) return 'reconciled';
  if (!access) return 'access_revoked';
  return streaming ? 'stream_open' : 'access_approved';
}
// Identidade habilitada e, na conexão permanente, a conexão ativa na mesma geração.
function consumerAccess(store, c) {
  const principal = store.principal(c.principal_id);
  if (!principal?.enabled) return false;
  if (!c.connection_id) return principal.identity_mode !== 'durable';
  const connection = store.get('SELECT state,generation FROM principal_connections WHERE id=?', c.connection_id);
  return connection?.state === 'active' && connection.generation === c.connection_generation;
}

// Voltas à fila por decisão (resolve_delivery requeue, 1.13.1): só ela leva uncertain a queued. Contadas
// pelas transições da própria entrega, que só saem com ela. Expressão SQL sobre d (deliveries).
export const requeueCount = `(SELECT COUNT(*) FROM delivery_transitions rt WHERE rt.delivery_id=d.id
  AND rt.from_state='uncertain' AND rt.to_state='queued')`;

// Página de entregas de um consumidor, na ordem de gravação. admin acrescenta stage, a resposta e (1.34) o
// nome do autor da mensagem, que o painel mostra mesmo com a sala fechada.
const pageSelect = `SELECT d.*,d.rowid AS position,r.state='paused' AS room_paused,${scopeBlock} AS scope_block,
  ${requeueCount} AS requeue_count,
  CASE WHEN d.event='response_requested' AND q.state='resolved' THEN q.reply_message_id END AS reply_message_id,
  CASE WHEN d.message_id IS NULL THEN NULL
    WHEN d.event='direct_message' THEN (SELECT ap.name FROM direct_messages am JOIN principals ap ON ap.id=am.author_id
      WHERE am.id=d.message_id)
    ELSE (SELECT ap.name FROM messages am JOIN principals ap ON ap.id=am.author_id WHERE am.id=d.message_id) END
    AS author_name
  FROM deliveries d JOIN delivery_consumers c ON c.id=d.consumer_id LEFT JOIN rooms r ON r.id=d.room_id
  LEFT JOIN response_requests q ON q.id=d.response_request_id`;
const adminContext = (store, consumer) => ({
  access: consumer.state === 'active' && consumerAccess(store, consumer),
  streaming: !!openStreams(store).get(consumer.id),
});
export function deliveryPage(store, consumer, { state = null, after = 0, limit, admin = false }) {
  const rows = store.all(
    `${pageSelect} WHERE d.consumer_id=? AND (? IS NULL OR d.state=?) AND d.rowid>? ORDER BY d.rowid LIMIT ?`,
    consumer.id,
    state,
    state,
    after,
    limit + 1,
  );
  const page = rows.slice(0, limit),
    runtime = runtimeState(store, consumer),
    context = admin ? adminContext(store, consumer) : null;
  return {
    deliveries: page.map(row => ({
      ...deliveryView(row, runtime),
      ...(admin
        ? {
            stage: stageOf(row, context),
            reply_message_id: row.reply_message_id ?? null,
            author_name: row.author_name ?? null,
          }
        : {}),
    })),
    next_cursor: rows.length > limit ? encodeCursor(page.at(-1).position) : null,
  };
}
// Uma entrega com a sala pausada e a resposta do pedido, na forma de deliveryPage.
export function deliveryById(store, consumer, id, { admin = false } = {}) {
  const row = store.get(`${pageSelect} WHERE d.id=?`, id),
    context = admin ? adminContext(store, consumer) : null;
  return {
    ...deliveryView(row, runtimeState(store, consumer)),
    ...(admin
      ? {
          stage: stageOf(row, context),
          reply_message_id: row.reply_message_id ?? null,
          author_name: row.author_name ?? null,
        }
      : {}),
  };
}
// Referências do aviso, nulas quando não se aplicam (message_id é o do item do claim: a mensagem da
// sala ou, em direct_message, a mensagem direta) e, na espera, o bloqueio: sala pausada ou escopo.
function deliveryView(row, runtime) {
  const waiting = row.state === 'queued' || row.state === 'retry_wait',
    blocked = row.room_paused ? 'room_paused' : row.scope_block;
  return {
    id: row.id,
    event_key: row.event_key,
    event: row.event,
    room_id: row.room_id,
    message_id: row.message_id,
    response_request_id: row.response_request_id,
    turn_id: row.turn_id,
    state: row.state,
    display_state: row.state === 'queued' && runtime === 'busy' ? 'waiting_runtime' : row.state,
    state_reason: row.state_reason,
    ...(waiting && blocked ? { blocked } : {}),
    evidence: row.evidence,
    receipt: row.receipt,
    attempts: row.attempts,
    requeue_count: row.requeue_count,
    next_attempt_at: row.next_attempt_at,
    queued_at: row.queued_at,
    accepted_at: row.accepted_at,
    finished_at: row.finished_at,
  };
}

// Consumidores na vista do administrador: os do agente, com contagens, acesso e fluxo aberto.
export function adminConsumerView(store, c) {
  const streams = openStreams(store).get(c.id) ?? 0,
    access = c.state === 'active' && consumerAccess(store, c);
  return {
    ...consumerView(store, c),
    principal_id: c.principal_id,
    principal_name: store.principal(c.principal_id)?.name ?? null,
    stage: access ? (streams ? 'stream_open' : 'access_approved') : 'access_revoked',
    streams,
  };
}

// Crescimento na última hora (1.13.1): entregas (queued_at é a criação), tentativas (started_at) e os
// itens delas (item_count, até 50 por tentativa) criados por vínculo, só com os ids. Os maiores pela
// razão ao limite do contrato (até top) e quantos vínculos passam de algum limite. Os índices
// deliveries_created e delivery_attempts_started do passo 11 limitam a leitura à janela.
const growthQueries = {
  deliveries: `SELECT c.principal_id,c.connection_id,COUNT(*) AS n FROM deliveries d
    JOIN delivery_consumers c ON c.id=d.consumer_id WHERE d.queued_at>? GROUP BY c.principal_id,c.connection_id`,
  attempts: `SELECT c.principal_id,c.connection_id,COUNT(*) AS n FROM delivery_attempts a
    JOIN delivery_consumers c ON c.id=a.consumer_id WHERE a.started_at>? GROUP BY c.principal_id,c.connection_id`,
  items: `SELECT c.principal_id,c.connection_id,SUM(a.item_count) AS n FROM delivery_attempts a
    JOIN delivery_consumers c ON c.id=a.consumer_id WHERE a.started_at>? GROUP BY c.principal_id,c.connection_id`,
};
const growthFields = Object.keys(growthQueries);
function hourlyGrowth(store, now) {
  const alert = contract.limits.growthAlert,
    bonds = new Map(),
    created = Object.fromEntries(growthFields.map(field => [field, 0]));
  for (const [field, sql] of Object.entries(growthQueries))
    for (const row of store.all(sql, now - alert.windowMs)) {
      const key = JSON.stringify([row.principal_id, row.connection_id]),
        bond = bonds.get(key) ?? {
          principal_id: row.principal_id,
          connection_id: row.connection_id,
          ...Object.fromEntries(growthFields.map(name => [name, 0])),
        };
      bond[field] = row.n;
      created[field] += row.n;
      bonds.set(key, bond);
    }
  const score = bond => Math.max(...growthFields.map(field => bond[field] / alert[field])),
    total = bond => growthFields.reduce((sum, field) => sum + bond[field], 0),
    ranked = [...bonds.values()].sort(
      (a, b) =>
        score(b) - score(a) ||
        total(b) - total(a) ||
        a.principal_id.localeCompare(b.principal_id) ||
        (a.connection_id ?? '').localeCompare(b.connection_id ?? ''),
    );
  return {
    created,
    top: ranked.slice(0, alert.top),
    over: ranked.filter(bond => growthFields.some(field => bond[field] > alert[field])).length,
  };
}

// Linha horária do diário (o server.mjs a registra no journal): contagens das abertas por estado e das
// terminadas na última hora (1.34: antes, o total de todas, com a tabela inteira varrida no laço), consumidores,
// incertezas com mais de 24 h, consumidores no teto e o crescimento da última hora por vínculo. warn
// quando há incerteza antiga, consumidor no teto ou vínculo acima do limite de crescimento. Só contam
// os consumidores ativos (1.13.1): a incerteza de consumidor parado sai à parte
// (uncertain_stopped_consumers), sem elevar o nível, e a poda a abandona depois de 14 dias.
export function ledgerStats(store, now = store.clock()) {
  const deliveries = Object.fromEntries(openStates.map(state => [state, 0])),
    finished = Object.fromEntries(terminalStates.map(state => [state, 0])),
    consumers = { active: 0, stopped: 0 };
  for (const row of store.all(
    `SELECT state,COUNT(*) AS n FROM deliveries WHERE state IN (${openStates.map(() => '?').join(',')}) GROUP BY state`,
    ...openStates,
  ))
    deliveries[row.state] = row.n;
  for (const row of store.all(
    'SELECT state,COUNT(*) AS n FROM deliveries WHERE finished_at>? GROUP BY state',
    now - 60 * 60 * 1000,
  ))
    if (row.state in finished) finished[row.state] = row.n;
  for (const row of store.all('SELECT state,COUNT(*) AS n FROM delivery_consumers GROUP BY state'))
    consumers[row.state] = row.n;
  const stale = store.get(
      `SELECT COUNT(*) AS n,MIN(d.updated_at) AS oldest FROM deliveries d JOIN delivery_consumers c ON c.id=d.consumer_id
      WHERE d.state='uncertain' AND c.state='active' AND d.updated_at<=?`,
      now - day,
    ),
    stopped = store.get(
      `SELECT COUNT(*) AS n FROM deliveries d JOIN delivery_consumers c ON c.id=d.consumer_id
      WHERE d.state='uncertain' AND c.state='stopped'`,
    ).n,
    atLimit = store.get(
      `SELECT COUNT(*) AS n FROM (SELECT d.consumer_id FROM deliveries d JOIN delivery_consumers c ON c.id=d.consumer_id
      WHERE d.state IN ('queued','retry_wait','dispatching','uncertain') AND c.state='active'
      GROUP BY d.consumer_id HAVING COUNT(*)>=?)`,
      contract.limits.backlogLimit,
    ).n,
    oldest = store.get("SELECT MIN(queued_at) AS at FROM deliveries WHERE state IN ('queued','retry_wait')").at,
    attempts = store.get("SELECT COUNT(*) AS n FROM delivery_attempts WHERE state='open'").n,
    growth = hourlyGrowth(store, now),
    alert = contract.limits.growthAlert;
  return {
    level: stale.n || atLimit || growth.over ? 'warn' : 'info',
    message: String(msg('store.deliveryViews.ledgerLine')),
    kind: 'delivery_ledger',
    consumers,
    deliveries,
    finished_last_hour: finished,
    open_attempts: attempts,
    uncertain_over_24h: stale.n,
    oldest_uncertain_at: stale.oldest,
    uncertain_stopped_consumers: stopped,
    consumers_at_limit: atLimit,
    backlog_limit: contract.limits.backlogLimit,
    oldest_queued_at: oldest,
    created_last_hour: growth.created,
    top_bonds_last_hour: growth.top,
    bonds_over_hourly_limit: growth.over,
    bond_hourly_limit: Object.fromEntries(growthFields.map(field => [field, alert[field]])),
  };
}
