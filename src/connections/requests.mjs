import { randomUUID, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { readInput, allowedKeys, inputs } from '../contracts.mjs';
import { credentialInUse, weakCredential, weakCredentialMessage } from '../credentials.mjs';
import { msg } from '../i18n.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const requestShape = inputs.requestConnection.fields;

// Pedido de conexão feito com a credencial local do agente, consulta do seu estado e lista dos
// pendentes para o administrador.
export function createConnectionRequests({ store, ensure, digest, plain, connection, validHash, expireRequests }) {
  function status(token) {
    expireRequests();
    const r = store.get('SELECT * FROM connection_requests WHERE token_hash=?', validHash(token));
    ensure(r, 401, msg('services.connections.unknownRequest'));
    const principal = store.principal(r.principal_id),
      c = r.connection_id && connection(r.connection_id);
    const revoked =
      r.state === 'approved' &&
      (!principal?.enabled ||
        principal.identity_mode !== 'durable' ||
        !c ||
        c.state !== 'active' ||
        c.control_hash !== r.token_hash);
    return {
      id: r.id,
      status: revoked ? 'revoked' : r.state,
      verification_code: r.verification_code,
      expires_at: r.expires_at,
      participant_id: r.principal_id,
      ...(c ? { connection_id: c.id, generation: c.generation } : {}),
    };
  }
  function request(token, input, ip = '') {
    plain(input, allowedKeys(inputs.requestConnection));
    const hash = validHash(token);
    // Segredo de texto comum escolhido pelo cliente (src/credentials.mjs), como na adesão.
    ensure(!weakCredential(token), 400, weakCredentialMessage);
    const principalId = readInput(requestShape.principal_id, input.principal_id),
      p = store.principal(principalId);
    ensure(
      p?.enabled && p.kind === 'agent' && p.identity_mode === 'durable',
      404,
      msg('services.connections.permanentNotFound'),
    );
    const sessionId = readInput(requestShape.session_id, input.session_id).toLowerCase();
    ensure(UUID.test(sessionId), 400, msg('services.connections.sessionUuid'));
    const client = readInput(requestShape.client_kind, input.client_kind ?? 'other'),
      serverName = readInput(requestShape.server_name, input.server_name ?? ''),
      serverIp = readInput(requestShape.server_ip, input.server_ip ?? '');
    ensure(!serverIp || isIP(serverIp), 400, msg('services.connections.invalidIp'));
    const project = readInput(requestShape.project_path, input.project_path ?? ''),
      profile = readInput(requestShape.profile_label, input.profile_label ?? '');
    const fingerprint = digest(
      JSON.stringify([principalId, sessionId, client, serverName, serverIp, project, profile]),
    );
    expireRequests();
    const prior = store.get('SELECT * FROM connection_requests WHERE token_hash=?', hash);
    if (prior) {
      ensure(prior.fingerprint === fingerprint, 409, msg('services.connections.otherAssociation'));
      return status(token);
    }
    // Identidade, conexão ou pedido de adesão (pendente ou decidido): o mesmo segredo não identifica
    // duas credenciais.
    ensure(!credentialInUse(store, hash), 409, msg('services.connections.credentialInUse'));
    ensure(
      !store.get('SELECT id FROM connection_requests WHERE session_id=?', sessionId) &&
        !store.get('SELECT id FROM principal_connections WHERE session_id=?', sessionId),
      409,
      msg('services.connections.sessionAlreadyRequested'),
    );
    const now = store.clock(),
      connected = isIP(ip) ? ip : '';
    ensure(
      store.get("SELECT COUNT(*) n FROM connection_requests WHERE state='pending'").n < 500,
      429,
      msg('services.connections.tooManyPending'),
    );
    ensure(
      store.get(
        'SELECT COUNT(*) n FROM connection_requests WHERE connected_ip=? AND created_at>?',
        connected,
        now - 3600000,
      ).n < 60,
      429,
      msg('services.connections.originLimit'),
    );
    const id = randomUUID(),
      raw = randomBytes(5).toString('hex').toUpperCase(),
      code = raw.slice(0, 5) + '-' + raw.slice(5);
    store.tx(() => {
      store.run(
        `INSERT INTO connection_requests(id,principal_id,token_hash,verification_code,session_id,client_kind,server_name,server_ip,connected_ip,project_path,profile_label,state,fingerprint,created_at,expires_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?)`,
        id,
        principalId,
        hash,
        code,
        sessionId,
        client,
        serverName,
        serverIp,
        connected,
        project,
        profile,
        fingerprint,
        now,
        now + 86400000,
      );
      store.event(null, 'connection_requests');
    });
    return status(token);
  }
  function listRequests(actor) {
    store.admin(actor);
    expireRequests();
    return store.all(`SELECT r.id,r.principal_id,p.name principal_name,r.verification_code,r.session_id,r.client_kind,r.server_name,r.server_ip,r.project_path,r.profile_label,r.created_at,r.expires_at
      FROM connection_requests r JOIN principals p ON p.id=r.principal_id WHERE r.state='pending' ORDER BY r.created_at LIMIT 500`);
  }
  return { status, request, listRequests };
}
