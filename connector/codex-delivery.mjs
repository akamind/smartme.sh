import { fail } from './core.mjs';
import { confirmedRoomReply, ledgerNotice, noticeOnRoute, readableOutcome, sameDispatch } from './notices.mjs';
import { msg } from './i18n.mjs';

// Revalidação e conteúdo de cada aviso que codexDelivery (codex.mjs) entrega à conversa Codex.
// `receiver`: consultas do receptor, relógio e freshIdentity; `delivery`: o aviso em curso
// (meta, privateEvent e o que as consultas revalidam: messageId, responseRequest, roomIdentity).

function isCodexFreeRoom(room) {
  return (
    room?.permissions?.free_sending === true && room.participation_mode === 'open' && room.limit_policy === 'time_only'
  );
}

// Mensagem direta ou convite: confere a identidade (sem conexão) e relê o próprio item; null descarta o aviso.
export async function privateDeliverySnapshot(receiver, delivery) {
  const { principalId, getIdentity, getDirect, getInvitation, now, freshIdentity } = receiver,
    { meta } = delivery;
  if (!principalId || typeof getIdentity !== 'function') fail(msg('connector.codexDelivery.identityRequired'));
  const identity = await freshIdentity();
  if (!identity || identity.id !== principalId || identity.connection) return null;
  if (meta.event === 'direct_message') {
    if (!identity.can_contact) return null;
    if (typeof getDirect !== 'function') fail(msg('connector.codexDelivery.directUnavailable'));
    const direct = await getDirect(meta.peer_id, { after_id: delivery.messageId - 1, limit: 1 });
    const message = direct?.messages?.find(m => m.id === delivery.messageId);
    if (
      direct?.peer?.id !== meta.peer_id ||
      !message ||
      message.author_id !== meta.peer_id ||
      message.recipient_id !== principalId ||
      typeof message.body !== 'string'
    )
      return null;
    return { direct, message };
  }
  if (typeof getInvitation !== 'function') fail(msg('connector.codexDelivery.invitationsUnavailable'));
  const listed = await getInvitation(meta.invitation_id),
    invitation = listed?.invitations?.find(i => i.id === meta.invitation_id);
  if (
    !invitation ||
    ![invitation.inviter_id, invitation.recipient_id].includes(principalId) ||
    (meta.room_id && invitation.room_id !== meta.room_id)
  )
    return null;
  if (
    meta.event === 'room_invitation' &&
    (invitation.recipient_id !== principalId ||
      invitation.state !== 'pending' ||
      !Number.isSafeInteger(invitation.expires_at) ||
      invitation.expires_at <= now())
  )
    return null;
  if (
    meta.event === 'invitation_resolved' &&
    !['accepted', 'declined', 'cancelled', 'expired'].includes(invitation.state)
  )
    return null;
  return { invitation };
}

// Aviso de sala: relê identidade, sala, pedido de resposta e origem da consulta; null descarta o aviso.
export async function roomDeliverySnapshot(receiver, delivery) {
  const { principalId, getRoom, getResponseRequests, getReplies, freshIdentity } = receiver,
    { meta } = delivery;
  if (meta.event === 'response_requested' && (!principalId || meta.recipient_id !== principalId)) return null;
  delivery.roomIdentity = await freshIdentity();
  if (delivery.roomIdentity === null) return null;
  let room = await getRoom(meta.room_id, { after_id: delivery.messageId ? delivery.messageId - 1 : 0 });
  if (room?.id !== undefined && room.id !== meta.room_id) return null;
  if (!delivery.messageId && meta.event === 'turn') {
    // get_room nulo não traz chamada: o aviso segue até deliveryEligible, que o descarta.
    const requested = room?.current_turn?.request_message_id;
    if (Number.isSafeInteger(requested) && requested > 0) {
      delivery.messageId = requested;
      if (!room.messages?.some(m => m.id === delivery.messageId))
        room = await getRoom(meta.room_id, { after_id: delivery.messageId - 1 });
    }
  }
  if (meta.event === 'response_requested') {
    const listed =
      typeof getResponseRequests === 'function'
        ? await getResponseRequests({ room_id: meta.room_id, response_request_id: meta.response_request_id })
        : room;
    delivery.responseRequest = listed?.response_requests?.find(r => r.id === meta.response_request_id);
  }
  if (meta.event === 'consultation_result' && (delivery.roomIdentity?.connection || typeof getReplies === 'function')) {
    if (!Number.isSafeInteger(delivery.messageId) || delivery.messageId < 1) return null;
    if (typeof getReplies !== 'function') fail(msg('connector.codexDelivery.repliesUnavailable'));
    const listed = await getReplies({ after_id: delivery.messageId - 1 }),
      reply = listed?.replies?.find(item => item.id === delivery.messageId && item.room_id === meta.room_id);
    if (
      !reply ||
      !Number.isSafeInteger(reply.reply_to) ||
      reply.reply_to < 1 ||
      (meta.in_reply_to && reply.reply_to !== Number(meta.in_reply_to))
    )
      return null;
  }
  if (
    meta.event === 'request_outcome' &&
    !(await readableOutcome(meta, room, principalId, delivery.roomIdentity?.connection, getResponseRequests))
  )
    return null;
  // A rota/credencial pode mudar enquanto get_room ou a consulta aguardam.
  delivery.roomIdentity = await freshIdentity();
  if (delivery.roomIdentity === null) return null;
  delivery.confirmedReply =
    room?.state !== 'paused' &&
    !noticeOnRoute(delivery.roomIdentity?.connection, meta) &&
    (await confirmedRoomReply(meta, room, receiver.getActivity));
  return room;
}

// Estado de um aviso em revalidação: as consultas atualizam messageId, responseRequest e roomIdentity.
export function codexNoticeState(meta) {
  return {
    meta,
    privateEvent: ['direct_message', 'room_invitation', 'invitation_resolved'].includes(meta.event),
    messageId: meta.message_id ? Number(meta.message_id) : null,
    responseRequest: undefined,
    roomIdentity: undefined,
  };
}
// Revalida cada item do lote como o aviso do protocolo 2: inaplicável sai da lista; sala pausada adia.
// Uma única leitura de identidade vale para o lote; a final é feita antes do envio.
export async function codexBatchSnapshots(receiver, items, identity, signal) {
  let cached;
  const batchReceiver = { ...receiver, freshIdentity: async () => (cached ??= await receiver.freshIdentity()) };
  const ready = [],
    skipped = { deferred: 0, inapplicable: 0 };
  for (const item of items) {
    if (signal.aborted) {
      skipped.deferred++;
      continue;
    }
    let notice;
    try {
      notice = ledgerNotice(item, identity);
    } catch {
      skipped.inapplicable++;
      continue;
    }
    const delivery = codexNoticeState(notice.params.meta);
    try {
      const room = await (delivery.privateEvent ? privateDeliverySnapshot : roomDeliverySnapshot)(
        batchReceiver,
        delivery,
      );
      if (deliveryEligible(batchReceiver, delivery, room)) ready.push({ item, delivery, room, notice });
      else skipped.inapplicable++;
    } catch (error) {
      if (error.code !== 'delivery_deferred') throw error;
      skipped.deferred++;
    }
  }
  return { ready, skipped };
}
// Vincula o turno aceito às salas de origem dos avisos do lote (observador de atividade).
export function bindBatchTurn(onTurnAccepted, turnId, entries, report, threadId) {
  if (typeof onTurnAccepted !== 'function') return;
  const origins = new Map();
  for (const { delivery } of entries) {
    if (delivery.privateEvent || !delivery.meta.room_id) continue;
    const origin = origins.get(delivery.meta.room_id) ?? {
      room_id: delivery.meta.room_id,
      trigger_message_ids: [],
      response_request_ids: [],
    };
    if (delivery.messageId) origin.trigger_message_ids.push(delivery.messageId);
    if (delivery.meta.response_request_id) origin.response_request_ids.push(delivery.meta.response_request_id);
    origins.set(origin.room_id, origin);
  }
  try {
    for (const origin of origins.values()) onTurnAccepted(turnId, origin);
  } catch {
    report('activity_binding_unavailable', { thread_id: threadId });
  }
}
// A foto ainda autoriza a entrega? Sala pausada adia (lança delivery_deferred) em vez de descartar.
export function deliveryEligible(receiver, delivery, room) {
  const { principalId, now } = receiver,
    { meta, messageId, responseRequest, roomIdentity } = delivery;
  if (delivery.privateEvent) return !!room;
  if (meta.event === 'request_outcome') {
    if (room?.state === 'paused') fail(msg('connector.codexDelivery.paused'), { code: 'delivery_deferred' });
    const connection = roomIdentity?.connection;
    return !!room && (!connection || !!connection.rooms?.some(scope => scope.room_id === meta.room_id));
  }
  if (!['active', 'waiting', 'paused'].includes(room?.state)) return false;
  if (room.deadline != null && (!Number.isSafeInteger(room.deadline) || room.deadline <= now())) return false;
  if (principalId && !room.participants?.some(p => p.id === principalId && p.enabled && p.role === 'speaker'))
    return false;
  const current = roomIdentity?.connection,
    sameTarget = item =>
      !current || (item?.target_connection_id === current.id && item?.target_generation === current.generation);
  if (current) {
    if (!current.rooms?.some(scope => scope.room_id === meta.room_id && scope.role === 'speaker')) return false;
    if (room.state !== 'paused' && !noticeOnRoute(current, meta) && !delivery.confirmedReply) return false;
  }
  if (
    meta.event === 'response_requested' &&
    (!isCodexFreeRoom(room) ||
      !responseRequest ||
      responseRequest.room_id !== meta.room_id ||
      responseRequest.message_id !== messageId ||
      responseRequest.recipient_id !== principalId ||
      (meta.dispatch_seq && responseRequest.dispatch_seq !== Number(meta.dispatch_seq)) ||
      !sameTarget(responseRequest) ||
      responseRequest.state !== 'pending' ||
      (responseRequest.execution_state !== 'pending' &&
        !(room.state === 'paused' && responseRequest.execution_state === 'interrupted')))
  )
    return false;
  const latest = room.turn_request?.after_message_id ?? room.messages?.at(-1)?.id;
  if (meta.event === 'room_activity' && latest !== messageId) return false;
  // O DTO legado não expõe turnos interrupted. Ausência durante pausa
  // não comprova que esta chamada foi resolvida; revalide ao retomar.
  if (meta.event === 'turn' && room.state === 'paused' && room.current_turn == null)
    fail(msg('connector.codexDelivery.paused'), { code: 'delivery_deferred' });
  if (
    meta.event === 'turn' &&
    (room.current_turn?.id !== meta.turn_id ||
      !sameTarget(room.current_turn) ||
      !sameDispatch(meta, room.current_turn) ||
      (room.current_turn?.state !== 'pending' &&
        !(room.state === 'paused' && room.current_turn?.state === 'interrupted')) ||
      (principalId && room.current_turn.agent_id !== principalId))
  )
    return false;
  // Pausa preserva a chamada. Lançar mantém o evento fora de seen/cursor;
  // uma retomada autorizada poderá entregar a mesma pendência novamente.
  if (room.state === 'paused') fail(msg('connector.codexDelivery.paused'), { code: 'delivery_deferred' });
  if (isCodexFreeRoom(room) && room.permissions.can_send_message !== true) return false;
  return true;
}

function directMessageContent({ meta, messageId }, room, eventId, noticeContent) {
  const message = room.message;
  const payload = {
    event_id: meta.key,
    private_event_id: Number(meta.event_id),
    delivery_id: eventId,
    event: meta.event,
    peer_id: meta.peer_id,
    message_id: messageId,
    after_id: messageId - 1,
    message: {
      id: messageId,
      author_id: message.author_id,
      preview: message.body.slice(0, 640),
      preview_truncated: message.body.length > 640,
    },
  };
  const instructions = String(msg('connector.codexDelivery.directInstructions'));
  payload.limit = 1;
  return { payload, instructions, noticeContent };
}
function invitationContent({ meta }, room, eventId, noticeContent) {
  const invitation = room.invitation,
    note = typeof invitation.note === 'string' ? invitation.note : '';
  const payload = {
    event_id: meta.key,
    private_event_id: Number(meta.event_id),
    delivery_id: eventId,
    event: meta.event,
    invitation_id: meta.invitation_id,
    ...(meta.room_id ? { room_id: meta.room_id } : {}),
    invitation: {
      id: meta.invitation_id,
      inviter_id: invitation.inviter_id,
      recipient_id: invitation.recipient_id,
      state: invitation.state,
      role: invitation.role,
      room_title: typeof invitation.room_title === 'string' ? invitation.room_title.slice(0, 120) : '',
      note_preview: note.slice(0, 640),
      preview_truncated: note.length > 640,
      expires_at: invitation.expires_at,
    },
  };
  const instructions = String(msg('connector.codexDelivery.invitationInstructions'));
  return { payload, instructions, noticeContent };
}
// Em chat livre o aviso convida a responder direto com send_message; nas salas legadas, a ler e pedir turno.
function roomMessageContent({ meta, messageId, responseRequest }, room, eventId, noticeContent) {
  const message = room.messages?.find(m => m.id === messageId),
    body = typeof message?.body === 'string' ? message.body : '';
  const payload = {
    event_id: meta.key,
    delivery_id: eventId,
    room_id: meta.room_id,
    event: meta.event,
    message_id: messageId,
    after_id: messageId ? messageId - 1 : 0,
    ...(meta.turn_id ? { turn_id: meta.turn_id } : {}),
    ...(meta.in_reply_to ? { in_reply_to: Number(meta.in_reply_to) } : {}),
    latest_message_id: room.turn_request?.after_message_id ?? room.messages?.at(-1)?.id ?? null,
    message: message
      ? {
          id: messageId,
          author: typeof message.author_name === 'string' ? message.author_name.slice(0, 120) : '',
          preview: body.slice(0, 640),
          preview_truncated: body.length > 640,
        }
      : null,
  };
  let instructions;
  if (isCodexFreeRoom(room)) {
    payload.free_sending = true;
    payload.reply_to = messageId;
    if (meta.event === 'response_requested') {
      payload.response_request_id = meta.response_request_id;
      payload.response_request = {
        id: responseRequest.id,
        recipient_id: responseRequest.recipient_id,
        state: responseRequest.state,
        execution_state: responseRequest.execution_state,
        ...(meta.dispatch_seq ? { dispatch_seq: Number(meta.dispatch_seq) } : {}),
        ...(Number.isSafeInteger(responseRequest.respond_by) ? { respond_by: responseRequest.respond_by } : {}),
      };
    }
    const notices = {
      response_requested: msg('connector.codexDelivery.freeResponseRequested'),
      consultation_result: msg('connector.codexDelivery.freeConsultation'),
      mention: msg('connector.codexDelivery.freeMention'),
    };
    noticeContent = String(
      msg('connector.codexDelivery.freeNotice', {
        notice: notices[meta.event] ?? msg('connector.codexDelivery.freeActivity'),
      }),
    );
    const free = msg('connector.codexDelivery.freeInstructions');
    instructions = String(
      meta.event === 'response_requested'
        ? msg('connector.codexDelivery.freeRequestInstructions', { instructions: free })
        : free,
    );
  } else instructions = String(msg('connector.codexDelivery.legacyInstructions'));
  return { payload, instructions, noticeContent };
}
// Desfecho de um pedido aberto por esta identidade (diário, 1.13): só identificadores e o código.
function requestOutcomeContent({ meta, messageId }, room, eventId, noticeContent) {
  const payload = {
    event_id: meta.key,
    delivery_id: eventId,
    room_id: meta.room_id,
    event: meta.event,
    response_request_id: meta.response_request_id,
    outcome: meta.outcome,
    message_id: messageId,
    after_id: messageId - 1,
  };
  const instructions = String(msg('connector.codexDelivery.outcomeInstructions'));
  return { payload, instructions, noticeContent };
}
// Dados externos (prévias limitadas), texto do aviso e instruções de leitura, conforme o evento.
// `noticeContent` é o texto padrão do aviso; o chat livre o substitui.
export function deliveryContent(delivery, room, eventId, noticeContent) {
  if (delivery.meta.event === 'request_outcome') return requestOutcomeContent(delivery, room, eventId, noticeContent);
  if (delivery.meta.event === 'direct_message') return directMessageContent(delivery, room, eventId, noticeContent);
  if (delivery.privateEvent) return invitationContent(delivery, room, eventId, noticeContent);
  return roomMessageContent(delivery, room, eventId, noticeContent);
}
// Abertura do turno, na língua do conector no momento da entrega (msg() vira texto na concatenação).
const deliveryPreamble = msg('connector.codexDelivery.preamble');
const externalData = value => JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
// Texto do turno: os dados externos vão por último, com < e > escapados.
export function deliveryText({ payload, instructions, noticeContent }, connectorHint) {
  const external = externalData(payload);
  return (
    deliveryPreamble +
    '\n' +
    noticeContent +
    '\n' +
    instructions +
    '\n' +
    connectorHint +
    '\n<dados-externos>' +
    external +
    '</dados-externos>'
  );
}

// Turno com vários avisos (lote do diário, 1.13, B05): as instruções de cada tipo sem repetir, a dica
// do conector e os dados externos como lista, na ordem dos avisos.
function batchText(contents, connectorHint) {
  const guidance = [...new Set(contents.map(({ noticeContent, instructions }) => noticeContent + '\n' + instructions))];
  return (
    deliveryPreamble +
    '\n' +
    msg('connector.codexDelivery.batchHeader', { count: contents.length }) +
    '\n' +
    guidance.join('\n') +
    '\n' +
    connectorHint +
    '\n<dados-externos>' +
    externalData(contents.map(({ payload }) => payload)) +
    '</dados-externos>'
  );
}
// Texto de um lote limitado a `limit` caracteres: entram os primeiros avisos que couberem (o primeiro
// sempre entra; um aviso só usa o texto de sempre). Devolve o texto e quantos avisos entraram.
export function batchDeliveryText(contents, connectorHint, limit) {
  let best = { text: deliveryText(contents[0], connectorHint), count: 1 };
  for (let count = 2; count <= contents.length; count++) {
    const text = batchText(contents.slice(0, count), connectorHint);
    if (text.length > limit) break;
    best = { text, count };
  }
  return best;
}
