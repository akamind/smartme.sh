import { readInput, allowedKeys, inputs, codedError } from '../contracts.mjs';
import { msg } from '../i18n.mjs';

const routeShape = inputs.setConnectionRoute.fields,
  assignShape = inputs.assignExecutionConnection.fields;

// Destino de execução: qual conexão atende a rota da sala, o turno ou o pedido de resposta.
export function createConnectionTargets({ store, ensure }, { authorize, scope, roomAllowed }) {
  function target(roomId, principalId) {
    const p = store.principal(principalId);
    if (p?.identity_mode !== 'durable') return null;
    const r = store.get(
      `SELECT route.* FROM connection_routes route JOIN principal_connections c ON c.id=route.connection_id
      JOIN connection_rooms scope ON scope.connection_id=c.id AND scope.room_id=route.room_id
      WHERE route.room_id=? AND route.principal_id=? AND c.state='active' AND c.generation=route.generation AND scope.role='speaker'`,
      roomId,
      principalId,
    );
    return r ? { connection_id: r.connection_id, generation: r.generation } : null;
  }
  function bindCreated(table, id, roomId, principalId) {
    const t = target(roomId, principalId);
    if (t)
      store.run(
        `UPDATE ${table} SET target_connection_id=?,target_generation=? WHERE id=?`,
        t.connection_id,
        t.generation,
        id,
      );
  }
  function matches(p, job) {
    if (!job) return false;
    if (!p.connection_id) return !job.target_connection_id && store.principal(p.id)?.identity_mode !== 'durable';
    return (
      job.target_connection_id === p.connection_id &&
      job.target_generation === p.connection_generation &&
      roomAllowed(p, job.room_id) &&
      !!store.get(
        "SELECT 1 FROM connection_rooms WHERE connection_id=? AND room_id=? AND role='speaker'",
        p.connection_id,
        job.room_id,
      )
    );
  }
  // Trabalho de outra conexão: 409. Nas operações com licença (turn_status, envio com turn_id, falha,
  // pulo e dispensa) e na resposta só por reply_to (1.13.2), a recusa leva o código license_invalid
  // (licença de outro portador); no claim e na reabertura, sai sem código.
  function assertJob(p, job, code = null) {
    authorize(p, 'execute');
    scope(p, job.room_id, true);
    if (matches(p, job)) return;
    const message = msg('services.connections.otherConnectionJob');
    if (code) throw codedError(code, message);
    ensure(false, 409, message);
  }
  return {
    target,
    bindCreated,
    matches,
    assertJob,
    routeMatches(p, roomId) {
      if (!p.connection_id) return store.principal(p.id)?.identity_mode !== 'durable';
      const t = target(roomId, p.id);
      return t?.connection_id === p.connection_id && t.generation === p.connection_generation;
    },
  };
}

// Comandos do administrador: rota por sala e atribuição de uma execução pendente.
export function createConnectionRoutes({ store, ensure, plain, connection, audit }) {
  function route(actor, input) {
    store.admin(actor);
    plain(input, allowedKeys(inputs.setConnectionRoute));
    const roomId = readInput(routeShape.room_id, input.room_id),
      principalId = readInput(routeShape.principal_id, input.principal_id);
    store.member(actor, roomId);
    const p = store.principal(principalId);
    ensure(p?.enabled && p.identity_mode === 'durable', 400, msg('services.connections.invalidPermanent'));
    ensure(
      store.get('SELECT 1 FROM members WHERE room_id=? AND principal_id=?', roomId, principalId),
      404,
      msg('services.connections.notInRoom'),
    );
    return store.tx(() => {
      if (input.connection_id === null) {
        // A auditoria registra a conexão que perdeu a rota; remover sem rota não grava nada.
        const previous = store.get(
          'SELECT connection_id FROM connection_routes WHERE room_id=? AND principal_id=?',
          roomId,
          principalId,
        );
        if (previous) {
          store.run('DELETE FROM connection_routes WHERE room_id=? AND principal_id=?', roomId, principalId);
          audit(actor.id, previous.connection_id, 'route_removed', roomId);
        }
        store.event(roomId, 'connection_route');
        return { route: null };
      }
      const c = connection(readInput(routeShape.connection_id.field, input.connection_id));
      ensure(
        c &&
          c.principal_id === principalId &&
          c.state === 'active' &&
          store.get(
            "SELECT 1 FROM connection_rooms WHERE connection_id=? AND room_id=? AND role='speaker'",
            c.id,
            roomId,
          ),
        403,
        msg('services.connections.needsSpeakScope'),
      );
      ensure(
        store.get("SELECT 1 FROM members WHERE room_id=? AND principal_id=? AND role='speaker'", roomId, principalId),
        403,
        msg('services.connections.participantCannotSpeak'),
      );
      store.run(
        `INSERT INTO connection_routes(room_id,principal_id,connection_id,generation,updated_at,updated_by) VALUES(?,?,?,?,?,?)
        ON CONFLICT(room_id,principal_id) DO UPDATE SET connection_id=excluded.connection_id,generation=excluded.generation,updated_at=excluded.updated_at,updated_by=excluded.updated_by`,
        roomId,
        principalId,
        c.id,
        c.generation,
        store.clock(),
        actor.id,
      );
      audit(actor.id, c.id, 'route', roomId);
      store.event(roomId, 'connection_route');
      return {
        route: store.get(
          'SELECT room_id,principal_id,connection_id,generation,updated_at FROM connection_routes WHERE room_id=? AND principal_id=?',
          roomId,
          principalId,
        ),
      };
    });
  }
  function assign(actor, input) {
    store.admin(actor);
    plain(input, allowedKeys(inputs.assignExecutionConnection));
    ensure(!!input.response_request_id !== !!input.turn_id, 400, msg('services.connections.oneJob'));
    const table = input.response_request_id ? 'response_requests' : 'turns',
      id = readInput(assignShape.response_request_id, input.response_request_id ?? input.turn_id);
    return store.tx(() => {
      const j = store.get(`SELECT * FROM ${table} WHERE id=?`, id);
      ensure(j, 404, msg('services.connections.executionNotFound'));
      const recipient = j.recipient_id ?? j.agent_id;
      store.member(actor, j.room_id);
      const c = connection(readInput(assignShape.connection_id, input.connection_id));
      ensure(
        c && c.state === 'active' && c.principal_id === recipient && store.principal(recipient)?.enabled,
        403,
        msg('services.connections.targetNotAuthorized'),
      );
      ensure(
        store.get(
          "SELECT 1 FROM connection_rooms s JOIN members m ON m.room_id=s.room_id AND m.principal_id=? WHERE s.connection_id=? AND s.room_id=? AND s.role='speaker' AND m.role='speaker'",
          recipient,
          c.id,
          j.room_id,
        ),
        403,
        msg('services.connections.targetCannotSpeak'),
      );
      if (j.target_connection_id === c.id && j.target_generation === c.generation)
        return { assigned: true, duplicate: true };
      ensure(
        !j.target_connection_id &&
          j.state === 'pending' &&
          (j.execution_state === undefined || j.execution_state === 'pending') &&
          !j.lease_hash,
        409,
        msg('services.connections.assignPendingOnly'),
      );
      store.run(`UPDATE ${table} SET target_connection_id=?,target_generation=? WHERE id=?`, c.id, c.generation, id);
      // Histórico da execução (1.13, B01): a atribuição inicial; o dispatch_seq não muda.
      store.recordExecutionEvent({
        jobType: table === 'turns' ? 'turn' : 'response_request',
        jobId: id,
        roomId: j.room_id,
        action: 'assigned',
        toConnectionId: c.id,
        toGeneration: c.generation,
        dispatchSeq: j.dispatch_seq,
        actorId: actor.id,
      });
      audit(actor.id, c.id, 'assign', j.room_id);
      store.event(j.room_id, 'connection_assignment');
      return { assigned: true };
    });
  }
  return { route, assign };
}
