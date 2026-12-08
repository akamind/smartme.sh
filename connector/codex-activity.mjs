import { randomUUID } from 'node:crypto';
import { fail, jsonLogger } from './core.mjs';
import { msg } from './i18n.mjs';
import { requestJson } from './http.mjs';
import { waitForPoll } from './turns.mjs';

// IDs de turno do runtime, de sala e de pedido de resposta aceitos pelo observador.
function isActivityId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(value);
}
function isActivityTerminal(status) {
  return ['completed', 'failed', 'interrupted'].includes(status);
}
// Uma execução por turno do runtime, no máximo 256: abre espaço descartando a primeira sem
// turno em curso nem atividade publicada; sem espaço, devolve null.
function activityExecution(observer, turnId) {
  const { executions, terminal } = observer;
  let execution = executions.get(turnId);
  if (!execution) {
    if (executions.size >= 256)
      for (const [key, value] of executions)
        if (value.status !== 'inProgress' && ![...value.rooms.values()].some(room => room.activity)) {
          executions.delete(key);
          break;
        }
    if (executions.size >= 256) return null;
    execution = {
      id: turnId,
      status: terminal.has(turnId) ? 'completed' : 'unknown',
      observedAt: -Infinity,
      eventActive: false,
      rooms: new Map(),
    };
    executions.set(turnId, execution);
  }
  return execution;
}
// Estado observado de um turno; um turno terminal não volta a inProgress (memória de 512).
function observeActivityTurn(observer, turn) {
  const { terminal, now } = observer;
  if (!turn || !isActivityId(turn.id) || !['inProgress', 'completed', 'failed', 'interrupted'].includes(turn.status))
    return;
  const execution = activityExecution(observer, turn.id);
  if (!execution) return;
  if (turn.status === 'inProgress') {
    if (terminal.has(turn.id)) return;
    execution.status = 'inProgress';
    execution.observedAt = now();
  } else {
    execution.status = turn.status;
    execution.eventActive = false;
    terminal.add(turn.id);
    if (terminal.size > 512) terminal.delete(terminal.values().next().value);
  }
}
function activityExecutionLive(observer, execution) {
  const { signal, now, renewMs } = observer;
  return (
    !observer.closed &&
    !observer.channelClosed &&
    !signal?.aborted &&
    observer.observable &&
    execution.status === 'inProgress' &&
    (execution.eventActive || now() - execution.observedAt <= renewMs)
  );
}
function activitySnapshotValid(snapshot, roomId) {
  return (
    snapshot?.room_id === roomId &&
    typeof snapshot.generation === 'string' &&
    snapshot.generation.length > 0 &&
    snapshot.generation.length <= 100
  );
}
async function sendRoomActivity(observer, room, payload) {
  const { callSmartme, signal, now, renewMs, report } = observer,
    activity = room.activity;
  try {
    const snapshot = await callSmartme('set_room_activity', payload);
    if (!activitySnapshotValid(snapshot, room.id) || snapshot.generation !== payload.generation)
      throw Object.assign(new Error(msg('connector.codexActivity.snapshotInvalid')), {
        code: 'activity_generation_outdated',
      });
    if (room.activity !== activity) return;
    activity.seq = payload.seq;
    activity.pending = null;
    activity.sentAt = now();
    activity.version = activity.pendingVersion;
    room.retryAt = 0;
    if (payload.action === 'end') room.activity = null;
  } catch (error) {
    if (room.activity !== activity) return;
    if (['activity_generation_outdated', 'activity_not_found'].includes(error.code)) {
      room.activity = null;
      if (error.code === 'activity_generation_outdated') observer.capability = null;
    } else if (['activity_ended', 'activity_sequence_conflict'].includes(error.code)) {
      room.activity = null;
      room.blocked = true;
    } else room.retryAt = now() + renewMs;
    if (!signal?.aborted) report('activity_update_unavailable');
  }
}
// Publica a capacidade comprovada e, por sala vinculada, start/renew enquanto o turno está vivo
// ou end quando ele termina.
async function flushRoomActivity(observer) {
  const { executions, callSmartme, signal, now, createId, renewMs, report } = observer;
  if (observer.closed || signal?.aborted) return;
  // Uma falha de observação não retira uma capacidade já comprovada.
  // Antes de provar lifecycle/paginação, mantém o unknown produzido pelo servidor.
  if (observer.proven && observer.capability !== 'adapter' && now() >= observer.capabilityRetry) {
    try {
      await callSmartme('report_activity_capability', { support: 'adapter' });
      observer.capability = 'adapter';
      observer.capabilityRetry = 0;
    } catch {
      observer.capabilityRetry = now() + renewMs;
      report('activity_capability_unavailable');
    }
  }
  for (const execution of executions.values())
    for (const room of execution.rooms.values()) {
      if (observer.closed || signal?.aborted) return;
      if (room.blocked) continue;
      let activity = room.activity;
      if (isActivityTerminal(execution.status)) {
        if (!activity) continue;
        if (activity.pending?.action === 'end' && now() < room.retryAt) continue;
        // Se o ACK do start/renew se perdeu, não repetir start depois do fim.
        // End usa a próxima sequência e nunca aponta para outra atividade.
        if (activity.pending?.action !== 'end')
          activity.pending = {
            room_id: room.id,
            generation: activity.generation,
            activity_id: activity.id,
            seq: Math.max(activity.seq, activity.pending?.seq ?? 0) + 1,
            action: 'end',
            ...(execution.status === 'failed'
              ? { outcome: 'failed' }
              : execution.status === 'interrupted'
                ? { outcome: 'cancelled' }
                : {}),
          };
        await sendRoomActivity(observer, room, activity.pending);
        continue;
      }
      if (now() < room.retryAt) continue;
      if (!activityExecutionLive(observer, execution)) continue;
      if (activity && !activity.pending && activity.version === room.version && now() - activity.sentAt < renewMs)
        continue;
      let snapshot;
      try {
        snapshot = await callSmartme('list_room_activity', { room_id: room.id });
        if (!activitySnapshotValid(snapshot, room.id)) throw new Error(msg('connector.codexActivity.snapshotInvalid'));
      } catch {
        room.retryAt = now() + renewMs;
        report('activity_snapshot_unavailable');
        continue;
      }
      if (!activityExecutionLive(observer, execution)) continue;
      if (observer.lastGeneration !== undefined && observer.lastGeneration !== snapshot.generation)
        observer.capability = null;
      observer.lastGeneration = snapshot.generation;
      if (!activity || activity.generation !== snapshot.generation) {
        activity = {
          id: createId(),
          generation: snapshot.generation,
          seq: 0,
          pending: null,
          version: -1,
          sentAt: -Infinity,
        };
        room.activity = activity;
      }
      if (!activity.pending) {
        activity.pendingVersion = room.version;
        activity.pending = {
          room_id: room.id,
          generation: activity.generation,
          activity_id: activity.id,
          seq: activity.seq + 1,
          action: activity.seq ? 'renew' : 'start',
          phase: 'working',
          trigger_message_ids: [...room.triggers],
          response_request_ids: [...room.requests],
        };
      }
      await sendRoomActivity(observer, room, activity.pending);
    }
}
// Uma passada de envios por vez: cada agendamento espera a anterior; falha vira diagnóstico.
function scheduleRoomActivity(observer) {
  const { report } = observer;
  observer.draining = observer.draining
    .then(() => flushRoomActivity(observer))
    .catch(() => report('activity_observer_unavailable'));
  return observer.draining;
}
// Lifecycle pela conexão que entrega os turnos: turn/started, turn/completed, thread/status/changed
// e thread/closed.
function observeRuntimeNotice(observer, notice) {
  const { executions, terminal, signal, threadId, runtime } = observer;
  if (observer.closed || signal?.aborted || notice?.params?.threadId !== threadId) return;
  if (
    notice.method === 'turn/started' &&
    notice.params.turn?.status === 'inProgress' &&
    isActivityId(notice.params.turn.id)
  ) {
    runtime({ state: 'busy' });
    observer.runtimeRevision++;
    observer.observable = true;
    observer.proven = true;
    for (const execution of executions.values())
      if (execution.id !== notice.params.turn.id) {
        execution.eventActive = false;
        execution.observedAt = -Infinity;
      }
    observeActivityTurn(observer, notice.params.turn);
    const execution = executions.get(notice.params.turn.id);
    if (execution && !terminal.has(execution.id)) execution.eventActive = true;
    void scheduleRoomActivity(observer);
  } else if (
    notice.method === 'turn/completed' &&
    isActivityTerminal(notice.params.turn?.status) &&
    isActivityId(notice.params.turn.id)
  ) {
    observer.runtimeRevision++;
    observer.proven = true;
    observeActivityTurn(observer, notice.params.turn);
    void scheduleRoomActivity(observer);
  } else if (notice.method === 'thread/status/changed' && notice.params.status?.type === 'idle') {
    runtime({ state: 'available' });
    observer.runtimeRevision++;
    for (const execution of executions.values())
      if (execution.status === 'inProgress') observeActivityTurn(observer, { id: execution.id, status: 'completed' });
    void scheduleRoomActivity(observer);
  } else if (
    notice.method === 'thread/closed' ||
    (notice.method === 'thread/status/changed' && ['notLoaded', 'systemError'].includes(notice.params.status?.type))
  ) {
    runtime({ state: 'unknown', ...(notice.method === 'thread/closed' ? { closed: true } : {}) });
    observer.runtimeRevision++;
    observer.observable = false;
    for (const execution of executions.values()) {
      execution.eventActive = false;
      execution.observedAt = -Infinity;
    }
    void scheduleRoomActivity(observer);
  } else if (notice.method === 'thread/status/changed' && notice.params.status?.type === 'active') {
    observer.runtimeRevision++;
    runtime({ state: 'busy' });
  }
}
function observeRuntimeClose(observer) {
  const { executions, signal, runtime } = observer;
  observer.runtimeRevision++;
  observer.channelClosed = true;
  observer.observable = false;
  runtime({ state: 'unknown' });
  for (const execution of executions.values()) execution.eventActive = false;
  if (!observer.closed && !signal?.aborted) void scheduleRoomActivity(observer);
}
// Vincula um turno aceito à sala de origem (até 20 gatilhos e 20 pedidos por sala).
function bindActivityTurn(observer, turnId, origin) {
  if (observer.closed || observer.signal?.aborted || !isActivityId(turnId) || !origin || !isActivityId(origin.room_id))
    return false;
  const triggers = origin.trigger_message_ids ?? [],
    requests = origin.response_request_ids ?? [];
  if (
    !Array.isArray(triggers) ||
    !triggers.every(value => Number.isSafeInteger(value) && value > 0) ||
    !Array.isArray(requests) ||
    !requests.every(isActivityId)
  )
    return false;
  const execution = activityExecution(observer, turnId);
  if (!execution) return false;
  let room = execution.rooms.get(origin.room_id);
  if (!room) {
    room = {
      id: origin.room_id,
      triggers: new Set(),
      requests: new Set(),
      version: 0,
      activity: null,
      retryAt: 0,
      blocked: false,
    };
    execution.rooms.set(room.id, room);
  }
  let changed = false;
  for (const value of triggers)
    if (!room.triggers.has(value) && room.triggers.size < 20) {
      room.triggers.add(value);
      changed = true;
    }
  for (const value of requests)
    if (!room.requests.has(value) && room.requests.size < 20) {
      room.requests.add(value);
      changed = true;
    }
  if (changed) room.version++;
  void scheduleRoomActivity(observer);
  return true;
}
// Página de thread/turns/list (limit 1): formato inesperado desliga a paginação; válida, comprova a
// observação, atualiza os turnos presentes e expira os em curso que não vieram.
function applyActivityTurnPage(observer, thread, page) {
  const { executions, report } = observer;
  if (
    !Array.isArray(page.data) ||
    page.data.length > 1 ||
    page.data.some(
      turn => !isActivityId(turn?.id) || !['inProgress', 'completed', 'failed', 'interrupted'].includes(turn.status),
    )
  ) {
    observer.paginationAvailable = false;
    report('runtime_pagination_unavailable');
  } else {
    observer.paginationAvailable = true;
    observer.proven = true;
    const present = new Set();
    for (const turn of page.data)
      if (
        (turn.status === 'inProgress' && thread.status.type === 'active') ||
        (turn.status !== 'inProgress' && executions.has(turn.id))
      ) {
        present.add(turn.id);
        observeActivityTurn(observer, turn);
      }
    for (const execution of executions.values())
      if (execution.status === 'inProgress' && !present.has(execution.id)) execution.observedAt = -Infinity;
  }
}
async function pollRuntimeActivity(observer) {
  const { executions, threadId, rpc, signal, now, renewMs, report, runtime } = observer;
  if (observer.closed || signal?.aborted) return;
  if (observer.channelClosed) {
    await scheduleRoomActivity(observer);
    return;
  }
  try {
    const revision = observer.runtimeRevision;
    const read = await rpc.request('thread/read', { threadId, includeTurns: false }),
      thread = read?.thread;
    // Um evento posterior ao início da leitura é a evidência mais recente.
    if (revision !== observer.runtimeRevision) {
      await scheduleRoomActivity(observer);
      return;
    }
    if (thread?.id !== threadId || !['active', 'idle'].includes(thread.status?.type)) {
      runtime({ state: 'unknown' });
      observer.observable = false;
      for (const execution of executions.values()) {
        execution.eventActive = false;
        execution.observedAt = -Infinity;
      }
    } else {
      runtime({ state: thread.status.type === 'active' ? 'busy' : 'available' });
      observer.observable = true;
      if (thread.status.type === 'idle')
        for (const execution of executions.values())
          if (execution.status === 'inProgress')
            observeActivityTurn(observer, { id: execution.id, status: 'completed' });
      const eventActive =
        thread.status.type === 'active' &&
        [...executions.values()].some(execution => execution.eventActive && execution.status === 'inProgress');
      if (
        !eventActive &&
        observer.paginationAvailable !== false &&
        (thread.status.type === 'active' || !observer.proven)
      ) {
        // Opcional e limitado: sem itens, sem histórico integral e sem resume.
        let page;
        try {
          page = await rpc.request('thread/turns/list', {
            threadId,
            limit: 1,
            sortDirection: 'desc',
            itemsView: 'notLoaded',
          });
        } catch {
          observer.paginationAvailable = false;
          report('runtime_pagination_unavailable');
        }
        if (revision !== observer.runtimeRevision) {
          await scheduleRoomActivity(observer);
          return;
        }
        if (page) applyActivityTurnPage(observer, thread, page);
      }
    }
  } catch {
    runtime({ state: 'unknown' });
    observer.observable = false;
    if (!signal?.aborted && now() >= observer.nextDiagnostic) {
      report('runtime_observation_unavailable');
      observer.nextDiagnostic = now() + renewMs;
    }
  }
  await scheduleRoomActivity(observer);
}

// Observação passiva: nem leitura, capacidade ou heartbeat iniciam um turno do modelo.
// Origens locais vêm de entregas confirmadas ou vínculo explícito de track-work.
export function codexActivityObserver({
  threadId,
  rpc,
  callSmartme,
  signal,
  wait = waitForPoll,
  now = () => performance.now(),
  createId = randomUUID,
  log = console.error,
  pollMs = 2000,
  renewMs = 10000,
  onRuntimeObservation,
}) {
  if (!/^[a-zA-Z0-9_-]{8,100}$/.test(threadId ?? '') || typeof callSmartme !== 'function')
    fail(msg('connector.codexActivity.observerInvalid'));
  const emit = jsonLogger('smartme-codex-activity', log, { safe: true }),
    report = event => emit(event, { thread_id: threadId });
  const runtime = observation => {
    try {
      onRuntimeObservation?.(observation);
    } catch {
      report('runtime_report_unavailable');
    }
  };
  // Estado comum aos eventos do socket, à leitura periódica e à fila de envios.
  const observer = {
    threadId,
    rpc,
    callSmartme,
    signal,
    now,
    createId,
    renewMs,
    report,
    runtime,
    executions: new Map(),
    terminal: new Set(),
    closed: false,
    channelClosed: false,
    observable: false,
    proven: false,
    paginationAvailable: null,
    runtimeRevision: 0,
    draining: Promise.resolve(),
    capability: null,
    capabilityRetry: 0,
    nextDiagnostic: 0,
    lastGeneration: undefined,
  };
  const offNotification = rpc.onNotification?.(notice => observeRuntimeNotice(observer, notice));
  const offClose = rpc.onClose?.(() => observeRuntimeClose(observer));
  return {
    bindTurn(turnId, origin) {
      return bindActivityTurn(observer, turnId, origin);
    },
    poll() {
      return pollRuntimeActivity(observer);
    },
    settled: () => observer.draining ?? Promise.resolve(),
    async run() {
      while (!observer.closed && !signal?.aborted) {
        await this.poll();
        if (!observer.closed && !signal?.aborted) await wait(pollMs, signal);
      }
    },
    close() {
      observer.closed = true;
      offNotification?.();
      offClose?.();
    },
  };
}

export function codexConnectionPresence(
  state,
  identity,
  { request = requestJson, signal, log = console.error, now = () => performance.now(), onThreadClosed } = {},
) {
  const enabled = identity?.connection?.credential_kind === 'control' && identity.connection.state === 'active';
  let pending = Promise.resolve(),
    lastState,
    lastAt = -Infinity,
    closing = false;
  const report = jsonLogger('smartme-codex-presence', log, { safe: true });
  return {
    observe(observation) {
      if (!enabled || closing || signal?.aborted || !['available', 'busy', 'unknown'].includes(observation?.state))
        return;
      if (observation.closed === true) {
        closing = true;
        pending = pending.then(async () => {
          try {
            await request(state, '/api/connection/close', {
              method: 'POST',
              data: {},
              signal: AbortSignal.timeout(2000),
            });
            report('connection_closed');
          } catch {
            report('close_unavailable');
          }
        });
        onThreadClosed?.();
        return;
      }
      const at = now();
      if (observation.state === lastState && at - lastAt < 30000) return;
      lastState = observation.state;
      lastAt = at;
      const value = observation.state;
      pending = pending.then(async () => {
        if (signal?.aborted || closing) return;
        try {
          await request(state, '/api/connections/heartbeat', { method: 'POST', data: { runtime: value }, signal });
        } catch {
          lastAt = -Infinity;
          if (!signal?.aborted) report('heartbeat_unavailable');
        }
      });
    },
    settled: () => pending,
  };
}
