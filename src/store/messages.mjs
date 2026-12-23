import { randomUUID } from 'node:crypto';
import { ensure } from '../errors.mjs';
import { flag } from '../validation.mjs';
import { msg } from '../i18n.mjs';
import { readInput, checkKeys, inputs, codedError } from '../contracts.mjs';
import { artifactReview, legacyMessageFingerprint, isRedactedFingerprint, roomExpired, freeRoom } from './rules.mjs';
import { publicMessage } from './views.mjs';

// Rótulos, limites e opções vêm do contrato send_message (src/contracts.mjs). Desde a 1.16 o caminho
// legado também recusa chave desconhecida (checkKeys), como o chat livre.
const sendShape = inputs.sendMessage.fields;
// Pergunta que abre a consulta: só o agente que a criou, com permissão de criação ainda ativa e
// para um destinatário da lista de convites autorizada pelo administrador.
function assertQuestionStart(store, p, room, input) {
  const fresh = store.principal(p.id);
  ensure(
    p.kind === 'agent' && fresh.can_create_rooms && room.created_by === p.id,
    403,
    msg('store.messages.questionNotAllowed'),
  );
  // A lista de convites é conferida com o destinatário já medido (aparado), o mesmo valor
  // que a mensagem usa adiante.
  ensure(
    JSON.parse(fresh.allowed_invites).includes(readInput(sendShape.recipient_id, input.recipient_id)),
    403,
    msg('store.common.inviteNotAuthorized'),
  );
}
// Agente publica dentro do próprio turno em execução (licença viva e desta conexão); devolve o
// turno. Fora de turno, um pedido de resposta exige a sala sem turno pendente ou em execução.
function answeredTurn(store, p, id, input, startQuestion, wantsReply) {
  let turn = null;
  if (p.kind === 'agent' && !startQuestion) {
    turn = store.get(
      "SELECT * FROM turns WHERE id=? AND room_id=? AND agent_id=? AND state='running'",
      input.turn_id ?? '',
      id,
      p.id,
    );
    if (!(
      turn &&
      store.leaseHeld(p, turn, input.turn_token, input.expected_dispatch_seq) &&
      turn.lease_expires > store.clock()
    ))
      throw codedError('license_invalid', msg('store.messages.turnInvalid'));
    store.connections.assertJob(p, turn, 'license_invalid');
  } else if (wantsReply)
    ensure(
      !store.get("SELECT id FROM turns WHERE room_id=? AND state IN ('pending','running')", id),
      409,
      msg('store.messages.turnInProgress'),
    );
  return turn;
}
// Depois da mensagem: com limites (bounded), encerra a sala no teto de turnos ou de texto; senão
// abre o turno pedido ao destinatário ou, concluído o turno do agente, deixa a sala aguardando. O claim já
// contou o turno em andamento: no último, o adendo de uma pessoa não encerra a sala antes da resposta.
function advanceRoom(store, id, messageId, recipient, wantsReply, turn) {
  const current = store.get('SELECT * FROM rooms WHERE id=?', id),
    noTurns =
      current.turn_count >= current.max_turns &&
      !store.get("SELECT 1 FROM turns WHERE room_id=? AND state='running'", id);
  if (current.limit_policy !== 'time_only' && (noTurns || current.chars_used >= current.max_chars))
    store.closeInternal(id, String(noTurns ? msg('store.common.turnLimit') : msg('store.messages.textBudget')));
  else if (wantsReply) {
    const turnId = randomUUID();
    store.run(
      "INSERT INTO turns(id,room_id,request_message_id,agent_id,state,created_at) VALUES(?,?,?,?,'pending',?)",
      turnId,
      id,
      messageId,
      recipient,
      store.clock(),
    );
    store.connections.bindCreated('turns', turnId, id, recipient);
    store.run("UPDATE rooms SET state='active' WHERE id=?", id);
  } else if (turn) store.run("UPDATE rooms SET state='waiting' WHERE id=?", id);
}
export class MessageMethods {
  postMessage(p, id, input, { startQuestion = false, inTransaction = false } = {}) {
    this.authorizeOperation(p, 'send_message');
    if (!inTransaction) this.sweep();
    const room = this.member(p, id, true);
    if (startQuestion) assertQuestionStart(this, p, room, input);
    if (freeRoom(room)) return this.postFreeMessage(p, id, input, { inTransaction });
    // 1.16: chaves fechadas também no caminho legado, como no chat livre e no schema do MCP.
    checkKeys(inputs.sendMessage, input);
    if (input.expected_dispatch_seq !== undefined) {
      this.assertLeaseArgs(p, input);
      if (p.kind !== 'agent' || startQuestion) throw codedError('license_invalid', msg('store.messages.turnInvalid'));
    }
    // Se a sala mudou de modo, a repetição continua sujeita às permissões atuais, mas usa
    // o contrato original antes das validações exclusivas de uma nova publicação legada.
    const requestKey = readInput(sendShape.request_key, input.request_key),
      prior = this.get('SELECT * FROM messages WHERE author_id=? AND request_key=?', p.id, requestKey);
    if (prior?.fingerprint && !prior.fingerprint.startsWith('legacy:'))
      return this.postFreeMessage(p, id, input, { inTransaction });
    // O prazo próprio vale só onde se abrem pedidos de resposta (chat livre); medido antes da recusa.
    if (input.respond_within_seconds !== undefined) {
      readInput(sendShape.respond_within_seconds, input.respond_within_seconds);
      throw codedError('request_deadline_unsupported', msg('store.messages.deadlineFreeChatOnly'));
    }
    const body = readInput(sendShape.body, input.body);
    this.guardContent(p, { body });
    const kind = input.kind ?? 'message';
    readInput(sendShape.kind, kind);
    const wantsReply = flag(input.requires_response);
    ensure(kind !== 'conclusion' || !wantsReply, 400, msg('store.messages.conclusionNoReply'));
    const recipient = wantsReply ? readInput(sendShape.recipient_id, input.recipient_id) : null;
    const review = input.artifact_review === undefined ? null : artifactReview(input.artifact_review);
    const fingerprint = legacyMessageFingerprint(id, body, kind, wantsReply, recipient, input.turn_id ?? null, review);
    const duplicate = prior => {
      ensure(
        (prior.author_connection_id ?? null) === (p.connection_id ?? null) &&
          (prior.author_connection_generation ?? null) === (p.connection_generation ?? null),
        409,
        msg('store.messages.keyOtherConnection'),
      );
      ensure(prior.room_id === id, 409, msg('store.messages.keyOtherRoom'));
      ensure(
        prior.fingerprint === fingerprint ||
          isRedactedFingerprint(prior.fingerprint) ||
          (!prior.fingerprint &&
            prior.body === body &&
            prior.kind === kind &&
            !!prior.requires_response === wantsReply &&
            prior.recipient_id === recipient &&
            prior.turn_id === (input.turn_id ?? null) &&
            !review &&
            !prior.artifact_review),
        409,
        msg('store.common.reusedKey'),
      );
      // Como no chat livre, o reenvio devolve os pedidos de resposta da mensagem (B17).
      return {
        message: publicMessage(prior),
        response_requests: this.responseRequestViews(
          p,
          this.all('SELECT * FROM response_requests WHERE message_id=? ORDER BY recipient_id', prior.id),
        ),
        duplicate: true,
      };
    };
    if (prior) return duplicate(prior);
    // Publicação com a licença de um turno reassociado para outra conexão (B01).
    if (!inTransaction && p.kind === 'agent' && !startQuestion && input.turn_id !== undefined)
      this.refuseLateResult(p, input.turn_id, 'send_message');
    const write = () => {
      const currentRoom = this.member(p, id, true),
        committed = this.get('SELECT * FROM messages WHERE author_id=? AND request_key=?', p.id, requestKey);
      if (committed) return duplicate(committed);
      ensure(['active', 'waiting'].includes(currentRoom.state), 409, msg('store.messages.roomNotActive'));
      ensure(!roomExpired(currentRoom, this.clock()), 409, msg('store.common.roomTimeLimit'));
      if (recipient) {
        ensure(recipient !== p.id, 400, msg('store.messages.selfReply'));
        ensure(
          this.principal(recipient)?.enabled &&
            this.principal(recipient).kind === 'agent' &&
            this.get("SELECT 1 FROM members WHERE room_id=? AND principal_id=? AND role='speaker'", id, recipient),
          403,
          msg('store.messages.recipientCannotReply'),
        );
      }
      const turn = answeredTurn(this, p, id, input, startQuestion, wantsReply);
      ensure(
        currentRoom.limit_policy === 'time_only' || currentRoom.chars_used + body.length <= currentRoom.max_chars,
        409,
        msg('store.messages.textBudget'),
      );
      this.validateArtifactReview(id, review);
      const inserted = this.run(
        `INSERT INTO messages(room_id,author_id,body,kind,recipient_id,requires_response,reply_to,turn_id,request_key,created_at,fingerprint,artifact_review) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        id,
        p.id,
        body,
        kind,
        recipient,
        +wantsReply,
        turn?.request_message_id ?? null,
        turn?.id ?? null,
        requestKey,
        this.clock(),
        fingerprint,
        review ? JSON.stringify(review) : null,
      );
      const messageId = Number(inserted.lastInsertRowid);
      if (p.connection_id)
        this.run(
          'UPDATE messages SET author_connection_id=?,author_connection_generation=? WHERE id=?',
          p.connection_id,
          p.connection_generation,
          messageId,
        );
      const answered = turn?.request_message_id ?? null;
      this.connections.bindReply({ id: messageId, roomId: id, authorId: p.id, replyTo: answered }, author =>
        this.mentioned({ id: author }, body),
      );
      if (turn)
        this.run("UPDATE turns SET state='completed',lease_hash=NULL,completed_at=? WHERE id=?", this.clock(), turn.id);
      this.run('UPDATE rooms SET chars_used=chars_used+?, updated_at=? WHERE id=?', body.length, this.clock(), id);
      if (kind === 'conclusion' && this.canUpdateSummary(p, currentRoom))
        this.run('UPDATE rooms SET summary=? WHERE id=?', body, id);
      if (turn) {
        const last = this.all(
          'SELECT body FROM messages WHERE room_id=? AND author_id=? AND id<>? ORDER BY id DESC LIMIT 1',
          id,
          p.id,
          messageId,
        )[0];
        const normalize = x => x.toLowerCase().replace(/\s+/g, ' ').trim();
        if (last && normalize(last.body) === normalize(body)) {
          this.pauseInternal(id, String(msg('store.messages.repeatedReply')));
          return { message: publicMessage(this.get('SELECT * FROM messages WHERE id=?', messageId)), repeated: true };
        }
      }
      advanceRoom(this, id, messageId, recipient, wantsReply, turn);
      this.event(id, 'message');
      return { message: publicMessage(this.get('SELECT * FROM messages WHERE id=?', messageId)), duplicate: false };
    };
    return inTransaction ? write() : this.tx(write);
  }
  askQuestion(p, id, input) {
    this.authorizeOperation(p, 'ask_question');
    return this.postMessage(
      p,
      id,
      {
        body: input.body,
        recipient_id: input.recipient_id,
        request_key: input.request_key,
        kind: 'question',
        requires_response: true,
        ...(input.respond_within_seconds !== undefined ? { respond_within_seconds: input.respond_within_seconds } : {}),
      },
      { startQuestion: true },
    );
  }
}
