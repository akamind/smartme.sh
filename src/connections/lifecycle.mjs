import { msg } from '../i18n.mjs';

const LISTEN_TTL = 300000;

// Credencial de escuta, encerramento e revogação.
export function createConnectionLifecycle(
  { store, ensure, str, digest, secret, connection, audit },
  { authorize, view, releaseReplies },
) {
  function end(actor, id, state) {
    const c = connection(id);
    ensure(c, 404, msg('services.connections.notFound'));
    const write = () => {
      const current = connection(id);
      if (current.state !== 'active') return { closed: true, duplicate: true, connection: view(current) };
      const now = store.clock(),
        // Motivo gravado na base (turns.error, response_requests.error, request_outcomes.reason): na
        // língua da instalação.
        reason = String(msg('services.connections.closedReason'));
      store.run(
        "UPDATE principal_connections SET state=?,listen_hash=NULL,listen_expires_at=NULL,closed_at=?,runtime_state='unknown' WHERE id=?",
        state,
        now,
        id,
      );
      // Keep bindings for diagnosis. Never route old work to a sibling automatically.
      store.run(
        "UPDATE turns SET state='interrupted',lease_hash=NULL,error=?,error_code='connection_closed' WHERE target_connection_id=? AND state IN ('pending','running')",
        reason,
        id,
      );
      // Desfecho ao autor (1.13, §3.6): o pedido continua pending e a execução fica interrompida.
      const interrupted = store.all(
        "SELECT id FROM response_requests WHERE target_connection_id=? AND state='pending' AND execution_state IN ('pending','running') ORDER BY created_at,id",
        id,
      );
      store.run(
        "UPDATE response_requests SET execution_state='interrupted',lease_hash=NULL,error=?,error_code='connection_closed' WHERE target_connection_id=? AND state='pending' AND execution_state IN ('pending','running')",
        reason,
        id,
      );
      for (const request of interrupted)
        store.recordRequestOutcome(request.id, 'execution_interrupted', {
          reason,
          actorId: actor.id,
        });
      // Diário de entregas da conexão (1.13): fila cancelada, consumidores parados. Só a F0 mexe aqui.
      store.onConnectionEnded(id, state);
      releaseReplies(id, current.principal_id);
      audit(actor.id, id, state);
      store.event(null, 'participants');
      for (const r of store.all('SELECT room_id FROM connection_rooms WHERE connection_id=?', id))
        store.event(r.room_id, 'presence');
      return { closed: true, connection: view(connection(id)) };
    };
    return store.db.isTransaction ? write() : store.tx(write);
  }
  function listen(p) {
    authorize(p, 'issue_listen_credential');
    ensure(p.connection_id && p.credential_kind === 'control', 403, msg('services.connections.controlRequired'));
    const token = secret(),
      expires = store.clock() + LISTEN_TTL;
    store.run(
      'UPDATE principal_connections SET listen_hash=?,listen_expires_at=? WHERE id=?',
      digest(token),
      expires,
      p.connection_id,
    );
    return { token, expires_at: expires, connection_id: p.connection_id, generation: p.connection_generation };
  }
  return {
    listen,
    revoke(actor, id) {
      store.admin(actor);
      return end(actor, str(id, msg('services.labels.connection'), 80), 'revoked');
    },
    revokeAll(actor, principalId) {
      store.admin(actor);
      for (const c of store.all(
        "SELECT id FROM principal_connections WHERE principal_id=? AND state='active'",
        principalId,
      ))
        end(actor, c.id, 'revoked');
    },
    close(p) {
      authorize(p, 'close_connection');
      ensure(p.connection_id && p.credential_kind === 'control', 403, msg('services.connections.controlRequired'));
      return end(p, p.connection_id, 'closed');
    },
  };
}
