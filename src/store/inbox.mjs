import { ensure } from '../errors.mjs';
import { msg } from '../i18n.mjs';
import { readInput, inputs } from '../contracts.mjs';
import { adminHuman, contactEnabled, freeRoom } from './rules.mjs';

// Cada trilha do SSE de agentes lê até 50 candidatos por consulta. Nas páginas (activityPage,
// privateInboxPage, inbox), `full` diz se vieram 50: o replay do protocolo 2 só termina numa
// trilha depois de uma página incompleta ou com o cursor na cabeça capturada.
const pageSize = 50;

// Estados de sala lidos pelas trilhas: os protocolos 1 e 2 leem salas ativas ou aguardando; o diário
// de entregas lê também as pausadas, para a pendência entrar na fila (bloqueada até a retomada) em vez
// de o cursor passar por ela.
const activeStates = "('active','waiting')",
  ledgerStates = "('active','waiting','paused')";

// Respostas a perguntas do próprio agente. Sem `until`, é a consulta de list_replies. Com ele,
// a janela é a da página de atividade, (after, until], nas mesmas salas candidatas: cabem no
// máximo os candidatos dessa página, e respostas de salas fora dela não ocupam o limite.
function replyRows(store, p, after, until = null, states = activeStates) {
  const inPage = until === null ? '' : `AND m.id<=? AND member.role='speaker' AND r.state IN ${states}`;
  return store.all(
    `SELECT m.id,m.room_id,m.author_id,m.reply_to FROM messages m JOIN messages q ON q.id=m.reply_to JOIN rooms r ON r.id=m.room_id
      JOIN members member ON member.room_id=m.room_id AND member.principal_id=?
      WHERE m.id>? ${inPage} AND q.author_id=? AND q.requires_response=1 AND m.author_id<>? AND m.requires_response=0
      AND (r.participation_mode<>'open' OR r.limit_policy<>'time_only' OR m.notify='room' OR (m.notify='mentioned' AND instr(m.mentions,?)>0))
      AND (? IS NULL OR EXISTS(SELECT 1 FROM connection_rooms scope WHERE scope.connection_id=? AND scope.room_id=r.id))
      AND (? IS NULL OR q.author_connection_id=? AND q.author_connection_generation=?) ORDER BY m.id LIMIT ${pageSize}`,
    p.id,
    after,
    ...(until === null ? [] : [until]),
    p.id,
    p.id,
    JSON.stringify(p.id),
    p.connection_id ?? null,
    p.connection_id ?? null,
    p.connection_id ?? null,
    p.connection_id ?? null,
    p.connection_generation ?? null,
  );
}

// Trilha de salas a partir de `after`, sem varrer nem reconferir a identidade (quem chama já fez
// as duas coisas): turnos e pedidos pendentes (estado atual, fora do cursor), respostas e atividade
// da página de mensagens. Cada entrada traz o aviso do protocolo 1/2 (notice) e, nos turnos e pedidos,
// a sequência de despacho (seq), que só a chave do diário de entregas usa.
function roomEntries(store, p, after, states = activeStates) {
  // Consulta direta (sem roomList): salas ativas/aguardando em que o agente
  // fala, no escopo da conexão, na ordem de atualização usada pela listagem.
  const rooms = new Map(
    store
      .all(
        `SELECT r.id,r.participation_mode,r.limit_policy,r.turn_count,r.max_turns FROM members m JOIN rooms r ON r.id=m.room_id
        WHERE m.principal_id=? AND m.role='speaker' AND r.state IN ${states}
        AND (? IS NULL OR EXISTS(SELECT 1 FROM connection_rooms s WHERE s.connection_id=? AND s.room_id=r.id)) ORDER BY r.updated_at DESC`,
        p.id,
        p.connection_id ?? null,
        p.connection_id ?? null,
      )
      .map(room => [room.id, { room, turn: null, requests: [] }]),
  );
  // Uma sala tem no máximo um turno aberto: o pendente deste agente é o turno corrente.
  for (const turn of store.all(
    "SELECT id,room_id,request_message_id,target_connection_id,target_generation,dispatch_seq FROM turns WHERE agent_id=? AND state='pending'",
    p.id,
  ))
    if (rooms.has(turn.room_id)) rooms.get(turn.room_id).turn = turn;
  for (const request of store.all(
    "SELECT * FROM response_requests WHERE recipient_id=? AND state='pending' AND execution_state='pending' ORDER BY created_at,id",
    p.id,
  ))
    rooms.get(request.room_id)?.requests.push(request);
  const allowed = new Set(rooms.keys()),
    entries = [];
  for (const { room: r, turn: t, requests } of rooms.values()) {
    if (t && store.connections.matches(p, t) && (r.limit_policy === 'time_only' || r.turn_count < r.max_turns))
      entries.push({
        seq: t.dispatch_seq,
        notice: {
          key: 'turn:' + t.id + ':' + r.turn_count,
          event: 'turn',
          room_id: r.id,
          turn_id: t.id,
          message_id: t.request_message_id,
        },
      });
    for (const request of requests)
      if (freeRoom(r) && store.connections.matches(p, request))
        entries.push({
          seq: request.dispatch_seq,
          notice: {
            key: 'response:' + request.id,
            event: 'response_requested',
            response_request_id: request.id,
            room_id: r.id,
            message_id: request.message_id,
            recipient_id: p.id,
          },
        });
  }
  // Mensagens são paginadas pelo mesmo cursor, inclusive respostas: só as da página de atividade.
  const activity = store.activityRows(p, after, states),
    replies = replyRows(store, p, after, activity.after_id, states).filter(r => allowed.has(r.room_id));
  const replyIds = new Set();
  for (const r of replies) {
    replyIds.add(r.id);
    entries.push({
      notice: {
        key: 'reply:' + r.id,
        event: 'consultation_result',
        room_id: r.room_id,
        message_id: r.id,
        in_reply_to: r.reply_to,
      },
    });
  }
  for (const n of activity.notifications)
    if (!replyIds.has(n.id) && store.connections.routeMatches(p, n.room_id))
      entries.push({ notice: { key: 'message:' + n.id, event: n.event, room_id: n.room_id, message_id: n.id } });
  return { entries, after_id: activity.after_id, full: activity.full };
}

export class InboxMethods {
  inbox(p, after = 0) {
    this.active(p);
    ensure(p.kind === 'agent', 403, msg('store.inbox.agentsOnly'));
    this.sweep();
    const page = roomEntries(this, p, after);
    return { notifications: page.entries.map(entry => entry.notice), after_id: page.after_id, full: page.full };
  }
  // Diário de entregas (1.13): a mesma trilha de salas de inbox(), com a sequência de despacho de
  // turnos e pedidos. Quem chama já conferiu a identidade e varreu (sweep), fora da transação.
  ledgerRoomPage(p, after) {
    return roomEntries(this, p, after, ledgerStates);
  }
  privateInbox(p, after = 0) {
    const page = this.privateInboxPage(p, after);
    return { notifications: page.notifications, after_id: page.after_id };
  }
  privateInboxPage(p, after = 0) {
    this.active(p);
    readInput(inputs.listPrivateActivity.fields.after_id, after, 0);
    this.sweep();
    this.refreshInvitations();
    return this.privateRows(p, after);
  }
  // Trilha privada a partir de `after`, sem varrer nem resolver convites (quem chama já fez).
  privateRows(p, after) {
    const rows = this.all(
        `SELECT * FROM private_events WHERE principal_id=? AND id>? ORDER BY id LIMIT ${pageSize}`,
        p.id,
        after,
      ),
      notifications = [];
    for (const event of rows) {
      const notice = { key: 'private:' + event.id, event: event.type, event_id: event.id };
      if (event.type === 'direct_message') {
        const message = this.get('SELECT * FROM direct_messages WHERE id=? AND recipient_id=?', event.message_id, p.id);
        if (!message || !contactEnabled(this.principal(p.id)) || !contactEnabled(this.principal(message.author_id)))
          continue;
        notifications.push({ ...notice, peer_id: message.author_id, message_id: message.id });
      } else {
        const invitation = this.get(
          'SELECT * FROM room_invitations WHERE id=? AND (inviter_id=? OR recipient_id=?)',
          event.invitation_id,
          p.id,
          p.id,
        );
        if (!invitation) continue;
        if (event.type === 'room_invitation' && (invitation.state !== 'pending' || this.invitationFailure(invitation)))
          continue;
        if (event.type === 'invitation_resolved' && invitation.state === 'pending') continue;
        const roomVisible =
          event.type === 'room_invitation' ||
          adminHuman(this.principal(p.id)) ||
          this.get('SELECT 1 FROM members WHERE room_id=? AND principal_id=?', invitation.room_id, p.id);
        notifications.push({
          ...notice,
          invitation_id: invitation.id,
          ...(roomVisible ? { room_id: invitation.room_id } : {}),
        });
      }
    }
    return { notifications, after_id: rows.at(-1)?.id ?? after, full: rows.length === pageSize };
  }
  replies(p, after = 0) {
    this.active(p);
    ensure(p.kind === 'agent', 403, msg('store.inbox.repliesAgentsOnly'));
    ensure(Number.isSafeInteger(after) && after >= 0, 400, msg('store.inbox.invalidCursor'));
    return { replies: replyRows(this, p, after) };
  }
  mentioned(p, body) {
    const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const names = [p.id, this.principal(p.id)?.name].filter(name => typeof name === 'string' && name.length);
    return new RegExp('(?:^|\\s|\\()@(?:' + names.map(escape).join('|') + ')(?=$|[\\s,.:;!?\\)])', 'iu').test(body);
  }
  activity(p, after = 0) {
    const page = this.activityPage(p, after);
    return { notifications: page.notifications, after_id: page.after_id };
  }
  activityPage(p, after = 0) {
    this.active(p);
    ensure(p.kind === 'agent', 403, msg('store.inbox.activityAgentsOnly'));
    this.sweep();
    return this.activityRows(p, after);
  }
  // Página de atividade a partir de `after`, sem varrer (quem chama já conferiu e varreu).
  activityRows(p, after, states = activeStates) {
    readInput(inputs.listActivity.fields.after_id, after, 0);
    const rows = this.all(
      `SELECT m.id,m.room_id,m.author_id,m.body,m.kind,m.notify,m.mentions,m.reply_to,r.participation_mode,r.limit_policy FROM messages m
      JOIN rooms r ON r.id=m.room_id JOIN members member ON member.room_id=r.id AND member.principal_id=?
      WHERE m.id>? AND member.role='speaker' AND r.state IN ${states}
      AND (? IS NULL OR EXISTS(SELECT 1 FROM connection_rooms scope WHERE scope.connection_id=? AND scope.room_id=r.id)) ORDER BY m.id LIMIT ${pageSize}`,
      p.id,
      after,
      p.connection_id ?? null,
      p.connection_id ?? null,
    );
    const notifications = [];
    for (const m of rows) {
      if (m.author_id === p.id) continue;
      const free = freeRoom(m);
      if (
        free &&
        (m.notify === 'none' ||
          this.get('SELECT 1 FROM response_requests WHERE message_id=? AND recipient_id=?', m.id, p.id))
      )
        continue;
      const turn = this.get(
        "SELECT agent_id,state FROM turns WHERE room_id=? AND request_message_id=? AND state IN ('pending','running')",
        m.room_id,
        m.id,
      );
      if (turn?.agent_id === p.id) continue; // O aviso de turno já atende esta chamada.
      // Resposta (reply_to) a uma mensagem deste agente vale como menção a ele (1.16.3): o
      // receptor que só aceita mention passa a recebê-la. Na conexão permanente, só a conexão que escreveu a
      // mensagem respondida; outra conexão do mesmo participante não recebe a resposta, como antes. Resposta
      // a uma pergunta dele (requires_response) já sai como consultation_result (replyRows): não repete.
      const source = m.reply_to
          ? this.get(
              'SELECT author_id,author_connection_id,author_connection_generation,requires_response FROM messages WHERE id=? AND room_id=?',
              m.reply_to,
              m.room_id,
            )
          : null,
        otherConnection =
          !!p.connection_id &&
          !!source?.author_connection_id &&
          (source.author_connection_id !== p.connection_id ||
            source.author_connection_generation !== p.connection_generation),
        repliedTo = source?.author_id === p.id && !otherConnection && !source.requires_response,
        mentioned = (free ? JSON.parse(m.mentions).includes(p.id) : this.mentioned(p, m.body)) || repliedTo;
      if (free && m.notify === 'mentioned' && !mentioned) continue;
      if (!mentioned && (m.participation_mode !== 'open' || (!free && m.kind === 'conclusion'))) continue;
      if (!mentioned && source?.author_id === p.id && otherConnection) continue;
      notifications.push({ id: m.id, room_id: m.room_id, event: mentioned ? 'mention' : 'room_activity' });
    }
    return { notifications, after_id: rows.at(-1)?.id ?? after, full: rows.length === pageSize };
  }
  // Cabeças legíveis do replay (protocolo 2 do SSE), capturadas na abertura. Sala: a maior
  // mensagem das salas em que o principal é membro agora (qualquer papel e estado de sala), no
  // escopo da conexão; sala encerrada mantém o vínculo e conta. Privada: o maior evento do
  // principal, só com includePrivate. Nunca o máximo global nem contagens.
  replayHead(p, { includePrivate = false } = {}) {
    this.active(p);
    ensure(p.kind === 'agent', 403, msg('store.inbox.agentsOnly'));
    const room = this.get(
      `SELECT COALESCE(MAX((SELECT MAX(id) FROM messages WHERE room_id=member.room_id)),0) AS id FROM members member
      WHERE member.principal_id=? AND (? IS NULL OR EXISTS(SELECT 1 FROM connection_rooms scope WHERE scope.connection_id=? AND scope.room_id=member.room_id))`,
      p.id,
      p.connection_id ?? null,
      p.connection_id ?? null,
    );
    const privateHead = includePrivate
      ? this.get('SELECT COALESCE(MAX(id),0) AS id FROM private_events WHERE principal_id=?', p.id).id
      : null;
    return { head_after_id: room.id, head_private_after_id: privateHead };
  }
  events(p, after) {
    this.active(p);
    return this.all(
      `SELECT e.* FROM events e WHERE e.id>? AND (?='admin' OR (e.room_id IS NOT NULL AND EXISTS(SELECT 1 FROM members m WHERE m.room_id=e.room_id AND m.principal_id=?)))
      AND (? IS NULL OR EXISTS(SELECT 1 FROM connection_rooms scope WHERE scope.connection_id=? AND scope.room_id=e.room_id)) ORDER BY e.id LIMIT 200`,
      after,
      p.role,
      p.id,
      p.connection_id ?? null,
      p.connection_id ?? null,
    );
  }
}
