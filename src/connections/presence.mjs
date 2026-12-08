import { readInput, allowedKeys, inputs, presenceContract } from '../contracts.mjs';
import { msg } from '../i18n.mjs';

// Estado de execução declarado pelo cliente (conexão permanente ou identidade de sessão), com o
// motivo opcional de set_presence. Vale por presenceContract.ttlMs depois da declaração; vencido ou
// com a identidade inativa, volta a unknown (sem motivo). `row` traz runtime_state,
// runtime_reported_at e runtime_reason.
export function runtimePresence(row, now, active = true) {
  const fresh = active && row.runtime_reported_at !== null && now - row.runtime_reported_at < presenceContract.ttlMs;
  return {
    state: fresh ? row.runtime_state : 'unknown',
    reason: fresh ? (row.runtime_reason ?? null) : null,
    reported_at: row.runtime_reported_at,
    fresh,
    source: 'client_reported',
    ttl_ms: presenceContract.ttlMs,
  };
}

// Presença: transporte observado neste processo e estado de execução informado pelo cliente.
export function createConnectionPresence(
  { store, ensure, plain, connection, streams, streamKey },
  { assertActive, authorize, target },
) {
  function presence(c) {
    const current = streams.get(streamKey(c.id, c.generation));
    return {
      transport: {
        connected: c.state === 'active' && !!current?.count,
        connections: c.state === 'active' ? (current?.count ?? 0) : 0,
        last_signal_at: current?.last_signal_at ?? null,
      },
      runtime: runtimePresence(c, store.clock(), c.state === 'active'),
      last_seen_at: c.last_seen_at,
    };
  }
  function view(c, { metadata = true } = {}) {
    const result = {
      id: c.id,
      principal_id: c.principal_id,
      generation: c.generation,
      state: c.state,
      client_kind: c.client_kind,
      created_at: c.created_at,
      closed_at: c.closed_at,
      rooms: store.all('SELECT room_id,role FROM connection_rooms WHERE connection_id=? ORDER BY room_id', c.id),
      presence: presence(c),
    };
    return metadata
      ? {
          ...result,
          session_id: c.session_id,
          server_name: c.server_name,
          server_ip: c.server_ip,
          project_path: c.project_path,
          profile_label: c.profile_label,
        }
      : result;
  }
  // Heartbeat da conexão de controle: grava o estado sem motivo (set_presence grava o motivo depois).
  function heartbeat(p, input) {
    authorize(p, 'connection_heartbeat');
    ensure(p.connection_id && p.credential_kind === 'control', 403, msg('services.connections.controlRequired'));
    plain(input, allowedKeys(inputs.connectionHeartbeat));
    readInput(inputs.connectionHeartbeat.fields.runtime, input.runtime);
    store.run(
      'UPDATE principal_connections SET runtime_state=?,runtime_reported_at=?,runtime_reason=NULL,last_seen_at=? WHERE id=?',
      input.runtime,
      store.clock(),
      store.clock(),
      p.connection_id,
    );
    return { connection_id: p.connection_id, presence: presence(connection(p.connection_id)) };
  }
  function observe(p, action) {
    if (!p?.connection_id) return;
    ensure(['open', 'signal', 'close'].includes(action), 400, msg('services.connections.invalidObservation'));
    const key = streamKey(p.connection_id, p.connection_generation),
      old = streams.get(key) ?? { count: 0, last_signal_at: null };
    if (action === 'close') {
      if (old.count > 0) old.count--;
      streams.set(key, old);
      return;
    }
    assertActive(p);
    const now = store.clock();
    if (action === 'open') old.count++;
    old.last_signal_at = now;
    streams.set(key, old);
    // 1.28 (B30): no máximo uma gravação por minuto (Store.stampConnectionSeenInternal), não uma por sinal.
    store.stampConnectionSeenInternal(p.connection_id, now);
  }
  function ownView(p) {
    const c = assertActive(p);
    if (!c) return null;
    const out = view(c);
    const routing = out.rooms.map(r => {
      const selected = target(r.room_id, p.id);
      return {
        room_id: r.room_id,
        target_connection_id: selected?.connection_id ?? null,
        target_generation: selected?.generation ?? null,
        is_selected: selected?.connection_id === c.id && selected.generation === c.generation,
      };
    });
    return { ...out, credential_kind: p.credential_kind, routing };
  }
  return {
    view,
    heartbeat,
    observe,
    ownView,
    publicPresence(principalId, roomId = null) {
      return store
        .all(
          `SELECT c.* FROM principal_connections c WHERE c.principal_id=? AND (? IS NULL OR EXISTS(SELECT 1 FROM connection_rooms s WHERE s.connection_id=c.id AND s.room_id=?)) ORDER BY c.created_at,c.id`,
          principalId,
          roomId,
          roomId,
        )
        .map(c => {
          const v = view(c, { metadata: false });
          return { ...v, rooms: roomId === null ? v.rooms : v.rooms.filter(r => r.room_id === roomId) };
        });
    },
  };
}
