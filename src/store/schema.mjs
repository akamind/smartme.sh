import { ensure } from '../errors.mjs';
import { msg } from '../i18n.mjs';
import { addColumns } from './schema-columns.mjs';
import { deliveryAndLifecycleSchema } from './schema-v11.mjs';

// Escada de migrações. As versões 1–8 nunca tiveram passos registrados: o
// construtor antigo reaplicava todo o DDL a cada boot e regravava user_version.
// Passos idempotentes (CREATE ... IF NOT EXISTS e colunas checadas) rodam em
// todo boot, para que um banco restaurado ou editado à mão que declare a versão
// atual mas esteja incompleto se corrija sozinho; quando nada falta, nada é
// gravado. Passos não idempotentes, se surgirem, rodam só abaixo da sua versão.
// Tudo numa transação; user_version só é gravado quando sobe.
export const SCHEMA_VERSION = 12;
// Esquema das conexões duráveis (src/principal-connections.mjs não altera o banco). Chamado
// somente pela linha de base, dentro da transação de migração.
function applyConnectionSchema(store) {
  const columns = table => new Set(store.all('PRAGMA table_info(' + table + ')').map(c => c.name));
  if (!columns('principals').has('identity_mode'))
    store.db.exec(
      "ALTER TABLE principals ADD COLUMN identity_mode TEXT NOT NULL DEFAULT 'session' CHECK(identity_mode IN ('session','durable'))",
    );
  store.db.exec(`CREATE TABLE IF NOT EXISTS principal_connections (
    id TEXT PRIMARY KEY,principal_id TEXT NOT NULL REFERENCES principals(id),generation INTEGER NOT NULL DEFAULT 1,
    state TEXT NOT NULL CHECK(state IN ('active','closed','revoked')),control_hash TEXT NOT NULL UNIQUE,
    listen_hash TEXT UNIQUE,listen_expires_at INTEGER,session_id TEXT NOT NULL UNIQUE,
    client_kind TEXT NOT NULL,server_name TEXT NOT NULL,server_ip TEXT NOT NULL,connected_ip TEXT NOT NULL,
    project_path TEXT NOT NULL,profile_label TEXT NOT NULL,created_at INTEGER NOT NULL,closed_at INTEGER,
    last_seen_at INTEGER,runtime_state TEXT NOT NULL DEFAULT 'unknown',runtime_reported_at INTEGER);
    CREATE INDEX IF NOT EXISTS principal_connections_owner ON principal_connections(principal_id,state);
    CREATE TABLE IF NOT EXISTS connection_requests (
      id TEXT PRIMARY KEY,principal_id TEXT NOT NULL REFERENCES principals(id),token_hash TEXT NOT NULL UNIQUE,
      verification_code TEXT NOT NULL UNIQUE,session_id TEXT NOT NULL UNIQUE,client_kind TEXT NOT NULL,
      server_name TEXT NOT NULL,server_ip TEXT NOT NULL,connected_ip TEXT NOT NULL,project_path TEXT NOT NULL,profile_label TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','approved','rejected','expired')),connection_id TEXT REFERENCES principal_connections(id),
      fingerprint TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,decided_at INTEGER,decided_by TEXT REFERENCES principals(id));
    CREATE TABLE IF NOT EXISTS connection_rooms (
      connection_id TEXT NOT NULL REFERENCES principal_connections(id),room_id TEXT NOT NULL REFERENCES rooms(id),
      role TEXT NOT NULL CHECK(role IN ('speaker','observer')),PRIMARY KEY(connection_id,room_id));
    CREATE TABLE IF NOT EXISTS connection_routes (
      room_id TEXT NOT NULL REFERENCES rooms(id),principal_id TEXT NOT NULL REFERENCES principals(id),
      connection_id TEXT NOT NULL REFERENCES principal_connections(id),generation INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,updated_by TEXT NOT NULL REFERENCES principals(id),PRIMARY KEY(room_id,principal_id));
    CREATE TABLE IF NOT EXISTS connection_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,actor_id TEXT NOT NULL REFERENCES principals(id),
      connection_id TEXT REFERENCES principal_connections(id),action TEXT NOT NULL,room_id TEXT REFERENCES rooms(id),created_at INTEGER NOT NULL);`);
  for (const table of ['turns', 'response_requests']) {
    const known = columns(table);
    if (!known.has('target_connection_id'))
      store.db.exec(`ALTER TABLE ${table} ADD COLUMN target_connection_id TEXT REFERENCES principal_connections(id)`);
    if (!known.has('target_generation')) store.db.exec(`ALTER TABLE ${table} ADD COLUMN target_generation INTEGER`);
  }
  const messageColumns = columns('messages');
  if (!messageColumns.has('author_connection_id'))
    store.db.exec('ALTER TABLE messages ADD COLUMN author_connection_id TEXT REFERENCES principal_connections(id)');
  if (!messageColumns.has('author_connection_generation'))
    store.db.exec('ALTER TABLE messages ADD COLUMN author_connection_generation INTEGER');
}
function baselineSchema(store) {
  store.db.exec(`CREATE TABLE IF NOT EXISTS principals (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('human','agent')),
      provider TEXT NOT NULL DEFAULT 'external', role TEXT NOT NULL DEFAULT 'observer',
      enabled INTEGER NOT NULL DEFAULT 1, can_create_rooms INTEGER NOT NULL DEFAULT 0,
      allowed_invites TEXT NOT NULL DEFAULT '[]', username TEXT UNIQUE, password_hash TEXT,
      token_hash TEXT UNIQUE, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (
      hash TEXT PRIMARY KEY, principal_id TEXT NOT NULL REFERENCES principals(id), csrf TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, objective TEXT NOT NULL,
      owner_id TEXT NOT NULL REFERENCES principals(id), state TEXT NOT NULL DEFAULT 'active',
      max_turns INTEGER NOT NULL, max_seconds INTEGER NOT NULL, max_chars INTEGER NOT NULL,
      turn_count INTEGER NOT NULL DEFAULT 0, chars_used INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER, deadline INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      closed_reason TEXT, summary TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS members (
      room_id TEXT NOT NULL REFERENCES rooms(id), principal_id TEXT NOT NULL REFERENCES principals(id),
      role TEXT NOT NULL CHECK(role IN ('speaker','observer','muted')), PRIMARY KEY(room_id, principal_id));
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL REFERENCES rooms(id),
      author_id TEXT NOT NULL REFERENCES principals(id), body TEXT NOT NULL, kind TEXT NOT NULL,
      recipient_id TEXT REFERENCES principals(id), requires_response INTEGER NOT NULL DEFAULT 0,
      reply_to INTEGER REFERENCES messages(id), turn_id TEXT UNIQUE, request_key TEXT NOT NULL,
      created_at INTEGER NOT NULL, UNIQUE(author_id, request_key));
    CREATE TABLE IF NOT EXISTS turns (
      id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), request_message_id INTEGER NOT NULL REFERENCES messages(id),
      agent_id TEXT NOT NULL REFERENCES principals(id), state TEXT NOT NULL,
      lease_hash TEXT, lease_expires INTEGER, created_at INTEGER NOT NULL, completed_at INTEGER,
      error TEXT, UNIQUE(request_message_id, agent_id));
    CREATE UNIQUE INDEX IF NOT EXISTS one_open_turn ON turns(room_id) WHERE state IN ('pending','running');
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT REFERENCES rooms(id), type TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS turn_usage (id INTEGER PRIMARY KEY AUTOINCREMENT,agent_id TEXT NOT NULL REFERENCES principals(id),created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS turn_usage_time ON turn_usage(created_at);
    CREATE INDEX IF NOT EXISTS messages_room ON messages(room_id,id);
    CREATE INDEX IF NOT EXISTS turns_agent ON turns(agent_id,state);
    CREATE INDEX IF NOT EXISTS events_room ON events(room_id,id);`);
  addColumns(store, 'rooms', {
    created_by: 'TEXT REFERENCES principals(id)',
    creation_key: 'TEXT',
    participation_mode: "TEXT NOT NULL DEFAULT 'directed'",
    limit_policy: "TEXT NOT NULL DEFAULT 'bounded'",
    room_type: "TEXT NOT NULL DEFAULT 'temporary' CHECK(room_type IN ('temporary','fixed'))",
    config_revision: 'INTEGER NOT NULL DEFAULT 0 CHECK(config_revision>=0)',
    coordinator_id: 'TEXT REFERENCES principals(id)',
  });
  addColumns(store, 'messages', {
    notify: "TEXT NOT NULL DEFAULT 'room'",
    mentions: "TEXT NOT NULL DEFAULT '[]'",
    fingerprint: 'TEXT',
    artifact_review: 'TEXT',
  });
  store.db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS room_creation_key ON rooms(created_by,creation_key) WHERE creation_key IS NOT NULL',
  );
  addColumns(store, 'principals', {
    server_name: "TEXT NOT NULL DEFAULT ''",
    server_ip: "TEXT NOT NULL DEFAULT ''",
    client_kind: "TEXT NOT NULL DEFAULT ''",
    connected_ip: "TEXT NOT NULL DEFAULT ''",
    last_seen_at: 'INTEGER',
    can_contact: 'INTEGER NOT NULL DEFAULT 0',
  });
  store.db.exec(`CREATE TABLE IF NOT EXISTS join_requests (
    id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, verification_code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL, provider TEXT NOT NULL, client_kind TEXT NOT NULL,
    server_name TEXT NOT NULL, server_ip TEXT NOT NULL, connected_ip TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','approved','rejected','expired')),
    principal_id TEXT REFERENCES principals(id), created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    decided_at INTEGER, decided_by TEXT REFERENCES principals(id));
    CREATE INDEX IF NOT EXISTS join_request_time ON join_requests(created_at);`);
  for (const table of ['principals', 'join_requests']) {
    addColumns(store, table, {
      session_id: "TEXT NOT NULL DEFAULT ''",
      project_path: "TEXT NOT NULL DEFAULT ''",
      profile_label: "TEXT NOT NULL DEFAULT ''",
    });
    store.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${table}_session_id ON ${table}(session_id) WHERE session_id<>''`);
  }
  store.db.exec(`CREATE TABLE IF NOT EXISTS direct_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,author_id TEXT NOT NULL REFERENCES principals(id),
      recipient_id TEXT NOT NULL REFERENCES principals(id),body TEXT NOT NULL,
      request_key TEXT NOT NULL,fingerprint TEXT NOT NULL,created_at INTEGER NOT NULL,
      CHECK(author_id<>recipient_id),UNIQUE(author_id,request_key));
      CREATE INDEX IF NOT EXISTS direct_messages_author ON direct_messages(author_id,created_at);
      CREATE INDEX IF NOT EXISTS direct_messages_recipient ON direct_messages(recipient_id,created_at);
      CREATE TABLE IF NOT EXISTS room_invitations (
        id TEXT PRIMARY KEY,room_id TEXT NOT NULL REFERENCES rooms(id),room_title TEXT NOT NULL,
        inviter_id TEXT NOT NULL REFERENCES principals(id),recipient_id TEXT NOT NULL REFERENCES principals(id),
        role TEXT NOT NULL CHECK(role IN ('speaker','observer')),note TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL CHECK(state IN ('pending','accepted','declined','cancelled','expired')),
        request_key TEXT NOT NULL,fingerprint TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,
        decided_at INTEGER,resolution_reason TEXT,membership_changed INTEGER NOT NULL DEFAULT 0,granted_role TEXT,
        CHECK(inviter_id<>recipient_id),UNIQUE(inviter_id,request_key));
      CREATE UNIQUE INDEX IF NOT EXISTS invitation_pending ON room_invitations(room_id,recipient_id) WHERE state='pending';
      CREATE INDEX IF NOT EXISTS invitations_recipient ON room_invitations(recipient_id,created_at);
      CREATE INDEX IF NOT EXISTS invitations_inviter ON room_invitations(inviter_id,created_at);
      CREATE TABLE IF NOT EXISTS invitation_responses (
        author_id TEXT NOT NULL REFERENCES principals(id),request_key TEXT NOT NULL,
        invitation_id TEXT NOT NULL REFERENCES room_invitations(id),fingerprint TEXT NOT NULL,
        decision TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(author_id,request_key));
      CREATE TABLE IF NOT EXISTS invitation_grants (
        invitation_id TEXT PRIMARY KEY REFERENCES room_invitations(id),room_id TEXT NOT NULL REFERENCES rooms(id),
        principal_id TEXT NOT NULL REFERENCES principals(id),granted_by TEXT NOT NULL REFERENCES principals(id),
        role TEXT NOT NULL CHECK(role IN ('speaker','observer')),created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS private_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,principal_id TEXT NOT NULL REFERENCES principals(id),
        type TEXT NOT NULL CHECK(type IN ('direct_message','room_invitation','invitation_resolved')),
        message_id INTEGER REFERENCES direct_messages(id),invitation_id TEXT REFERENCES room_invitations(id),created_at INTEGER NOT NULL,
        CHECK((type='direct_message' AND message_id IS NOT NULL AND invitation_id IS NULL) OR
          (type IN ('room_invitation','invitation_resolved') AND message_id IS NULL AND invitation_id IS NOT NULL)));
      CREATE INDEX IF NOT EXISTS private_events_principal ON private_events(principal_id,id);
      CREATE TABLE IF NOT EXISTS direct_audit_access (
        id INTEGER PRIMARY KEY AUTOINCREMENT,actor_id TEXT NOT NULL REFERENCES principals(id),
        participant_a TEXT REFERENCES principals(id),participant_b TEXT REFERENCES principals(id),
        action TEXT NOT NULL CHECK(action IN ('threads','messages')),cursor INTEGER NOT NULL,
        limit_count INTEGER NOT NULL,created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS response_requests (
        id TEXT PRIMARY KEY,room_id TEXT NOT NULL REFERENCES rooms(id),message_id INTEGER NOT NULL REFERENCES messages(id),
        recipient_id TEXT NOT NULL REFERENCES principals(id),state TEXT NOT NULL CHECK(state IN ('pending','resolved','dismissed')),
        execution_state TEXT NOT NULL CHECK(execution_state IN ('pending','running','failed','completed','interrupted')),
        lease_hash TEXT,lease_expires INTEGER,created_at INTEGER NOT NULL,resolved_at INTEGER,
        reply_message_id INTEGER REFERENCES messages(id),error TEXT,UNIQUE(message_id,recipient_id));
      CREATE INDEX IF NOT EXISTS response_requests_recipient ON response_requests(recipient_id,state,execution_state,created_at);
      CREATE INDEX IF NOT EXISTS response_requests_room ON response_requests(room_id,state);`);
  applyConnectionSchema(store);
}
// Versão 10: índices das consultas quentes, auditoria administrativa e a
// tabela de arquivos, antes criada só quando o serviço de arquivos subia.
function auditAndIndexesSchema(store) {
  store.db.exec(`CREATE TABLE IF NOT EXISTS room_uploads (
      id TEXT PRIMARY KEY,room_id TEXT NOT NULL REFERENCES rooms(id),author_id TEXT NOT NULL REFERENCES principals(id),
      request_key TEXT NOT NULL,fingerprint TEXT NOT NULL,stage_id TEXT NOT NULL UNIQUE,file_id TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,size_bytes INTEGER NOT NULL,sha256 TEXT NOT NULL,description TEXT NOT NULL,version TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','receiving','ready','published','failed','expired')),
      reserved INTEGER NOT NULL DEFAULT 1,error_code TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,
      publish_key TEXT,publish_fingerprint TEXT,message_id INTEGER REFERENCES messages(id),published_at INTEGER,
      UNIQUE(author_id,request_key));
    CREATE INDEX IF NOT EXISTS room_uploads_room ON room_uploads(room_id,state);
    CREATE INDEX IF NOT EXISTS room_uploads_catalog ON room_uploads(room_id,state,message_id DESC);
    CREATE INDEX IF NOT EXISTS room_uploads_expiry ON room_uploads(state,expires_at);`);
  addColumns(store, 'room_uploads', {
    author_connection_id: 'TEXT REFERENCES principal_connections(id)',
    author_connection_generation: 'INTEGER',
  });
  store.db.exec(`CREATE TABLE IF NOT EXISTS admin_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,actor_id TEXT NOT NULL REFERENCES principals(id),action TEXT NOT NULL,
      target_type TEXT NOT NULL,target_id TEXT,room_id TEXT REFERENCES rooms(id),details TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS turn_usage_agent ON turn_usage(agent_id,created_at);
    CREATE INDEX IF NOT EXISTS messages_author ON messages(author_id,created_at);
    CREATE INDEX IF NOT EXISTS messages_reply ON messages(reply_to) WHERE reply_to IS NOT NULL;
    CREATE INDEX IF NOT EXISTS rooms_creator ON rooms(created_by,created_at);
    CREATE INDEX IF NOT EXISTS rooms_deadline ON rooms(deadline) WHERE deadline IS NOT NULL;
    CREATE INDEX IF NOT EXISTS sessions_principal ON sessions(principal_id);
    CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
    CREATE INDEX IF NOT EXISTS members_principal ON members(principal_id);
    CREATE INDEX IF NOT EXISTS turns_running ON turns(lease_expires) WHERE state='running';
    CREATE INDEX IF NOT EXISTS response_requests_running ON response_requests(lease_expires)
      WHERE state='pending' AND execution_state='running';
    CREATE INDEX IF NOT EXISTS events_time ON events(created_at);
    CREATE INDEX IF NOT EXISTS private_events_time ON private_events(created_at);
    CREATE INDEX IF NOT EXISTS join_requests_origin ON join_requests(connected_ip,created_at);
    CREATE INDEX IF NOT EXISTS join_requests_expiry ON join_requests(state,expires_at);
    CREATE INDEX IF NOT EXISTS connection_requests_origin ON connection_requests(connected_ip,created_at);
    CREATE INDEX IF NOT EXISTS connection_requests_expiry ON connection_requests(state,expires_at);
    CREATE INDEX IF NOT EXISTS room_uploads_reserved ON room_uploads(reserved,state);`);
  // Auditoria é somente inserção: nenhum código atualiza ou apaga estas linhas,
  // e a retenção não as toca. O banco recusa mesmo um UPDATE/DELETE manual.
  for (const table of ['admin_audit', 'direct_audit_access', 'connection_audit'])
    store.db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
        BEGIN SELECT RAISE(ABORT, 'auditoria somente inserção: ${table}'); END;
      CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
        BEGIN SELECT RAISE(ABORT, 'auditoria somente inserção: ${table}'); END;`);
}
// 1.16: remoção de trecho pelo administrador (redactions.mjs). Colunas aditivas nas mensagens de sala e
// nas diretas; o corpo removido não fica guardado em lugar nenhum.
function redactionSchema(store) {
  for (const table of ['messages', 'direct_messages'])
    addColumns(store, table, {
      redacted_at: 'INTEGER',
      redacted_by: 'TEXT REFERENCES principals(id)',
      redaction_reason: 'TEXT',
    });
  // Até a 1.39, remover um trecho de outra mensagem também o trocava no resumo, que deixava de ser igual
  // à conclusão e não acompanhava mais as remoções dela: podia guardar texto já removido. Sem conclusão
  // igual, a origem não se comprova e o resumo sai; a conclusão, com as remoções, segue no histórico.
  store.run(`UPDATE rooms SET summary='' WHERE summary<>''
    AND EXISTS(SELECT 1 FROM messages WHERE room_id=rooms.id AND redacted_at IS NOT NULL)
    AND NOT EXISTS(SELECT 1 FROM messages WHERE room_id=rooms.id AND kind='conclusion' AND body=rooms.summary)`);
}
// Escada contígua a partir de 9 terminando em SCHEMA_VERSION. Conferida no
// carregamento do módulo: um passo novo sem subir a constante (ou o contrário)
// impede o servidor de iniciar em vez de rodar fora de ordem.
export function assertMigrationLadder(steps, target = SCHEMA_VERSION) {
  steps.forEach((step, i) => {
    if (!Number.isSafeInteger(step?.version) || step.version !== 9 + i || typeof step.up !== 'function')
      throw new Error(msg('store.schema.ladderStep', { index: i, version: 9 + i }));
  });
  if (steps.at(-1)?.version !== target)
    throw new Error(msg('store.schema.ladderEnd', { last: steps.at(-1)?.version, target }));
}
export const MIGRATIONS = Object.freeze([
  Object.freeze({ version: 9, idempotent: true, up: baselineSchema }),
  Object.freeze({ version: 10, idempotent: true, up: auditAndIndexesSchema }),
  Object.freeze({ version: 11, idempotent: true, up: deliveryAndLifecycleSchema }),
  Object.freeze({ version: 12, idempotent: true, up: redactionSchema }),
]);
assertMigrationLadder(MIGRATIONS);
export class SchemaMethods {
  schemaVersion() {
    return this.db.prepare('PRAGMA user_version').get().user_version;
  }
  assertKnownSchema() {
    ensure(this.schemaVersion() <= SCHEMA_VERSION, 503, msg('store.schema.newerSchema'));
  }
  migrate() {
    const started = performance.now();
    // 1.16: ao subir uma base anterior à 12, um VACUUM único regrava a base sem o espaço livre que as
    // versões anteriores deixaram sem zerar (texto antigo de linhas alteradas ou apagadas); daqui em
    // diante o secure_delete zera o que for liberado. Antes da transação (o VACUUM não roda dentro de
    // uma): se falhar, a base continua na 11 e a próxima abertura tenta de novo.
    const previous = this.schemaVersion();
    if (previous > 0 && previous < 12) {
      this.db.exec('VACUUM');
      this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    }
    const change = this.tx(() => {
      // Relê sob o bloqueio: outro processo pode ter migrado enquanto esperávamos.
      this.assertKnownSchema();
      const from = this.schemaVersion(),
        cookie = () => this.db.prepare('PRAGMA schema_version').get().schema_version,
        before = cookie();
      for (const step of MIGRATIONS) if (step.idempotent || from < step.version) step.up(this);
      if (from < SCHEMA_VERSION) this.db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
      return { from, changed: cookie() !== before };
    });
    // Só metadados: versões, se houve cura no mesmo número e a duração. Nunca dados.
    if (this.log && (change.from < SCHEMA_VERSION || change.changed))
      this.log({
        level: 'info',
        message: 'schema_migrated',
        from: change.from,
        to: SCHEMA_VERSION,
        healed: change.from === SCHEMA_VERSION,
        ms: Math.round(performance.now() - started),
      });
  }
}
