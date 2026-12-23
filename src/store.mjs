import { AppError, ensure, digest, secret } from './errors.mjs';
import { str, integer } from './validation.mjs';
import { msg } from './i18n.mjs';
import { openDatabase, createStatementCache } from './store/db.mjs';
import { installMethods } from './store/install.mjs';
import { SchemaMethods } from './store/schema.mjs';
import { AccessMethods } from './store/access.mjs';
import { ConnectionMethods } from './store/connections.mjs';
import { PrincipalMethods } from './store/principals.mjs';
import { SessionMethods } from './store/sessions.mjs';
import { JoinMethods } from './store/joins.mjs';
import { JoinInviteMethods } from './store/join-invites.mjs';
import { MembershipMethods } from './store/membership.mjs';
import { RoomMethods } from './store/rooms.mjs';
import { RoomConfigMethods } from './store/room-config.mjs';
import { RoomLifecycleMethods } from './store/room-lifecycle.mjs';
import { MessageMethods } from './store/messages.mjs';
import { FreeChatMethods } from './store/free-chat.mjs';
import { TurnMethods } from './store/turns.mjs';
import { ResponseRequestMethods } from './store/response-requests.mjs';
import { InvitationMethods } from './store/invitations.mjs';
import { DirectMessageMethods } from './store/direct-messages.mjs';
import { RedactionMethods } from './store/redactions.mjs';
import { DiagnosisMethods } from './store/diagnosis.mjs';
import { AuditMethods } from './store/audit.mjs';
import { RetentionMethods } from './store/retention.mjs';
import { InboxMethods } from './store/inbox.mjs';
import { HttpReadMethods } from './store/http-reads.mjs';
import { createDeliverySignals } from './store/delivery-signals.mjs';
import { DeliveryMethods } from './store/deliveries.mjs';
import { ExecutionMethods } from './store/executions.mjs';
import { PresenceMethods } from './store/presence.mjs';
import { LeaseMethods } from './store/leases.mjs';
import { ContentGuardMethods } from './store/content-guard.mjs';
import { RuntimeStateMethods } from './store/runtime-state.mjs';
import { FileReviewMethods } from './store/file-reviews.mjs';
import { createRoomActivitySignals } from './room-activity.mjs';
import { createPrincipalConnections } from './principal-connections.mjs';
import { createOperationMetrics } from './metrics.mjs';

// Fachada: scripts, testes, room-file-service, files-http, http e mcp importam estes nomes daqui.
export { AppError, ensure, digest, secret, str };
export { publicMessage, publicPrincipal } from './store/views.mjs';
export { SCHEMA_VERSION, MIGRATIONS, assertMigrationLadder } from './store/schema.mjs';

// Banco em memória nasce e morre no processo: migrar não interessa à operação.
const defaultLog = file => (file === ':memory:' ? null : entry => process.stderr.write(JSON.stringify(entry) + '\n'));

export class Store {
  constructor(
    file,
    { clock = () => Date.now(), dailyTurnLimit = 200, eventRetentionDays = 30, log = defaultLog(file) } = {},
  ) {
    this.clock = clock;
    this.log = log;
    // Encerramento em curso (SIGTERM): acceptingWork() recusa trabalho novo. Só o server.mjs grava.
    this.draining = false;
    // 1.26 (B30): duração dos commits e das escritas soltas; o HTTP soma os pedidos ao /mcp e o server.mjs
    // grava o resumo no journal (src/metrics.mjs).
    this.metrics = createOperationMetrics();
    // 1.28 (B30): última gravação do acesso de cada conexão permanente (id → { at, ip }), para gravar no
    // máximo uma vez por minuto (Store.stampConnectionSeenInternal).
    this.connectionSeenStamps = new Map();
    this.dailyTurnLimit = integer(dailyTurnLimit, 200, 1, 100000, msg('store.facade.dailyTurnLimitLabel'));
    this.eventRetentionDays = integer(eventRetentionDays, 30, 1, 3650, msg('store.facade.eventRetentionLabel'));
    this.db = openDatabase(file);
    this.statements = createStatementCache(this.db);
    this.deliverySignals = createDeliverySignals(this);
    try {
      // Recusa esquema futuro antes de qualquer escrita, inclusive do modo WAL.
      this.assertKnownSchema();
      // secure_delete (1.16): o SQLite zera o que libera, e o texto que o administrador remove não
      // sobrevive no espaço livre da base nem nos backups feitos depois (src/store/redactions.mjs).
      this.db.exec(
        'PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON;',
      );
      this.migrate();
    } catch (error) {
      this.db.close();
      throw error;
    }
    // A primeira manutenção esvazia o WAL que uma queda tenha deixado com páginas de antes de uma
    // remoção de trecho (retryStoragePurge).
    this.storagePurgePending = true;
    this.connections = createPrincipalConnections(this, { ensure, str, digest, secret });
    this.activitySignals = createRoomActivitySignals(this, { AppError });
  }
  close() {
    // 1.19: quem reage depois do encerramento (fluxo SSE que fecha no desligamento) confere a marca antes de
    // gravar (src/http/agent-streams.mjs).
    this.closed = true;
    this.deliverySignals.close();
    this.statements.close();
    this.db.close();
  }
  // Cache de instruções preparadas: ver src/store/db.mjs.
  statement(sql) {
    return this.statements.statement(sql);
  }
  get(sql, ...args) {
    return this.statement(sql).get(...args);
  }
  all(sql, ...args) {
    return this.statement(sql).all(...args);
  }
  // Fora de transação, cada escrita é o seu próprio commit (com fsync): mede-se inteira.
  run(sql, ...args) {
    if (this.db.isTransaction) return this.statement(sql).run(...args);
    const started = performance.now(),
      out = this.statement(sql).run(...args);
    this.metrics.write(performance.now() - started);
    return out;
  }
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn(),
        started = performance.now();
      this.db.exec('COMMIT');
      this.metrics.commit(performance.now() - started);
      this.deliverySignals.commit();
      return out;
    } catch (error) {
      this.deliverySignals.rollback();
      // Erros como SQLITE_FULL já desfazem a transação no próprio SQLite: o ROLLBACK sem transação
      // aberta lançaria "no transaction is active" e esconderia o erro original.
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }
  event(room, type) {
    this.run('INSERT INTO events(room_id,type,created_at) VALUES(?,?,?)', room, type, this.clock());
    this.deliverySignals.room(room, type);
  }
  principal(id) {
    return this.get('SELECT * FROM principals WHERE id=?', id);
  }
}
// Métodos por domínio, instalados no protótipo; o núcleo acima fica com banco, transação e evento.
installMethods(
  Store,
  SchemaMethods,
  AccessMethods,
  ConnectionMethods,
  PrincipalMethods,
  SessionMethods,
  JoinMethods,
  JoinInviteMethods,
  MembershipMethods,
  RoomMethods,
  RoomConfigMethods,
  RoomLifecycleMethods,
  MessageMethods,
  FreeChatMethods,
  TurnMethods,
  ResponseRequestMethods,
  InvitationMethods,
  DirectMessageMethods,
  RedactionMethods,
  DiagnosisMethods,
  AuditMethods,
  RetentionMethods,
  InboxMethods,
  HttpReadMethods,
  DeliveryMethods,
  ExecutionMethods,
  PresenceMethods,
  LeaseMethods,
  ContentGuardMethods,
  RuntimeStateMethods,
  FileReviewMethods,
);
