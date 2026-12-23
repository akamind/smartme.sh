import { backfillErrorCodes } from './error-codes.mjs';
import { addColumns } from './schema-columns.mjs';

// Versão 11 (1.13.0): diário de entregas por consumidor (B03), desfechos de pedido para o autor
// (B03/B05), histórico de execução (B01), presença declarada e licença por credencial (B02/B07) e
// retirada, versões e cobertura de busca de arquivos (B09). Passo idempotente: tabelas, índices e
// gatilhos IF NOT EXISTS e colunas só quando faltam; roda em todo boot, na transação da escada.
// Nenhuma coluna nova em messages: publicMessage espalha a linha inteira (SELECT m.*).
//
// Retenção: entregas terminais, tentativas, consumidores parados e desfechos são podados pelas
// regras do diário (deliveryRetentionRules); execution_events e file_fetches nunca (auditoria e
// evidência); entregas não terminais nunca automaticamente (teto por consumidor).
//
// Índices da 1.13.1 no mesmo passo (IF NOT EXISTS, sem subir a versão: a 1.13.0 continua abrindo a
// base, e uma base 11 sem eles os ganha no boot): delivery_transitions(attempt_id) serve o ON DELETE
// SET NULL da poda de tentativas, que sem ele varria as transições a cada tentativa apagada;
// deliveries(queued_at) e delivery_attempts(started_at) servem o alerta de crescimento da linha
// horária (o que foi criado na última hora), que sem eles leria as duas tabelas inteiras.
const deliveryTables = `
CREATE TABLE IF NOT EXISTS delivery_consumers (
  id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  connection_id TEXT REFERENCES principal_connections(id),
  connection_generation INTEGER,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'other'
    CHECK(kind IN ('codex','claude_channel','inbox','export','conformance','other')),
  state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','stopped')),
  stop_reason TEXT,
  room_after_id INTEGER NOT NULL DEFAULT 0 CHECK(room_after_id>=0),
  private_after_id INTEGER NOT NULL DEFAULT 0 CHECK(private_after_id>=0),
  outcome_after_id INTEGER NOT NULL DEFAULT 0 CHECK(outcome_after_id>=0),
  filters TEXT NOT NULL DEFAULT '{}',
  runtime_state TEXT NOT NULL DEFAULT 'unknown'
    CHECK(runtime_state IN ('available','busy','unavailable','unknown')),
  runtime_reported_at INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, stopped_at INTEGER, last_claim_at INTEGER,
  CHECK((connection_id IS NULL) = (connection_generation IS NULL)));
CREATE UNIQUE INDEX IF NOT EXISTS delivery_consumers_name
  ON delivery_consumers(principal_id, ifnull(connection_id,''), name);
CREATE INDEX IF NOT EXISTS delivery_consumers_connection
  ON delivery_consumers(connection_id) WHERE connection_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  consumer_id TEXT NOT NULL REFERENCES delivery_consumers(id),
  event_key TEXT NOT NULL,
  event TEXT NOT NULL CHECK(event IN ('turn','response_requested','consultation_result','mention',
    'room_activity','direct_message','room_invitation','invitation_resolved','request_outcome')),
  room_id TEXT REFERENCES rooms(id),
  message_id INTEGER,
  response_request_id TEXT REFERENCES response_requests(id),
  turn_id TEXT REFERENCES turns(id),
  private_event_id INTEGER,
  outcome_id INTEGER,
  dispatch_seq INTEGER,
  reference TEXT NOT NULL,
  state TEXT NOT NULL
    CHECK(state IN ('queued','dispatching','accepted','retry_wait','uncertain','failed','cancelled')),
  state_reason TEXT,
  evidence TEXT CHECK(evidence IS NULL OR evidence IN
    ('runtime_ack','local_write','channel_write','reconciled','admin_decision')),
  receipt TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 1,
  queued_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, accepted_at INTEGER, finished_at INTEGER,
  CHECK(state<>'accepted' OR (evidence IS NOT NULL AND accepted_at IS NOT NULL)),
  UNIQUE(consumer_id, event_key));
CREATE INDEX IF NOT EXISTS deliveries_open ON deliveries(consumer_id, state, queued_at, id)
  WHERE state IN ('queued','retry_wait','dispatching','uncertain');
CREATE INDEX IF NOT EXISTS deliveries_terminal ON deliveries(finished_at)
  WHERE state IN ('accepted','failed','cancelled');
CREATE INDEX IF NOT EXISTS deliveries_request ON deliveries(response_request_id)
  WHERE response_request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS deliveries_turn ON deliveries(turn_id) WHERE turn_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS deliveries_created ON deliveries(queued_at);
CREATE TABLE IF NOT EXISTS delivery_attempts (
  id TEXT PRIMARY KEY,
  consumer_id TEXT NOT NULL REFERENCES delivery_consumers(id),
  holder_key TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('open','reported','expired')),
  outcome TEXT CHECK(outcome IS NULL OR outcome IN ('accepted','partial','not_sent','uncertain')),
  evidence TEXT, receipt TEXT, error_code TEXT,
  item_count INTEGER NOT NULL CHECK(item_count BETWEEN 1 AND 50),
  started_at INTEGER NOT NULL, lease_expires_at INTEGER NOT NULL, reported_at INTEGER, late_report_at INTEGER);
CREATE UNIQUE INDEX IF NOT EXISTS delivery_attempts_one_open ON delivery_attempts(consumer_id) WHERE state='open';
CREATE INDEX IF NOT EXISTS delivery_attempts_lease ON delivery_attempts(lease_expires_at) WHERE state='open';
CREATE INDEX IF NOT EXISTS delivery_attempts_started ON delivery_attempts(started_at);
CREATE TABLE IF NOT EXISTS delivery_attempt_items (
  attempt_id TEXT NOT NULL REFERENCES delivery_attempts(id) ON DELETE CASCADE,
  delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  PRIMARY KEY(attempt_id, delivery_id));
CREATE INDEX IF NOT EXISTS delivery_attempt_items_delivery ON delivery_attempt_items(delivery_id);
CREATE TABLE IF NOT EXISTS delivery_transitions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  attempt_id TEXT REFERENCES delivery_attempts(id) ON DELETE SET NULL,
  from_state TEXT, to_state TEXT NOT NULL, reason TEXT,
  actor_id TEXT REFERENCES principals(id), created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS delivery_transitions_delivery ON delivery_transitions(delivery_id, id);
CREATE INDEX IF NOT EXISTS delivery_transitions_attempt ON delivery_transitions(attempt_id);
-- 1.22: convite pré-aprovado do administrador: só o hash do código, uso único, prazo curto.
CREATE TABLE IF NOT EXISTS join_invites(
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  rooms TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES principals(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  join_request_id TEXT,
  revoked_at INTEGER);
-- 1.40: a quem foi dirigida a resposta (reply_to) a uma mensagem de identidade permanente, decidido
-- quando ela é escrita. connection_id nulo: ninguém podia receber, ou a conexão foi encerrada sem ter
-- recebido, e fica com a primeira que puder (a autora que volta à sala ou a rota que vier). to_author: a
-- conexão autora podia receber na publicação, ou voltou antes de haver destino. Sem linha: resposta gravada
-- por versão anterior.
CREATE TABLE IF NOT EXISTS reply_targets (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id),
  connection_id TEXT REFERENCES principal_connections(id),
  connection_generation INTEGER,
  to_author INTEGER NOT NULL CHECK(to_author IN (0,1)),
  CHECK((connection_id IS NULL) = (connection_generation IS NULL)));
-- 1.21: entregas por mensagem, para o autor ver a quem a mensagem foi entregue (delivered_to).
CREATE INDEX IF NOT EXISTS deliveries_message ON deliveries(message_id) WHERE message_id IS NOT NULL;
-- 1.34: só as entregas abertas, para a linha horária contá-las sem varrer as terminais.
CREATE INDEX IF NOT EXISTS deliveries_open_state ON deliveries(state)
  WHERE state IN ('queued','retry_wait','dispatching','uncertain');`;

const lifecycleTables = `
CREATE TABLE IF NOT EXISTS request_outcomes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  response_request_id TEXT NOT NULL REFERENCES response_requests(id),
  room_id TEXT NOT NULL REFERENCES rooms(id),
  message_id INTEGER NOT NULL REFERENCES messages(id),
  author_id TEXT NOT NULL REFERENCES principals(id),
  recipient_id TEXT NOT NULL REFERENCES principals(id),
  outcome TEXT NOT NULL CHECK(outcome IN ('dismissed','cancelled','expired','room_closed',
    'execution_failed','execution_interrupted','reassigned','reopened')),
  reason TEXT,
  actor_id TEXT REFERENCES principals(id),
  created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS request_outcomes_author ON request_outcomes(author_id, id);
CREATE INDEX IF NOT EXISTS request_outcomes_time ON request_outcomes(created_at);
CREATE TABLE IF NOT EXISTS execution_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_type TEXT NOT NULL CHECK(job_type IN ('turn','response_request')),
  job_id TEXT NOT NULL,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  action TEXT NOT NULL CHECK(action IN ('assigned','reassigned','reopened','cancelled','late_result_refused')),
  from_connection_id TEXT REFERENCES principal_connections(id), from_generation INTEGER,
  to_connection_id TEXT REFERENCES principal_connections(id), to_generation INTEGER,
  dispatch_seq INTEGER NOT NULL,
  actor_id TEXT REFERENCES principals(id),
  reason TEXT,
  created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS execution_events_job ON execution_events(job_type, job_id, id);
CREATE TRIGGER IF NOT EXISTS execution_events_no_update BEFORE UPDATE ON execution_events
  BEGIN SELECT RAISE(ABORT, 'auditoria somente inserção: execution_events'); END;
CREATE TRIGGER IF NOT EXISTS execution_events_no_delete BEFORE DELETE ON execution_events
  BEGIN SELECT RAISE(ABORT, 'auditoria somente inserção: execution_events'); END;
CREATE TABLE IF NOT EXISTS file_fetches (
  file_id TEXT NOT NULL REFERENCES room_uploads(file_id),
  principal_id TEXT NOT NULL REFERENCES principals(id),
  contiguous_bytes INTEGER NOT NULL DEFAULT 0 CHECK(contiguous_bytes>=0),
  complete_at INTEGER, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL,
  PRIMARY KEY(file_id, principal_id));
CREATE TABLE IF NOT EXISTS retention_marks (
  name TEXT PRIMARY KEY, max_deleted_id INTEGER NOT NULL, updated_at INTEGER NOT NULL);`;

// Colunas das tabelas existentes. Os valores padrão não ampliam concessão nem mudam o que as
// versões anteriores gravaram: licença por token, sequência 1, nenhuma tentativa, sem prazo.
const dispatchSeq = 'INTEGER NOT NULL DEFAULT 1',
  leaseMode = "TEXT NOT NULL DEFAULT 'token' CHECK(lease_mode IN ('token','credential'))";
const columns = {
  response_requests: {
    dispatch_seq: dispatchSeq,
    execution_attempts: 'INTEGER NOT NULL DEFAULT 0',
    respond_by: 'INTEGER',
    outcome_code:
      "TEXT CHECK(outcome_code IS NULL OR outcome_code IN ('dismissed','cancelled','expired','room_closed'))",
    outcome_reason: 'TEXT',
    outcome_by: 'TEXT REFERENCES principals(id)',
    lease_mode: leaseMode,
    lease_holder: 'TEXT',
    // 1.24 (L1): código estável do erro gravado pelo servidor; NULL para o texto de um agente.
    error_code: 'TEXT',
  },
  turns: { dispatch_seq: dispatchSeq, lease_mode: leaseMode, lease_holder: 'TEXT', error_code: 'TEXT' },
  // 1.24 (L1): o erro anterior de uma reabertura ou reassociação, fora do motivo de quem decidiu.
  execution_events: { prior_error: 'TEXT', prior_error_code: 'TEXT' },
  principals: {
    runtime_state: "TEXT NOT NULL DEFAULT 'unknown'",
    runtime_reported_at: 'INTEGER',
    runtime_reason: 'TEXT',
  },
  principal_connections: { runtime_reason: 'TEXT' },
  room_uploads: {
    replaces_file_id: 'TEXT',
    media_type: 'TEXT',
    withdrawn_at: 'INTEGER',
    withdrawn_by: 'TEXT REFERENCES principals(id)',
    withdraw_reason: 'TEXT',
    blob_removed_at: 'INTEGER',
  },
};
const columnIndexes = `
CREATE INDEX IF NOT EXISTS response_requests_deadline ON response_requests(respond_by)
  WHERE state='pending' AND respond_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS room_uploads_replaces ON room_uploads(replaces_file_id) WHERE replaces_file_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS room_uploads_withdrawing ON room_uploads(withdrawn_at)
  WHERE withdrawn_at IS NOT NULL AND blob_removed_at IS NULL;`;

export function deliveryAndLifecycleSchema(store) {
  store.db.exec(deliveryTables);
  store.db.exec(lifecycleTables);
  const added = Object.fromEntries(
    Object.entries(columns).map(([table, definitions]) => [table, addColumns(store, table, definitions)]),
  );
  backfillErrorCodes(store, {
    requests: added.response_requests.includes('error_code'),
    turns: added.turns.includes('error_code'),
  });
  store.db.exec(columnIndexes);
}
