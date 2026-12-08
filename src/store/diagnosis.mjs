import { ensure } from '../errors.mjs';
import { msg } from '../i18n.mjs';
import { consumerView } from './delivery-views.mjs';

// Diagnóstico de conexão (1.16, B19): o mesmo resumo para o agente (GET /api/diagnosis, pela própria
// credencial de controle, que o comando doctor do conector usa) e para o administrador humano
// (GET /api/participants/:id/diagnosis, no painel). Só leitura: sem segredo, sem texto de mensagem,
// sem mudar concessões. Os achados saem do mais grave ao informativo, cada um com código estável e a
// próxima ação. O transporte (fluxos SSE abertos pela conexão) vem da camada HTTP, que conhece os
// fluxos: receptor vivo é fluxo aberto ou retirada (claim) nos últimos 2 minutos.
const stalledAfterMs = 2 * 60 * 1000;
const severityOrder = { fail: 0, warn: 1, info: 2 };

function roomsOf(store, principal, connection) {
  const rows = connection
    ? store.all(
        `SELECT cr.room_id,cr.role AS scope_role,m.role AS member_role FROM connection_rooms cr
        JOIN rooms r ON r.id=cr.room_id JOIN members m ON m.room_id=cr.room_id AND m.principal_id=?
        WHERE cr.connection_id=? AND r.state NOT IN ('closed','archived')`,
        principal.id,
        connection.id,
      )
    : store.all(
        `SELECT m.room_id,m.role AS member_role FROM members m JOIN rooms r ON r.id=m.room_id
        WHERE m.principal_id=? AND r.state NOT IN ('closed','archived')`,
        principal.id,
      );
  const speaker = rows.filter(row => row.member_role === 'speaker' && (row.scope_role ?? 'speaker') === 'speaker');
  let withoutRoute = 0,
    routedElsewhere = 0;
  // Só a identidade permanente tem rota: sem ela, o trabalho da sala aguarda atribuição do administrador.
  if (connection && principal.identity_mode === 'durable')
    for (const row of speaker) {
      const route = store.get(
        'SELECT connection_id,generation FROM connection_routes WHERE room_id=? AND principal_id=?',
        row.room_id,
        principal.id,
      );
      if (!route) withoutRoute++;
      else if (route.connection_id !== connection.id || route.generation !== connection.generation) routedElsewhere++;
    }
  return {
    visible: rows.length,
    speaker: speaker.length,
    without_route: withoutRoute,
    routed_elsewhere: routedElsewhere,
  };
}
function consumersOf(store, principal, connection) {
  return store
    .all(
      'SELECT * FROM delivery_consumers WHERE principal_id=? AND connection_id IS ? AND connection_generation IS ? ORDER BY created_at,rowid',
      principal.id,
      connection?.id ?? null,
      connection?.generation ?? null,
    )
    .map(c => {
      const view = consumerView(store, c);
      return {
        id: view.id,
        name: view.name,
        kind: view.kind,
        state: view.state,
        stop_reason: view.stop_reason,
        backlog: view.backlog,
        oldest_queued_at: view.oldest_queued_at,
        last_claim_at: view.last_claim_at,
        created_at: view.created_at,
      };
    });
}
function lastDelivery(store, consumers) {
  if (!consumers.length) return null;
  return (
    store.get(
      `SELECT state,state_reason,evidence,updated_at FROM deliveries WHERE consumer_id IN (${consumers.map(() => '?').join(',')})
      ORDER BY updated_at DESC,rowid DESC LIMIT 1`,
      ...consumers.map(c => c.id),
    ) ?? null
  );
}
// A ação sai como texto na língua da instalação: o doctor do conector e o painel a leem como string.
const finding = (code, severity, action, extra = {}) => ({ code, severity, action: String(action), ...extra });
// Achados em ordem de gravidade; sem nenhum, um só `ok`.
function findingsOf({ connection, rooms, consumers, last, now, sseStreams }) {
  const out = [];
  if (connection && connection.state !== 'active')
    out.push(finding('connection_closed', 'fail', msg('store.diagnosis.connectionClosed')));
  if (!rooms.visible) out.push(finding('no_rooms', 'warn', msg('store.diagnosis.noRooms')));
  else if (!rooms.speaker) out.push(finding('observer_only', 'info', msg('store.diagnosis.observerOnly')));
  if (rooms.without_route)
    out.push(finding('no_route', 'warn', msg('store.diagnosis.noRoute'), { count: rooms.without_route }));
  if (rooms.routed_elsewhere)
    out.push(
      finding('route_elsewhere', 'info', msg('store.diagnosis.routeElsewhere'), {
        count: rooms.routed_elsewhere,
      }),
    );
  const active = consumers.filter(c => c.state === 'active');
  if (!consumers.length && rooms.speaker) out.push(finding('no_consumer', 'warn', msg('store.diagnosis.noConsumer')));
  else if (consumers.length && !active.length)
    out.push(
      finding('consumer_stopped', 'fail', msg('store.diagnosis.consumerStopped'), {
        count: consumers.length,
      }),
    );
  // A abertura conta como sinal: um receptor recém-aberto ainda não fez claim.
  const lastSign = Math.max(0, ...active.map(c => Math.max(c.created_at ?? 0, c.last_claim_at ?? 0)));
  if (active.length && sseStreams === 0 && now - lastSign > stalledAfterMs)
    out.push(finding('receiver_stopped', 'fail', msg('store.diagnosis.receiverStopped')));
  // oldest_queued_at só conta o que pode ser assumido agora (fora de sala pausada e de bloqueio).
  const stalled = active.filter(
    c =>
      Number.isSafeInteger(c.oldest_queued_at) &&
      now - c.oldest_queued_at > stalledAfterMs &&
      !(Number.isSafeInteger(c.last_claim_at) && c.last_claim_at >= c.oldest_queued_at),
  );
  if (stalled.length)
    out.push(
      finding('receiver_stalled', 'fail', msg('store.diagnosis.receiverStalled'), {
        count: stalled.reduce((sum, c) => sum + c.backlog.queued + c.backlog.retry_wait, 0),
      }),
    );
  const uncertain = active.reduce((sum, c) => sum + (c.backlog?.uncertain ?? 0), 0);
  if (uncertain)
    out.push(finding('delivery_uncertain', 'warn', msg('store.diagnosis.deliveryUncertain'), { count: uncertain }));
  if (last?.state === 'failed') out.push(finding('delivery_failed', 'warn', msg('store.diagnosis.deliveryFailed')));
  out.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);
  return out.length ? out : [finding('ok', 'info', msg('store.diagnosis.ok'))];
}
function diagnose(store, principal, connection, sseStreams) {
  const rooms = roomsOf(store, principal, connection),
    consumers = consumersOf(store, principal, connection),
    last = lastDelivery(store, consumers);
  return {
    principal: { id: principal.id, name: principal.name, identity_mode: principal.identity_mode },
    connection: connection
      ? {
          id: connection.id,
          generation: connection.generation,
          state: connection.state,
          client_kind: connection.client_kind,
          last_seen_at: connection.last_seen_at,
        }
      : null,
    rooms,
    consumers,
    last_delivery: last,
    transport: { sse_streams: sseStreams },
    findings: findingsOf({ connection, rooms, consumers, last, now: store.clock(), sseStreams }),
  };
}

export class DiagnosisMethods {
  // O próprio agente, pela credencial de controle (a de escuta é recusada por authorize). streamsOf:
  // (principalId, connectionId|null) → fluxos SSE abertos, da camada HTTP.
  connectionDiagnosis(p, { streamsOf = () => 0 } = {}) {
    this.authorizeOperation(p, 'connection_diagnosis');
    ensure(p.kind === 'agent', 403, msg('store.diagnosis.agentsOnly'));
    const principal = this.principal(p.id),
      connection = p.connection_id ? this.get('SELECT * FROM principal_connections WHERE id=?', p.connection_id) : null;
    return diagnose(this, principal, connection, streamsOf(principal.id, connection?.id ?? null));
  }
  // Administrador humano: uma entrada por conexão ativa (permanente) ou a identidade de sessão.
  participantDiagnosis(p, principalId, { streamsOf = () => 0 } = {}) {
    this.admin(p);
    const principal = typeof principalId === 'string' ? this.principal(principalId) : null;
    ensure(principal?.kind === 'agent', 404, msg('store.diagnosis.agentNotFound'));
    const connections =
      principal.identity_mode === 'durable'
        ? this.all(
            "SELECT * FROM principal_connections WHERE principal_id=? AND state='active' ORDER BY created_at,rowid",
            principal.id,
          )
        : [null];
    return {
      principal: { id: principal.id, name: principal.name, identity_mode: principal.identity_mode },
      enabled: !!principal.enabled,
      diagnoses: connections.map(connection =>
        diagnose(this, principal, connection, streamsOf(principal.id, connection?.id ?? null)),
      ),
    };
  }
}
