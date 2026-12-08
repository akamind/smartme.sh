import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { ensure, digest, secret } from '../errors.mjs';
import { readInput, checkKeys, inputs, presenceContract } from '../contracts.mjs';
import { freeRoom, serverInfo, sessionInfo, nickname, nicknameInUse } from './rules.mjs';
import { publicPrincipal } from './views.mjs';
import { msg } from '../i18n.mjs';

const connectionSeenWriteMs = 60000;

// Chaves, rótulos, limites e opções vêm dos contratos (src/contracts.mjs).
const createShape = inputs.createPrincipal.fields,
  updateShape = inputs.updatePrincipal.fields;

// Campos administráveis comparados pela auditoria (nunca credenciais).
const principalSettings = p => ({
  name: p.name,
  enabled: !!p.enabled,
  can_create_rooms: !!p.can_create_rooms,
  can_contact: !!p.can_contact,
  allowed_invites: JSON.parse(p.allowed_invites),
  identity_mode: p.identity_mode,
  server_name: p.server_name,
  server_ip: p.server_ip,
});
export class PrincipalMethods {
  whoami(p) {
    this.authorizeOperation(p, 'whoami');
    const fresh = this.principal(p.id),
      connection = this.connections.ownView(p);
    if (p.credential_kind === 'listen')
      return {
        id: fresh.id,
        name: fresh.name,
        kind: fresh.kind,
        provider: fresh.provider,
        enabled: !!fresh.enabled,
        identity_mode: fresh.identity_mode,
        connection: {
          id: connection.id,
          generation: connection.generation,
          state: connection.state,
          credential_kind: 'listen',
        },
      };
    return {
      ...publicPrincipal(fresh),
      ...(connection
        ? {
            can_create_rooms: false,
            can_contact: false,
            allowed_invites: [],
            server_name: connection.server_name,
            server_ip: connection.server_ip,
            client_kind: connection.client_kind,
            session_id: connection.session_id,
            project_path: connection.project_path,
            profile_label: connection.profile_label,
            connected_ip: '',
            last_seen_at: connection.presence.last_seen_at,
            connection,
          }
        : {}),
      // Runtime declarado da identidade de sessão (a conexão permanente o traz em connection.presence).
      ...(connection ? {} : { presence: { runtime: this.sessionPresence(fresh) } }),
      license_modes: [...presenceContract.licenseModes],
      activity: this.activitySignals.capability(p),
    };
  }
  createPrincipal(p, input, passwordHash = null) {
    this.admin(p);
    checkKeys(inputs.createPrincipal, input);
    const kind = input.kind ?? 'agent';
    readInput(createShape.kind, kind);
    const provider = kind === 'agent' ? (input.provider ?? 'external') : 'external';
    readInput(createShape.provider, provider);
    const mode = input.identity_mode ?? 'session';
    ensure(
      createShape.identity_mode.values.includes(mode) && (kind === 'agent' || mode === 'session'),
      400,
      msg('store.principals.invalidIdentityMode'),
    );
    const id = randomUUID(),
      token = kind === 'agent' && mode === 'session' ? secret() : null;
    const role = kind === 'agent' ? 'agent' : 'observer';
    const username = kind === 'human' ? readInput(createShape.username, input.username).toLowerCase() : null;
    ensure(
      !username || !this.get('SELECT id FROM principals WHERE username=?', username),
      409,
      msg('store.principals.usernameExists'),
    );
    ensure(kind !== 'human' || passwordHash, 400, msg('store.principals.observerPassword'));
    const info = { ...serverInfo(input), ...sessionInfo(input) };
    ensure(mode !== 'durable' || !info.session_id, 400, msg('store.principals.permanentNoSession'));
    ensure(
      !info.session_id || !this.get('SELECT id FROM principals WHERE session_id=?', info.session_id),
      409,
      msg('store.principals.sessionExists'),
    );
    // Mesma regra de nickname da edição: sem controles nem formatação invisível e único entre as
    // identidades habilitadas. Nome ausente ou fora do tamanho mantém a mensagem de 'Nome'.
    readInput(createShape.name, input.name);
    const name = nickname(input.name, createShape.name);
    this.tx(() => {
      this.availableNickname(name, id);
      this.run(
        `INSERT INTO principals(id,name,kind,provider,role,username,password_hash,token_hash,created_at,server_name,server_ip,session_id,project_path,profile_label,identity_mode) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id,
        name,
        kind,
        provider,
        role,
        username,
        passwordHash,
        token && digest(token),
        this.clock(),
        info.server_name,
        info.server_ip,
        info.session_id,
        info.project_path,
        info.profile_label,
        mode,
      );
      // Sem usuário, senha ou credencial: só o que identifica o participante criado.
      this.adminAuditInternal(p.id, 'create_principal', 'principal', id, null, {
        name,
        kind,
        provider,
        identity_mode: mode,
        credential_issued: !!token,
      });
      this.event(null, 'participants');
    });
    return { participant: publicPrincipal(this.principal(id)), ...(token ? { token } : {}) };
  }
  updatePrincipal(p, id, input) {
    this.admin(p);
    checkKeys(inputs.updatePrincipal, input);
    const target = this.principal(id);
    ensure(target && target.role !== 'admin', 400, msg('store.principals.invalid'));
    const enabled = readInput(updateShape.enabled, input.enabled, !!target.enabled);
    const canCreate = readInput(updateShape.can_create_rooms, input.can_create_rooms, !!target.can_create_rooms);
    const canContact = readInput(updateShape.can_contact, input.can_contact, !!target.can_contact);
    const name = input.name === undefined ? target.name : nickname(input.name);
    const invites = input.allowed_invites ?? JSON.parse(target.allowed_invites);
    const info = serverInfo(input, target);
    const identityMode = input.identity_mode ?? target.identity_mode;
    ensure(
      updateShape.identity_mode.values.includes(identityMode) &&
        (target.kind === 'agent' || identityMode === 'session'),
      400,
      msg('store.principals.invalidIdentityMode'),
    );
    ensure(
      target.identity_mode !== 'durable' || identityMode === 'durable',
      409,
      msg('store.principals.permanentStays'),
    );
    ensure(
      Array.isArray(invites) &&
        invites.length <= updateShape.allowed_invites.maxItems &&
        invites.every(x => typeof x === 'string' && this.principal(x)),
      400,
      msg('store.principals.invalidInvites'),
    );
    this.tx(() => {
      if (identityMode !== target.identity_mode) {
        ensure(
          !this.get("SELECT 1 FROM turns WHERE agent_id=? AND state IN ('pending','running','interrupted')", id) &&
            !this.get("SELECT 1 FROM response_requests WHERE recipient_id=? AND state='pending'", id),
          409,
          msg('store.principals.pendingRequests'),
        );
        ensure(
          !this.get(
            "SELECT 1 FROM room_uploads WHERE author_id=? AND state IN ('pending','receiving','ready') AND reserved=1 AND expires_at>?",
            id,
            this.clock(),
          ),
          409,
          msg('store.principals.pendingUploads'),
        );
        this.run("UPDATE principals SET identity_mode='durable',token_hash=NULL,session_id='' WHERE id=?", id);
        this.onSessionCredentialEnded(id);
      }
      // Quando o nome muda ou a identidade volta a ser habilitada (passa a contar na unicidade): editar
      // outros campos (ou repetir o nome) de quem já está habilitada e colide, ou desativá-la, segue possível.
      if (name !== target.name || (enabled && !target.enabled)) this.availableNickname(name, id);
      this.run(
        'UPDATE principals SET name=?,enabled=?, can_create_rooms=?,can_contact=?, allowed_invites=?,server_name=?,server_ip=? WHERE id=?',
        name,
        +enabled,
        +canCreate,
        +canContact,
        JSON.stringify([...new Set(invites)]),
        info.server_name,
        info.server_ip,
        id,
      );
      if (!enabled) {
        this.connections.revokeAll(p, id);
        this.clearCoordinatorInternal(id);
        this.run('DELETE FROM sessions WHERE principal_id=?', id);
        for (const t of this.all(
          "SELECT id,room_id FROM turns WHERE agent_id=? AND state IN ('pending','running')",
          id,
        )) {
          if (freeRoom(this.get('SELECT * FROM rooms WHERE id=?', t.room_id)))
            this.run("UPDATE turns SET state='cancelled',lease_hash=NULL,lease_holder=NULL WHERE id=?", t.id);
          else this.pauseInternal(t.room_id, String(msg('store.principals.accessRevoked')));
        }
        this.dismissRequestsInternal('recipient_id=?', [id], {
          reason: String(msg('store.principals.recipientDisabled')),
          actorId: p.id,
        });
      }
      this.refreshInvitationsInternal();
      if (name !== target.name) this.nicknameEvents(id);
      const before = principalSettings(target),
        after = principalSettings(this.principal(id)),
        changed = Object.keys(after).filter(key => JSON.stringify(after[key]) !== JSON.stringify(before[key]));
      // Servidor e IP informados entram só pelo nome do campo.
      if (changed.length)
        this.adminAuditInternal(p.id, 'update_principal', 'principal', id, null, {
          fields: changed,
          values: Object.fromEntries(
            changed.filter(key => !['server_name', 'server_ip'].includes(key)).map(key => [key, after[key]]),
          ),
        });
      this.event(null, 'participants');
    });
    return publicPrincipal(this.principal(id));
  }
  availableNickname(name, id) {
    const conflict = nicknameInUse(this, name, id);
    ensure(conflict !== 'exact', 409, msg('store.principals.nicknameTaken'));
    ensure(!conflict, 409, msg('store.principals.nicknameConfusable'));
  }
  nicknameEvents(id) {
    for (const room of this.all('SELECT room_id FROM members WHERE principal_id=?', id))
      this.event(room.room_id, 'room');
  }
  setNickname(p, input) {
    checkKeys(inputs.setNickname, input);
    this.authorizeOperation(p, 'set_nickname');
    ensure(this.principal(p.id).kind === 'agent', 403, msg('store.principals.agentsOnlyNickname'));
    const name = nickname(input.name);
    return this.tx(() => {
      this.active(p);
      // Repetir o nome atual não confere colisão (como na edição pelo administrador).
      if (name !== this.principal(p.id).name) this.availableNickname(name, p.id);
      this.run('UPDATE principals SET name=? WHERE id=?', name, p.id);
      this.nicknameEvents(p.id);
      this.event(null, 'participants');
      return publicPrincipal(this.principal(p.id));
    });
  }
  rotateToken(p, id) {
    this.admin(p);
    ensure(this.principal(id)?.kind === 'agent', 400, msg('store.principals.selectAgent'));
    ensure(this.principal(id).identity_mode !== 'durable', 409, msg('store.principals.revokePermanentConnection'));
    const token = secret();
    this.tx(() => {
      this.run('UPDATE principals SET token_hash=? WHERE id=?', digest(token), id);
      for (const t of this.all("SELECT id,room_id FROM turns WHERE agent_id=? AND state='running'", id)) {
        if (freeRoom(this.get('SELECT * FROM rooms WHERE id=?', t.room_id)))
          this.run("UPDATE turns SET state='interrupted',lease_hash=NULL,lease_holder=NULL WHERE id=?", t.id);
        else this.pauseInternal(t.room_id, String(msg('store.principals.agentCredentialChanged')));
      }
      const running = this.all(
        "SELECT id FROM response_requests WHERE recipient_id=? AND state='pending' AND execution_state='running'",
        id,
      );
      // Motivo gravado na língua da instalação (o painel o mostra como está).
      const reason = String(msg('store.principals.credentialChanged'));
      this.run(
        "UPDATE response_requests SET execution_state='failed',lease_hash=NULL,lease_holder=NULL,error=?,error_code='credential_changed' WHERE recipient_id=? AND state='pending' AND execution_state='running'",
        reason,
        id,
      );
      for (const request of running)
        this.recordRequestOutcome(request.id, 'execution_failed', { reason, actorId: p.id });
      this.adminAuditInternal(p.id, 'rotate_token', 'principal', id);
      this.event(null, 'participants');
    });
    return { token };
  }
  authenticateToken(token) {
    ensure(
      typeof token === 'string' && token.length >= 32 && token.length <= 200,
      401,
      msg('store.principals.invalidCredential'),
    );
    const connection = this.connections.authenticate(token);
    if (connection) return connection;
    const p = this.get(
      "SELECT * FROM principals WHERE token_hash=? AND enabled=1 AND kind=? AND identity_mode='session'",
      digest(token),
      'agent',
    );
    ensure(p, 401, msg('store.principals.credentialRevoked'));
    return p;
  }
  recordConnection(p, ip) {
    if (p.connection_id) {
      this.active(p);
      this.stampConnectionSeenInternal(p.connection_id, this.clock(), isIP(ip) ? ip : '');
      return;
    }
    const now = this.clock(),
      fresh = this.principal(p.id);
    if (isIP(ip) && (fresh.connected_ip !== ip || !fresh.last_seen_at || now - fresh.last_seen_at >= 60000))
      this.run('UPDATE principals SET connected_ip=?,last_seen_at=? WHERE id=?', ip, now, p.id);
  }
  // 1.28 (B30): o último acesso de uma conexão permanente vai à base no máximo uma vez por minuto, ou na
  // hora quando o IP muda. Antes cada chamada MCP e cada sinal de 1 s do canal de eventos gravavam: um
  // commit com fsync cada, que segura o servidor pelo tempo do disco. A presença do painel vem da memória
  // (fluxos e último MCP); last_seen_at só serve ao "visto em" e ao diagnóstico. ip undefined (sinal do
  // canal) não troca o IP gravado. Devolve true quando gravou.
  stampConnectionSeenInternal(connectionId, now, ip) {
    const last = this.connectionSeenStamps.get(connectionId);
    if (last && now - last.at < connectionSeenWriteMs && (ip === undefined || ip === last.ip)) return false;
    if (ip === undefined) this.run('UPDATE principal_connections SET last_seen_at=? WHERE id=?', now, connectionId);
    else this.run('UPDATE principal_connections SET connected_ip=?,last_seen_at=? WHERE id=?', ip, now, connectionId);
    this.connectionSeenStamps.set(connectionId, { at: now, ip: ip ?? last?.ip });
    return true;
  }
}
