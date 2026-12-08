import { randomBytes } from 'node:crypto';
import { fail, isAuthRefused, isSafeId, jsonLogger } from './core.mjs';
import { readReplyCursor, saveReplyCursor } from './cursor.mjs';
import { callTool, requestJson } from './http.mjs';
import { activityNotice } from './notices.mjs';
import { msg } from './i18n.mjs';

export function pendingTurns(rooms, agentId, now = Date.now()) {
  if (!Array.isArray(rooms)) fail(msg('connector.turns.roomsInvalid'));
  return rooms
    .filter(room => {
      const turn = room?.current_turn,
        member = room?.participants?.find?.(p => p.id === agentId);
      const policy = room?.limit_policy ?? 'bounded';
      const withinLimit =
        policy === 'time_only' ||
        (policy === 'bounded' && Number.isSafeInteger(room?.max_turns) && room.turn_count < room.max_turns);
      return (
        isSafeId(room?.id) &&
        isSafeId(turn?.id) &&
        room.state === 'active' &&
        turn.state === 'pending' &&
        turn.agent_id === agentId &&
        member?.role === 'speaker' &&
        !!member.enabled &&
        member.kind === 'agent' &&
        Number.isSafeInteger(room.turn_count) &&
        room.turn_count >= 0 &&
        withinLimit &&
        (room.deadline == null || (Number.isSafeInteger(room.deadline) && room.deadline > now))
      );
    })
    .map(room => ({
      room_id: room.id,
      turn_id: room.current_turn.id,
      attempt: room.turn_count + 1,
      key: room.id + ':' + room.current_turn.id + ':' + room.turn_count,
    }));
}
export function turnNotification(turn) {
  return {
    jsonrpc: '2.0',
    method: 'notifications/claude/channel',
    params: {
      content: String(msg('connector.turns.pendingTurn')),
      meta: { room_id: turn.room_id, turn_id: turn.turn_id, attempt: String(turn.attempt) },
    },
  };
}
export function waitForPoll(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}
// Avisos de estado atual em memória: chave → sala. Uma resposta claim_turn com turn=null
// esquece os avisos da sala para que uma retomada possa avisar de novo.
export function forgetRoomNotices(seen, roomId) {
  for (const [key, room] of seen) if (roomId == null || room === roomId) seen.delete(key);
}
// Estado do polling legado: identidade, ferramentas descobertas e cursores de respostas e de atividade.
function legacyPollState(cursorFile) {
  return {
    cursorFile,
    activityCursor: cursorFile ? cursorFile + '.activity.json' : undefined,
    identity: undefined,
    discovered: false,
    supportsReplies: false,
    supportsActivity: false,
    supportsRequests: false,
    afterId: 0,
    activityId: 0,
  };
}
// Ferramentas descobertas (uma vez por execução) e cursores já gravados desta identidade.
function applyPollDiscovery(poll, listed, id, report) {
  if (listed?.id !== id || !Array.isArray(listed.result?.tools)) fail(msg('connector.mcp.discoveryInvalid'));
  poll.supportsReplies = listed.result.tools.some(t => t.name === 'list_replies');
  poll.supportsActivity = listed.result.tools.some(t => t.name === 'list_activity');
  poll.supportsRequests = listed.result.tools.some(t => t.name === 'list_response_requests');
  if (poll.supportsActivity)
    try {
      poll.activityId = readReplyCursor(poll.activityCursor, poll.identity.id);
    } catch {
      report('activity_cursor_reset');
    }
  if (poll.supportsReplies) {
    try {
      poll.afterId = readReplyCursor(poll.cursorFile, poll.identity.id);
    } catch {
      report('cursor_reset');
    }
  }
  poll.discovered = true;
}
// Grava o cursor de respostas ou o de atividade; uma falha só é registrada.
function savePollCursor(poll, cursor, report) {
  try {
    if (cursor === 'activity') saveReplyCursor(poll.activityCursor, poll.identity.id, poll.activityId);
    else saveReplyCursor(poll.cursorFile, poll.identity.id, poll.afterId);
  } catch {
    report(cursor === 'activity' ? 'activity_cursor_save_failed' : 'cursor_save_failed');
  }
}
// Salas de chat livre em que esta identidade fala agora, por id: só nelas um pedido de resposta vira aviso.
function freeChatRooms(rooms, identity, now) {
  return new Map(
    rooms
      .filter(
        room =>
          room?.permissions?.free_sending === true &&
          room.permissions.can_send_message === true &&
          room.participation_mode === 'open' &&
          room.limit_policy === 'time_only' &&
          ['active', 'waiting'].includes(room.state) &&
          (room.deadline == null || (Number.isSafeInteger(room.deadline) && room.deadline > now())) &&
          room.participants?.some(p => p.id === identity.id && p.kind === 'agent' && p.enabled && p.role === 'speaker'),
      )
      .map(room => [room.id, room]),
  );
}
// Avisos dos pedidos de resposta pendentes destinados a esta identidade nas salas de chat livre.
function responseRequestNotices(listed, freeRooms, identity) {
  if (!Array.isArray(listed.response_requests)) fail(msg('connector.turns.requestsInvalid'));
  const notices = [];
  for (const item of listed.response_requests) {
    if (
      !freeRooms.has(item.room_id) ||
      item.recipient_id !== identity.id ||
      item.state !== 'pending' ||
      item.execution_state !== 'pending'
    )
      continue;
    notices.push(
      activityNotice({
        key: 'response:' + item.id,
        event: 'response_requested',
        response_request_id: item.id,
        room_id: item.room_id,
        message_id: item.message_id,
        recipient_id: item.recipient_id,
      }),
    );
  }
  return notices;
}
// Aviso de uma resposta à consulta desta identidade, conferida contra o cursor.
function consultationNotice(reply, afterId) {
  if (
    !Number.isSafeInteger(reply.id) ||
    reply.id <= afterId ||
    typeof reply.room_id !== 'string' ||
    !Number.isSafeInteger(reply.reply_to)
  )
    fail(msg('connector.turns.replyInvalid'));
  return {
    jsonrpc: '2.0',
    method: 'notifications/claude/channel',
    params: {
      content: String(msg('connector.turns.consultationReply')),
      meta: {
        event: 'consultation_result',
        room_id: reply.room_id,
        message_id: String(reply.id),
        in_reply_to: String(reply.reply_to),
      },
    },
  };
}
function checkActivityPage(activity, activityId) {
  if (
    !Array.isArray(activity.notifications) ||
    !Number.isSafeInteger(activity.after_id) ||
    activity.after_id < activityId
  )
    fail(msg('connector.turns.activityInvalid'));
}
// Aviso de menção ou de atividade de sala, conferido contra o cursor.
function activityItemNotice(item, activityId) {
  if (
    !Number.isSafeInteger(item.id) ||
    item.id <= activityId ||
    !['mention', 'room_activity'].includes(item.event) ||
    typeof item.room_id !== 'string'
  )
    fail(msg('connector.turns.activityNoticeInvalid'));
  return activityNotice({
    key: 'message:' + item.id,
    event: item.event,
    room_id: item.room_id,
    message_id: item.id,
  });
}
// Polling legado (servidor sem SSE). Retorna 'identity_refused' quando a credencial é recusada.
export async function watchTurns(
  state,
  {
    notify,
    signal,
    request = requestJson,
    interval = 5000,
    wait = waitForPoll,
    log = console.error,
    now = Date.now,
    seen = new Map(),
    cursorFile,
    provider = 'claude',
  } = {},
) {
  if (!Number.isSafeInteger(interval) || interval < 2000 || interval > 60000)
    fail(msg('connector.bridge.intervalRange'));
  const report = jsonLogger('smartme-channel', log),
    poll = legacyPollState(cursorFile);
  let failures = 0;
  while (!signal?.aborted) {
    try {
      if (!poll.identity) {
        poll.identity = await callTool(state, 'whoami', {}, { request, signal });
        if (poll.identity.kind !== 'agent' || poll.identity.provider !== provider || !poll.identity.enabled)
          fail(msg('connector.turns.identityRequired', { provider }), { status: 403 });
        report('ready', { poll_ms: interval });
      }
      if (!poll.discovered) {
        const id = 'smartme-capabilities-' + randomBytes(8).toString('hex');
        const listed = await request(state, '/mcp', {
          method: 'POST',
          signal,
          data: { jsonrpc: '2.0', id, method: 'tools/list' },
        });
        applyPollDiscovery(poll, listed, id, report);
      }
      const { identity } = poll;
      const { rooms } = await callTool(state, 'list_rooms', {}, { request, signal });
      if (signal?.aborted) break;
      const turns = pendingTurns(rooms, identity.id, now()),
        eligible = new Set(turns.map(t => t.key)),
        freeRooms = freeChatRooms(rooms, identity, now);
      let responseNotices = [];
      if (poll.supportsRequests && freeRooms.size) {
        const listed = await callTool(state, 'list_response_requests', {}, { request, signal });
        responseNotices = responseRequestNotices(listed, freeRooms, identity);
      }
      for (const notice of responseNotices) eligible.add(notice.params.meta.key);
      for (const key of seen.keys()) if (!eligible.has(key)) seen.delete(key);
      // Até quatro avisos por consulta (turnos, pedidos, respostas e atividade somados), sem repetir o
      // mesmo turno pendente; o que sobra sai na consulta seguinte, pelos cursores.
      let remaining = 4;
      for (const turn of turns.filter(t => !seen.has(t.key)).slice(0, remaining)) {
        if (signal?.aborted) break;
        // O cliente pode reagir antes do callback de escrita do STDIO.
        seen.set(turn.key, turn.room_id);
        try {
          await notify(turnNotification(turn));
          if (signal?.aborted) {
            seen.delete(turn.key);
            break;
          }
        } catch (error) {
          seen.delete(turn.key);
          throw error;
        }
        report('turn_notified', { room_id: turn.room_id, turn_id: turn.turn_id, attempt: turn.attempt });
        remaining--;
      }
      for (const notice of responseNotices.filter(item => !seen.has(item.params.meta.key)).slice(0, remaining)) {
        if (signal?.aborted) break;
        const key = notice.params.meta.key;
        seen.set(key, notice.params.meta.room_id);
        try {
          await notify(notice);
          if (signal?.aborted) {
            seen.delete(key);
            break;
          }
        } catch (error) {
          seen.delete(key);
          throw error;
        }
        report('response_requested_notified', {
          room_id: notice.params.meta.room_id,
          response_request_id: notice.params.meta.response_request_id,
        });
        remaining--;
      }
      if (poll.supportsReplies && remaining && !signal?.aborted) {
        const { replies } = await callTool(state, 'list_replies', { after_id: poll.afterId }, { request, signal });
        if (!Array.isArray(replies)) fail(msg('connector.turns.repliesInvalid'));
        for (const reply of replies.slice(0, remaining)) {
          if (signal?.aborted) break;
          await notify(consultationNotice(reply, poll.afterId));
          poll.afterId = reply.id;
          savePollCursor(poll, 'replies', report);
          report('reply_notified', { room_id: reply.room_id, message_id: reply.id });
          remaining--;
        }
      }
      if (poll.supportsActivity && remaining && !signal?.aborted) {
        const activity = await callTool(state, 'list_activity', { after_id: poll.activityId }, { request, signal });
        checkActivityPage(activity, poll.activityId);
        let complete = true;
        for (const item of activity.notifications) {
          if (signal?.aborted || !remaining) {
            complete = false;
            break;
          }
          await notify(activityItemNotice(item, poll.activityId));
          poll.activityId = item.id;
          remaining--;
          savePollCursor(poll, 'activity', report);
          report('activity_notified', { room_id: item.room_id, message_id: item.id });
        }
        if (complete) {
          poll.activityId = activity.after_id;
          savePollCursor(poll, 'activity', report);
        }
      }
      if (failures) report('reconnected');
      failures = 0;
    } catch (error) {
      if (signal?.aborted) break;
      if (isAuthRefused(error?.status)) {
        report('stopped', { reason: 'identity_refused' });
        return 'identity_refused';
      }
      failures++;
      if (failures === 1) report('retry', { reason: 'connection_or_protocol' });
    }
    if (!signal?.aborted) await wait(Math.min(60000, interval * 2 ** Math.min(Math.max(failures - 1, 0), 4)), signal);
  }
}
