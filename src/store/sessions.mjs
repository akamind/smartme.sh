import { ensure, digest, secret } from '../errors.mjs';
import { fixedRoom, freeRoom } from './rules.mjs';
import { msg } from '../i18n.mjs';

// 1.19: identidade de sessão parada há mais que isto se encerra sozinha (endIdleSessions).
export const sessionIdleMs = 24 * 3600 * 1000;

export class SessionMethods {
  session(token) {
    if (!token) return null;
    const s = this.get('SELECT * FROM sessions WHERE hash=? AND expires_at>?', digest(token), this.clock());
    const p = s && this.principal(s.principal_id);
    return p?.enabled ? { principal: p, csrf: s.csrf } : null;
  }
  addSession(p) {
    const token = secret(),
      csrf = secret(),
      expires = this.clock() + 12 * 3600 * 1000;
    this.run('DELETE FROM sessions WHERE expires_at<?', this.clock());
    this.run('INSERT INTO sessions VALUES(?,?,?,?)', digest(token), p.id, csrf, expires);
    return { token, csrf, expires };
  }
  closeSession(p) {
    if (p?.connection_id) return this.connections.close(p);
    this.active(p);
    const fresh = this.principal(p.id);
    ensure(fresh.kind === 'agent' && fresh.session_id, 403, msg('store.sessions.notTemporary'));
    this.tx(() => this.endSessionInternal(p));
    return { closed: true };
  }
  // 1.19: atividade de uma identidade que só escuta (sinal do canal de eventos, gravado no máximo uma vez
  // por minuto por src/http/agent-streams.mjs). Pedido autenticado já grava em recordConnection.
  touchActivity(principalId, now = this.clock()) {
    this.run("UPDATE principals SET last_seen_at=? WHERE id=? AND kind='agent' AND enabled=1", now, principalId);
  }
  // 1.19: identidade de sessão sem atividade há sessionIdleMs (24 h) se encerra como no disconnect: a
  // credencial deixa de valer, pedidos e turnos dela são dispensados e a auditoria registra idle. Atividade
  // é o último pedido autenticado ou sinal do canal de eventos (last_seen_at), ou a criação, se nunca houve.
  // Participante permanente (conexões) e pessoas não expiram. Roda de hora em hora (server.mjs), fora da poda.
  endIdleSessions(now = this.clock(), batchSize = 100) {
    const idle = this.all(
      "SELECT * FROM principals WHERE kind='agent' AND identity_mode='session' AND enabled=1 AND session_id IS NOT NULL AND COALESCE(last_seen_at, created_at) < ? ORDER BY COALESCE(last_seen_at, created_at) LIMIT ?",
      now - sessionIdleMs,
      batchSize,
    );
    for (const p of idle) this.tx(() => this.endSessionInternal(p, { idle: true }));
    return idle.length;
  }
  endSessionInternal(p, { idle = false } = {}) {
    this.run('UPDATE principals SET enabled=0 WHERE id=?', p.id);
    if (!p.connection_id) this.clearCoordinatorInternal(p.id);
    // Diário (1.13.2): os consumidores sem conexão desta sessão param (connection_closed), com a fila
    // cancelada e a tentativa aberta vencida. A desativação pelo administrador não para nada.
    this.onSessionCredentialEnded(p.id, 'connection_closed');
    const rooms = this.all(
      "SELECT DISTINCT r.id FROM rooms r LEFT JOIN turns t ON t.room_id=r.id AND t.state IN ('pending','running') WHERE r.state IN ('active','waiting') AND (r.created_by=? OR t.agent_id=?)",
      p.id,
      p.id,
    );
    const paused = [];
    for (const r of rooms) {
      const room = this.get('SELECT * FROM rooms WHERE id=?', r.id);
      if (!fixedRoom(room) && !freeRoom(room)) {
        this.pauseInternal(r.id, String(msg('store.sessions.agentSessionClosed')));
        paused.push(r.id);
      }
    }
    this.run(
      "UPDATE turns SET state='cancelled',lease_hash=NULL WHERE agent_id=? AND state IN ('pending','running','interrupted')",
      p.id,
    );
    this.dismissRequestsInternal('recipient_id=?', [p.id], {
      reason: String(msg('store.sessions.recipientSessionClosed')),
      actorId: p.id,
    });
    this.refreshInvitationsInternal();
    this.adminAuditInternal(p.id, 'close_session', 'principal', p.id, null, {
      paused_rooms: paused,
      ...(idle ? { idle: true } : {}),
    });
    this.event(null, 'participants');
  }
}
