import { randomUUID } from 'node:crypto';
import { ensure, digest } from '../errors.mjs';
import { flag } from '../validation.mjs';
import { msg } from '../i18n.mjs';
import { readInput, checkKeys, inputs, codedError } from '../contracts.mjs';
import {
  artifactReview,
  reviewFingerprint,
  legacyMessageFingerprint,
  isRedactedFingerprint,
  adminHuman,
  roomExpired,
  startDeadline,
  freeRoom,
} from './rules.mjs';
import { publicMessage, responseRequest } from './views.mjs';

// Chaves, rótulos, limites e opções do envio livre vêm do contrato send_message (src/contracts.mjs).
const sendShape = inputs.sendMessage.fields;
// Entrada medida pelo contrato antes de ler a sala. A impressão digital cobre o que um reenvio
// com a mesma request_key precisa repetir.
function freeMessageDraft(id, input) {
  checkKeys(inputs.sendMessage, input);
  const key = readInput(sendShape.request_key, input.request_key),
    body = readInput(sendShape.body, input.body),
    kind = input.kind ?? 'message',
    wantsReply = flag(input.requires_response),
    notify = input.notify ?? 'room';
  readInput(sendShape.kind, kind);
  ensure(kind !== 'conclusion' || !wantsReply, 400, msg('store.messages.conclusionNoReply'));
  readInput(sendShape.notify, notify);
  ensure(!wantsReply || notify !== 'none', 400, msg('store.freeChat.requestNeedsNotify'));
  const explicit = input.mentions ?? [];
  ensure(
    Array.isArray(explicit) &&
      explicit.length <= 20 &&
      explicit.every(id => typeof id === 'string' && id.length > 0 && id.length <= 80),
    400,
    msg('store.freeChat.mentionsInvalid'),
  );
  const explicitIds = [...new Set(explicit)].sort(),
    recipient = input.recipient_id === undefined ? null : readInput(sendShape.recipient_id, input.recipient_id);
  const replyTo = input.reply_to === undefined ? null : readInput(sendShape.reply_to, input.reply_to);
  const review = input.artifact_review === undefined ? null : artifactReview(input.artifact_review);
  // Prazo próprio dos pedidos que a mensagem abre (1.13, B05): só com requires_response.
  const respondWithin =
    input.respond_within_seconds === undefined
      ? null
      : readInput(sendShape.respond_within_seconds, input.respond_within_seconds);
  if (respondWithin !== null && !wantsReply)
    throw codedError('request_deadline_unsupported', msg('store.freeChat.deadlineNeedsReply'));
  const fingerprintData = [id, body, kind, wantsReply, notify, explicitIds, recipient, replyTo, input.turn_id ?? null];
  if (review) fingerprintData.push(reviewFingerprint(review));
  // Acrescentado só quando informado: as impressões gravadas antes da 1.13 continuam valendo.
  if (respondWithin !== null) fingerprintData.push(['respond_within_seconds', respondWithin]);
  const fingerprint = digest(JSON.stringify(fingerprintData));
  return { key, body, kind, wantsReply, notify, explicitIds, recipient, replyTo, review, respondWithin, fingerprint };
}
// Pedidos abertos pela mensagem, na ordem em que foram criados (menções ordenadas por ID).
const messageRequests = (store, p, messageId) =>
  store.responseRequestViews(
    p,
    store.all('SELECT * FROM response_requests WHERE message_id=? ORDER BY recipient_id', messageId),
  );
// Mesma request_key já gravada: devolve a mensagem só se a conexão, a sala e o conteúdo coincidem
// (pela impressão digital, pela legada ou, sem impressão gravada, campo a campo).
function freeDuplicate(store, p, id, input, draft, prior) {
  const { body, kind, wantsReply, notify, explicitIds, recipient, replyTo, review, respondWithin, fingerprint } = draft;
  ensure(
    (prior.author_connection_id ?? null) === (p.connection_id ?? null) &&
      (prior.author_connection_generation ?? null) === (p.connection_generation ?? null),
    409,
    msg('store.messages.keyOtherConnection'),
  );
  ensure(prior.room_id === id, 409, msg('store.messages.keyOtherRoom'));
  // As formas anteriores à 1.13 não conhecem prazo: com prazo, só a impressão atual coincide.
  const legacyMatch =
    respondWithin === null &&
    (prior.fingerprint ===
      legacyMessageFingerprint(
        id,
        body,
        kind,
        wantsReply,
        wantsReply ? recipient : null,
        input.turn_id ?? null,
        review,
      ) ||
      (!prior.fingerprint &&
        prior.body === body &&
        prior.kind === kind &&
        !!prior.requires_response === wantsReply &&
        prior.recipient_id === (wantsReply ? recipient : null) &&
        notify === 'room' &&
        explicitIds.length === 0 &&
        replyTo === null &&
        !review &&
        !prior.artifact_review));
  ensure(
    prior.fingerprint === fingerprint || legacyMatch || isRedactedFingerprint(prior.fingerprint),
    409,
    msg('store.common.reusedKey'),
  );
  // O reenvio devolve os pedidos que a mensagem abriu, no estado atual (B17).
  return { message: publicMessage(prior), response_requests: messageRequests(store, p, prior.id), duplicate: true };
}
// Licença informada (pedido de resposta ou turno legado em execução): viva e desta conexão. A
// resposta vai para a mensagem solicitada; devolve o ID dela.
function executionReply(store, p, id, input, replyTo) {
  const lease = store.get(
      "SELECT * FROM response_requests WHERE id=? AND room_id=? AND recipient_id=? AND state='pending' AND execution_state='running'",
      input.turn_id,
      id,
      p.id,
    ),
    legacy = lease
      ? null
      : store.get(
          "SELECT * FROM turns WHERE id=? AND room_id=? AND agent_id=? AND state='running'",
          input.turn_id,
          id,
          p.id,
        );
  const token = lease ?? legacy;
  if (!(
    token &&
    store.leaseHeld(p, token, input.turn_token, input.expected_dispatch_seq) &&
    token.lease_expires > store.clock()
  ))
    throw codedError('license_invalid', msg('store.freeChat.leaseInvalid'));
  store.connections.assertJob(p, token, 'license_invalid');
  const requested = lease?.message_id ?? legacy.request_message_id;
  ensure(replyTo === null || replyTo === requested, 400, msg('store.freeChat.replyMismatch'));
  return requested;
}
// Pedidos e turnos da mensagem respondida destinados a este participante nesta sala.
const replyJobs = (store, p, id, messageId) => [
  ...store.all(
    'SELECT * FROM response_requests WHERE room_id=? AND message_id=? AND recipient_id=?',
    id,
    messageId,
    p.id,
  ),
  ...store.all('SELECT * FROM turns WHERE room_id=? AND request_message_id=? AND agent_id=?', id, messageId, p.id),
];
// A mensagem respondida existe nesta sala, e os pedidos e turnos dela destinados a este
// participante pertencem a esta conexão. A resposta só por reply_to ao trabalho de outra conexão
// recebe a recusa de licença de outro portador (license_invalid), como o envio com turn_id.
function assertReplyTarget(store, p, id, effectiveReply) {
  ensure(
    store.get('SELECT 1 FROM messages WHERE id=? AND room_id=?', effectiveReply, id),
    404,
    msg('store.freeChat.replyTargetNotFound'),
  );
  for (const bound of replyJobs(store, p, id, effectiveReply)) store.connections.assertJob(p, bound, 'license_invalid');
}
// Grava a mensagem (recipient_id só quando o pedido de resposta tem uma única menção), a conexão do
// autor e o destino do aviso de resposta; devolve o ID.
function insertFreeMessage(store, p, id, input, draft, mentionIds, effectiveReply, now) {
  const { key, body, kind, wantsReply, notify, review, fingerprint } = draft;
  const inserted = store.run(
    `INSERT INTO messages(room_id,author_id,body,kind,recipient_id,requires_response,reply_to,turn_id,request_key,created_at,notify,mentions,fingerprint,artifact_review)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id,
    p.id,
    body,
    kind,
    wantsReply && mentionIds.length === 1 ? mentionIds[0] : null,
    +wantsReply,
    effectiveReply,
    input.turn_id ?? null,
    key,
    now,
    notify,
    JSON.stringify(mentionIds),
    fingerprint,
    review ? JSON.stringify(review) : null,
  );
  const messageId = Number(inserted.lastInsertRowid);
  if (p.connection_id)
    store.run(
      'UPDATE messages SET author_connection_id=?,author_connection_generation=? WHERE id=?',
      p.connection_id,
      p.connection_generation,
      messageId,
    );
  store.connections.bindReply({ id: messageId, roomId: id, authorId: p.id, replyTo: effectiveReply }, author =>
    mentionIds.includes(author),
  );
  return messageId;
}
// A resposta encerra os pedidos e turnos deste participante ainda abertos para a mensagem respondida.
function resolveAnswered(store, p, id, effectiveReply, messageId, now) {
  store.run(
    "UPDATE response_requests SET state='resolved',execution_state='completed',lease_hash=NULL,resolved_at=?,reply_message_id=? WHERE room_id=? AND message_id=? AND recipient_id=? AND state='pending'",
    now,
    messageId,
    id,
    effectiveReply,
    p.id,
  );
  store.run(
    "UPDATE turns SET state='completed',lease_hash=NULL,completed_at=? WHERE room_id=? AND request_message_id=? AND agent_id=? AND state IN ('pending','running','interrupted')",
    now,
    id,
    effectiveReply,
    p.id,
  );
}
// Um pedido de resposta por participante mencionado, com o prazo pedido pelo autor (respond_by). Para
// humanos o pedido não vence (1.16, B18): ninguém executa por eles, e eles respondem quando puderem.
function openResponseRequests(store, id, messageId, mentions, now, respondWithin) {
  const requests = [];
  for (const member of mentions) {
    const respondBy = respondWithin === null || member.kind === 'human' ? null : now + respondWithin * 1000;
    const requestId = randomUUID();
    store.run(
      "INSERT INTO response_requests(id,room_id,message_id,recipient_id,state,execution_state,created_at,respond_by) VALUES(?,?,?,?,'pending','pending',?,?)",
      requestId,
      id,
      messageId,
      member.id,
      now,
      respondBy,
    );
    store.connections.bindCreated('response_requests', requestId, id, member.id);
    requests.push(responseRequest(store.get('SELECT * FROM response_requests WHERE id=?', requestId)));
  }
  return requests;
}
// Limite operacional de publicações por participante: 30 por minuto e 200 por hora. Devolve quanto
// falta para a janela cheia liberar uma publicação (0: dentro do limite).
function publicationWait(store, p, now) {
  let wait = 0;
  for (const [span, limit] of [
    [60000, 30],
    [3600000, 200],
  ]) {
    const since = now - span,
      count = store.get('SELECT COUNT(*) AS n FROM messages WHERE author_id=? AND created_at>?', p.id, since).n;
    if (count < limit) continue;
    // A janela libera quando sai a mais antiga das que excedem o limite.
    const leaving = store.get(
      'SELECT created_at FROM messages WHERE author_id=? AND created_at>? ORDER BY created_at,id LIMIT 1 OFFSET ?',
      p.id,
      since,
      count - limit,
    );
    wait = Math.max(wait, leaving.created_at + span - now);
  }
  return wait;
}
export class FreeChatMethods {
  postFreeMessage(p, id, input, { inTransaction = false } = {}) {
    this.authorizeOperation(p, 'send_message');
    const draft = freeMessageDraft(id, input);
    // Publicação com a licença de uma execução reassociada para outra conexão (B01). A resposta só
    // por reply_to ao trabalho tirado desta conexão também é resultado tardio (1.13.2).
    if (!inTransaction && input.turn_id !== undefined) this.refuseLateResult(p, input.turn_id, 'send_message');
    if (!inTransaction && p.connection_id && input.turn_id === undefined && draft.replyTo !== null)
      for (const job of replyJobs(this, p, id, draft.replyTo)) this.refuseLateResult(p, job.id, 'send_message');
    const write = () => {
      // Licença completa (turn_id e turn_token juntos no modo token), conferida na transação.
      this.assertLeaseArgs(p, input, undefined, {
        message: msg('store.freeChat.leaseIncomplete'),
      });
      const room = this.member(p, id, true);
      this.guardContent(p, { body: draft.body });
      const prior = this.get('SELECT * FROM messages WHERE author_id=? AND request_key=?', p.id, draft.key);
      if (prior) return freeDuplicate(this, p, id, input, draft, prior);
      ensure(
        freeRoom(room) && ['active', 'waiting'].includes(room.state) && !roomExpired(room, this.clock()),
        409,
        msg('store.freeChat.roomNotOpen'),
      );
      let effectiveReply = draft.replyTo;
      if (input.turn_id !== undefined) effectiveReply = executionReply(this, p, id, input, draft.replyTo);
      if (effectiveReply !== null) assertReplyTarget(this, p, id, effectiveReply);
      this.validateArtifactReview(id, draft.review);
      const mentions = this.messageMentions(room, draft.body, draft.explicitIds, draft.recipient),
        mentionIds = mentions.map(member => member.id);
      if (draft.wantsReply) {
        ensure(mentions.length > 0, 400, msg('store.freeChat.noRecipients'));
        for (const member of mentions)
          ensure(
            member.id !== p.id && (adminHuman(member) || member.member_role === 'speaker'),
            403,
            msg('store.freeChat.recipientCannotReply'),
          );
      }
      const now = this.clock(),
        wait = publicationWait(this, p, now);
      if (wait > 0)
        throw codedError('rate_limited', msg('store.freeChat.rateLimited'), {
          retry_after_ms: wait,
        });
      const messageId = insertFreeMessage(this, p, id, input, draft, mentionIds, effectiveReply, now),
        deadline = startDeadline(room, now);
      this.run(
        'UPDATE rooms SET turn_count=turn_count+1,chars_used=chars_used+?,started_at=COALESCE(started_at,?),deadline=?,updated_at=? WHERE id=?',
        draft.body.length,
        now,
        deadline,
        now,
        id,
      );
      if (draft.kind === 'conclusion' && this.canUpdateSummary(p, room))
        this.run('UPDATE rooms SET summary=? WHERE id=?', draft.body, id);
      if (effectiveReply !== null) resolveAnswered(this, p, id, effectiveReply, messageId, now);
      const requests = draft.wantsReply
        ? openResponseRequests(this, id, messageId, mentions, now, draft.respondWithin)
        : [];
      this.run("UPDATE rooms SET state='active' WHERE id=?", id);
      this.event(id, 'message');
      return {
        message: publicMessage(this.get('SELECT * FROM messages WHERE id=?', messageId)),
        response_requests: requests,
        duplicate: false,
      };
    };
    return inTransaction ? write() : this.tx(write);
  }
  messageMentions(room, body, explicit, recipient) {
    const members = this.all(
        `SELECT p.*,m.role AS member_role FROM members m JOIN principals p ON p.id=m.principal_id
      WHERE m.room_id=? AND p.enabled=1`,
        room.id,
      ),
      byId = new Map(members.map(member => [member.id, member]));
    const selected = new Set(explicit);
    if (recipient) selected.add(recipient);
    for (const id of selected) ensure(byId.has(id), 403, msg('store.freeChat.mentionNotAllowed'));
    const groups = new Map(),
      escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const appears = value => new RegExp('(?:^|\\s|\\()@' + escape(value) + '(?=$|[\\s,.:;!?\\)])', 'iu').test(body);
    for (const member of members) {
      if (appears(member.id)) selected.add(member.id);
      const key = member.name.toLowerCase();
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(member);
    }
    for (const group of groups.values())
      if (appears(group[0].name)) {
        if (group.length === 1) selected.add(group[0].id);
        else
          ensure(
            group.some(member => selected.has(member.id)),
            400,
            msg('store.freeChat.mentionAmbiguous'),
          );
      }
    ensure(selected.size <= 20, 400, msg('store.freeChat.tooManyMentions'));
    return [...selected].sort().map(id => byId.get(id));
  }
}
