import { resolve } from 'node:path';
import { fail, isAuthRefused, isFileId, jsonLogger, readState } from './core.mjs';
import { msg } from './i18n.mjs';
import { callTool, requestJson } from './http.mjs';
import { waitForPoll } from './turns.mjs';
import { requireControlState } from './enrollment.mjs';
import { appServerRpc } from './codex-rpc.mjs';
import { codexActivityObserver, codexConnectionPresence } from './codex-activity.mjs';

function checkTrackWorkOptions(options) {
  const allowed = ['state-file', 'thread-id', 'turn-id', 'room-id', 'trigger-message-id', 'socket', 'cli'];
  if (
    Object.keys(options).some(key => !allowed.includes(key)) ||
    !options['state-file'] ||
    !['thread-id', 'turn-id'].every(
      key => typeof options[key] === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,99}$/.test(options[key]),
    ) ||
    !isFileId(options['room-id']) ||
    typeof options['trigger-message-id'] !== 'string' ||
    !/^[1-9][0-9]{0,15}$/.test(options['trigger-message-id']) ||
    !Number.isSafeInteger(Number(options['trigger-message-id']))
  )
    fail(msg('connector.trackWork.optionsRequired'));
}
// Chamada de ferramenta do smartme.sh; uma recusa de acesso para a observação com 78.
function trackTool(state, { request, signal, stop }) {
  return async (name, args = {}) => {
    try {
      return await callTool(state, name, args, { request, signal });
    } catch (error) {
      if (isAuthRefused(error.status)) stop(78, 'access_refused');
      throw error;
    }
  };
}
function checkTrackIdentity(identity) {
  if (
    identity?.kind !== 'agent' ||
    identity.provider !== 'codex' ||
    !identity.enabled ||
    !isFileId(identity.id) ||
    (identity.connection &&
      (identity.connection.credential_kind !== 'control' || identity.connection.state !== 'active'))
  )
    fail(msg('connector.trackWork.identityRequired'), { status: 403 });
}
// A sala segue aberta, a identidade fala nela (também pela conexão) e a mensagem de origem está lá.
function checkTrackRoom(room, identity, { roomId, trigger, now }) {
  if (
    room?.id !== roomId ||
    !['active', 'waiting'].includes(room.state) ||
    (room.deadline != null && (!Number.isSafeInteger(room.deadline) || room.deadline <= now())) ||
    !room.participants?.some(member => member.id === identity.id && member.enabled && member.role === 'speaker') ||
    !room.messages?.some(message => message.id === trigger) ||
    (identity.connection &&
      !identity.connection.rooms?.some(scope => scope.room_id === roomId && scope.role === 'speaker'))
  )
    fail(msg('connector.trackWork.roomUnavailable'), { status: 403 });
}
function checkActivityTools(tools) {
  if (
    !['list_room_activity', 'set_room_activity', 'report_activity_capability'].every(name =>
      tools?.result?.tools?.some(tool => tool.name === name),
    )
  )
    fail(msg('connector.trackWork.activityToolsMissing'));
}
// O que se sabe do turno observado. Eventos do App Server e leituras do observador atualizam o
// mesmo objeto; uma leitura iniciada antes de um evento mais novo (`revision`) é descartada.
function trackedTurn() {
  return {
    revision: 0,
    observed: false,
    finished: false,
    eventLive: false,
    runtimeGone: false,
    pollFailed: false,
    readStatus: undefined,
    pageSeen: undefined,
    targetSeen: undefined,
  };
}
function isTerminalTurn(status) {
  return ['completed', 'failed', 'interrupted'].includes(status);
}
function observeTurnNotice(tracked, notice, threadId, turnId) {
  if (notice?.params?.threadId !== threadId) return;
  if (
    notice.method === 'turn/started' &&
    notice.params.turn?.id === turnId &&
    notice.params.turn.status === 'inProgress'
  ) {
    tracked.revision++;
    tracked.observed = true;
    tracked.eventLive = true;
  } else if (
    notice.method === 'turn/started' &&
    typeof notice.params.turn?.id === 'string' &&
    notice.params.turn.id !== turnId &&
    notice.params.turn.status === 'inProgress'
  ) {
    tracked.revision++;
    tracked.runtimeGone = true;
    tracked.eventLive = false;
  } else if (
    notice.method === 'turn/completed' &&
    notice.params.turn?.id === turnId &&
    isTerminalTurn(notice.params.turn.status)
  ) {
    tracked.revision++;
    tracked.finished = true;
    tracked.eventLive = false;
  } else if (notice.method === 'thread/status/changed' && notice.params.status?.type === 'idle' && tracked.observed) {
    tracked.revision++;
    tracked.finished = true;
    tracked.eventLive = false;
  } else if (notice.method === 'thread/status/changed' && notice.params.status?.type === 'active') tracked.revision++;
  else if (notice.method === 'thread/closed') {
    tracked.revision++;
    tracked.runtimeGone = true;
    tracked.eventLive = false;
  }
}
// RPC entregue ao observador: repassa ao App Server e registra o que thread/read e
// thread/turns/list mostram do turno observado.
function observedTurnRpc(rpc, tracked, threadId, turnId) {
  return {
    onNotification: listener => rpc.onNotification?.(listener),
    onClose: listener => rpc.onClose?.(listener),
    request: async (method, params) => {
      const version = tracked.revision;
      let out;
      try {
        out = await rpc.request(method, params);
      } catch (error) {
        if (version === tracked.revision) {
          tracked.pollFailed = true;
          tracked.eventLive = false;
        }
        throw error;
      }
      if (version !== tracked.revision) return out;
      if (method === 'thread/read') {
        tracked.readStatus = out?.thread?.id === threadId ? out.thread.status?.type : undefined;
        if (tracked.readStatus === 'idle' && tracked.observed) {
          tracked.finished = true;
          tracked.eventLive = false;
        }
        if (!['active', 'idle'].includes(tracked.readStatus)) {
          tracked.pollFailed = true;
          tracked.eventLive = false;
        }
      } else if (method === 'thread/turns/list') {
        tracked.pageSeen = true;
        tracked.targetSeen = false;
        if (
          !Array.isArray(out?.data) ||
          out.data.length > 1 ||
          out.data.some(
            turn =>
              typeof turn?.id !== 'string' ||
              !['inProgress', 'completed', 'failed', 'interrupted'].includes(turn.status),
          )
        )
          tracked.pollFailed = true;
        else
          for (const turn of out.data)
            if (turn.id === turnId) {
              tracked.targetSeen = true;
              if (isTerminalTurn(turn.status)) {
                tracked.finished = true;
                tracked.eventLive = false;
              } else if (tracked.readStatus === 'active') tracked.observed = true;
            }
      }
      return out;
    },
  };
}

// Associa uma única execução já existente à origem autorizada pelo usuário.
// Nenhuma API deste caminho inicia, retoma, interrompe ou modifica o modelo.
export async function trackWork(
  options = {},
  {
    signals = process,
    request = requestJson,
    rpcFactory = appServerRpc,
    wait = waitForPoll,
    log = console.error,
    now = Date.now,
  } = {},
) {
  const controller = new AbortController(),
    signal = controller.signal;
  let rpc,
    observer,
    presence,
    offNotification,
    offClose,
    stopped,
    phase = 'configuration';
  const emit = jsonLogger('smartme-track-work', log, { safe: true }),
    report = (event, reason) => emit(event, reason ? { reason } : {});
  const stop = (code, reason) => {
      if (!stopped) {
        stopped = { code, reason };
        controller.abort();
      }
    },
    cancel = () => stop(0, 'cancelled');
  signals?.on('SIGTERM', cancel);
  signals?.on('SIGINT', cancel);
  try {
    checkTrackWorkOptions(options);
    const state = requireControlState(readState(resolve(options['state-file']))),
      threadId = options['thread-id'],
      turnId = options['turn-id'],
      roomId = options['room-id'],
      trigger = Number(options['trigger-message-id']);
    const tool = trackTool(state, { request, signal, stop });
    phase = 'identity';
    const identity = await tool('whoami');
    checkTrackIdentity(identity);
    const room = await tool('get_room', { room_id: roomId, after_id: trigger - 1 });
    checkTrackRoom(room, identity, { roomId, trigger, now });
    const tools = await request(state, '/mcp', {
      method: 'POST',
      signal,
      data: { jsonrpc: '2.0', id: 'smartme-track-tools', method: 'tools/list' },
    });
    checkActivityTools(tools);
    phase = 'runtime';
    rpc = rpcFactory(options.cli ?? 'codex', { socket: options.socket });
    await rpc.request('initialize', {
      clientInfo: { name: 'smartme_track_work', title: 'smartme.sh explicit work observer', version: '1.0.0' },
      capabilities: {},
    });
    rpc.initialized();
    const tracked = trackedTurn();
    offNotification = rpc.onNotification?.(notice => observeTurnNotice(tracked, notice, threadId, turnId));
    offClose = rpc.onClose?.(() => {
      tracked.runtimeGone = true;
      tracked.eventLive = false;
    });
    presence = codexConnectionPresence(state, identity, {
      request,
      signal,
      log,
      now,
      onThreadClosed: () => stop(0, 'thread_closed'),
    });
    observer = codexActivityObserver({
      threadId,
      rpc: observedTurnRpc(rpc, tracked, threadId, turnId),
      callSmartme: tool,
      signal,
      now,
      log,
      onRuntimeObservation: presence.observe,
    });
    if (!observer.bindTurn(turnId, { room_id: roomId, trigger_message_ids: [trigger], response_request_ids: [] }))
      fail(msg('connector.trackWork.bindFailed'));
    report('monitoring');
    while (!signal.aborted) {
      if (tracked.runtimeGone && !tracked.finished) {
        stop(1, 'runtime_unknown');
        break;
      }
      tracked.pollFailed = false;
      tracked.readStatus = undefined;
      tracked.pageSeen = false;
      tracked.targetSeen = false;
      await observer.poll();
      await observer.settled();
      if (signal.aborted) break;
      if (tracked.finished) {
        stop(0, 'turn_ended');
        break;
      }
      if (
        tracked.runtimeGone ||
        tracked.pollFailed ||
        !tracked.observed ||
        (!tracked.eventLive && tracked.pageSeen && !tracked.targetSeen)
      ) {
        stop(1, 'runtime_unknown');
        break;
      }
      await wait(2000, signal);
    }
  } catch (error) {
    if (!stopped)
      stop(
        phase === 'configuration' || isAuthRefused(error.status) ? 78 : 1,
        phase === 'configuration'
          ? 'invalid_configuration'
          : isAuthRefused(error.status)
            ? 'access_refused'
            : 'observation_unavailable',
      );
  } finally {
    controller.abort();
    observer?.close();
    offNotification?.();
    offClose?.();
    rpc?.close();
    await presence?.settled();
    signals?.removeListener('SIGTERM', cancel);
    signals?.removeListener('SIGINT', cancel);
    report('stopped', stopped?.reason ?? 'runtime_unknown');
  }
  return stopped?.code ?? 1;
}
