import { msg } from '../i18n.mjs';

const DENIED = new Set([
  'private_access',
  'list_contacts',
  'list_direct_contacts',
  'send_direct_message',
  'list_direct_messages',
  'invite_to_room',
  'list_invitations',
  'respond_invitation',
  'list_private_activity',
  'set_nickname',
  'configure_room',
  'create_room',
  'ask_question',
]);
// A credencial listen só identifica e escuta referências.
const LISTEN_OPERATIONS = new Set(['whoami', 'agent_events']);

// Operações que tools/list mostra a `p` (1.13, B07): sem as recusadas pelo tipo de credencial
// (listen, e DENIED na control) e sem create_room quando falta a concessão can_create_rooms. É só
// a vitrine: authorize() e o Store continuam recusando a chamada direta de uma ferramenta oculta.
export function visibleOperations(p, operations) {
  return operations.filter(operation => {
    if (p?.connection_id) {
      if (p.credential_kind === 'listen') return LISTEN_OPERATIONS.has(operation);
      if (DENIED.has(operation)) return false;
    }
    return operation !== 'create_room' || p?.role === 'admin' || (p?.kind === 'agent' && !!p.can_create_rooms);
  });
}

// Escopo e credencial de uma conexão: validade, operações permitidas e salas aprovadas.
export function createConnectionAccess({ store, ensure, digest, connection }) {
  function assertActive(p) {
    if (!p?.connection_id) return null;
    const c = connection(p.connection_id),
      now = store.clock();
    ensure(
      c && c.principal_id === p.id && c.state === 'active' && c.generation === p.connection_generation,
      401,
      msg('services.connections.closedOrRevoked'),
    );
    ensure(
      p.credential_kind === 'control' || p.credential_kind === 'listen',
      401,
      msg('services.connections.invalidCredential'),
    );
    const hash = p.credential_kind === 'control' ? c.control_hash : c.listen_hash;
    ensure(
      hash && hash === p.credential_hash && (p.credential_kind !== 'listen' || c.listen_expires_at > now),
      401,
      msg('services.connections.credentialExpired'),
    );
    return c;
  }
  function authorize(p, operation) {
    store.active(p);
    if (!p.connection_id) return;
    if (p.credential_kind === 'listen')
      ensure(LISTEN_OPERATIONS.has(operation), 403, msg('services.connections.listenOnly'));
    ensure(!DENIED.has(operation), 403, msg('services.connections.outOfScope'));
  }
  function scope(p, roomId, speak = false) {
    const c = assertActive(p);
    if (!c) return null;
    const room = store.get('SELECT role FROM connection_rooms WHERE connection_id=? AND room_id=?', c.id, roomId);
    ensure(room, 404, msg('services.connections.roomNotFound'));
    if (speak)
      ensure(p.credential_kind === 'control' && room.role === 'speaker', 403, msg('services.connections.noPublish'));
    return room;
  }
  function roomAllowed(p, roomId, speak = false) {
    if (!p?.connection_id) return true;
    try {
      scope(p, roomId, speak);
      return true;
    } catch (e) {
      if ([401, 403, 404].includes(e.status)) return false;
      throw e;
    }
  }
  function authenticate(token) {
    const hash = digest(token),
      c = store.get(
        "SELECT * FROM principal_connections WHERE state='active' AND (control_hash=? OR (listen_hash=? AND listen_expires_at>?))",
        hash,
        hash,
        store.clock(),
      );
    if (!c) return null;
    const p = store.principal(c.principal_id);
    ensure(p?.enabled && p.kind === 'agent' && p.identity_mode === 'durable', 401, msg('services.connections.revoked'));
    const actor = {
      ...p,
      connection_id: c.id,
      connection_generation: c.generation,
      credential_hash: hash,
      credential_kind: c.control_hash === hash ? 'control' : 'listen',
    };
    assertActive(actor);
    return actor;
  }
  return {
    assertActive,
    authorize,
    scope,
    roomAllowed,
    authenticate,
    credentialKey(p) {
      return p.connection_id ? p.credential_hash : p.token_hash;
    },
    signalOwner(p) {
      return p.connection_id ? p.id + ':' + p.connection_id + ':' + p.connection_generation : p.id;
    },
    restoreContext(p) {
      return {
        ...store.principal(p.id),
        ...(p.connection_id
          ? {
              connection_id: p.connection_id,
              connection_generation: p.connection_generation,
              credential_hash: p.credential_hash,
              credential_kind: p.credential_kind,
            }
          : {}),
      };
    },
  };
}
