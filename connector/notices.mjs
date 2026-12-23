import { fail, isFileId, isSafeId } from './core.mjs';
import { callTool, requestJson } from './http.mjs';
import { createHashForNotice } from './codex.mjs';
import { msg } from './i18n.mjs';

export function activityNotice(input) {
  const instructions = {
    turn: msg('connector.notice.turn'),
    consultation_result: msg('connector.notice.consultationResult'),
    mention: msg('connector.notice.mention'),
    room_activity: msg('connector.notice.roomActivity'),
    response_requested: msg('connector.notice.responseRequested'),
    direct_message: msg('connector.notice.directMessage'),
    room_invitation: msg('connector.notice.roomInvitation'),
    invitation_resolved: msg('connector.notice.invitationResolved'),
    request_outcome: msg('connector.notice.requestOutcome'),
  };
  if (
    !input ||
    typeof input.event !== 'string' ||
    !Object.hasOwn(instructions, input.event) ||
    typeof input.key !== 'string' ||
    !/^[a-zA-Z0-9:_-]{1,240}$/.test(input.key)
  )
    fail(msg('connector.notice.invalid'));
  const privateEvent = ['direct_message', 'room_invitation', 'invitation_resolved'].includes(input.event),
    meta = { key: input.key, event: input.event };
  const id = (field, required = true) => {
    if (input[field] === undefined && !required) return;
    if (!isSafeId(input[field])) fail(msg('connector.notice.idInvalid'));
    meta[field] = input[field];
  };
  if (privateEvent) {
    const eventId = /^private:([1-9][0-9]*)$/.exec(input.key)?.[1];
    if (!eventId || !Number.isSafeInteger(Number(eventId))) fail(msg('connector.notice.privateEventInvalid'));
    meta.event_id = eventId;
    if (input.event === 'direct_message') id('peer_id');
    else {
      id('invitation_id');
      id('room_id', false);
    }
  } else id('room_id');
  if (input.event === 'response_requested') {
    id('response_request_id');
    id('recipient_id');
    if (input.key !== 'response:' + input.response_request_id) fail(msg('connector.notice.responseRequestInvalid'));
  }
  if (input.turn_id !== undefined) {
    if (!isSafeId(input.turn_id)) fail(msg('connector.notice.turnInvalid'));
    meta.turn_id = input.turn_id;
  }
  if (input.event === 'turn' && !meta.turn_id) fail(msg('connector.notice.turnInvalid'));
  if (input.event === 'request_outcome') {
    const outcomeId = /^outcome:([1-9][0-9]*)$/.exec(input.key)?.[1];
    if (!outcomeId || !Number.isSafeInteger(Number(outcomeId)) || !requestOutcomes.includes(input.outcome))
      fail(msg('connector.notice.outcomeInvalid'));
    id('response_request_id');
    meta.outcome_id = outcomeId;
    meta.outcome = input.outcome;
  }
  const requestFields =
    { response_requested: ['dispatch_seq', 'respond_by'], turn: ['dispatch_seq'] }[input.event] ?? [];
  for (const field of ['message_id', 'in_reply_to', ...requestFields, ...(privateEvent ? ['event_id'] : [])])
    if (input[field] !== undefined && input[field] !== null) {
      const value = input[field],
        number =
          typeof value === 'number'
            ? value
            : typeof value === 'string' && /^[1-9][0-9]*$/.test(value)
              ? Number(value)
              : NaN;
      if (!Number.isSafeInteger(number) || number < 1) fail(msg('connector.notice.messageInvalid'));
      if (field === 'event_id' && meta.event_id !== String(number)) fail(msg('connector.notice.privateEventInvalid'));
      meta[field] = String(number);
    }
  if (input.event === 'direct_message' && !meta.message_id) fail(msg('connector.notice.privateMessageInvalid'));
  if (['response_requested', 'request_outcome'].includes(input.event) && !meta.message_id)
    fail(msg('connector.notice.responseRequestInvalid'));
  return {
    jsonrpc: '2.0',
    method: 'notifications/claude/channel',
    params: {
      content: String(msg('connector.notice.content', { instruction: instructions[input.event] })),
      meta,
    },
  };
}

// Desfechos de pedido de resposta avisados ao autor (request_outcomes, 1.13).
const requestOutcomes = [
  'dismissed',
  'cancelled',
  'expired',
  'room_closed',
  'execution_failed',
  'execution_interrupted',
  'reassigned',
  'reopened',
];
// Item do diário de entregas (claim_deliveries) como aviso no formato do protocolo 2: o pedido de
// resposta mantém a chave response:<id> e leva dispatch_seq à parte, o destinatário do pedido é a
// própria identidade e o evento privado leva o id da trilha. A chave do turno no diário também termina no
// despacho (turn:<id>:<dispatch_seq>); a do protocolo 2 termina na contagem de turnos e não passa por
// aqui. Só identificadores, nunca corpo.
export function ledgerNotice(item, identity) {
  const input = {
    key: item.event === 'response_requested' ? 'response:' + item.response_request_id : item.event_key,
    event: item.event,
  };
  for (const field of [
    'room_id',
    'message_id',
    'turn_id',
    'in_reply_to',
    'response_request_id',
    'peer_id',
    'invitation_id',
    'outcome',
  ])
    if (item[field] !== undefined && item[field] !== null) input[field] = item[field];
  if (item.event === 'response_requested') {
    input.recipient_id = identity?.id;
    const prefix = input.key + ':';
    if (item.event_key?.startsWith(prefix)) input.dispatch_seq = item.event_key.slice(prefix.length);
    input.respond_by = item.respond_by;
  }
  if (item.event === 'turn' && item.event_key?.startsWith('turn:' + item.turn_id + ':'))
    input.dispatch_seq = item.event_key.slice(('turn:' + item.turn_id + ':').length);
  if (item.private_event_id !== undefined) input.event_id = item.private_event_id;
  return activityNotice(input);
}

// O polling legado emite avisos sem `key`; deriva a chave equivalente do SSE atual.
// Sem evento reconhecível a chave fica indefinida e activityNotice recusa o aviso.
export function withNoticeKey(metadata) {
  if (!metadata || Object.hasOwn(metadata, 'key')) return metadata;
  const event = metadata.event ?? (metadata.turn_id ? 'turn' : undefined),
    attempt = Number(metadata.attempt);
  const key =
    event === 'turn' && Number.isSafeInteger(attempt) && attempt > 0
      ? 'turn:' + metadata.turn_id + ':' + (attempt - 1)
      : event === 'consultation_result'
        ? 'reply:' + metadata.message_id
        : ['mention', 'room_activity'].includes(event)
          ? 'message:' + metadata.message_id
          : undefined;
  return { ...metadata, event, key };
}

// Receptor: agente habilitado (o mesmo da fila, se informado) e, numa conexão, a credencial control
// ativa — listen não pode ler os dados para validar.
function checkDeliveryReceiver(identity, principalId) {
  if (
    identity?.kind !== 'agent' ||
    !identity.enabled ||
    !isFileId(identity.id) ||
    (principalId !== undefined && identity.id !== principalId)
  )
    fail(msg('connector.notice.receiverRefused'), { status: 403 });
  const connection = identity.connection;
  if (
    connection &&
    (connection.credential_kind !== 'control' ||
      connection.state !== 'active' ||
      !isFileId(connection.id) ||
      !Number.isSafeInteger(connection.generation) ||
      connection.generation < 1)
  )
    fail(msg('connector.notice.controlRequired'));
}
// Convite ainda desta identidade e da sala do aviso: pendente (room_invitation) ou resolvido
// (invitation_resolved). Retorna o motivo da recusa, ou undefined quando a referência vale.
function invitationRefusal(listed, reference, identity, now) {
  const invitation = listed?.invitations?.find(item => item.id === reference.invitation_id);
  if (
    !invitation ||
    ![invitation.inviter_id, invitation.recipient_id].includes(identity.id) ||
    (reference.room_id && reference.room_id !== invitation.room_id)
  )
    return 'invitation_unavailable';
  if (
    reference.event === 'room_invitation' &&
    (invitation.recipient_id !== identity.id ||
      invitation.state !== 'pending' ||
      !Number.isSafeInteger(invitation.expires_at) ||
      invitation.expires_at <= now())
  )
    return 'invitation_not_pending';
  if (
    reference.event === 'invitation_resolved' &&
    !['accepted', 'declined', 'cancelled', 'expired'].includes(invitation.state)
  )
    return 'invitation_unresolved';
}

// A rota atual decide os avisos espontâneos. A resposta simples dirigida à conexão
// autora pode chegar mesmo depois de mudar a rota. Só list_activity confirma o vínculo
// e a geração originais. reply_to no histórico, sozinho, pode ser resposta a terceiro.
export function noticeOnRoute(connection, meta) {
  return (
    !connection ||
    !['mention', 'room_activity'].includes(meta.event) ||
    connection.routing?.some(
      route =>
        route.room_id === meta.room_id &&
        route.is_selected === true &&
        route.target_connection_id === connection.id &&
        route.target_generation === connection.generation,
    )
  );
}
export async function confirmedRoomReply(meta, room, getActivity) {
  if (meta.event !== 'mention' || typeof getActivity !== 'function') return false;
  const id = Number(meta.message_id),
    source = room?.messages?.find(message => message.id === id)?.reply_to;
  if (!Number.isSafeInteger(source) || source < 1) return false;
  const page = await getActivity({ after_id: id - 1 });
  return !!page?.notifications?.some(
    item => item.id === id && item.event === 'mention' && item.room_id === meta.room_id && item.in_reply_to === source,
  );
}

// O desfecho é para quem fez o pedido. O get_room comprova que a leitura continua
// autorizada, mesmo após o encerramento ou a troca para observador. A consulta
// específica de autoria também funciona se a mensagem já saiu da página de histórico.
export async function readableOutcome(meta, room, principalId, connection, getResponseRequests) {
  if (
    !principalId ||
    room?.id !== meta.room_id ||
    typeof getResponseRequests !== 'function' ||
    !['active', 'waiting', 'closed', 'archived', 'paused'].includes(room.state) ||
    !room.participants?.some(
      member => member.id === principalId && member.enabled && ['speaker', 'observer'].includes(member.role),
    ) ||
    (connection && !connection.rooms?.some(scope => scope.room_id === meta.room_id))
  )
    return false;
  const messageId = Number(meta.message_id);
  const requests = await getResponseRequests({
    authored: true,
    room_id: meta.room_id,
    message_id: messageId,
    response_request_id: meta.response_request_id,
  });
  return !!requests?.response_requests?.some(
    request =>
      request.id === meta.response_request_id && request.message_id === messageId && request.room_id === meta.room_id,
  );
}

// O turno mostrado pela sala é o do aviso? Depois de pausa e retomada, o mesmo turno volta com
// dispatch_seq maior, e o aviso anterior não vale mais. Servidor anterior à 1.40 não mostra o despacho.
export const sameDispatch = (meta, turn) =>
  !meta.dispatch_seq || turn?.dispatch_seq === undefined || turn.dispatch_seq === Number(meta.dispatch_seq);

// Valida referências antes da captura local. Não entrega, responde ou assume execução.
export async function prepareExternalDelivery(
  state,
  notice,
  { request = requestJson, signal, now = Date.now, principalId } = {},
) {
  const reference = activityNotice(withNoticeKey(notice?.params?.meta ?? notice)).params.meta,
    tool = (name, args = {}) => callTool(state, name, args, { request, signal }),
    identity = await tool('whoami');
  checkDeliveryReceiver(identity, principalId);
  const connection = identity.connection;
  const refused = reason => ({ eligible: false, reason });
  let messageId = reference.message_id ? Number(reference.message_id) : null;
  const privateEvent = ['direct_message', 'room_invitation', 'invitation_resolved'].includes(reference.event);
  if (privateEvent) {
    if (connection) return refused('connection_private_scope');
    if (reference.event === 'direct_message') {
      if (!identity.can_contact) return refused('contact_disabled');
      const direct = await tool('list_direct_messages', {
          peer_id: reference.peer_id,
          after_id: messageId - 1,
          limit: 1,
        }),
        message = direct?.messages?.find(item => item.id === messageId);
      if (
        direct?.peer?.id !== reference.peer_id ||
        message?.author_id !== reference.peer_id ||
        message?.recipient_id !== identity.id
      )
        return refused('message_unavailable');
    } else {
      const listed = await tool('list_invitations', { invitation_id: reference.invitation_id }),
        reason = invitationRefusal(listed, reference, identity, now);
      if (reason) return refused(reason);
    }
  } else {
    if (reference.event === 'response_requested' && reference.recipient_id !== identity.id)
      return refused('another_recipient');
    if (reference.event === 'consultation_result') {
      // list_replies autentica a autoria da pergunta e sua conexão/geração.
      // Mudar a rota futura não transfere o resultado de uma consulta anterior.
      const listed = await tool('list_replies', { after_id: messageId - 1 }),
        reply = listed?.replies?.find(item => item.id === messageId && item.room_id === reference.room_id);
      if (
        !reply ||
        !Number.isSafeInteger(reply.reply_to) ||
        reply.reply_to < 1 ||
        (reference.in_reply_to && reply.reply_to !== Number(reference.in_reply_to))
      )
        return refused('consultation_unavailable');
    }
    let room = await tool('get_room', { room_id: reference.room_id, after_id: messageId ? messageId - 1 : 0 });
    if (room?.id !== undefined && room.id !== reference.room_id) return refused('another_room');
    if (!messageId && reference.event === 'turn' && Number.isSafeInteger(room.current_turn?.request_message_id)) {
      messageId = room.current_turn.request_message_id;
      reference.message_id = String(messageId);
      if (!room.messages?.some(message => message.id === messageId))
        room = await tool('get_room', { room_id: reference.room_id, after_id: messageId - 1 });
    }
    const outcome = reference.event === 'request_outcome';
    if (outcome) {
      if (
        !(await readableOutcome(reference, room, identity.id, connection, args => tool('list_response_requests', args)))
      )
        return refused('room_unavailable');
    } else if (
      !['active', 'waiting', 'paused'].includes(room?.state) ||
      (room.deadline != null && (!Number.isSafeInteger(room.deadline) || room.deadline <= now()))
    )
      return refused('room_unavailable');
    if (
      !outcome &&
      !room.participants?.some(member => member.id === identity.id && member.enabled && member.role === 'speaker')
    )
      return refused('not_speaker');
    const paused = () => fail(msg('connector.notice.paused'), { code: 'delivery_deferred' });
    const sameTarget = item =>
      !connection ||
      (item?.target_connection_id === connection.id && item?.target_generation === connection.generation);
    if (reference.event === 'turn') {
      if (room.state === 'paused' && room.current_turn == null) paused();
      if (
        room.current_turn?.id !== reference.turn_id ||
        room.current_turn.agent_id !== identity.id ||
        !sameTarget(room.current_turn) ||
        !sameDispatch(reference, room.current_turn) ||
        (room.current_turn.state !== 'pending' &&
          !(room.state === 'paused' && room.current_turn.state === 'interrupted'))
      )
        return refused('turn_not_pending');
    }
    if (reference.event === 'response_requested') {
      const listed = await tool('list_response_requests', {
          room_id: reference.room_id,
          response_request_id: reference.response_request_id,
        }),
        pending = listed?.response_requests?.find(item => item.id === reference.response_request_id);
      if (
        !pending ||
        pending.room_id !== reference.room_id ||
        pending.message_id !== messageId ||
        pending.recipient_id !== identity.id ||
        (reference.dispatch_seq && pending.dispatch_seq !== Number(reference.dispatch_seq)) ||
        !sameTarget(pending) ||
        pending.state !== 'pending' ||
        (pending.execution_state !== 'pending' &&
          !(room.state === 'paused' && pending.execution_state === 'interrupted'))
      )
        return refused('request_not_pending');
    }
    const latest = room.turn_request?.after_message_id ?? room.messages?.at(-1)?.id;
    if (reference.event === 'room_activity' && latest !== messageId) return refused('superseded_activity');
    if (room.state === 'paused') paused();
    if (
      !noticeOnRoute(connection, reference) &&
      !(await confirmedRoomReply(reference, room, args => tool('list_activity', args)))
    )
      return refused('not_selected_route');
    // after_id=0 pede a página mais recente, não o começo: a primeira mensagem da base pode não vir nela.
    if (!outcome && messageId > 1 && !room.messages?.some(message => message.id === messageId))
      return refused('message_unavailable');
    if (!outcome && room.permissions?.free_sending === true && room.permissions.can_send_message !== true)
      return refused('cannot_send');
  }
  // Leitores do protocolo 2 preservam a chave anterior. No diário, cada despacho
  // retomado é trabalho novo, ainda que o primeiro arquivo continue na inbox. A chave do turno já o traz.
  const key =
    reference.event === 'response_requested' && reference.dispatch_seq
      ? reference.key + ':' + reference.dispatch_seq
      : reference.key;
  return {
    eligible: true,
    principal_id: identity.id,
    ...(connection ? { connection_id: connection.id, generation: connection.generation } : {}),
    reference,
    delivery_id: createHashForNotice(
      JSON.stringify([identity.id, connection?.id ?? 'legacy', connection?.generation ?? 0, 'inbox', key]),
    ),
  };
}
