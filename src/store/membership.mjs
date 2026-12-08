import { ensure } from '../errors.mjs';
import { inputs } from '../contracts.mjs';
import { adminHuman, roomExpired, freeRoom } from './rules.mjs';
import { msg } from '../i18n.mjs';

export class MembershipMethods {
  member(p, roomId, speak = false) {
    this.active(p);
    const room = this.get('SELECT * FROM rooms WHERE id=?', roomId);
    this.connections.scope(p, roomId, speak);
    const m = this.get('SELECT role FROM members WHERE room_id=? AND principal_id=?', roomId, p.id);
    ensure(room && (p.role === 'admin' || m), 404, msg('store.membership.roomNotFound'));
    // Fala: o administrador em toda sala; agente ou humano (1.16, B18) só onde o papel é speaker.
    if (speak) ensure(p.role === 'admin' || m?.role === 'speaker', 403, msg('store.common.readOnlyMember'));
    return room;
  }
  roomPermissions(p, room) {
    const principal = this.principal(p.id),
      memberSpeaker = !!this.get(
        "SELECT 1 FROM members WHERE room_id=? AND principal_id=? AND role='speaker'",
        room.id,
        p.id,
      ),
      speaker = adminHuman(principal) || memberSpeaker,
      // Humano com fala (1.16, B18) publica como o administrador: sem licença de turno.
      humanSpeaker = principal?.kind === 'human' && memberSpeaker;
    const available = ['active', 'waiting'].includes(room.state) && !roomExpired(room, this.clock());
    const running = this.get(
      "SELECT * FROM turns WHERE room_id=? AND agent_id=? AND state='running' AND lease_expires>?",
      room.id,
      p.id,
      this.clock(),
    );
    const free = freeRoom(room),
      lease = free || adminHuman(principal) || humanSpeaker || (!!running && this.connections.matches(p, running));
    const scoped = this.connections.roomAllowed(p, room.id, true);
    return {
      free_sending: free,
      can_send_message: !!(principal?.enabled && speaker && available && lease && scoped),
      reason: !principal?.enabled
        ? 'access_revoked'
        : !speaker || !scoped
          ? 'speaking_not_allowed'
          : !available
            ? 'room_unavailable'
            : !lease
              ? 'claim_required'
              : 'eligible',
    };
  }
  setMember(p, roomId, id, role) {
    this.admin(p);
    const room = this.member(p, roomId);
    ensure(!['closed', 'archived'].includes(room.state), 409, msg('store.membership.roomClosed'));
    // participant_id ausente ou não textual é entrada inválida (400), não falha interna.
    ensure(
      typeof id === 'string' &&
        this.principal(id) &&
        (this.principal(id).enabled || role === 'removed') &&
        inputs.setMember.fields.role.values.includes(role),
      400,
      msg('store.membership.invalidMember'),
    );
    // 1.16 (B18): humano também recebe fala por sala, concedida só pelo administrador; continua sem
    // administrar, criar sala, convidar nem assumir turno (claim_turn é só de agentes).
    this.tx(() => this.applyMemberRoleInternal(p.id, room, id, role, 'set_member'));
    return this.roomDetail(p, roomId);
  }
  // Papel de um participante na sala, dentro da transação de quem chama: set_member (administrador) e,
  // na 1.37, leave_room (o próprio agente, sempre removed). Sem fala, sai do coordenador, tem os turnos
  // e os pedidos de resposta da sala dispensados; removido ou silenciado, perde os convites pendentes.
  applyMemberRoleInternal(actorId, room, id, role, action) {
    const roomId = room.id,
      previous = this.get('SELECT role FROM members WHERE room_id=? AND principal_id=?', roomId, id);
    this.adminAuditInternal(actorId, action, 'principal', id, roomId, {
      role,
      previous_role: previous?.role ?? null,
    });
    if (role === 'removed') this.run('DELETE FROM members WHERE room_id=? AND principal_id=?', roomId, id);
    else
      this.run(
        'INSERT INTO members VALUES(?,?,?) ON CONFLICT(room_id,principal_id) DO UPDATE SET role=excluded.role',
        roomId,
        id,
        role,
      );
    if (role !== 'speaker') {
      this.clearCoordinatorInternal(id, roomId);
      if (freeRoom(room))
        this.run(
          "UPDATE turns SET state='cancelled',lease_hash=NULL WHERE room_id=? AND agent_id=? AND state IN ('pending','running','interrupted')",
          roomId,
          id,
        );
      else if (
        this.get("SELECT id FROM turns WHERE room_id=? AND agent_id=? AND state IN ('pending','running')", roomId, id)
      )
        this.pauseInternal(roomId, String(msg('store.membership.speakChanged')));
      this.dismissRequestsInternal('room_id=? AND recipient_id=?', [roomId, id], {
        reason: String(msg('store.membership.recipientCannotSpeak')),
        actorId,
      });
    }
    if (['removed', 'muted'].includes(role))
      for (const invitation of this.all(
        "SELECT * FROM room_invitations WHERE room_id=? AND recipient_id=? AND state='pending'",
        roomId,
        id,
      ))
        this.resolveInvitationInternal(invitation, 'cancelled', { reason: 'membership_revoked' });
    this.refreshInvitationsInternal();
    this.event(roomId, 'room');
  }
  // 1.37: o agente sai de uma sala por conta própria, com o mesmo efeito de set_member removed (turnos,
  // pedidos, coordenação e convites) e registro na auditoria como leave_room. Só agente, só sala de que
  // é membro (senão 404, sem revelar a sala) e não encerrada nem arquivada. Para sair do smartme.sh
  // inteiro, close_connection.
  leaveRoom(p, roomId) {
    this.active(p);
    ensure(this.principal(p.id)?.kind === 'agent', 403, msg('store.membership.agentsOnly'));
    const room = this.member(p, roomId);
    ensure(!['closed', 'archived'].includes(room.state), 409, msg('store.membership.roomClosed'));
    this.tx(() => this.applyMemberRoleInternal(p.id, room, p.id, 'removed', 'leave_room'));
    return { room_id: roomId, left: true };
  }
}
