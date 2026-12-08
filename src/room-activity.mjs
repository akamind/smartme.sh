import { randomUUID } from 'node:crypto';
import { msg } from './i18n.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const INPUT_FIELDS = new Set([
  'room_id',
  'generation',
  'activity_id',
  'seq',
  'action',
  'phase',
  'blocked_reason',
  'trigger_message_ids',
  'response_request_ids',
  'outcome',
]);
const CAPABILITY_FIELDS = new Set(['support']);
const SUPPORT = new Set(['none', 'adapter', 'hooks']);
const OUTCOMES = new Set(['published', 'silent', 'failed', 'cancelled']);
// B22 (1.20): motivos da fase blocked (só agentes).
const BLOCKED_REASONS = new Set(['waiting_human', 'waiting_agent', 'waiting_input']);
const HUMAN_TTL = 5000,
  AGENT_TTL = 30000,
  STALE_TTL = 60000,
  TOMBSTONE_TTL = 600000;
const MAX_ACTIVE = 2000,
  MAX_RETAINED = 4000,
  MAX_PER_PARTICIPANT_ROOM = 8;

// Recusas com status e, quando o cliente precisa distinguir o caso, código estável; formato das
// entradas e das listas de referências.
function activityChecks(AppError) {
  const fail = (status, message, code) => {
    const error = new AppError(status, message);
    if (code) error.code = code;
    throw error;
  };
  const check = (value, status, message, code) => {
    if (!value) fail(status, message, code);
  };
  const object = (input, allowed) =>
    check(
      input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).every(key => allowed.has(key)),
      400,
      msg('services.activity.invalidArguments'),
    );
  const ids = (input, fallback, type) => {
    const list = input === undefined ? fallback : input;
    check(
      Array.isArray(list) &&
        list.length <= 20 &&
        list.every(value =>
          type === 'message'
            ? Number.isSafeInteger(value) && value >= 1
            : typeof value === 'string' && UUID.test(value),
        ),
      400,
      msg('services.activity.invalidReferences'),
    );
    return [...new Set(list.map(value => (type === 'message' ? value : value.toLowerCase())))].sort(
      type === 'message' ? (a, b) => a - b : undefined,
    );
  };
  // Argumentos escalares de set_room_activity: geração (formato e a atual), identificador,
  // sequência, ação e resultado.
  const checkUpdateInput = (input, generation) => {
    check(
      typeof input.generation === 'string' && UUID.test(input.generation),
      400,
      msg('services.activity.generationRequired'),
    );
    check(
      input.generation === generation,
      409,
      msg('services.activity.generationOutdated'),
      'activity_generation_outdated',
    );
    check(typeof input.activity_id === 'string' && UUID.test(input.activity_id), 400, msg('services.activity.idUuid'));
    check(Number.isSafeInteger(input.seq) && input.seq >= 1, 400, msg('services.activity.seqPositive'));
    check(['start', 'renew', 'end'].includes(input.action), 400, msg('services.activity.invalidAction'));
    check(
      input.outcome === undefined || (input.action === 'end' && OUTCOMES.has(input.outcome)),
      400,
      msg('services.activity.outcomeOnEnd'),
    );
  };
  return { fail, check, object, ids, checkUpdateInput };
}
// Leituras feitas na hora no Store: identidade e credencial atuais, sala, permissão de sinalizar
// e referências do sinal.
function activityAccess(store, { check }) {
  const roomAvailable = room =>
    room &&
    ['active', 'waiting'].includes(room.state) &&
    (room.room_type === 'fixed' || room.deadline === null || room.deadline > store.clock());
  const identity = p => store.currentPrincipal(p);
  const credential = p => store.connections.credentialKey(p);
  const owner = p => store.connections.signalOwner(p);
  const actor = entry => {
    const fresh = store.principal(entry.participant_id);
    if (!fresh) return null;
    return {
      ...fresh,
      ...(entry.connection_id
        ? {
            connection_id: entry.connection_id,
            connection_generation: entry.connection_generation,
            credential_kind: 'control',
            credential_hash: entry.credential,
          }
        : { token_hash: entry.credential }),
    };
  };
  const isAdmin = p => p.kind === 'human' && p.role === 'admin';
  const reader = (p, roomId) => {
    const fresh = identity(p);
    check(
      typeof roomId === 'string' && roomId.length > 0 && roomId.length <= 80,
      400,
      msg('services.activity.invalidRoomId'),
    );
    return { principal: fresh, room: store.member(fresh, roomId) };
  };
  const maySignal = (principal, room) => {
    if (!principal?.enabled || !roomAvailable(room)) return false;
    if (principal.connection_id && !store.connections.roomAllowed(principal, room.id, true)) return false;
    if (principal.kind === 'agent')
      return !!store.get(
        "SELECT 1 FROM members WHERE room_id=? AND principal_id=? AND role='speaker'",
        room.id,
        principal.id,
      );
    return principal.kind === 'human' && store.roomPermissions(principal, room).can_send_message;
  };
  const referencesValid = entry => {
    for (const id of entry.trigger_message_ids)
      if (!store.get('SELECT 1 FROM messages WHERE id=? AND room_id=?', id, entry.room_id)) return false;
    for (const id of entry.response_request_ids) {
      const request = store.get('SELECT room_id,recipient_id FROM response_requests WHERE id=?', id);
      if (!request || request.room_id !== entry.room_id || request.recipient_id !== entry.participant_id) return false;
      if (entry.connection_id) {
        const bound = store.get('SELECT target_connection_id,target_generation FROM response_requests WHERE id=?', id);
        if (
          bound.target_connection_id !== entry.connection_id ||
          bound.target_generation !== entry.connection_generation
        )
          return false;
      }
    }
    return true;
  };
  return { identity, credential, owner, actor, isAdmin, reader, maySignal, referencesValid };
}
// Varredura: aposenta o sinal cuja identidade, credencial, sala ou referências deixaram de valer,
// ou que venceu; descarta a declaração de suporte cuja identidade ou credencial deixou de valer e a
// sequência de snapshot de sala apagada.
function activitySweep(store, { activities, terminal, capabilities, snapshotSequences }, access) {
  const { actor, credential, maySignal, referencesValid } = access;
  const retire = (entry, now, reason) => {
    activities.delete(entry.activity_id);
    terminal.set(entry.activity_id, { ...entry, terminal_reason: reason, retain_until: now + TOMBSTONE_TTL });
  };
  const sweep = () => {
    const now = store.clock();
    for (const [id, entry] of terminal) if (entry.retain_until <= now) terminal.delete(id);
    const rooms = new Map();
    const room = id => {
      if (!rooms.has(id)) rooms.set(id, store.get('SELECT * FROM rooms WHERE id=?', id));
      return rooms.get(id);
    };
    for (const entry of activities.values()) {
      const current = actor(entry),
        currentRoom = room(entry.room_id);
      let valid = true;
      try {
        store.active(current);
      } catch {
        valid = false;
      }
      if (
        !valid ||
        !current?.enabled ||
        current.kind !== entry.kind ||
        credential(current) !== entry.credential ||
        !maySignal(current, currentRoom) ||
        !referencesValid(entry)
      )
        retire(entry, now, 'invalidated');
      else if (entry.expires_at + (entry.kind === 'agent' ? STALE_TTL : 0) <= now) retire(entry, now, 'expired');
    }
    for (const [id, reported] of capabilities) {
      const current = actor(reported);
      let valid = true;
      try {
        store.active(current);
      } catch {
        valid = false;
      }
      if (!valid || !current?.enabled || current.kind !== 'agent' || credential(current) !== reported.credential)
        capabilities.delete(id);
    }
    // Uma consulta por varredura (não uma por sala já vista).
    if (snapshotSequences.size)
      for (const { value } of store.all(
        'SELECT value FROM json_each(?) WHERE value NOT IN (SELECT id FROM rooms)',
        JSON.stringify([...snapshotSequences.keys()]),
      ))
        snapshotSequences.delete(value);
  };
  return { retire, sweep };
}
// Snapshot da sala: sinais ativos ou vencidos (stale), suporte declarado pelos agentes e uma
// sequência por sala.
function activitySnapshots(store, { generation, activities, capabilities, snapshotSequences }, access, sweep) {
  const { owner, reader } = access;
  const capabilityValue = p => {
    const reported = capabilities.get(owner(p));
    return {
      participant_id: p.id,
      ...(p.connection_id ? { connection_id: p.connection_id, connection_generation: p.connection_generation } : {}),
      support: reported?.support ?? 'unknown',
      reported_at: reported?.reported_at ?? null,
    };
  };
  const roomCapabilities = roomId =>
    store
      .all(
        "SELECT p.* FROM members m JOIN principals p ON p.id=m.principal_id WHERE m.room_id=? AND p.enabled=1 AND p.kind='agent' ORDER BY p.id",
        roomId,
      )
      .flatMap(p => {
        if (p.identity_mode !== 'durable') return [capabilityValue(p)];
        const connections = store.all(
          "SELECT c.* FROM principal_connections c JOIN connection_rooms s ON s.connection_id=c.id WHERE c.principal_id=? AND c.state='active' AND s.room_id=? ORDER BY c.id",
          p.id,
          roomId,
        );
        return connections.length
          ? connections.map(c => capabilityValue({ ...p, connection_id: c.id, connection_generation: c.generation }))
          : [{ participant_id: p.id, support: 'unknown', reported_at: null }];
      });
  const nextSnapshotSeq = roomId => {
    const seq = (snapshotSequences.get(roomId) ?? 0) + 1;
    snapshotSequences.set(roomId, seq);
    return seq;
  };
  const snapshot = (p, roomId) => {
    sweep();
    reader(p, roomId);
    const now = store.clock();
    return {
      room_id: roomId,
      generation,
      server_now: now,
      snapshot_seq: nextSnapshotSeq(roomId),
      activities: [...activities.values()]
        .filter(entry => entry.room_id === roomId)
        .map(entry => ({
          activity_id: entry.activity_id,
          participant_id: entry.participant_id,
          name: store.principal(entry.participant_id).name,
          ...(entry.connection_id
            ? { connection_id: entry.connection_id, connection_generation: entry.connection_generation }
            : {}),
          kind: entry.kind,
          phase: entry.phase,
          ...(entry.blocked_reason ? { blocked_reason: entry.blocked_reason } : {}),
          seq: entry.seq,
          started_at: entry.started_at,
          updated_at: entry.updated_at,
          expires_at: entry.expires_at,
          state: entry.expires_at > now ? 'active' : 'stale',
          trigger_message_ids: [...entry.trigger_message_ids],
          response_request_ids: [...entry.response_request_ids],
        }))
        .sort(
          (a, b) =>
            a.started_at - b.started_at ||
            a.participant_id.localeCompare(b.participant_id) ||
            a.activity_id.localeCompare(b.activity_id),
        ),
      capabilities: roomCapabilities(roomId),
    };
  };
  return { capabilityValue, nextSnapshotSeq, snapshot };
}
// set_room_activity: start, renew e end com sequência crescente por atividade.
function activityUpdate(store, { generation, activities, terminal }, checks, access, { retire, sweep, snapshot }) {
  const { fail, check, object, ids, checkUpdateInput } = checks,
    { credential, reader, maySignal, referencesValid } = access;
  // Reenvio do último passo aceito (mesma sequência e conteúdo): true, e quem chama devolve o
  // snapshot atual. Atividade vencida, passo novo em atividade encerrada ou fora de ordem: recusa.
  const replayed = (input, existing, ended, fingerprint) => {
    if (ended) {
      if (ended.terminal_reason === 'expired') fail(404, msg('services.activity.expired'), 'activity_not_found');
      if (input.seq === ended.seq && fingerprint === ended.fingerprint) return true;
      fail(409, msg('services.activity.ended'), 'activity_ended');
    }
    if (existing && input.seq === existing.seq) {
      check(
        fingerprint === existing.fingerprint,
        409,
        msg('services.activity.sequenceConflict'),
        'activity_sequence_conflict',
      );
      return true;
    }
    check(
      !existing || input.seq > existing.seq,
      409,
      msg('services.activity.sequenceOutdated'),
      'activity_sequence_conflict',
    );
    check(
      input.action !== 'start' || (!existing && input.seq === 1),
      409,
      msg('services.activity.startSequence'),
      'activity_sequence_conflict',
    );
    check(input.action === 'start' || existing, 404, msg('services.activity.unknown'), 'activity_not_found');
    return false;
  };
  const update = (p, input) => {
    store.authorizeOperation(p, 'set_room_activity');
    sweep();
    object(input, INPUT_FIELDS);
    const { principal, room } = reader(p, input.room_id);
    check(maySignal(principal, room), 403, msg('services.activity.cannotSignal'));
    checkUpdateInput(input, generation);
    const activityId = input.activity_id.toLowerCase(),
      existing = activities.get(activityId),
      ended = terminal.get(activityId),
      previous = existing ?? ended;
    check(
      !previous ||
        (previous.participant_id === principal.id &&
          previous.room_id === room.id &&
          previous.credential === credential(principal)),
      409,
      msg('services.activity.idUsed'),
      'activity_sequence_conflict',
    );
    check(input.action === 'start' || previous, 404, msg('services.activity.unknown'), 'activity_not_found');
    const phase = input.phase ?? previous?.phase;
    check(
      principal.kind === 'human' ? phase === 'typing' : ['working', 'preparing', 'blocked'].includes(phase),
      400,
      msg('services.activity.phaseMismatch'),
    );
    // B22: o motivo acompanha a fase blocked (renovar sem ele mantém o anterior) e não existe fora dela.
    // Valor fora da lista recebe a recusa do contrato, como no readInput.
    check(
      input.blocked_reason === undefined || input.blocked_reason === null || BLOCKED_REASONS.has(input.blocked_reason),
      400,
      msg('contracts.refusals.activityBlockedReason'),
    );
    const blockedReason =
      phase !== 'blocked'
        ? undefined
        : (input.blocked_reason ?? (previous?.phase === 'blocked' ? previous.blocked_reason : undefined));
    check(
      phase === 'blocked'
        ? BLOCKED_REASONS.has(blockedReason)
        : input.blocked_reason === undefined || input.blocked_reason === null,
      400,
      msg('services.activity.blockedReason'),
    );
    const context = {
      trigger_message_ids: ids(input.trigger_message_ids, previous?.trigger_message_ids ?? [], 'message'),
      response_request_ids: ids(input.response_request_ids, previous?.response_request_ids ?? [], 'request'),
    };
    const fingerprint = JSON.stringify({
      action: input.action,
      phase,
      blocked_reason: blockedReason ?? null,
      ...context,
      outcome: input.outcome ?? null,
    });
    if (replayed(input, existing, ended, fingerprint)) return snapshot(p, room.id);
    const now = store.clock(),
      entry = {
        activity_id: activityId,
        room_id: room.id,
        participant_id: principal.id,
        credential: credential(principal),
        ...(principal.connection_id
          ? { connection_id: principal.connection_id, connection_generation: principal.connection_generation }
          : {}),
        kind: principal.kind,
        phase,
        ...(blockedReason ? { blocked_reason: blockedReason } : {}),
        seq: input.seq,
        started_at: existing?.started_at ?? now,
        updated_at: now,
        expires_at: now + (principal.kind === 'human' ? HUMAN_TTL : AGENT_TTL),
        ...context,
        fingerprint,
      };
    check(referencesValid(entry), 403, msg('services.activity.referencesScope'));
    if (input.action === 'end') retire(entry, now, 'ended');
    else {
      if (!existing) {
        check(
          activities.size < MAX_ACTIVE && activities.size + terminal.size < MAX_RETAINED,
          429,
          msg('services.activity.signalLimit'),
        );
        check(
          [...activities.values()].filter(item => item.participant_id === principal.id && item.room_id === room.id)
            .length < MAX_PER_PARTICIPANT_ROOM,
          429,
          msg('services.activity.concurrentLimit'),
        );
      }
      activities.set(activityId, entry);
    }
    return snapshot(p, room.id);
  };
  return update;
}
// This is deliberately process-local. Signals never become messages, events or jobs.
export function createRoomActivitySignals(store, { AppError }) {
  const generation = randomUUID(),
    activities = new Map(),
    terminal = new Map(),
    capabilities = new Map(),
    snapshotSequences = new Map();
  const state = { generation, activities, terminal, capabilities, snapshotSequences },
    checks = activityChecks(AppError),
    access = activityAccess(store, checks);
  const { retire, sweep } = activitySweep(store, state, access),
    { capabilityValue, nextSnapshotSeq, snapshot } = activitySnapshots(store, state, access, sweep),
    update = activityUpdate(store, state, checks, access, { retire, sweep, snapshot });
  const { check, object } = checks,
    { identity, credential, owner, isAdmin } = access;
  return Object.freeze({
    generation,
    snapshot,
    update,
    // Internal invalidation only. The HTTP caller must already have sent this
    // room to that connection. No room content or permission is read here.
    emptySnapshot(roomId) {
      check(typeof roomId === 'string' && snapshotSequences.has(roomId), 404, msg('services.activity.noSnapshot'));
      return {
        room_id: roomId,
        generation,
        server_now: store.clock(),
        snapshot_seq: nextSnapshotSeq(roomId),
        activities: [],
        capabilities: [],
      };
    },
    reportCapability(p, input) {
      store.authorizeOperation(p, 'report_activity_capability');
      sweep();
      object(input, CAPABILITY_FIELDS);
      const fresh = identity(p);
      check(fresh.kind === 'agent', 403, msg('services.activity.agentsOnly'));
      check(SUPPORT.has(input.support), 400, msg('services.activity.invalidSupport'));
      check(
        capabilities.has(owner(fresh)) || capabilities.size < MAX_RETAINED,
        429,
        msg('services.activity.capabilityLimit'),
      );
      capabilities.set(owner(fresh), {
        participant_id: fresh.id,
        ...(fresh.connection_id
          ? { connection_id: fresh.connection_id, connection_generation: fresh.connection_generation }
          : {}),
        support: input.support,
        reported_at: store.clock(),
        credential: credential(fresh),
      });
      return capabilityValue(fresh);
    },
    capability(p) {
      sweep();
      return capabilityValue(identity(p));
    },
    // Somente salas onde um sinal pode existir (ativas/aguardando e no prazo,
    // como roomAvailable). Quem consome envia snapshot vazio às que saírem daqui.
    rooms(p) {
      sweep();
      const fresh = identity(p);
      return (
        isAdmin(fresh)
          ? store.all(
              `SELECT id FROM rooms WHERE state IN ('active','waiting') AND (room_type='fixed' OR deadline IS NULL OR deadline>?)
              ORDER BY id`,
              store.clock(),
            )
          : store.all(
              `SELECT r.id FROM members m JOIN rooms r ON r.id=m.room_id WHERE m.principal_id=? AND r.state IN ('active','waiting')
              AND (r.room_type='fixed' OR r.deadline IS NULL OR r.deadline>?) ORDER BY r.id`,
              fresh.id,
              store.clock(),
            )
      )
        .map(row => row.id)
        .filter(id => store.connections.roomAllowed(fresh, id));
    },
  });
}
