import { msg } from './i18n.mjs';
import { createConnectionAccess } from './connections/access.mjs';
import { createConnectionDecision } from './connections/decision.mjs';
import { createConnectionLifecycle } from './connections/lifecycle.mjs';
import { createConnectionPresence } from './connections/presence.mjs';
import { createConnectionRequests } from './connections/requests.mjs';
import { createConnectionRoutes, createConnectionTargets } from './connections/routes.mjs';

// Os métodos ficam em src/connections/*, por responsabilidade. Esta fábrica guarda o estado
// (streams) e os auxiliares comuns e devolve o objeto congelado da API de conexões. Chaves,
// rótulos, limites e opções vêm dos contratos (src/contracts.mjs); a recusa de chave
// desconhecida mantém a mensagem própria das conexões (plain). As listagens administrativas
// (list, listRoutes) ficam aqui: o ouro (fieldUniverse em tests/fixtures/golden/collect.mjs) lê
// as listas literais de plain() deste arquivo.

// A connection is an executor, never a new author or an additional room grant.
// No private message/contact authority is inherited in this first opt-in model.
export function createPrincipalConnections(store, { ensure, str, digest, secret }) {
  const streams = new Map();
  const plain = (input, allowed) =>
    ensure(
      input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).every(k => allowed.includes(k)),
      400,
      msg('services.connections.invalidArguments'),
    );
  const connection = id => store.get('SELECT * FROM principal_connections WHERE id=?', id);
  const audit = (actor, id, action, room = null) =>
    store.run(
      'INSERT INTO connection_audit(actor_id,connection_id,action,room_id,created_at) VALUES(?,?,?,?,?)',
      actor,
      id,
      action,
      room,
      store.clock(),
    );
  const streamKey = (id, generation) => id + ':' + generation;
  const validHash = token => {
    ensure(
      typeof token === 'string' && /^[A-Za-z0-9_-]{43,100}$/.test(token),
      401,
      msg('services.connections.invalidCredential'),
    );
    return digest(token);
  };
  const expireRequests = () =>
    store.run("UPDATE connection_requests SET state='expired' WHERE state='pending' AND expires_at<=?", store.clock());
  const base = {
    store,
    ensure,
    str,
    digest,
    secret,
    streams,
    plain,
    connection,
    audit,
    streamKey,
    validHash,
    expireRequests,
  };
  // Cada grupo recebe, além da base, só funções de grupos já criados: a ordem segue as dependências.
  const { assertActive, authorize, scope, roomAllowed, authenticate, credentialKey, signalOwner, restoreContext } =
    createConnectionAccess(base);
  const {
    target,
    bindCreated,
    bindReply,
    routeReplies,
    restoreReplies,
    releaseReplies,
    matches,
    assertJob,
    routeMatches,
  } = createConnectionTargets(base, { authorize, scope, roomAllowed });
  const { route, assign } = createConnectionRoutes(base, { routeReplies });
  const { view, heartbeat, observe, ownView, publicPresence } = createConnectionPresence(base, {
    assertActive,
    authorize,
    target,
  });
  const { status, request, listRequests } = createConnectionRequests(base);
  const { decide } = createConnectionDecision(base, { view });
  const { listen, revoke, revokeAll, close } = createConnectionLifecycle(base, { authorize, view, releaseReplies });
  function list(actor, input = {}) {
    store.admin(actor);
    plain(input, ['principal_id']);
    if (input.principal_id !== undefined) str(input.principal_id, msg('services.labels.participant'), 80);
    return store
      .all(
        'SELECT * FROM principal_connections WHERE (? IS NULL OR principal_id=?) ORDER BY created_at DESC,id LIMIT 500',
        input.principal_id ?? null,
        input.principal_id ?? null,
      )
      .map(c => view(c));
  }
  return Object.freeze({
    assertActive,
    authorize,
    scope,
    roomAllowed,
    request,
    status,
    listRequests,
    decide,
    authenticate,
    list,
    route,
    target,
    bindCreated,
    bindReply,
    restoreReplies,
    matches,
    assertJob,
    assign,
    listen,
    heartbeat,
    observe,
    ownView,
    routeMatches,
    revoke,
    revokeAll,
    close,
    listRoutes(actor, input = {}) {
      store.admin(actor);
      plain(input, ['room_id']);
      if (input.room_id !== undefined) store.member(actor, input.room_id);
      return store.all(
        'SELECT room_id,principal_id,connection_id,generation,updated_at FROM connection_routes WHERE (? IS NULL OR room_id=?) ORDER BY room_id,principal_id',
        input.room_id ?? null,
        input.room_id ?? null,
      );
    },
    publicPresence,
    credentialKey,
    signalOwner,
    restoreContext,
  });
}
