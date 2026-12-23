import { ensure } from '../errors.mjs';
import { msg } from '../i18n.mjs';
import { readInput, checkKeys, inputs } from '../contracts.mjs';
import { checkRoomRevision, roomExpired, freeRoom } from './rules.mjs';

export class RoomLifecycleMethods {
  closeInternal(id, reason, state = 'closed') {
    ensure(['closed', 'archived'].includes(state), 400, msg('store.roomLifecycle.closeStateInvalid'));
    this.run(
      "UPDATE turns SET state='cancelled',lease_hash=NULL WHERE room_id=? AND state IN ('pending','running','interrupted')",
      id,
    );
    this.run(
      'UPDATE rooms SET config_revision=config_revision+CASE WHEN state<>? THEN 1 ELSE 0 END,state=?,closed_reason=?,updated_at=? WHERE id=?',
      state,
      state,
      reason,
      this.clock(),
      id,
    );
    // Sala encerrada (§3.6): pedidos abertos saem dismissed/failed/room_closed, com o desfecho ao autor.
    const open = this.all(
      "SELECT id FROM response_requests WHERE room_id=? AND state='pending' ORDER BY created_at,id",
      id,
    );
    this.run(
      "UPDATE response_requests SET state='dismissed',execution_state='failed',outcome_code='room_closed',lease_hash=NULL,lease_holder=NULL,resolved_at=? WHERE room_id=? AND state='pending'",
      this.clock(),
      id,
    );
    for (const request of open) this.recordRequestOutcome(request.id, 'room_closed', { reason });
    this.event(id, 'room');
  }
  pauseInternal(id, reason) {
    this.run(
      "UPDATE turns SET state='interrupted',lease_hash=NULL WHERE room_id=? AND state IN ('pending','running')",
      id,
    );
    this.run(
      "UPDATE rooms SET config_revision=config_revision+CASE WHEN state<>'paused' THEN 1 ELSE 0 END,state='paused',closed_reason=?,updated_at=? WHERE id=?",
      reason,
      this.clock(),
      id,
    );
    this.run(
      "UPDATE response_requests SET execution_state='interrupted',lease_hash=NULL WHERE room_id=? AND state='pending' AND execution_state IN ('pending','running')",
      id,
    );
    this.event(id, 'room');
  }
  // Turno que termina sem resposta numa sala com limites (falha do agente ou licença vencida): pausa, à
  // espera de uma pessoa. Sem saldo de texto não há o que retomar, e a sala encerra, como no claim.
  stopTurnInternal(id, reason) {
    const room = this.get('SELECT * FROM rooms WHERE id=?', id),
      exhausted = room.limit_policy !== 'time_only' && room.chars_used >= room.max_chars;
    if (exhausted) this.closeInternal(id, String(msg('store.messages.textBudget')));
    else this.pauseInternal(id, reason);
    return { paused: !exhausted };
  }
  sweep() {
    const now = this.clock();
    // Leitura barata antes de pedir o bloqueio de escrita: sem prazo vencido nem
    // licença expirada, não há o que varrer. A transação repete as consultas.
    const due = this.get(
      `SELECT EXISTS(SELECT 1 FROM rooms WHERE room_type='temporary' AND state IN ('active','paused','waiting') AND deadline IS NOT NULL AND deadline<=?)
      OR EXISTS(SELECT 1 FROM turns WHERE state='running' AND lease_expires<=?)
      OR EXISTS(SELECT 1 FROM response_requests WHERE state='pending' AND execution_state='running' AND lease_expires<=?)
      OR EXISTS(SELECT 1 FROM response_requests WHERE state='pending' AND respond_by IS NOT NULL AND respond_by<=?) AS due`,
      now,
      now,
      now,
      now,
    ).due;
    if (!due) return;
    this.tx(() => {
      for (const r of this.all(
        "SELECT id FROM rooms WHERE room_type='temporary' AND state IN ('active','paused','waiting') AND deadline IS NOT NULL AND deadline<=?",
        now,
      ))
        this.closeInternal(r.id, String(msg('store.roomLifecycle.timeUp')));
      // Prazo do pedido vencido (B05) antes da licença vencida: o pedido sai expired, não failed.
      this.expireRequests(now);
      for (const t of this.all("SELECT id,room_id FROM turns WHERE state='running' AND lease_expires<=?", now)) {
        if (freeRoom(this.get('SELECT * FROM rooms WHERE id=?', t.room_id)))
          this.run("UPDATE turns SET state='interrupted',lease_hash=NULL WHERE id=?", t.id);
        else this.stopTurnInternal(t.room_id, String(msg('store.roomLifecycle.agentTimedOut')));
      }
      // Licença vencida no chat livre (§3.6): o pedido continua pending e o autor recebe o desfecho.
      const lapsed = this.all(
        "SELECT id FROM response_requests WHERE state='pending' AND execution_state='running' AND lease_expires<=? ORDER BY lease_expires,id",
        now,
      );
      const expired = String(msg('store.roomLifecycle.licenseExpired'));
      this.run(
        "UPDATE response_requests SET execution_state='failed',lease_hash=NULL,lease_holder=NULL,error=?,error_code='license_expired' WHERE state='pending' AND execution_state='running' AND lease_expires<=?",
        expired,
        now,
      );
      for (const request of lapsed) this.recordRequestOutcome(request.id, 'execution_failed', { reason: expired });
    });
  }
  control(p, id, action, input = {}) {
    this.admin(p);
    checkKeys(inputs.controlRoom, input, { omit: ['action'] });
    this.sweep();
    readInput(inputs.controlRoom.fields.action, action);
    this.tx(() => {
      this.admin(p);
      const r = this.member(p, id);
      checkRoomRevision(r, input);
      if (['pause', 'resume'].includes(action))
        ensure(!roomExpired(r, this.clock()), 409, msg('store.common.roomTimeLimit'));
      // Gravado antes do efeito; um erro adiante desfaz a transação inteira.
      this.adminAuditInternal(p.id, action + '_room', 'room', id, id, { previous_state: r.state });
      if (action === 'pause') {
        ensure(['active', 'waiting'].includes(r.state), 409, msg('store.roomLifecycle.cannotPause'));
        this.pauseInternal(id, String(msg('store.roomLifecycle.pausedByAdmin')));
      } else if (action === 'resume') {
        ensure(r.state === 'paused', 409, msg('store.roomLifecycle.notPaused'));
        ensure(
          r.limit_policy === 'time_only' || r.turn_count < r.max_turns,
          409,
          msg('store.roomLifecycle.turnLimitReached'),
        );
        const t = this.get(
          "SELECT * FROM turns WHERE room_id=? AND state='interrupted' ORDER BY created_at DESC LIMIT 1",
          id,
        );
        if (t) {
          ensure(
            this.principal(t.agent_id)?.enabled &&
              this.get("SELECT 1 FROM members WHERE room_id=? AND principal_id=? AND role='speaker'", id, t.agent_id),
            409,
            msg('store.roomLifecycle.turnAgentUnauthorized'),
          );
          // A volta a pending muda a chave de despacho (dispatch_seq), como nos pedidos.
          this.run(
            "UPDATE turns SET state='pending',error=NULL,error_code=NULL,dispatch_seq=dispatch_seq+1 WHERE id=?",
            t.id,
          );
        }
        this.run(
          "UPDATE rooms SET state='active',closed_reason=NULL,updated_at=?,config_revision=config_revision+1 WHERE id=?",
          this.clock(),
          id,
        );
        this.event(id, 'room');
        this.run(
          `UPDATE response_requests SET execution_state='pending',lease_hash=NULL,lease_holder=NULL,dispatch_seq=dispatch_seq+1 WHERE room_id=? AND state='pending' AND execution_state='interrupted'
          AND recipient_id IN (SELECT p.id FROM principals p JOIN members m ON m.principal_id=p.id WHERE m.room_id=? AND m.role='speaker' AND p.enabled=1)`,
          id,
          id,
        );
      } else {
        ensure(r.state !== 'archived' || action === 'archive', 409, msg('store.roomLifecycle.archivedNoReopen'));
        this.closeInternal(
          id,
          String(
            action === 'archive'
              ? msg('store.roomLifecycle.archivedByAdmin')
              : msg('store.roomLifecycle.closedByAdmin'),
          ),
          action === 'archive' ? 'archived' : 'closed',
        );
      }
    });
    return this.roomDetail(p, id);
  }
}
