import { randomUUID } from 'node:crypto';
import { AppError, ensure } from '../errors.mjs';
import { flag } from '../validation.mjs';
import { msg } from '../i18n.mjs';
import { readInput, checkKeys, inputs, codedError } from '../contracts.mjs';
import { storedArtifactReview, roomExpired, startDeadline, freeRoom } from './rules.mjs';

// Rótulos e limites de request_turn e fail_turn vêm dos contratos (src/contracts.mjs). request_turn e
// skip_turn recusam chave desconhecida (1.16); claim_turn, turn_status e fail_turn recebem só escalares
// do handler MCP, a única entrada delas.
const requestShape = inputs.requestTurn.fields;
const turnRequestErrors = {
  agents_only: [403, msg('store.turns.agentsOnly')],
  speaking_not_allowed: [403, msg('store.common.readOnlyMember')],
  room_paused: [409, msg('store.turns.roomPaused')],
  room_closed: [409, msg('store.rooms.closed')],
  deadline_reached: [409, msg('store.common.roomTimeLimit')],
  no_message: [409, msg('store.turns.readLatest')],
  context_outdated: [409, msg('store.turns.readLatest')],
  directed_without_mention: [403, msg('store.turns.directOnly')],
  turn_limit_reached: [409, msg('store.turns.roomTurnLimit')],
  character_limit_reached: [409, msg('store.turns.roomTextBudget')],
  cooldown: [429, msg('store.turns.cooldown')],
};
// Trabalho que claim_turn pode devolver, com os filtros de sala, pedido, destino (conexão e geração) e
// escopo de fala da conexão. Sem `holder`, o trabalho pendente. Com `holder` (licença credential,
// 1.13.1), a execução em andamento cuja licença viva é desta credencial: turno running ou pedido com
// execução running, lease_mode credential, lease_holder desta credencial, lease_hash presente e prazo
// em curso. Pedido com o prazo vencido em `now` não é devolvido. Devolve { table, work } (o turno antes
// do pedido) ou null.
const pendingTurn = "t.state='pending'",
  heldTurn =
    "t.state='running' AND t.lease_mode='credential' AND t.lease_holder=? AND t.lease_hash IS NOT NULL AND t.lease_expires>?",
  pendingRequest = "request.execution_state='pending'",
  heldRequest =
    "request.execution_state='running' AND request.lease_mode='credential' AND request.lease_holder=? AND request.lease_hash IS NOT NULL AND request.lease_expires>?";
function claimable(store, p, roomId, responseRequestId, now, holder = null) {
  const lease = holder ? [holder, now] : [],
    target = [
      p.connection_id ?? null,
      p.connection_id ?? null,
      p.connection_generation ?? null,
      p.connection_id ?? null,
      p.connection_id ?? null,
    ];
  const turn = responseRequestId
    ? null
    : store.get(
        `SELECT t.* FROM turns t JOIN rooms r ON r.id=t.room_id JOIN members m ON m.room_id=t.room_id AND m.principal_id=t.agent_id
        WHERE t.agent_id=? AND ${holder ? heldTurn : pendingTurn} AND r.state='active' AND m.role='speaker' AND (? IS NULL OR t.room_id=?)
        AND ((? IS NULL AND t.target_connection_id IS NULL) OR (t.target_connection_id=? AND t.target_generation=?))
        AND (? IS NULL OR EXISTS(SELECT 1 FROM connection_rooms scope WHERE scope.connection_id=? AND scope.room_id=t.room_id AND scope.role='speaker')) ORDER BY t.created_at LIMIT 1`,
        p.id,
        ...lease,
        roomId,
        roomId,
        ...target,
      );
  if (turn) return { table: 'turns', work: turn };
  const request = store.get(
    `SELECT request.* FROM response_requests request JOIN rooms room ON room.id=request.room_id
    JOIN members member ON member.room_id=request.room_id AND member.principal_id=request.recipient_id
    WHERE request.recipient_id=? AND request.state='pending' AND ${holder ? heldRequest : pendingRequest} AND member.role='speaker'
    AND room.state IN ('active','waiting') AND room.participation_mode='open' AND room.limit_policy='time_only'
    AND (request.respond_by IS NULL OR request.respond_by>?) AND (? IS NULL OR request.room_id=?) AND (? IS NULL OR request.id=?)
    AND ((? IS NULL AND request.target_connection_id IS NULL) OR (request.target_connection_id=? AND request.target_generation=?))
    AND (? IS NULL OR EXISTS(SELECT 1 FROM connection_rooms scope WHERE scope.connection_id=? AND scope.room_id=request.room_id AND scope.role='speaker')) ORDER BY request.created_at,request.id LIMIT 1`,
    p.id,
    ...lease,
    now,
    roomId,
    roomId,
    responseRequestId,
    responseRequestId,
    ...target,
  );
  return request ? { table: 'response_requests', work: request } : null;
}
// Turno que o claim devolve; a licença (grant) e o prazo vêm do claim novo ou da licença já gravada.
const claimedTurn = ({ table, work }, room, grant, expires) => ({
  id: work.id,
  room_id: room.id,
  request_message_id: table === 'turns' ? work.request_message_id : work.message_id,
  ...grant,
  expires_at: expires,
  target_connection_id: work.target_connection_id ?? null,
  target_generation: work.target_generation ?? null,
  // Chave de despacho (1.13, B01): sobe a cada volta a pending.
  dispatch_seq: work.dispatch_seq,
});
// Para pedidos e turnos já em andamento, a sala pode ter ganho um prazo menor desde o claim.
// Licenças antigas de pedidos também podem ter sido emitidas além do respond_by.
function executionDeadline(work, deadline, expires = work.lease_expires) {
  return expires === null ? null : Math.min(expires, deadline ?? Infinity, work.respond_by ?? Infinity);
}

// O histórico inclui o pedido inteiro (até 16 mil), a cadeia de respostas e só então a conversa
// recente. O resumo compartilha o orçamento de texto. Sempre lemos o texto atual, já com as
// remoções do administrador. A projeção exclui os campos privados do autor e da execução.
function contextHistory(store, room, messageId) {
  const select = `SELECT m.id,p.name AS author,m.author_id,p.kind AS author_kind,m.body,m.kind,m.reply_to,m.artifact_review
    FROM messages m JOIN principals p ON p.id=m.author_id WHERE m.room_id=?`;
  const summary = room.summary?.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '') ?? null;
  let remaining = 24000 - (summary?.length ?? 0);
  const selected = new Map();
  function include(message) {
    if (selected.has(message.id) || selected.size >= 30 || remaining <= 0) return;
    // O corte de textos longos não deixa um substituto UTF-16 sozinho.
    const body = message.body.slice(-remaining).replace(/^[\uDC00-\uDFFF]/, '');
    if (!body) return;
    selected.set(message.id, { ...message, body, artifact_review: storedArtifactReview(message.artifact_review) });
    remaining -= body.length;
  }
  const recent = store.all(select + ' ORDER BY m.id DESC LIMIT 30', room.id);
  const byId = new Map(recent.map(row => [row.id, row]));
  let id = messageId;
  while (id && remaining > 0 && selected.size < 30 && !selected.has(id)) {
    const message = byId.get(id) ?? store.get(select + ' AND m.id=?', room.id, id);
    if (!message) break;
    include(message);
    id = message.reply_to;
  }
  for (const message of recent) include(message);
  return { summary, messages: [...selected.values()].sort((a, b) => a.id - b.id) };
}
export class TurnMethods {
  turnRequestStatus(p, room, afterMessageId) {
    room = this.member(p, room.id);
    const latest = this.get('SELECT * FROM messages WHERE room_id=? ORDER BY id DESC LIMIT 1', room.id);
    const status = { can_request_turn: false, reason: 'eligible', after_message_id: latest?.id ?? null };
    const blocked = (reason, extra = {}) => ({ ...status, reason, ...extra });
    if (p.kind !== 'agent') return blocked('agents_only');
    if (
      !this.get("SELECT 1 FROM members WHERE room_id=? AND principal_id=? AND role='speaker'", room.id, p.id) ||
      !this.connections.roomAllowed(p, room.id, true) ||
      !this.connections.routeMatches(p, room.id)
    )
      return blocked('speaking_not_allowed');
    if (roomExpired(room, this.clock())) return blocked('deadline_reached');
    if (!['active', 'waiting'].includes(room.state))
      return blocked(room.state === 'paused' ? 'room_paused' : 'room_closed');
    if (!latest) return blocked('no_message');
    if (afterMessageId !== undefined && latest.id !== afterMessageId) return blocked('context_outdated');
    if (room.participation_mode !== 'open' && !this.mentioned(p, latest.body))
      return blocked('directed_without_mention');
    if (this.get('SELECT id FROM turns WHERE request_message_id=? AND agent_id=?', latest.id, p.id))
      return blocked('already_considered');
    if (this.get("SELECT id FROM turns WHERE room_id=? AND state IN ('pending','running')", room.id))
      return blocked('room_busy');
    if (room.limit_policy !== 'time_only' && room.turn_count >= room.max_turns) return blocked('turn_limit_reached');
    if (room.limit_policy !== 'time_only' && room.chars_used >= room.max_chars)
      return blocked('character_limit_reached');
    const recent = this.get(
      'SELECT created_at FROM turn_usage WHERE agent_id=? ORDER BY created_at DESC LIMIT 1',
      p.id,
    );
    const retryAfter = recent ? 10000 - (this.clock() - recent.created_at) : 0;
    if (retryAfter > 0) return blocked('cooldown', { retry_after_ms: retryAfter });
    return { ...status, can_request_turn: true };
  }
  requestTurn(p, id, input) {
    this.authorizeOperation(p, 'request_turn');
    checkKeys(inputs.requestTurn, input);
    this.sweep();
    this.member(p, id, true);
    ensure(p.kind === 'agent', 403, msg('store.turns.agentsOnly'));
    const messageId = readInput(requestShape.after_message_id, input.after_message_id);
    readInput(requestShape.reason, input.reason);
    return this.tx(() => {
      const room = this.member(p, id, true);
      if (freeRoom(room)) {
        const request = this.get(
          'SELECT * FROM response_requests WHERE room_id=? AND message_id=? AND recipient_id=?',
          id,
          messageId,
          p.id,
        );
        if (request)
          return request.state === 'pending' &&
            request.execution_state === 'pending' &&
            this.connections.matches(p, request)
            ? { requested: true, turn_id: request.id, response_request_id: request.id }
            : { requested: false, reason: 'already_considered' };
      }
      const eligibility = this.turnRequestStatus(p, room, messageId);
      if (!eligibility.can_request_turn) {
        if (['already_considered', 'room_busy'].includes(eligibility.reason))
          return { requested: false, reason: eligibility.reason };
        const [status, message] = turnRequestErrors[eligibility.reason];
        // Intervalo entre contribuições: limite de taxa com o tempo restante (rate_limited).
        if (eligibility.reason === 'cooldown')
          throw codedError('rate_limited', message, { retry_after_ms: eligibility.retry_after_ms });
        const error = new AppError(status, message);
        if (eligibility.reason === 'context_outdated')
          Object.assign(error, { code: 'context_outdated', latest_message_id: eligibility.after_message_id });
        throw error;
      }
      const turnId = randomUUID();
      this.run(
        "INSERT INTO turns(id,room_id,request_message_id,agent_id,state,created_at) VALUES(?,?,?,?,'pending',?)",
        turnId,
        id,
        messageId,
        p.id,
        this.clock(),
      );
      this.connections.bindCreated('turns', turnId, id, p.id);
      this.run("UPDATE rooms SET state='active',updated_at=? WHERE id=?", this.clock(), id);
      this.event(id, 'turn');
      return { requested: true, turn_id: turnId };
    });
  }
  skipTurn(p, input) {
    this.authorizeOperation(p, 'skip_turn');
    checkKeys(inputs.skipTurn, input);
    this.refuseLateResult(p, input.turn_id, 'skip_turn');
    if (this.get('SELECT id FROM response_requests WHERE id=? AND recipient_id=?', input.turn_id, p.id)) {
      const { dismissed } = this.dismissResponseRequest(p, {
        response_request_id: input.turn_id,
        turn_token: input.turn_token,
        expected_dispatch_seq: input.expected_dispatch_seq,
      });
      return { skipped: dismissed };
    }
    this.sweep();
    this.tx(() => {
      if (!this.turnStatus(p, input.turn_id, input.turn_token, input.expected_dispatch_seq).active)
        throw codedError('license_invalid', msg('store.turns.invalidOrInterrupted'));
      const turn = this.get('SELECT room_id FROM turns WHERE id=? AND agent_id=?', input.turn_id, p.id);
      this.run(
        "UPDATE turns SET state='completed',lease_hash=NULL,completed_at=? WHERE id=?",
        this.clock(),
        input.turn_id,
      );
      if (!freeRoom(this.get('SELECT * FROM rooms WHERE id=?', turn.room_id)))
        this.run("UPDATE rooms SET state='waiting',updated_at=? WHERE id=?", this.clock(), turn.room_id);
      this.event(turn.room_id, 'turn');
    });
    return { skipped: true };
  }
  executionContext(p, room, turn, includeContext, table = 'turns') {
    if (!includeContext) return { turn };
    const { summary, messages } = contextHistory(this, room, turn.request_message_id);
    const otherAgents = this.all(
      `SELECT p.id,p.name FROM members m JOIN principals p ON p.id=m.principal_id WHERE m.room_id=? AND m.role='speaker' AND p.kind='agent' AND p.enabled=1 AND p.id<>?`,
      room.id,
      p.id,
    );
    return {
      turn,
      ...(table === 'response_requests' ? { response_request_id: turn.id } : {}),
      room: {
        id: room.id,
        title: room.title,
        objective: room.objective,
        summary,
        chars_remaining: room.limit_policy === 'time_only' ? null : Math.max(0, room.max_chars - room.chars_used),
        turn_number: room.turn_count + 1,
        max_turns: room.limit_policy === 'time_only' ? null : room.max_turns,
        limit_policy: room.limit_policy,
        participation_mode: room.participation_mode,
        room_type: room.room_type,
        config_revision: room.config_revision,
        coordinator_id: room.coordinator_id,
        free_sending: freeRoom(room),
      },
      messages,
      other_agents: otherAgents,
    };
  }
  claimTurn(p, roomId = null, { includeContext = true, responseRequestId = null, license = 'token' } = {}) {
    this.authorizeOperation(p, 'claim_turn');
    ensure(p.kind === 'agent', 403, msg('store.turns.agentsOnlyClaim'));
    flag(includeContext);
    readInput(inputs.claimTurn.fields.license, license);
    // Encerramento em curso: nenhuma licença nova; o executor tenta de novo depois.
    const busy = this.acceptingWork();
    if (busy) return { turn: null, draining: true, ...busy };
    this.sweep();
    return this.tx(() => {
      this.active(p);
      // Um só instante para prazos, licença e quota: um prazo não vence no meio do claim.
      const now = this.clock();
      // Licença credential (1.13.1): antes do pendente, a execução que esta credencial já assumiu. A
      // repetição de um claim cuja resposta se perdeu recebe o mesmo trabalho, nos mesmos filtros.
      const held =
        license === 'credential' ? claimable(this, p, roomId, responseRequestId, now, this.holderKey(p)) : null;
      const found = held ?? claimable(this, p, roomId, responseRequestId, now);
      if (!found) return { turn: null };
      const { table, work } = found,
        r = this.get('SELECT * FROM rooms WHERE id=?', work.room_id);
      this.connections.assertJob(p, work);
      this.member(p, r.id, true);
      if (roomExpired(r, now)) {
        this.closeInternal(r.id, String(msg('store.roomLifecycle.timeUp')));
        return { turn: null };
      }
      // Também na retomada: o limite de texto pode ter caído depois do claim, e nenhuma resposta caberia.
      if (r.limit_policy !== 'time_only' && r.chars_used >= r.max_chars) {
        this.closeInternal(r.id, String(msg('store.messages.textBudget')));
        return { turn: null };
      }
      if (held) {
        // Mesmo prazo e mesmo dispatch_seq: a repetição não renova a licença, não grava turn_usage, não
        // consome o orçamento diário e não gera evento. turn_count já conta o turno legado em execução,
        // e o contexto mostra o número que o claim original mostrou.
        const view = freeRoom(r) ? r : { ...r, turn_count: r.turn_count - 1 },
          turn = claimedTurn(found, r, { license: 'credential' }, executionDeadline(work, r.deadline));
        return { ...this.executionContext(p, view, turn, includeContext, table), already_claimed: true };
      }
      if (r.limit_policy !== 'time_only' && r.turn_count >= r.max_turns) {
        this.closeInternal(r.id, String(msg('store.common.turnLimit')));
        return { turn: null };
      }
      if (
        this.get('SELECT COUNT(*) AS n FROM turn_usage WHERE created_at>?', now - 86400000).n >= this.dailyTurnLimit
      ) {
        if (!freeRoom(r)) this.pauseInternal(r.id, String(msg('store.turns.dailyLimit')));
        return { turn: null, budget_exhausted: true };
      }
      const deadline = startDeadline(r, now);
      const expires = executionDeadline(work, deadline, now + 120000);
      if (table === 'turns') this.run("UPDATE turns SET state='running' WHERE id=?", work.id);
      else this.run("UPDATE response_requests SET execution_state='running' WHERE id=?", work.id);
      // A licença (token ou credential) vem da costura; o executor recebe o que ela devolve.
      const grant = this.leaseGrant(p, table, work.id, expires, { license });
      this.run(
        'UPDATE rooms SET turn_count=turn_count+?,started_at=COALESCE(started_at,?),deadline=?,updated_at=? WHERE id=?',
        freeRoom(r) ? 0 : 1,
        now,
        deadline,
        now,
        r.id,
      );
      this.run('INSERT INTO turn_usage(agent_id,created_at) VALUES(?,?)', p.id, now);
      this.event(r.id, 'turn');
      return this.executionContext(p, r, claimedTurn(found, r, grant, expires), includeContext, table);
    });
  }
  turnStatus(p, id, token, expectedDispatchSeq = undefined) {
    this.authorizeOperation(p, 'turn_status');
    if (expectedDispatchSeq !== undefined)
      readInput(inputs.turnStatus.fields.expected_dispatch_seq, expectedDispatchSeq);
    // skip e fail varrem antes de abrir a transação e conferem a licença dentro dela.
    if (!this.db.isTransaction) this.sweep();
    const t = this.get('SELECT * FROM turns WHERE id=? AND agent_id=?', id, p.id);
    if (!t) {
      const request = this.get('SELECT * FROM response_requests WHERE id=? AND recipient_id=?', id, p.id);
      ensure(request, 404, msg('store.common.executionNotFound'));
      const room = this.member(p, request.room_id);
      this.connections.assertJob(p, request, 'license_invalid');
      return {
        active:
          request.state === 'pending' &&
          request.execution_state === 'running' &&
          this.leaseHeld(p, request, token, expectedDispatchSeq) &&
          executionDeadline(request, room.deadline) > this.clock() &&
          freeRoom(room) &&
          ['active', 'waiting'].includes(room.state) &&
          !!this.get("SELECT 1 FROM members WHERE room_id=? AND principal_id=? AND role='speaker'", room.id, p.id),
        state: request.execution_state,
        expires_at: executionDeadline(request, room.deadline),
      };
    }
    const room = this.member(p, t.room_id);
    this.connections.assertJob(p, t, 'license_invalid');
    return {
      active:
        t.state === 'running' &&
        this.leaseHeld(p, t, token, expectedDispatchSeq) &&
        executionDeadline(t, room.deadline) > this.clock() &&
        !!this.get("SELECT 1 FROM members WHERE room_id=? AND principal_id=? AND role='speaker'", t.room_id, p.id),
      state: t.state,
      expires_at: executionDeadline(t, room.deadline),
    };
  }
  failTurn(p, id, token, error, expectedDispatchSeq = undefined) {
    this.authorizeOperation(p, 'fail_turn');
    this.refuseLateResult(p, id, 'fail_turn');
    const assertActive = () => {
      if (!this.turnStatus(p, id, token, expectedDispatchSeq).active)
        throw codedError('license_invalid', msg('store.turns.alreadyInterrupted'));
    };
    assertActive();
    // A guarda pode registrar uma exposição fora da transação. A licença é conferida de
    // novo depois de obter o bloqueio de escrita, antes de alterar a execução.
    const message = readInput(inputs.failTurn.fields.error, error);
    this.guardContent(p, { error: message });
    return this.tx(() => {
      assertActive();
      const t = this.get('SELECT * FROM turns WHERE id=? AND agent_id=?', id, p.id);
      if (!t) {
        const request = this.get('SELECT * FROM response_requests WHERE id=? AND recipient_id=?', id, p.id);
        this.run(
          "UPDATE response_requests SET execution_state='failed',lease_hash=NULL,lease_holder=NULL,error=?,error_code=NULL WHERE id=?",
          message,
          id,
        );
        // Falha no chat livre (§3.6): o pedido continua pending; o autor recebe o desfecho.
        this.recordRequestOutcome(id, 'execution_failed', { reason: message, actorId: p.id });
        this.event(request.room_id, 'response_request');
        return { failed: true, paused: false };
      }
      if (freeRoom(this.get('SELECT * FROM rooms WHERE id=?', t.room_id))) {
        this.run(
          "UPDATE turns SET state='interrupted',lease_hash=NULL,error=?,error_code=NULL WHERE id=?",
          message,
          id,
        );
        this.event(t.room_id, 'turn');
        return { failed: true, paused: false };
      }
      this.run('UPDATE turns SET error=?,error_code=NULL WHERE id=?', message, id);
      const { paused } = this.stopTurnInternal(t.room_id, String(msg('store.turns.agentFailed')));
      return paused ? { paused } : { failed: true, paused };
    });
  }
}
