import { randomUUID } from 'node:crypto';
import { readInput, allowedKeys, inputs } from '../contracts.mjs';
import { msg } from '../i18n.mjs';

const decideShape = inputs.decideConnectionRequest.fields,
  scopeKeys = allowedKeys(decideShape.rooms.item),
  scopeRoles = decideShape.rooms.item.fields.role.values;

// Decisão do administrador sobre um pedido: aprova com escopo de salas ou recusa.
export function createConnectionDecision({ store, ensure, str, plain, connection, audit, expireRequests }, { view }) {
  function decide(actor, id, input) {
    store.admin(actor);
    plain(input, allowedKeys(inputs.decideConnectionRequest));
    expireRequests();
    readInput(decideShape.action, input.action);
    return store.tx(() => {
      const r = store.get('SELECT * FROM connection_requests WHERE id=?', str(id, msg('services.labels.request'), 80));
      ensure(r, 404, msg('services.connections.requestNotFound'));
      const wanted = input.action === 'approve' ? 'approved' : 'rejected';
      const rooms = input.rooms ?? [];
      ensure(
        Array.isArray(rooms) && rooms.length <= decideShape.rooms.maxItems,
        400,
        msg('services.connections.invalidRoomsScope'),
      );
      if (r.state === wanted) {
        const existing = r.connection_id ? connection(r.connection_id) : null;
        if (existing) {
          const proposed = rooms
            .map(item => {
              plain(item, scopeKeys);
              ensure(
                typeof item.room_id === 'string' && scopeRoles.includes(item.role),
                400,
                msg('services.connections.invalidScope'),
              );
              return [item.room_id, item.role];
            })
            .sort((a, b) => a[0].localeCompare(b[0]));
          const approved = store
            .all('SELECT room_id,role FROM connection_rooms WHERE connection_id=?', existing.id)
            .map(item => [item.room_id, item.role])
            .sort((a, b) => a[0].localeCompare(b[0]));
          ensure(
            JSON.stringify(proposed) === JSON.stringify(approved),
            409,
            msg('services.connections.approvedOtherScope'),
          );
        }
        return {
          status:
            existing && (existing.state !== 'active' || !store.principal(r.principal_id)?.enabled)
              ? 'revoked'
              : r.state,
          connection: existing ? view(existing) : null,
          duplicate: true,
        };
      }
      ensure(r.state === 'pending', 409, msg('services.connections.alreadyDecided'));
      if (wanted === 'rejected') {
        ensure(rooms.length === 0, 400, msg('services.connections.rejectNoScope'));
        store.run(
          "UPDATE connection_requests SET state='rejected',decided_at=?,decided_by=? WHERE id=?",
          store.clock(),
          actor.id,
          r.id,
        );
        store.event(null, 'connection_requests');
        return { status: 'rejected', connection: null };
      }
      const p = store.principal(r.principal_id);
      ensure(
        p?.enabled && p.identity_mode === 'durable' && p.kind === 'agent',
        409,
        msg('services.connections.participantUnavailable'),
      );
      const seen = new Set();
      for (const item of rooms) {
        plain(item, scopeKeys);
        ensure(
          typeof item.room_id === 'string' && scopeRoles.includes(item.role) && !seen.has(item.room_id),
          400,
          msg('services.connections.roomScopeRepeated'),
        );
        seen.add(item.room_id);
        const room = store.member(actor, item.room_id),
          member = store.get('SELECT role FROM members WHERE room_id=? AND principal_id=?', item.room_id, p.id);
        ensure(
          member && !['closed', 'archived'].includes(room.state),
          409,
          msg('services.connections.needsRoomAccess'),
        );
        ensure(item.role !== 'speaker' || member.role === 'speaker', 403, msg('services.connections.scopeWidensRole'));
      }
      const now = store.clock(),
        connectionId = wanted === 'approved' ? randomUUID() : null;
      if (connectionId) {
        store.run(
          `INSERT INTO principal_connections(id,principal_id,state,control_hash,session_id,client_kind,server_name,server_ip,connected_ip,project_path,profile_label,created_at)
          VALUES(?,?,'active',?,?,?,?,?,?,?,?,?)`,
          connectionId,
          p.id,
          r.token_hash,
          r.session_id,
          r.client_kind,
          r.server_name,
          r.server_ip,
          r.connected_ip,
          r.project_path,
          r.profile_label,
          now,
        );
        for (const item of rooms)
          store.run(
            'INSERT INTO connection_rooms(connection_id,room_id,role) VALUES(?,?,?)',
            connectionId,
            item.room_id,
            item.role,
          );
        audit(actor.id, connectionId, 'approve');
      }
      store.run(
        'UPDATE connection_requests SET state=?,connection_id=?,decided_at=?,decided_by=? WHERE id=?',
        wanted,
        connectionId,
        now,
        actor.id,
        r.id,
      );
      store.event(null, 'connection_requests');
      store.event(null, 'participants');
      for (const item of rooms) store.event(item.room_id, 'presence');
      return { status: wanted, connection: connectionId ? view(connection(connectionId)) : null };
    });
  }
  return { decide };
}
