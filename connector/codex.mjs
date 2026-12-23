import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fail, isAuthRefused, isFileId, jsonLogger, readState } from './core.mjs';
import { callTool, requestJson } from './http.mjs';
import { waitForPoll } from './turns.mjs';
import { requireControlState } from './enrollment.mjs';
import { activityNotice, withNoticeKey } from './notices.mjs';
import { watchAgentEvents } from './sse.mjs';
import { watchDeliveries } from './ledger.mjs';
import { appServerRpc } from './codex-rpc.mjs';
import { codexActivityObserver, codexConnectionPresence } from './codex-activity.mjs';
import { msg } from './i18n.mjs';
import {
  batchDeliveryText,
  bindBatchTurn,
  codexBatchSnapshots,
  codexNoticeState,
  deliveryContent,
  deliveryEligible,
  deliveryText,
  privateDeliverySnapshot,
  roomDeliverySnapshot,
} from './codex-delivery.mjs';

function validControlConnection(value) {
  return (
    value?.credential_kind === 'control' &&
    value.state === 'active' &&
    isFileId(value.id) &&
    Number.isSafeInteger(value.generation) &&
    value.generation > 0
  );
}
// Consultas de revalidação de um receptor Codex e a identidade fixada (participante e, numa conexão
// permanente, a conexão e a geração originais). `pin()` devolve a conexão fixada (ou null).
function codexReceiver({
  principalId = '',
  connection,
  getRoom,
  getIdentity,
  getDirect,
  getInvitation,
  getResponseRequests,
  getReplies,
  getActivity,
  now = Date.now,
}) {
  if (connection != null && !validControlConnection(connection)) fail(msg('connector.codex.controlRequired'));
  let connectionPin =
    connection === undefined ? undefined : connection ? { id: connection.id, generation: connection.generation } : null;
  const freshIdentity = async () => {
    if (typeof getIdentity !== 'function') {
      if (connectionPin) fail(msg('connector.codex.revalidate'));
      return undefined;
    }
    const identity = await getIdentity(),
      current = identity?.connection;
    if (
      identity?.kind !== 'agent' ||
      identity.provider !== 'codex' ||
      !identity.enabled ||
      !isFileId(identity.id) ||
      (principalId && identity.id !== principalId) ||
      (current && !validControlConnection(current))
    )
      return null;
    if (connectionPin === undefined)
      connectionPin = current ? { id: current.id, generation: current.generation } : null;
    if (connectionPin ? current?.id !== connectionPin.id || current.generation !== connectionPin.generation : !!current)
      return null;
    return identity;
  };
  return {
    receiver: {
      principalId,
      getIdentity,
      getDirect,
      getInvitation,
      getRoom,
      getResponseRequests,
      getReplies,
      getActivity,
      now,
      freshIdentity,
    },
    pin: () => connectionPin,
  };
}
export function codexDelivery({
  threadId,
  principalId = '',
  connection,
  rpc,
  getRoom,
  getIdentity,
  getDirect,
  getInvitation,
  getResponseRequests,
  getReplies,
  getActivity,
  onTurnAccepted,
  signal,
  wait = waitForPoll,
  log = console.error,
  connectorHint = '',
  now = Date.now,
}) {
  if (!/^[a-zA-Z0-9_-]{8,100}$/.test(threadId ?? '')) fail(msg('connector.codex.threadIdRequired'));
  const report = jsonLogger('smartme-codex', log),
    { receiver, pin } = codexReceiver({
      principalId,
      connection,
      getRoom,
      getIdentity,
      getDirect,
      getInvitation,
      getResponseRequests,
      getReplies,
      getActivity,
      now,
    });
  return async notice => {
    // O fallback por consulta usa o formato anterior de notificações do canal.
    const safeNotice = activityNotice(withNoticeKey(notice?.params?.meta)),
      meta = safeNotice.params.meta,
      delivery = codexNoticeState(meta);
    const snapshot = delivery.privateEvent ? privateDeliverySnapshot : roomDeliverySnapshot;
    while (!signal?.aborted) {
      let room = await snapshot(receiver, delivery);
      if (!deliveryEligible(receiver, delivery, room)) return;
      const read = await rpc.request('thread/read', { threadId, includeTurns: false });
      if (read.thread?.id !== threadId) fail(msg('connector.codex.threadMismatch'));
      const status = read.thread.status?.type;
      if (status === 'notLoaded') fail(msg('connector.codex.threadNotLoaded'));
      if (status === 'active') {
        await wait(2000, signal);
        continue;
      }
      if (status !== 'idle') fail(msg('connector.codex.threadUnavailable'));
      // Revalida a credencial, a participação e a chamada depois de aguardar o runtime.
      room = await snapshot(receiver, delivery);
      if (signal?.aborted || !deliveryEligible(receiver, delivery, room)) return;
      const connectionPin = pin();
      const eventId = createHashForNotice(
        JSON.stringify([
          principalId,
          ...(connectionPin ? [connectionPin.id, connectionPin.generation] : []),
          threadId,
          meta.key,
        ]),
      );
      const text = deliveryText(deliveryContent(delivery, room, eventId, safeNotice.params.content), connectorHint);
      const started = await rpc.request('turn/start', {
        threadId,
        clientUserMessageId: eventId,
        input: [{ type: 'text', text, text_elements: [] }],
      });
      if (!started.turn?.id) fail(msg('connector.codex.deliveryUnconfirmed'));
      if (!delivery.privateEvent && typeof onTurnAccepted === 'function')
        try {
          onTurnAccepted(started.turn.id, {
            room_id: meta.room_id,
            trigger_message_ids: delivery.messageId ? [delivery.messageId] : [],
            response_request_ids: meta.response_request_id ? [meta.response_request_id] : [],
          });
        } catch {
          report('activity_binding_unavailable', { thread_id: threadId });
        }
      report('runtime_accepted', {
        event_id: meta.key,
        delivery_id: eventId,
        ...(meta.room_id ? { room_id: meta.room_id } : {}),
        thread_id: threadId,
      });
      return;
    }
  };
}
export function createHashForNotice(key) {
  return 'smartme-' + createHash('sha256').update(key).digest('hex');
}

// Lote do diário de entregas (1.13, B05): até 10 avisos e 8000 caracteres por turn/start; se o App
// Server recusar um lote acima do plano B (5 avisos e 4000 caracteres), os próximos usam o plano B.
const CODEX_BATCH = Object.freeze({ items: 10, chars: 8000 }),
  CODEX_BATCH_REDUCED = Object.freeze({ items: 5, chars: 4000 });
// Recusa explícita do App Server (resposta JSON-RPC com erro, código app_server_rejected do
// codex-rpc.mjs): prova de que o turno não começou.
const isAppServerRefusal = error => error?.fatal === true && error.code === 'app_server_rejected';
// Nome estável do consumidor de uma conversa Codex no diário.
function codexConsumerName(threadId) {
  return /^[a-z0-9_-]{8,58}$/.test(threadId)
    ? 'codex:' + threadId
    : 'codex:' + createHash('sha256').update(threadId).digest('hex').slice(0, 32);
}
// Receptor Codex do diário: ready() só libera o claim com a conversa ociosa (ativa, os avisos se
// acumulam no servidor); dispatch revalida o lote, confere a conversa de novo e chama um único
// turn/start, cujo turn.id é o recibo (runtime_ack). O que não coube ou foi adiado volta à fila, também
// quando a chamada fica sem resposta: só os avisos do lote enviado ficam incertos.
function codexBatchDelivery(options) {
  const { threadId, rpc, principalId, connectorHint, report, onTurnAccepted, presence } = options,
    { receiver, pin } = codexReceiver(options);
  let limits = CODEX_BATCH;
  const threadStatus = async () => {
    const read = await rpc.request('thread/read', { threadId, includeTurns: false });
    if (read?.thread?.id !== threadId) fail(msg('connector.codex.threadMismatch'));
    presence?.observe(read.thread.status?.type);
    return read.thread.status?.type;
  };
  const deferredAll = { accepted: [], rest: 'not_sent', error_code: 'delivery_deferred' };
  return {
    maxItems: () => limits.items,
    async ready(signal) {
      while (!signal.aborted) {
        const status = await threadStatus();
        if (status === 'idle') return;
        if (status === 'notLoaded') fail(msg('connector.codex.threadNotLoaded'));
        if (status !== 'active') fail(msg('connector.codex.threadUnavailable'));
        await options.wait(2000, signal);
      }
    },
    async dispatch(items, delivery) {
      const { ready, skipped } = await codexBatchSnapshots(receiver, items, delivery.identity, delivery.signal);
      if (!ready.length)
        return { accepted: [], rest: 'not_sent', error_code: skipped.deferred ? 'delivery_deferred' : 'inapplicable' };
      // A conversa pode ter ficado ativa durante a revalidação; a credencial é conferida de novo.
      if ((await threadStatus()) !== 'idle' || delivery.signal.aborted) return deferredAll;
      const current = await receiver.freshIdentity();
      if (!current || delivery.signal.aborted) return deferredAll;
      // Se o escopo ou a rota mudaram durante a leitura, o próximo claim
      // revalida o lote. Uma resposta já confirmada continua na conexão autora.
      for (const { delivery: state, room } of ready) {
        state.roomIdentity = current;
        if (!deliveryEligible(receiver, state, room)) return deferredAll;
      }
      const contents = ready.map(({ item, delivery: state, room, notice }) =>
          deliveryContent(state, room, item.delivery_id, notice.params.content),
        ),
        { text, count } = batchDeliveryText(contents, connectorHint, limits.chars),
        sent = ready.slice(0, count),
        connectionPin = pin();
      delivery.sending(sent.map(({ item }) => item.delivery_id));
      let started;
      try {
        started = await rpc.request('turn/start', {
          threadId,
          clientUserMessageId: createHashForNotice(
            JSON.stringify([
              principalId,
              ...(connectionPin ? [connectionPin.id, connectionPin.generation] : []),
              threadId,
              delivery.attempt.id,
            ]),
          ),
          input: [{ type: 'text', text, text_elements: [] }],
        });
      } catch (error) {
        if (!isAppServerRefusal(error)) throw error;
        if (limits === CODEX_BATCH && (count > CODEX_BATCH_REDUCED.items || text.length > CODEX_BATCH_REDUCED.chars)) {
          limits = CODEX_BATCH_REDUCED;
          report('batch_limit_reduced', { items: limits.items, chars: limits.chars, thread_id: threadId });
        }
        return { accepted: [], rest: 'not_sent', error_code: 'runtime_rejected' };
      }
      if (!started?.turn?.id) return { accepted: [], rest: 'uncertain', error_code: 'other' };
      bindBatchTurn(onTurnAccepted, started.turn.id, sent, report, threadId);
      report('runtime_accepted', { attempt_id: delivery.attempt.id, items: sent.length, thread_id: threadId });
      return {
        accepted: sent.map(({ item }) => item.delivery_id),
        receipt: started.turn.id,
        rest: 'not_sent',
        error_code: skipped.deferred || count < ready.length ? 'delivery_deferred' : 'inapplicable',
      };
    },
  };
}
// Presença declarada do runtime (set_presence, 1.13, B02): conversa ociosa → available, ativa → busy,
// fora do app → unavailable e o thread/closed exato → unavailable/thread_closed. O mesmo estado se
// repete no máximo a cada 60 s (o servidor guarda por 150 s); servidor sem set_presence desliga.
// `declare(args, signal)` chama set_presence; o fechamento usa prazo próprio (1,5 s), porque na
// conexão permanente ele também encerra a sessão do receptor.
function codexDeclaredPresence({ declare, report, signal, now }) {
  const runtimes = { idle: 'available', active: 'busy', notLoaded: 'unavailable', systemError: 'unavailable' };
  let last = '',
    lastAt = -Infinity,
    disabled = false,
    chain = Promise.resolve();
  const send = (runtime, reason, final = false) => {
    const key = runtime + ':' + (reason ?? ''),
      at = now();
    if (disabled || (!final && signal.aborted) || (key === last && at - lastAt < 60000)) return;
    last = key;
    lastAt = at;
    const callSignal = final ? AbortSignal.timeout(1500) : signal;
    chain = chain.then(async () => {
      try {
        await declare({ runtime, ...(reason ? { reason } : {}) }, callSignal);
      } catch (error) {
        lastAt = -Infinity;
        if (callSignal.aborted || error.retryable === true || [429, 502, 503].includes(error.status)) return;
        disabled = true;
        report('presence_unavailable');
      }
    });
  };
  return {
    observe: status => Object.hasOwn(runtimes, status) && send(runtimes[status]),
    closed: () => send('unavailable', 'thread_closed', true),
    settled: () => chain,
  };
}
// Liga a presença declarada à conversa: notificações do socket de entrega e uma leitura por minuto.
async function runCodexPresence(presence, { rpc, threadId, signal, wait }) {
  const off = rpc.onNotification?.(notice => {
    if (notice?.params?.threadId !== threadId) return;
    if (notice.method === 'thread/closed') presence.closed();
    else if (notice.method === 'thread/status/changed') presence.observe(notice.params.status?.type);
  });
  try {
    while (!signal.aborted) {
      await wait(60000, signal);
      if (signal.aborted) break;
      try {
        const read = await rpc.request('thread/read', { threadId, includeTurns: false });
        if (read?.thread?.id === threadId) presence.observe(read.thread.status?.type);
      } catch {
        // A entrega trata o App Server indisponível; a presença só deixa de ser renovada.
      }
    }
  } finally {
    off?.();
  }
}

// Texto fixo anexado a cada entrega. Não leva caminhos, credenciais ou receitas de acesso: o mesmo
// turno contém prévias de terceiros, e a conversa responde só pelas ferramentas MCP já configuradas.
// msg(): sai na língua do conector quando o turno é montado.
const CODEX_CONNECTOR_HINT = msg('connector.codex.connectorHint');

// Observador de atividade de uma sessão de watchCodex, em socket próprio: confere as ferramentas,
// liga o observador ao lifecycle da conexão de entrega e vincula os turnos aceitos antes dele.
// `observation` guarda o socket e o observador para a sessão fechá-los e vincular turnos novos.
async function runCodexActivity(
  observation,
  { options, state, request, rpcFactory, rpc, identity, tool, presence, signal, log, activityWait },
) {
  const activityReport = jsonLogger('smartme-codex-activity', log);
  try {
    const listed = await request(state, '/mcp', {
      method: 'POST',
      signal,
      data: { jsonrpc: '2.0', id: 'smartme-activity-tools', method: 'tools/list' },
    });
    if (signal.aborted) return;
    if (
      identity.kind !== 'agent' ||
      identity.provider !== 'codex' ||
      !identity.enabled ||
      !['list_room_activity', 'set_room_activity', 'report_activity_capability'].every(name =>
        listed?.result?.tools?.some(tool => tool.name === name),
      )
    ) {
      activityReport('activity_tools_unavailable');
      return;
    }
    observation.activityRpc = rpcFactory(options.cli ?? 'codex', { socket: options.socket });
    await observation.activityRpc.request('initialize', {
      clientInfo: { name: 'smartme_activity', title: 'smartme.sh activity observer', version: '1.0.0' },
      capabilities: {},
    });
    observation.activityRpc.initialized();
    if (signal.aborted) return;
    observation.activity = codexActivityObserver({
      threadId: options['thread-id'],
      rpc: {
        request: (...args) => observation.activityRpc.request(...args),
        // Lifecycle deve vir da conexão que entrega o turno; thread/read não inscreve a segunda.
        onNotification: listener => rpc.onNotification?.(listener),
        onClose: listener => rpc.onClose?.(listener),
      },
      callSmartme: tool,
      signal,
      wait: activityWait,
      log,
      onRuntimeObservation: presence.observe,
    });
    for (const [turnId, origin] of observation.pendingOrigins.splice(0)) observation.activity.bindTurn(turnId, origin);
    await observation.activity.run();
  } catch {
    if (!signal.aborted) activityReport('activity_observer_unavailable');
  } finally {
    observation.activity?.close();
    observation.activityRpc?.close();
  }
}

// Receptores de uma sessão de watchCodex: o lote do diário de entregas quando o servidor o anuncia
// (consumidor codex:<conversa>, cursor importado do .events.json na primeira vez, diário local
// .events.json.attempt.json) e, sem ele, o aviso a aviso do protocolo 2 (codexDelivery).
async function codexReceivers({
  state,
  stateFile,
  options,
  identity,
  rpc,
  tool,
  signal,
  observation,
  declared,
  dependencies,
}) {
  const { log, request, fetchFn, events, deliveryWait } = dependencies,
    threadId = options['thread-id'];
  const queries = {
    principalId: identity.id,
    connection: identity.connection ?? null,
    getIdentity: () => tool('whoami'),
    getDirect: (peerId, { after_id: afterId = 0, limit = 1 } = {}) =>
      tool('list_direct_messages', { peer_id: peerId, after_id: afterId, limit }),
    getInvitation: invitationId => tool('list_invitations', { invitation_id: invitationId }),
    getResponseRequests: args => tool('list_response_requests', args),
    getReplies: args => tool('list_replies', args),
    getActivity: args => tool('list_activity', args),
    getRoom: (roomId, { after_id: afterId = 0 } = {}) => tool('get_room', { room_id: roomId, after_id: afterId }),
    onTurnAccepted: (turnId, origin) => {
      if (observation.activity) observation.activity.bindTurn(turnId, origin);
      else if (observation.pendingOrigins.length < 256) observation.pendingOrigins.push([turnId, origin]);
    },
  };
  const batch = codexBatchDelivery({
    ...queries,
    threadId,
    rpc,
    connectorHint: CODEX_CONNECTOR_HINT,
    report: jsonLogger('smartme-codex', log),
    presence: declared,
    wait: deliveryWait,
  });
  return watchDeliveries(state, {
    provider: 'codex',
    notify: codexDelivery({ ...queries, threadId, rpc, signal, log, connectorHint: CODEX_CONNECTOR_HINT }),
    request,
    fetchFn,
    signal,
    cursorFile: stateFile + '.events.json',
    log,
    events,
    wait: deliveryWait,
    consumer: { name: codexConsumerName(threadId), kind: 'codex' },
    evidence: 'runtime_ack',
    journalFile: stateFile + '.events.json.attempt.json',
    ready: batch.ready,
    dispatch: batch.dispatch,
    maxItems: batch.maxItems,
  });
}

// Entrega avisos à conversa Codex escolhida. Retorna 0 ao parar e 78 com credencial recusada ou
// consumidor do diário parado.
// App Server fora do ar (inclusive socket órfão) não encerra o processo: espera com backoff de
// até 60 s e registra uma linha por mudança de estado, sem depender do Restart do serviço.
export async function watchCodex(
  options,
  {
    signals = process,
    log = console.error,
    request = requestJson,
    fetchFn = fetch,
    rpcFactory = appServerRpc,
    events = watchAgentEvents,
    activityWait = waitForPoll,
    runtimeNow = () => performance.now(),
    wait = waitForPoll,
    deliveryWait = waitForPoll,
  } = {},
) {
  if (!options['state-file'] || !options['thread-id']) fail(msg('connector.codex.optionsRequired'));
  const stateFile = resolve(options['state-file']),
    state = requireControlState(readState(stateFile)),
    controller = new AbortController(),
    report = jsonLogger('smartme-codex', log);
  let appServer, // 'connected' | 'unavailable'
    failures = 0,
    refused; // 'identity_refused' | 'consumer_stopped'

  const stop = () => controller.abort();
  signals.on('SIGTERM', stop);
  signals.on('SIGINT', stop);
  // Uma sessão: conexão ao App Server, identidade, presença, atividade e entrega dos avisos.
  const session = async () => {
    const ended = new AbortController(),
      signal = AbortSignal.any([controller.signal, ended.signal]),
      observation = { activityRpc: undefined, activity: undefined, pendingOrigins: [] };
    let rpc, activityTask, presence, declared, presenceTask;
    try {
      rpc = rpcFactory(options.cli ?? 'codex', { socket: options.socket });
      await rpc.request('initialize', {
        clientInfo: { name: 'smartme_notify', title: 'smartme.sh notifications', version: '1.2.0' },
        capabilities: {},
      });
      rpc.initialized();
      if (appServer === 'unavailable') report('app_server_connected');
      appServer = 'connected';
      failures = 0;
      const tool = (name, args = {}) => callTool(state, name, args, { request, signal });
      const identity = await tool('whoami');
      presence = codexConnectionPresence(state, identity, {
        request,
        signal,
        log,
        now: runtimeNow,
        onThreadClosed: stop,
      });
      // A leitura de histórico pode ser indisponível/grande em alguns runtimes.
      // Um socket separado isola essa falha da entrega de avisos já existente.
      activityTask = runCodexActivity(observation, {
        options,
        state,
        request,
        rpcFactory,
        rpc,
        identity,
        tool,
        presence,
        signal,
        log,
        activityWait,
      });
      declared = codexDeclaredPresence({
        declare: (args, callSignal) => callTool(state, 'set_presence', args, { request, signal: callSignal }),
        report,
        signal,
        now: runtimeNow,
      });
      presenceTask = runCodexPresence(declared, { rpc, threadId: options['thread-id'], signal, wait: deliveryWait });
      return await codexReceivers({
        state,
        stateFile,
        options,
        identity,
        rpc,
        tool,
        signal,
        observation,
        declared,
        dependencies: { log, request, fetchFn, events, deliveryWait },
      });
    } finally {
      ended.abort();
      observation.activity?.close();
      observation.activityRpc?.close();
      rpc?.close();
      await activityTask;
      await presenceTask;
      await presence?.settled();
      await declared?.settled();
    }
  };
  try {
    while (!controller.signal.aborted) {
      try {
        const outcome = await session();
        if (['identity_refused', 'consumer_stopped'].includes(outcome)) refused = outcome;
        break;
      } catch (error) {
        // Credencial recusada sai 78, como os demais receptores.
        if (isAuthRefused(error?.status)) {
          refused = 'identity_refused';
          break;
        }
        if (controller.signal.aborted) break;
        if (error?.code !== 'app_server_unavailable') throw error;
        if (appServer !== 'unavailable')
          report('app_server_unavailable', { socket: error.socket, reason: error.reason });
        appServer = 'unavailable';
        failures++;
        await wait(Math.min(60000, 2000 * 2 ** Math.min(failures - 1, 5)), controller.signal);
      }
    }
  } finally {
    controller.abort();
    signals.removeListener('SIGTERM', stop);
    signals.removeListener('SIGINT', stop);
  }
  if (!refused) return 0;
  report('stopped', { reason: refused });
  return 78;
}
