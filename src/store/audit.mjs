import { ensure } from '../errors.mjs';
import { str, integer, fields } from '../validation.mjs';
import { msg } from '../i18n.mjs';
import { adminHuman } from './rules.mjs';
import { directMessage, auditedIdentity } from './views.mjs';

export class AuditMethods {
  auditActor(p) {
    this.active(p);
    ensure(adminHuman(this.principal(p.id)), 403, msg('store.audit.adminOnly'));
  }
  // Página por id decrescente; next_before_id é null quando não há mais entradas.
  auditPage(p, input, sql, map) {
    fields(input, ['before_id', 'limit']);
    this.auditActor(p);
    const before = integer(
        input.before_id,
        Number.MAX_SAFE_INTEGER,
        1,
        Number.MAX_SAFE_INTEGER,
        msg('store.audit.cursorLabel'),
      ),
      limit = integer(input.limit, 50, 1, 100, msg('store.audit.limitLabel'));
    const rows = this.all(sql, before, limit + 1),
      entries = rows.slice(0, limit).map(map);
    return { entries, next_before_id: rows.length > limit ? entries.at(-1).id : null };
  }
  // Registro administrativo. details nunca recebe senha, token, hash ou texto livre.
  adminAuditInternal(actorId, action, targetType, targetId, roomId = null, details = {}) {
    this.run(
      'INSERT INTO admin_audit(actor_id,action,target_type,target_id,room_id,details,created_at) VALUES(?,?,?,?,?,?,?)',
      actorId,
      action,
      targetType,
      targetId,
      roomId,
      JSON.stringify(details),
      this.clock(),
    );
  }
  adminAuditLog(p, input = {}) {
    return this.auditPage(
      p,
      input,
      `SELECT a.id,a.actor_id,p.name AS actor_name,a.action,a.target_type,a.target_id,a.room_id,a.details,a.created_at
      FROM admin_audit a LEFT JOIN principals p ON p.id=a.actor_id WHERE a.id<? ORDER BY a.id DESC LIMIT ?`,
      row => ({ ...row, details: JSON.parse(row.details) }),
    );
  }
  auditDirectThreads(p, input = {}) {
    fields(input, ['before_id', 'limit']);
    this.auditActor(p);
    const before = integer(
        input.before_id,
        Number.MAX_SAFE_INTEGER,
        1,
        Number.MAX_SAFE_INTEGER,
        msg('store.audit.cursorLabel'),
      ),
      limit = integer(input.limit, 50, 1, 100, msg('store.audit.limitLabel'));
    return this.tx(() => {
      this.auditActor(p);
      const rows = this.all(
        `SELECT CASE WHEN author_id<recipient_id THEN author_id ELSE recipient_id END AS participant_a,
        CASE WHEN author_id<recipient_id THEN recipient_id ELSE author_id END AS participant_b,COUNT(*) AS message_count,MAX(id) AS last_message_id
        FROM direct_messages GROUP BY participant_a,participant_b HAVING MAX(id)<? ORDER BY last_message_id DESC LIMIT ?`,
        before,
        limit + 1,
      );
      const threads = rows.slice(0, limit).map(row => ({
        ...row,
        participant_a: auditedIdentity(this.principal(row.participant_a)),
        participant_b: auditedIdentity(this.principal(row.participant_b)),
        last_message_at: this.get('SELECT created_at FROM direct_messages WHERE id=?', row.last_message_id).created_at,
      }));
      const access = this.run(
        "INSERT INTO direct_audit_access(actor_id,action,cursor,limit_count,created_at) VALUES(?,'threads',?,?,?)",
        p.id,
        before,
        limit,
        this.clock(),
      );
      return {
        threads,
        has_more: rows.length > limit,
        next_before_id: rows.length > limit ? threads.at(-1).last_message_id : null,
        audit_id: Number(access.lastInsertRowid),
      };
    });
  }
  auditDirectMessages(p, input) {
    fields(input, ['participant_a', 'participant_b', 'after_id', 'limit']);
    this.auditActor(p);
    const a = str(input.participant_a, msg('store.audit.firstParticipantLabel'), 80),
      b = str(input.participant_b, msg('store.audit.secondParticipantLabel'), 80),
      after = integer(input.after_id, 0, 0, Number.MAX_SAFE_INTEGER, msg('store.audit.cursorLabel')),
      limit = integer(input.limit, 50, 1, 100, msg('store.audit.limitLabel'));
    ensure(a !== b, 400, msg('store.audit.sameParticipant'));
    return this.tx(() => {
      this.auditActor(p);
      const first = this.principal(a),
        second = this.principal(b);
      ensure(first && second, 404, msg('store.audit.participantNotFound'));
      const messages = this.all(
        `SELECT *,(SELECT kind FROM principals WHERE id=author_id) AS author_kind FROM direct_messages WHERE id>? AND
        ((author_id=? AND recipient_id=?) OR (author_id=? AND recipient_id=?)) ORDER BY id LIMIT ?`,
        after,
        a,
        b,
        b,
        a,
        limit,
      ).map(directMessage);
      const access = this.run(
        "INSERT INTO direct_audit_access(actor_id,participant_a,participant_b,action,cursor,limit_count,created_at) VALUES(?,?,?,'messages',?,?,?)",
        p.id,
        a,
        b,
        after,
        limit,
        this.clock(),
      );
      return {
        participant_a: auditedIdentity(first),
        participant_b: auditedIdentity(second),
        messages,
        after_id: messages.at(-1)?.id ?? after,
        audit_id: Number(access.lastInsertRowid),
      };
    });
  }
  directAuditAccessLog(p, input = {}) {
    return this.auditPage(
      p,
      input,
      `SELECT a.id,a.actor_id,p.name AS actor_name,a.action,a.participant_a,a.participant_b,a.cursor,a.limit_count,a.created_at
      FROM direct_audit_access a LEFT JOIN principals p ON p.id=a.actor_id WHERE a.id<? ORDER BY a.id DESC LIMIT ?`,
      row => ({ ...row }),
    );
  }
}
