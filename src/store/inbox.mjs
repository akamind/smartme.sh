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
// reply_to inclui o autor mesmo com notify=mentioned. Em chat livre, uma resposta que consulta
// outro participante também é resultado, venha ou não do destinatário do pedido. Ficam de fora
// a nova chamada a quem perguntou, que já tem seu próprio aviso de execução, e a sala por turnos,
// em que a pergunta passada adiante não é resposta. Também fica de fora a resposta que a conexão autora não
// podia receber quando foi escrita (to_author=0): ela é da rota, que a recebe como menção.
function replyRows(store, p, after, until = null, states = activeStates) {
  const inPage = until === null ? '' : `AND m.id<=? AND member.role='speaker' AND r.state IN ${states}`;
  return store.all(
    `SELECT m.id,m.room_id,m.author_id,m.reply_to FROM messages m JOIN messages q ON q.id=m.reply_to AND q.room_id=m.room_id JOIN rooms r ON r.id=m.room_id
      JOIN members member ON member.room_id=m.room_id AND member.principal_id=?
      WHERE m.id>? ${inPage} AND q.author_id=? AND q.requires_response=1 AND m.author_id<>? AND m.notify<>'none'
      AND (m.requires_response=0 OR (m.fingerprint NOT LIKE 'legacy:%'
        AND NOT EXISTS(SELECT 1 FROM response_requests again WHERE again.message_id=m.id AND again.recipient_id=q.author_id)))
      AND NOT EXISTS(SELECT 1 FROM reply_targets sent WHERE sent.message_id=m.id AND sent.to_author=0)
      AND (? IS NULL OR EXISTS(SELECT 1 FROM connection_rooms scope WHERE scope.connection_id=? AND scope.room_id=r.id))
      AND (? IS NULL OR q.author_connection_id=? AND q.author_connection_generation=?) ORDER BY m.id LIMIT ${pageSize}`,
    p.id,
    after,
    ...(until === null ? [] : [until]),
    p.id,
    p.id,
    p.connection_id ?? null,
    p.connection_id ?? null,
    p.connection_id ?? null,
    p.connection_id ?? null,
    p.connection_generation ?? null,
  );
}

// Vínculo de execução de connections.matches em lote: a credencial já está ativa, inclusive para a
// escuta. Sem conexão, só a identidade de sessão e trabalho sem destino. Com conexão, o destino e a
// geração precisam coincidir e a conexão precisa ter fala. A rota atual não muda o destino já gravado.
// No diário aplicamos os filtros e descartamos as chaves já gravadas ANTES de limitar às vagas mais
// uma (para detectar excesso). Protocolos 1/2 e importação de cursor antigo leem todos os pendentes.
function pendingEntries(store, p, states, options) {
  const { consumerId = null, filters = {}, limit = -1 } = options ?? {};
  const jobs = store.all(
    `WITH jobs AS (
      SELECT id,room_id,request_message_id AS message_id,dispatch_seq,created_at,target_connection_id,
        target_generation,'turn:' AS prefix FROM turns
      WHERE :turns AND agent_id=:principal AND state='pending'
      UNION ALL
      SELECT id,room_id,message_id,dispatch_seq,created_at,target_connection_id,target_generation,
        'response:' AS prefix FROM response_requests
      WHERE :requests AND recipient_id=:principal AND state='pending' AND execution_state='pending'
    )
    SELECT j.id,j.room_id,j.message_id,j.dispatch_seq,j.prefix,r.turn_count FROM jobs j
    JOIN rooms r ON r.id=j.room_id
    JOIN members m ON m.room_id=j.room_id AND m.principal_id=:principal AND m.role='speaker'
    WHERE r.state IN ${states}
    AND ((j.prefix='turn:' AND (r.limit_policy='time_only' OR r.turn_count<r.max_turns))
      OR (j.prefix='response:' AND r.participation_mode='open' AND r.limit_policy='time_only'))
    AND ((:connection IS NULL AND j.target_connection_id IS NULL
          AND EXISTS(SELECT 1 FROM principals WHERE id=:principal AND identity_mode<>'durable'))
      OR (j.target_connection_id=:connection AND j.target_generation=:generation
          AND EXISTS(SELECT 1 FROM connection_rooms s WHERE s.connection_id=:connection AND s.room_id=j.room_id AND s.role='speaker')))
    AND (:rooms IS NULL OR j.room_id IN (SELECT value FROM json_each(:rooms)))
    AND (:consumer IS NULL OR NOT EXISTS(SELECT 1 FROM deliveries d
      WHERE d.consumer_id=:consumer AND d.event_key=j.prefix||j.id||':'||j.dispatch_seq))
    ORDER BY r.updated_at DESC,m.rowid,j.prefix DESC,j.created_at,j.id LIMIT :cap`,
    {
      principal: p.id,
      connection: p.connection_id ?? null,
      generation: p.connection_generation ?? null,
      consumer: consumerId,
      rooms: filters.rooms ? JSON.stringify([...filters.rooms]) : null,
      turns: +(!filters.events || filters.events.has('turn')),
      requests: +(!filters.events || filters.events.has('response_requested')),
      cap: limit,
    },
  );
  return jobs.map(job => ({
    seq: job.dispatch_seq,
    notice:
      job.prefix === 'turn:'
        ? {
            key: 'turn:' + job.id + ':' + job.turn_count,
            event: 'turn',
            room_id: job.room_id,
            turn_id: job.id,
            message_id: job.message_id,
          }
        : {
            key: 'response:' + job.id,
            event: 'response_requested',
            response_request_id: job.id,
            room_id: job.room_id,
            message_id: job.message_id,
            recipient_id: p.id,
          },
  }));
}

// Trilha de salas a partir de `after`, sem varrer nem reconferir a identidade (quem chama já fez
// as duas coisas): turnos e pedidos pendentes (estado atual, fora do cursor), respostas e atividade
// da página de mensagens. Cada entrada traz o aviso do protocolo 1/2 (notice) e, nos turnos e pedidos,
// a sequência de despacho (seq), que só a chave do diário de entregas usa.
function roomEntries(store, p, after, states = activeStates, options = null) {
  const entries = pendingEntries(store, p, states, options);
  // Mensagens são paginadas pelo mesmo cursor, inclusive respostas: só as da página de atividade.
  const activity = store.activityRows(p, after, states),
    replies = replyRows(store, p, after, activity.after_id, states);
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
    if (!replyIds.has(n.id) && (n.in_reply_to || store.connections.routeMatches(p, n.room_id)))
      entries.push({ notice: { key: 'message:' + n.id, event: n.event, room_id: n.room_id, message_id: n.id } });
  return { entries, after_id: activity.after_id, full: activity.full };
}

const isConnection = (p, connectionId, generation) =>
  connectionId === p.connection_id && generation === p.connection_generation;
// Para a conexão de p, de quem é a resposta a uma mensagem da identidade: dela ('mine'), de outra
// ('other') ou de quem tiver a rota ('route'). O destino foi gravado na publicação (bindReply). Sem
// destino, porque ninguém podia receber ou a conexão foi encerrada antes disso, vale a rota. Sem registro
// (versão anterior à 1.40), a resposta é da conexão autora, salvo a menção explícita e a mensagem sem
// conexão, que seguem a rota.
function replyAddressee(p, m, called) {
  if (m.target_connection) return isConnection(p, m.target_connection, m.target_generation) ? 'mine' : 'other';
  if (m.addressed || called || !m.source_connection) return 'route';
  return isConnection(p, m.source_connection, m.source_generation) ? 'mine' : 'other';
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
  ledgerRoomPage(p, after, options = null) {
    return roomEntries(this, p, after, ledgerStates, options);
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
      `SELECT m.id,m.room_id,m.author_id,m.body,m.kind,m.notify,m.mentions,m.reply_to,m.fingerprint,r.participation_mode,r.limit_policy,
        source.author_id AS source_author,source.author_connection_id AS source_connection,
        source.author_connection_generation AS source_generation,source.requires_response AS source_question,
        sent.message_id AS addressed,sent.connection_id AS target_connection,sent.connection_generation AS target_generation,sent.to_author,
        EXISTS(SELECT 1 FROM response_requests req WHERE req.message_id=m.id AND req.recipient_id=member.principal_id) AS requested,
        EXISTS(SELECT 1 FROM turns t WHERE t.request_message_id=m.id AND t.agent_id=member.principal_id
          AND t.room_id=m.room_id AND t.state IN ('pending','running')) AS called
      FROM messages m LEFT JOIN messages source ON source.id=m.reply_to AND source.room_id=m.room_id
      LEFT JOIN reply_targets sent ON sent.message_id=m.id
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
      if (m.author_id === p.id || m.notify === 'none' || m.requested || m.called) continue;
      // A impressão distingue mensagens livres das legadas inclusive após remoção de trecho.
      // As menções explícitas de uma publicação livre sobrevivem à mudança de modo da sala.
      const free = m.fingerprint ? !m.fingerprint.startsWith('legacy:') : freeRoom(m);
      const own = m.source_author === p.id,
        called = free ? JSON.parse(m.mentions).includes(p.id) : this.mentioned(p, m.body),
        addressee = own && p.connection_id ? replyAddressee(p, m, called) : null;
      if (addressee === 'other') continue;
      // A resposta a uma pergunta desta conexão (ou desta sessão) já sai como consultation_result, salvo a que
      // lhe chega como rota (to_author=0, a mesma regra de replyRows).
      const answersMine =
          !!m.source_question &&
          m.to_author !== 0 &&
          (!p.connection_id || isConnection(p, m.source_connection, m.source_generation)),
        repliedTo = own && !answersMine,
        mentioned = called || repliedTo;
      if (m.notify === 'mentioned' && !mentioned) continue;
      if (!mentioned && (m.participation_mode !== 'open' || (!free && m.kind === 'conclusion'))) continue;
      // in_reply_to comprova ao receptor que a resposta foi dirigida a esta conexão, mesmo se a
      // rota de novas chamadas mudou depois. Sem ele, o aviso segue a rota atual.
      const direct = repliedTo && addressee === 'mine';
      notifications.push({
        id: m.id,
        room_id: m.room_id,
        event: mentioned ? 'mention' : 'room_activity',
        ...(direct ? { in_reply_to: m.reply_to } : {}),
      });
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
