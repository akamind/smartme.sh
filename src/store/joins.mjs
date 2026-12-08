import { randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { ensure, digest } from '../errors.mjs';
import { readInput, checkKeys, allowedKeys, inputs } from '../contracts.mjs';
import { credentialInUse, weakCredential, weakJoinCredentialMessage } from '../credentials.mjs';
import { serverInfo, sessionInfo, nickname, nicknameInUse, invisible } from './rules.mjs';
import { publicPrincipal } from './views.mjs';
import { msg } from '../i18n.mjs';

// Chaves, rótulos e limites do pedido (request_join) e da aprovação (decide_join: ação, teto de
// salas e papéis) vêm dos contratos (src/contracts.mjs).
const joinShape = inputs.requestJoin.fields,
  decideShape = inputs.decideJoin.fields;

const tokenHash = token => {
  ensure(typeof token === 'string' && /^[A-Za-z0-9_-]{43,100}$/.test(token), 401, msg('store.joins.badCredential'));
  return digest(token);
};
// Conteúdo de um pedido de adesão, normalizado como na gravação (o IP de origem fica de fora).
const joinFields = allowedKeys(inputs.requestJoin);
function joinInput(input) {
  const name = readInput(joinShape.name, input.name),
    provider = readInput(joinShape.provider, input.provider ?? 'external');
  const client = readInput(joinShape.client_kind, input.client_kind ?? 'other');
  return { name, provider, client_kind: client, ...serverInfo(input), ...sessionInfo(input) };
}
export class JoinMethods {
  expireJoins() {
    const out = this.run(
      "UPDATE join_requests SET state='expired' WHERE state='pending' AND expires_at<=?",
      this.clock(),
    );
    if (out.changes) this.event(null, 'join_requests');
  }
  joinStatus(token) {
    this.expireJoins();
    const r = this.get('SELECT * FROM join_requests WHERE token_hash=?', tokenHash(token));
    ensure(r, 401, msg('store.joins.unknownRequest'));
    const p = r.principal_id && this.principal(r.principal_id);
    const revoked = r.state === 'approved' && (!p?.enabled || p.token_hash !== r.token_hash);
    return {
      id: r.id,
      name: r.name,
      verification_code: r.verification_code,
      status: revoked ? 'revoked' : r.state,
      expires_at: r.expires_at,
      ...(p ? { participant_id: p.id } : {}),
    };
  }
  requestJoin(token, input, ip = '') {
    const hash = tokenHash(token);
    // Segredo de texto comum (src/credentials.mjs): recusado antes de qualquer leitura. A consulta do
    // estado (joinStatus) não confere: só lê o pedido já gravado.
    ensure(!weakCredential(token), 400, weakJoinCredentialMessage);
    checkKeys(inputs.requestJoin, input);
    this.expireJoins();
    const prior = this.get('SELECT * FROM join_requests WHERE token_hash=?', hash);
    // 1.22: invite_code fica fora do conteúdo comparado no reenvio (não é gravado no pedido).
    const { invite_code: inviteCode, ...content } = input;
    input = content;
    if (prior) {
      // Reenvio com o mesmo token: mesmo conteúdo devolve o status; conteúdo diferente é recusado.
      const again = joinInput(input);
      ensure(
        joinFields.every(key => again[key] === prior[key]),
        409,
        msg('store.common.reusedKey'),
      );
      return this.joinStatus(token);
    }
    ensure(
      !this.get('SELECT id FROM principals WHERE token_hash=?', hash),
      409,
      msg('store.joins.credentialIsParticipant'),
    );
    // Nem credencial de conexão (control ou listen) nem pedido de conexão: aprovada a adesão e
    // revogada a conexão, o mesmo segredo autenticaria como o participante novo. A recusa só diz
    // respeito ao segredo que o próprio chamador apresentou (a mesma das conexões).
    ensure(!credentialInUse(this, hash), 409, msg('store.joins.credentialInUse'));
    const { name, provider, client_kind: client, ...info } = joinInput(input);
    // Só a parte da regra de nickname que depende da entrada: sem controles nem formatação
    // invisível (400). A unicidade fica na aprovação (decideJoin): conferida aqui, sem
    // autenticação e antes dos limites, a resposta revelaria quais nomes existem.
    nickname(input.name, joinShape.name);
    ensure(
      !info.session_id ||
        (!this.get('SELECT id FROM join_requests WHERE session_id=?', info.session_id) &&
          !this.get('SELECT id FROM principals WHERE session_id=?', info.session_id)),
      409,
      msg('store.joins.sessionAlreadyRequested'),
    );
    // 1.22: convite conferido antes de qualquer gravação (mesma recusa para errado, vencido, usado ou revogado).
    const invite =
      inviteCode === undefined ? null : this.activeJoinInvite(readInput(joinShape.invite_code, inviteCode));
    const connected = isIP(ip) ? ip : '';
    ensure(
      this.get("SELECT COUNT(*) AS n FROM join_requests WHERE state='pending'").n < 500,
      429,
      msg('store.joins.tooManyPending'),
    );
    ensure(
      this.get(
        'SELECT COUNT(*) AS n FROM join_requests WHERE connected_ip=? AND created_at>?',
        connected,
        this.clock() - 3600000,
      ).n < 60,
      429,
      msg('store.joins.originLimit'),
    );
    const id = randomUUID(),
      raw = randomBytes(5).toString('hex').toUpperCase(),
      code = raw.slice(0, 5) + '-' + raw.slice(5);
    this.tx(() => {
      this.run(
        `INSERT INTO join_requests(id,token_hash,verification_code,name,provider,client_kind,server_name,server_ip,connected_ip,session_id,project_path,profile_label,state,created_at,expires_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?)`,
        id,
        hash,
        code,
        name,
        provider,
        client,
        info.server_name,
        info.server_ip,
        connected,
        info.session_id,
        info.project_path,
        info.profile_label,
        this.clock(),
        this.clock() + 86400000,
      );
      this.event(null, 'join_requests');
    });
    if (invite) this.useJoinInvite(invite, id);
    return this.joinStatus(token);
  }
  listJoins(p) {
    this.admin(p);
    this.expireJoins();
    return this.all(
      "SELECT id,verification_code,name,provider,client_kind,server_name,server_ip,connected_ip,session_id,project_path,profile_label,state,created_at,expires_at FROM join_requests WHERE state='pending' ORDER BY created_at LIMIT 500",
    );
  }
  // via (interno, 1.22): { inviteId } quando a aprovação vem de um convite pré-aprovado, registrado na auditoria.
  decideJoin(p, id, input, via = {}) {
    this.admin(p);
    checkKeys(inputs.decideJoin, input);
    this.expireJoins();
    const r = this.get('SELECT * FROM join_requests WHERE id=?', id);
    ensure(r, 404, msg('store.joins.notFound'));
    readInput(decideShape.action, input.action);
    const desired = input.action === 'approve' ? 'approved' : 'rejected';
    if (r.state === desired)
      return { status: r.state, participant: r.principal_id ? publicPrincipal(this.principal(r.principal_id)) : null };
    ensure(r.state === 'pending', 409, msg('store.joins.alreadyDecided'));
    const rooms = input.rooms ?? [];
    ensure(Array.isArray(rooms) && rooms.length <= decideShape.rooms.maxItems, 400, msg('store.joins.invalidRooms'));
    if (input.action === 'approve')
      for (const item of rooms) {
        ensure(
          item && typeof item.room_id === 'string' && decideShape.rooms.item.fields.role.values.includes(item.role),
          400,
          msg('store.joins.invalidRoomRole'),
        );
        checkKeys(decideShape.rooms.item, item);
        const room = this.member(p, item.room_id);
        ensure(!['closed', 'archived'].includes(room.state), 409, msg('store.joins.closedRoom'));
      }
    const principalId = input.action === 'approve' ? randomUUID() : null;
    this.tx(() => {
      if (principalId) {
        // Reconfere na aprovação: alguém pode ter sido criado com o mesmo nome depois do pedido,
        // e pedidos antigos podem ser anteriores à regra. Recusar o pedido continua possível.
        ensure(!invisible.test(r.name), 409, msg('store.joins.invisibleName'));
        const conflict = nicknameInUse(this, r.name, '');
        ensure(conflict !== 'exact', 409, msg('store.joins.nameTaken'));
        ensure(!conflict, 409, msg('store.joins.nameConfusable'));
        this.run(
          `INSERT INTO principals(id,name,kind,provider,role,token_hash,server_name,server_ip,client_kind,connected_ip,session_id,project_path,profile_label,created_at)
          VALUES(?,?,'agent',?,'agent',?,?,?,?,?,?,?,?,?)`,
          principalId,
          r.name,
          r.provider,
          r.token_hash,
          r.server_name,
          r.server_ip,
          r.client_kind,
          r.connected_ip,
          r.session_id,
          r.project_path,
          r.profile_label,
          this.clock(),
        );
        for (const item of rooms) {
          this.run(
            'INSERT INTO members VALUES(?,?,?) ON CONFLICT(room_id,principal_id) DO UPDATE SET role=excluded.role',
            item.room_id,
            principalId,
            item.role,
          );
          this.event(item.room_id, 'room');
        }
        this.event(null, 'participants');
      }
      this.run(
        'UPDATE join_requests SET state=?,principal_id=?,decided_at=?,decided_by=? WHERE id=?',
        desired,
        principalId,
        this.clock(),
        p.id,
        id,
      );
      this.adminAuditInternal(p.id, principalId ? 'approve_join' : 'reject_join', 'join_request', id, null, {
        name: r.name,
        participant_id: principalId,
        rooms: principalId ? rooms.map(item => ({ room_id: item.room_id, role: item.role })) : [],
        ...(via.inviteId ? { invite_id: via.inviteId } : {}),
      });
      this.event(null, 'join_requests');
    });
    return { status: desired, participant: principalId ? publicPrincipal(this.principal(principalId)) : null };
  }
}
