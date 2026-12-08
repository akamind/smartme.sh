// Convite pré-aprovado (1.22). O administrador humano gera um código de uso único, com prazo de 5 min a
// 24 h e as salas e papéis já decididos; o servidor guarda só o hash. O agente manda o código no pedido de
// adesão (invite_code) e o pedido é aprovado na hora pelo próprio decideJoin, em nome de quem gerou o
// convite. Código errado, vencido, usado ou revogado recebe a mesma recusa; se a aprovação falhar (nome
// em uso, sala fechada), o pedido fica pendente para a aprovação manual e o convite continua valendo.
import { randomBytes, randomUUID } from 'node:crypto';
import { ensure, digest } from '../errors.mjs';
import { readInput, checkKeys, inputs } from '../contracts.mjs';
import { msg } from '../i18n.mjs';

const inviteShape = inputs.createJoinInvite.fields,
  codePattern = /^inv_[A-Za-z0-9_-]{32}$/;
const inviteView = (row, now) => ({
  id: row.id,
  rooms: JSON.parse(row.rooms),
  created_at: row.created_at,
  expires_at: row.expires_at,
  used_at: row.used_at,
  revoked_at: row.revoked_at,
  state: row.revoked_at ? 'revoked' : row.used_at ? 'used' : row.expires_at <= now ? 'expired' : 'active',
});
export class JoinInviteMethods {
  createJoinInvite(p, input) {
    this.admin(p);
    checkKeys(inputs.createJoinInvite, input);
    const rooms = input.rooms;
    ensure(Array.isArray(rooms) && rooms.length <= inviteShape.rooms.maxItems, 400, msg('store.joins.invalidRooms'));
    ensure(rooms.length > 0, 400, msg('store.joinInvites.noRooms'));
    for (const item of rooms) {
      ensure(
        item && typeof item.room_id === 'string' && inviteShape.rooms.item.fields.role.values.includes(item.role),
        400,
        msg('store.joins.invalidRoomRole'),
      );
      checkKeys(inviteShape.rooms.item, item);
      const room = this.member(p, item.room_id);
      ensure(!['closed', 'archived'].includes(room.state), 409, msg('store.joins.closedRoom'));
    }
    const seconds =
      input.expires_in_seconds === undefined
        ? 3600
        : readInput(inviteShape.expires_in_seconds, input.expires_in_seconds);
    const code = 'inv_' + randomBytes(24).toString('base64url'),
      id = randomUUID(),
      now = this.clock();
    this.tx(() => {
      this.run(
        'INSERT INTO join_invites(id,code_hash,rooms,created_by,created_at,expires_at) VALUES(?,?,?,?,?,?)',
        id,
        digest(code),
        JSON.stringify(rooms.map(item => ({ room_id: item.room_id, role: item.role }))),
        p.id,
        now,
        now + seconds * 1000,
      );
      this.adminAuditInternal(p.id, 'create_join_invite', 'join_invite', id, null, {
        rooms: rooms.map(item => ({ room_id: item.room_id, role: item.role })),
        expires_at: now + seconds * 1000,
      });
    });
    // O código sai só aqui, uma vez.
    return { invite: inviteView(this.get('SELECT * FROM join_invites WHERE id=?', id), now), code };
  }
  listJoinInvites(p) {
    this.admin(p);
    const now = this.clock();
    return {
      invites: this.all('SELECT * FROM join_invites ORDER BY created_at DESC LIMIT 100').map(row =>
        inviteView(row, now),
      ),
    };
  }
  revokeJoinInvite(p, id) {
    this.admin(p);
    const row = this.get('SELECT * FROM join_invites WHERE id=?', id);
    ensure(row, 404, msg('store.joinInvites.notFound'));
    if (!row.used_at && !row.revoked_at)
      this.tx(() => {
        this.run('UPDATE join_invites SET revoked_at=? WHERE id=?', this.clock(), id);
        this.adminAuditInternal(p.id, 'revoke_join_invite', 'join_invite', id, null, {});
      });
    return { invite: inviteView(this.get('SELECT * FROM join_invites WHERE id=?', id), this.clock()) };
  }
  // Convite válido para o código (antes de gravar o pedido): mesma recusa para qualquer falha.
  activeJoinInvite(code) {
    const valid = typeof code === 'string' && codePattern.test(code);
    const row = valid ? this.get('SELECT * FROM join_invites WHERE code_hash=?', digest(code)) : null;
    ensure(
      row && !row.used_at && !row.revoked_at && row.expires_at > this.clock(),
      403,
      msg('store.joinInvites.invalid'),
      'invite_invalid',
    );
    return row;
  }
  // Depois de gravado o pedido: aprova em nome de quem gerou o convite e marca o uso. Falhou a aprovação,
  // o pedido segue pendente (aprovação manual) e o convite continua valendo.
  useJoinInvite(invite, joinRequestId) {
    const creator = this.principal(invite.created_by);
    try {
      this.decideJoin(
        creator,
        joinRequestId,
        { action: 'approve', rooms: JSON.parse(invite.rooms) },
        { inviteId: invite.id },
      );
    } catch {
      return false;
    }
    this.run(
      'UPDATE join_invites SET used_at=?,join_request_id=? WHERE id=? AND used_at IS NULL',
      this.clock(),
      joinRequestId,
      invite.id,
    );
    return true;
  }
}
