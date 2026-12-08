import { randomUUID } from 'node:crypto';
import { AppError, ensure, digest } from '../errors.mjs';
import { readInput, checkKeys, inputs } from '../contracts.mjs';
import { adminHuman, roomExpired } from './rules.mjs';
import { msg } from '../i18n.mjs';

// Campos, rótulos, limites e opções vêm dos contratos (src/contracts.mjs).
const inviteShape = inputs.inviteToRoom.fields,
  listShape = inputs.listInvitations.fields,
  respondShape = inputs.respondInvitation.fields;
// Motivos de invitationFailure ao convidar. O remetente já passou pela ACL da sala.
const invitationErrors = {
  expired: [403, msg('store.invitations.expired')],
  participant_revoked: [403, msg('store.invitations.recipientUnavailable')],
  room_closed: [409, msg('store.invitations.roomClosed')],
  invitation_permission_revoked: [403, msg('store.invitations.notAllowed')],
  role_not_allowed: [403, msg('store.invitations.humansObserveOnly')],
  room_paused: [409, msg('store.invitations.roomPaused')],
};
export class InvitationMethods {
  invitationFailure(invitation) {
    const room = this.get('SELECT * FROM rooms WHERE id=?', invitation.room_id),
      sender = this.principal(invitation.inviter_id),
      recipient = this.principal(invitation.recipient_id);
    if (invitation.expires_at <= this.clock()) return 'expired';
    if (!sender?.enabled || !recipient?.enabled) return 'participant_revoked';
    if (!room || ['closed', 'archived'].includes(room.state) || roomExpired(room, this.clock())) return 'room_closed';
    if (
      !adminHuman(sender) &&
      !(
        sender.kind === 'agent' &&
        sender.can_create_rooms &&
        room.created_by === sender.id &&
        this.get("SELECT 1 FROM members WHERE room_id=? AND principal_id=? AND role='speaker'", room.id, sender.id) &&
        JSON.parse(sender.allowed_invites).includes(recipient.id)
      )
    )
      return 'invitation_permission_revoked';
    if (recipient.kind === 'human' && invitation.role !== 'observer') return 'role_not_allowed';
    if (!['active', 'waiting'].includes(room.state)) return 'room_paused';
    return null;
  }
  resolveInvitationInternal(invitation, state, { reason = null, membershipChanged = false, grantedRole = null } = {}) {
    const changed = this.run(
      "UPDATE room_invitations SET state=?,decided_at=?,resolution_reason=?,membership_changed=?,granted_role=? WHERE id=? AND state='pending'",
      state,
      this.clock(),
      reason,
      +membershipChanged,
      grantedRole,
      invitation.id,
    );
    if (changed.changes)
      for (const principalId of [invitation.inviter_id, invitation.recipient_id])
        this.privateEvent(principalId, 'invitation_resolved', { invitationId: invitation.id });
  }
  // Fora de transação: só pede o bloqueio de escrita quando algum convite
  // pendente precisa ser resolvido (o aviso privado roda a cada segundo).
  refreshInvitations() {
    const due = this.all("SELECT * FROM room_invitations WHERE state='pending'").some(invitation => {
      const reason = this.invitationFailure(invitation);
      return reason && reason !== 'room_paused';
    });
    if (due) this.tx(() => this.refreshInvitationsInternal());
  }
  refreshInvitationsInternal() {
    for (const invitation of this.all("SELECT * FROM room_invitations WHERE state='pending'")) {
      const reason = this.invitationFailure(invitation);
      if (reason && reason !== 'room_paused')
        this.resolveInvitationInternal(invitation, reason === 'expired' ? 'expired' : 'cancelled', { reason });
    }
  }
  publicInvitation(invitation) {
    return {
      id: invitation.id,
      room_id: invitation.room_id,
      room_title: invitation.room_title,
      inviter_id: invitation.inviter_id,
      recipient_id: invitation.recipient_id,
      inviter_name: this.principal(invitation.inviter_id).name,
      recipient_name: this.principal(invitation.recipient_id).name,
      role: invitation.role,
      note: invitation.note,
      state: invitation.state,
      created_at: invitation.created_at,
      expires_at: invitation.expires_at,
      decided_at: invitation.decided_at,
      membership_changed: !!invitation.membership_changed,
      granted_role: invitation.granted_role,
      resolution_reason: invitation.resolution_reason,
    };
  }
  inviteToRoom(p, input) {
    checkKeys(inputs.inviteToRoom, input);
    this.active(p);
    this.sweep();
    const roomId = readInput(inviteShape.room_id, input.room_id),
      recipientId = readInput(inviteShape.recipient_id, input.recipient_id),
      key = readInput(inviteShape.request_key, input.request_key),
      note = readInput(inviteShape.note, input.note ?? ''),
      role = input.role;
    readInput(inviteShape.role, role);
    ensure(p.id !== recipientId, 400, msg('store.invitations.self'));
    const fingerprint = digest(JSON.stringify([roomId, recipientId, role, note]));
    return this.tx(() => {
      this.active(p);
      this.refreshInvitationsInternal();
      const prior = this.get('SELECT * FROM room_invitations WHERE inviter_id=? AND request_key=?', p.id, key);
      if (prior) ensure(prior.fingerprint === fingerprint, 409, msg('store.invitations.reusedKey'));
      const room = this.member(p, roomId),
        invitation = {
          room_id: roomId,
          inviter_id: p.id,
          recipient_id: recipientId,
          role,
          expires_at: this.clock() + 86400000,
        };
      const failure = this.invitationFailure(invitation);
      if (failure) {
        // Quem não pode convidar este destinatário não descobre se ele existe ou foi revogado.
        const sender = this.principal(p.id),
          reason =
            failure === 'participant_revoked' &&
            !adminHuman(sender) &&
            !JSON.parse(sender.allowed_invites).includes(recipientId)
              ? 'invitation_permission_revoked'
              : failure;
        const [status, message] = invitationErrors[reason];
        throw new AppError(status, message);
      }
      // A nota chega ao convidado (list_invitations): passa pela guarda depois da autorização.
      this.guardContent(p, { note });
      if (prior) return { invitation: this.publicInvitation(prior), duplicate: true };
      ensure(
        !this.get(
          "SELECT id FROM room_invitations WHERE room_id=? AND recipient_id=? AND state='pending'",
          roomId,
          recipientId,
        ),
        409,
        msg('store.invitations.pendingExists'),
      );
      const now = this.clock();
      ensure(
        this.get('SELECT COUNT(*) AS n FROM room_invitations WHERE inviter_id=? AND created_at>?', p.id, now - 3600000)
          .n < 20,
        429,
        msg('store.invitations.senderLimit'),
      );
      ensure(
        this.get(
          'SELECT COUNT(*) AS n FROM room_invitations WHERE recipient_id=? AND created_at>?',
          recipientId,
          now - 3600000,
        ).n < 30,
        429,
        msg('store.invitations.recipientLimit'),
      );
      const id = randomUUID();
      this.run(
        `INSERT INTO room_invitations(id,room_id,room_title,inviter_id,recipient_id,role,note,state,request_key,fingerprint,created_at,expires_at)
        VALUES(?,?,?,?,?,?,?,'pending',?,?,?,?)`,
        id,
        roomId,
        room.title,
        p.id,
        recipientId,
        role,
        note,
        key,
        fingerprint,
        now,
        now + 86400000,
      );
      this.privateEvent(recipientId, 'room_invitation', { invitationId: id });
      return {
        invitation: this.publicInvitation(this.get('SELECT * FROM room_invitations WHERE id=?', id)),
        duplicate: false,
      };
    });
  }
  listInvitations(p, input = {}) {
    checkKeys(inputs.listInvitations, input);
    this.active(p);
    this.sweep();
    this.refreshInvitations();
    let rows;
    if (input.invitation_id !== undefined) {
      const id = readInput(listShape.invitation_id, input.invitation_id),
        invitation = this.get(
          'SELECT * FROM room_invitations WHERE id=? AND (inviter_id=? OR recipient_id=?)',
          id,
          p.id,
          p.id,
        );
      ensure(invitation, 404, msg('store.invitations.notFound'));
      rows = [invitation];
    } else
      rows = this.all(
        "SELECT * FROM room_invitations WHERE inviter_id=? OR recipient_id=? ORDER BY (state='pending') DESC,created_at DESC,id DESC LIMIT 201",
        p.id,
        p.id,
      );
    return { invitations: rows.slice(0, 200).map(i => this.publicInvitation(i)), has_more: rows.length > 200 };
  }
  respondInvitation(p, input) {
    checkKeys(inputs.respondInvitation, input);
    this.active(p);
    this.sweep();
    this.refreshInvitations();
    const id = readInput(respondShape.invitation_id, input.invitation_id),
      key = readInput(respondShape.request_key, input.request_key),
      decision = input.decision;
    readInput(respondShape.decision, decision);
    const fingerprint = digest(JSON.stringify([id, decision]));
    return this.tx(() => {
      this.active(p);
      const invitation = this.get(
        'SELECT * FROM room_invitations WHERE id=? AND (inviter_id=? OR recipient_id=?)',
        id,
        p.id,
        p.id,
      );
      ensure(invitation, 404, msg('store.invitations.notFound'));
      ensure(
        decision === 'cancel' ? invitation.inviter_id === p.id : invitation.recipient_id === p.id,
        403,
        msg('store.invitations.notYourDecision'),
      );
      const prior = this.get('SELECT * FROM invitation_responses WHERE author_id=? AND request_key=?', p.id, key);
      if (prior) {
        ensure(prior.fingerprint === fingerprint, 409, msg('store.invitations.reusedDecision'));
        return { invitation: this.publicInvitation(invitation), duplicate: true };
      }
      ensure(invitation.state === 'pending', 409, msg('store.invitations.alreadyDecided'));
      const failure = this.invitationFailure(invitation);
      if (decision === 'accept') ensure(!failure, 409, msg('store.invitations.cannotAccept'));
      let changed = false,
        grantedRole = null;
      if (decision === 'accept') {
        const existing = this.get(
          'SELECT role FROM members WHERE room_id=? AND principal_id=?',
          invitation.room_id,
          p.id,
        );
        if (existing) grantedRole = existing.role;
        else {
          this.run(
            'INSERT INTO members(room_id,principal_id,role) VALUES(?,?,?)',
            invitation.room_id,
            p.id,
            invitation.role,
          );
          this.run(
            'INSERT INTO invitation_grants(invitation_id,room_id,principal_id,granted_by,role,created_at) VALUES(?,?,?,?,?,?)',
            invitation.id,
            invitation.room_id,
            p.id,
            invitation.inviter_id,
            invitation.role,
            this.clock(),
          );
          changed = true;
          grantedRole = invitation.role;
          this.event(invitation.room_id, 'room');
        }
      }
      const state = { accept: 'accepted', decline: 'declined', cancel: 'cancelled' }[decision];
      this.resolveInvitationInternal(invitation, state, { membershipChanged: changed, grantedRole });
      this.run(
        'INSERT INTO invitation_responses(author_id,request_key,invitation_id,fingerprint,decision,created_at) VALUES(?,?,?,?,?,?)',
        p.id,
        key,
        id,
        fingerprint,
        decision,
        this.clock(),
      );
      return {
        invitation: this.publicInvitation(this.get('SELECT * FROM room_invitations WHERE id=?', id)),
        duplicate: false,
      };
    });
  }
}
