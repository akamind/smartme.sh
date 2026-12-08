// Esquema 11 (1.13.0, F0): diário de entregas, desfechos, histórico de execução, presença declarada,
// licença por credencial e arquivos. A escada segue idempotente: o passo 11 roda em todo boot, cura
// o que falta sem regravar o que existe, e esquema futuro é recusado antes de qualquer escrita.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Store, SCHEMA_VERSION, MIGRATIONS } from '../src/store.mjs';
import { tableCounts, checkDatabase } from '../scripts/backup.mjs';

const NOW = 1_800_000_000_000;
const newTables = [
  'deliveries',
  'delivery_attempt_items',
  'delivery_attempts',
  'delivery_consumers',
  'delivery_transitions',
  'execution_events',
  'file_fetches',
  'request_outcomes',
  'retention_marks',
];
const newColumns = {
  response_requests: [
    'dispatch_seq',
    'execution_attempts',
    'respond_by',
    'outcome_code',
    'outcome_reason',
    'outcome_by',
    'lease_mode',
    'lease_holder',
  ],
  turns: ['dispatch_seq', 'lease_mode', 'lease_holder'],
  principals: ['runtime_state', 'runtime_reported_at', 'runtime_reason'],
  principal_connections: ['runtime_reason'],
  room_uploads: [
    'replaces_file_id',
    'media_type',
    'withdrawn_at',
    'withdrawn_by',
    'withdraw_reason',
    'blob_removed_at',
  ],
};
const newIndexes = [
  'delivery_consumers_name',
  'delivery_consumers_connection',
  'deliveries_open',
  'deliveries_terminal',
  'deliveries_request',
  'deliveries_turn',
  'delivery_attempts_one_open',
  'delivery_attempts_lease',
  'delivery_attempt_items_delivery',
  'delivery_transitions_delivery',
  'delivery_transitions_attempt',
  'deliveries_created',
  'delivery_attempts_started',
  'request_outcomes_author',
  'request_outcomes_time',
  'execution_events_job',
  'response_requests_deadline',
  'room_uploads_replaces',
  'room_uploads_withdrawing',
];

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-schema-11-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'smartme.sqlite');
}
const columnsOf = (db, table) =>
  db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map(row => row.name);
const schemaObject = (db, type, name) =>
  !!db.prepare('SELECT 1 FROM sqlite_schema WHERE type=? AND name=?').get(type, name);
const rows = (db, table) =>
  db
    .prepare(`SELECT * FROM "${table}" ORDER BY rowid`)
    .all()
    .map(row => ({ ...row }));
const userTables = db =>
  db
    .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map(row => row.name);
function open(file, logs = []) {
  return new Store(file, { clock: () => NOW, log: entry => logs.push(entry) });
}
const logged = logs => logs.map(({ ms: _ms, ...entry }) => entry);

// Base 10 montada só pelos passos 9 e 10 da escada (o que a 1.12.0 deixava em disco), com linhas
// em todas as tabelas que o passo 11 altera.
function baseTen(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys=ON');
  const migrator = { db, all: (sql, ...args) => db.prepare(sql).all(...args) };
  db.exec('BEGIN');
  MIGRATIONS.filter(step => step.version <= 10).forEach(step => step.up(migrator));
  db.exec(`PRAGMA user_version=10;
    INSERT INTO principals(id,name,kind,role,created_at,identity_mode) VALUES
      ('admin','Chefe','human','admin',1,'session'),('agente','Agente','agent','observer',2,'durable');
    INSERT INTO rooms(id,title,objective,owner_id,max_turns,max_seconds,max_chars,created_at,updated_at)
      VALUES('sala','Sala','Objetivo','admin',6,600,20000,3,3);
    INSERT INTO members(room_id,principal_id,role) VALUES('sala','agente','speaker');
    INSERT INTO messages(room_id,author_id,body,kind,request_key,created_at) VALUES('sala','admin','Pergunta','question','k1',4);
    INSERT INTO principal_connections(id,principal_id,state,control_hash,session_id,client_kind,server_name,server_ip,
      connected_ip,project_path,profile_label,created_at) VALUES('conexao','agente','active','h1','s1','codex','','','','','',5);
    INSERT INTO response_requests(id,room_id,message_id,recipient_id,state,execution_state,lease_hash,lease_expires,created_at)
      VALUES('pedido','sala',1,'agente','pending','running','hash-da-licenca',9,6);
    INSERT INTO turns(id,room_id,request_message_id,agent_id,state,lease_hash,lease_expires,created_at)
      VALUES('turno','sala',1,'agente','running','hash-do-turno',9,7);
    INSERT INTO room_uploads(id,room_id,author_id,request_key,fingerprint,stage_id,file_id,name,size_bytes,sha256,
      description,version,state,created_at,updated_at,expires_at) VALUES
      ('upload','sala','agente','k2','f','estagio','arquivo','a.txt',1,'${'a'.repeat(64)}','','','published',8,8,9);
    COMMIT;`);
  db.close();
}

test('base 10 dos passos 9 e 10 sobe para 11 em transação, preservando dados e acrescentando o diário', t => {
  const file = scratch(t);
  baseTen(file);
  const before = new DatabaseSync(file),
    tables = userTables(before),
    snapshot = Object.fromEntries(tables.map(table => [table, rows(before, table)]));
  before.close();
  assert.deepEqual(
    newTables.filter(table => tables.includes(table)),
    [],
    'a base 10 não tem tabela do esquema 11',
  );
  const logs = [],
    store = open(file, logs);
  t.after(() => store.close());
  // A 1.16 acrescentou o passo 12 (remoção de trecho); a base 10 sobe direto para a versão atual.
  assert.equal(SCHEMA_VERSION, 12);
  assert.deepEqual(
    MIGRATIONS.map(step => [step.version, step.idempotent]),
    [
      [9, true],
      [10, true],
      [11, true],
      [12, true],
    ],
  );
  assert.equal(store.schemaVersion(), SCHEMA_VERSION);
  assert.deepEqual(logged(logs), [
    { level: 'info', message: 'schema_migrated', from: 10, to: SCHEMA_VERSION, healed: false },
  ]);
  // Linhas antigas: as colunas de antes intactas; as novas com o valor padrão, que não amplia nada.
  for (const table of tables) {
    const after = store.all(`SELECT * FROM "${table}" ORDER BY rowid`);
    assert.equal(after.length, snapshot[table].length, table);
    after.forEach((row, i) => {
      for (const [column, value] of Object.entries(snapshot[table][i])) assert.equal(row[column], value, table);
    });
  }
  const request = store.get('SELECT * FROM response_requests WHERE id=?', 'pedido'),
    turn = store.get('SELECT * FROM turns WHERE id=?', 'turno');
  assert.deepEqual(
    newColumns.response_requests.map(column => request[column]),
    [1, 0, null, null, null, null, 'token', null],
  );
  assert.deepEqual(
    newColumns.turns.map(column => turn[column]),
    [1, 'token', null],
  );
  assert.equal(store.get('SELECT runtime_state FROM principals WHERE id=?', 'agente').runtime_state, 'unknown');
  assert.equal(store.get('SELECT withdrawn_at FROM room_uploads').withdrawn_at, null);
  for (const [table, list] of Object.entries(newColumns))
    for (const column of list) assert(columnsOf(store.db, table).includes(column), `${table}.${column}`);
  for (const table of newTables) assert.equal(store.get(`SELECT COUNT(*) AS n FROM ${table}`).n, 0, table);
  for (const index of newIndexes) assert(schemaObject(store.db, 'index', index), index);
  assert.deepEqual(store.all('PRAGMA foreign_key_check'), []);
  // O backup e o restore-check contam todas as tabelas, inclusive as novas, sem mudança nos scripts.
  const counts = tableCounts(store.db),
    check = checkDatabase(store.db);
  for (const table of newTables) assert.equal(counts[table], 0, table);
  assert.equal(counts.response_requests, 1);
  assert.deepEqual([check.integrityOk, check.foreignKeyViolations, check.userVersion], [true, 0, SCHEMA_VERSION]);
});

test('passo 11 repetido não regrava nada: o boot seguinte não muda o banco nem registra cura', t => {
  const file = scratch(t);
  baseTen(file);
  open(file).close();
  const watcher = new DatabaseSync(file),
    version = () => watcher.prepare('PRAGMA data_version').get().data_version,
    cookie = () => watcher.prepare('PRAGMA schema_version').get().schema_version;
  t.after(() => watcher.close());
  const [data, schema] = [version(), cookie()],
    logs = [];
  for (let boot = 0; boot < 2; boot++) open(file, logs).close();
  assert.deepEqual(logs, [], 'sem migração nem cura, sem registro');
  assert.equal(version(), data, 'nada gravado');
  assert.equal(cookie(), schema, 'nenhum DDL');
  // O passo isolado, chamado de novo dentro de uma transação, também não muda o esquema.
  const store = open(file);
  try {
    store.tx(() => MIGRATIONS.at(-1).up(store));
    assert.equal(store.db.prepare('PRAGMA schema_version').get().schema_version, schema);
  } finally {
    store.close();
  }
});

test('banco atual sem coluna, índice ou gatilho do passo 11 se cura no boot (healed=true)', t => {
  const file = scratch(t);
  baseTen(file);
  open(file).close();
  const damaged = new DatabaseSync(file);
  damaged.exec(`BEGIN; ALTER TABLE room_uploads DROP COLUMN media_type; ALTER TABLE principals DROP COLUMN runtime_reason;
    ALTER TABLE response_requests DROP COLUMN lease_holder; DROP INDEX deliveries_open; DROP INDEX response_requests_deadline;
    DROP TRIGGER execution_events_no_update; DROP TABLE retention_marks; COMMIT;`);
  assert.equal(damaged.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  damaged.close();
  const logs = [],
    store = open(file, logs);
  t.after(() => store.close());
  assert.deepEqual(logged(logs), [
    { level: 'info', message: 'schema_migrated', from: SCHEMA_VERSION, to: SCHEMA_VERSION, healed: true },
  ]);
  assert(columnsOf(store.db, 'room_uploads').includes('media_type'));
  assert(columnsOf(store.db, 'principals').includes('runtime_reason'));
  assert(columnsOf(store.db, 'response_requests').includes('lease_holder'));
  for (const index of ['deliveries_open', 'response_requests_deadline']) assert(schemaObject(store.db, 'index', index));
  assert(schemaObject(store.db, 'trigger', 'execution_events_no_update'));
  assert(schemaObject(store.db, 'table', 'retention_marks'));
  assert.equal(store.get('SELECT lease_holder FROM response_requests WHERE id=?', 'pedido').lease_holder, null);
});

// Índices da 1.13.1 no passo 11 (sem subir a versão): uma base 11 gravada pela 1.13.0, sem eles,
// os ganha ao abrir, com o registro de cura; a poda de tentativas passa a usar o de attempt_id.
const indexes1131 = ['delivery_transitions_attempt', 'deliveries_created', 'delivery_attempts_started'];
test('base atual sem os índices da 1.13.1 os ganha ao abrir (healed=true), e a poda de tentativas usa attempt_id', t => {
  const file = scratch(t);
  baseTen(file);
  open(file).close();
  const old = new DatabaseSync(file);
  for (const index of indexes1131) old.exec(`DROP INDEX ${index}`);
  for (const index of indexes1131) assert(!schemaObject(old, 'index', index), index);
  old.close();
  const logs = [],
    store = open(file, logs);
  t.after(() => store.close());
  assert.equal(store.schemaVersion(), SCHEMA_VERSION, 'a versão não sobe');
  assert.deepEqual(logged(logs), [
    { level: 'info', message: 'schema_migrated', from: SCHEMA_VERSION, to: SCHEMA_VERSION, healed: true },
  ]);
  for (const index of indexes1131) assert(schemaObject(store.db, 'index', index), index);
  // ON DELETE SET NULL da tentativa apagada: a busca das transições dela vai pelo índice.
  const plan = store.all('EXPLAIN QUERY PLAN UPDATE delivery_transitions SET attempt_id=NULL WHERE attempt_id=?', 'x');
  assert(
    plan.some(row => /USING (COVERING )?INDEX delivery_transitions_attempt/.test(row.detail)),
    JSON.stringify(plan),
  );
  // Linha horária: o que foi criado na última hora sai pelos índices de tempo.
  for (const [sql, index] of [
    ['SELECT COUNT(*) FROM deliveries WHERE queued_at>?', 'deliveries_created'],
    ['SELECT COUNT(*) FROM delivery_attempts WHERE started_at>?', 'delivery_attempts_started'],
  ]) {
    const rows = store.all('EXPLAIN QUERY PLAN ' + sql, 0);
    assert(
      rows.some(row => new RegExp(`USING (COVERING )?INDEX ${index}`).test(row.detail)),
      JSON.stringify(rows),
    );
  }
});

test('user_version=10 sobre a base atual volta à versão atual sem perder o diário (retrocesso C e volta)', t => {
  const file = scratch(t);
  baseTen(file);
  const store = open(file);
  store.run(
    `INSERT INTO delivery_consumers(id,principal_id,connection_id,connection_generation,name,kind,created_at,updated_at)
     VALUES('consumidor','agente','conexao',1,'codex:principal','codex',?,?)`,
    NOW,
    NOW,
  );
  store.run(
    `INSERT INTO deliveries(id,consumer_id,event_key,event,room_id,response_request_id,dispatch_seq,reference,state,
     state_reason,queued_at,updated_at) VALUES('entrega','consumidor','response:pedido:1','response_requested','sala',
     'pedido',1,'{}','uncertain','lease_expired',?,?)`,
    NOW,
    NOW,
  );
  store.run(
    `INSERT INTO execution_events(job_type,job_id,room_id,action,to_connection_id,to_generation,dispatch_seq,created_at)
     VALUES('response_request','pedido','sala','assigned','conexao',1,1,?)`,
    NOW,
  );
  store.run("UPDATE response_requests SET dispatch_seq=2,lease_mode='token' WHERE id='pedido'");
  const tables = userTables(store.db),
    snapshot = Object.fromEntries(tables.map(table => [table, rows(store.db, table)]));
  store.close();
  const rollback = new DatabaseSync(file);
  rollback.exec('PRAGMA user_version=10');
  rollback.close();
  const logs = [],
    reopened = open(file, logs);
  t.after(() => reopened.close());
  assert.equal(reopened.schemaVersion(), SCHEMA_VERSION);
  assert.deepEqual(logged(logs), [
    { level: 'info', message: 'schema_migrated', from: 10, to: SCHEMA_VERSION, healed: false },
  ]);
  for (const table of tables) assert.deepEqual(rows(reopened.db, table), snapshot[table], table);
});

test('esquema futuro (atual + 1) é recusado antes de qualquer escrita, inclusive do modo WAL', t => {
  const file = scratch(t),
    db = new DatabaseSync(file);
  db.exec(`CREATE TABLE marcador(valor TEXT); PRAGMA user_version=${SCHEMA_VERSION + 1};`);
  db.close();
  assert.throws(
    () => open(file),
    error => error.status === 503 && error.message === 'Esta versão não abre um esquema de dados mais recente.',
  );
  const after = new DatabaseSync(file);
  t.after(() => after.close());
  assert.equal(after.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  assert.equal(after.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION + 1);
  assert.deepEqual(userTables(after), ['marcador']);
});

test('execution_events é só de inserção: UPDATE e DELETE recusados pelo banco', t => {
  const file = scratch(t);
  baseTen(file);
  const store = open(file);
  t.after(() => store.close());
  store.run(
    `INSERT INTO execution_events(job_type,job_id,room_id,action,dispatch_seq,reason,created_at)
     VALUES('turn','turno','sala','reopened',2,'motivo',?)`,
    NOW,
  );
  for (const sql of ["UPDATE execution_events SET reason='outro'", 'DELETE FROM execution_events'])
    assert.throws(() => store.run(sql), /auditoria somente inserção: execution_events/, sql);
  assert.equal(store.get('SELECT reason FROM execution_events').reason, 'motivo');
});

test('restrições do diário: aceite com evidência, uma tentativa aberta, nome por vínculo e geração com conexão', t => {
  const file = scratch(t);
  baseTen(file);
  const store = open(file);
  t.after(() => store.close());
  const consumer = (id, name, connection = null) =>
    store.run(
      `INSERT INTO delivery_consumers(id,principal_id,connection_id,connection_generation,name,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?)`,
      id,
      'agente',
      connection,
      connection ? 1 : null,
      name,
      NOW,
      NOW,
    );
  consumer('c1', 'inbox');
  consumer('c2', 'inbox', 'conexao');
  assert.throws(() => consumer('c3', 'inbox'), /UNIQUE/, 'mesmo nome no mesmo vínculo');
  assert.throws(
    () =>
      store.run(
        `INSERT INTO delivery_consumers(id,principal_id,connection_id,name,created_at,updated_at)
         VALUES('c4','agente','conexao','outro',?,?)`,
        NOW,
        NOW,
      ),
    /CHECK/,
    'conexão sem geração',
  );
  const delivery = (id, state, evidence = null, acceptedAt = null) =>
    store.run(
      `INSERT INTO deliveries(id,consumer_id,event_key,event,reference,state,evidence,accepted_at,queued_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      id,
      'c1',
      'message:' + id,
      'mention',
      '{}',
      state,
      evidence,
      acceptedAt,
      NOW,
      NOW,
    );
  delivery('d1', 'queued');
  assert.throws(() => delivery('d2', 'accepted'), /CHECK/, 'aceite sem evidência');
  assert.throws(() => delivery('d3', 'accepted', 'runtime_ack'), /CHECK/, 'aceite sem instante');
  assert.throws(() => delivery('d4', 'queued', 'lido'), /CHECK/, 'evidência fora da lista');
  delivery('d5', 'accepted', 'local_write', NOW);
  const attempt = id =>
    store.run(
      `INSERT INTO delivery_attempts(id,consumer_id,holder_key,instance_id,state,item_count,started_at,lease_expires_at)
       VALUES(?,'c1','portador','instancia','open',1,?,?)`,
      id,
      NOW,
      NOW + 120000,
    );
  attempt('a1');
  assert.throws(() => attempt('a2'), /UNIQUE/, 'no máximo uma tentativa aberta por consumidor');
  store.run("INSERT INTO delivery_attempt_items(attempt_id,delivery_id,position) VALUES('a1','d1',0)");
  store.run(
    "INSERT INTO delivery_transitions(delivery_id,attempt_id,from_state,to_state,created_at) VALUES('d1','a1','queued','dispatching',?)",
    NOW,
  );
  // Apagar a entrega leva os itens e as transições; a tentativa fica para a retenção.
  store.run("DELETE FROM deliveries WHERE id='d1'");
  assert.equal(store.get('SELECT COUNT(*) AS n FROM delivery_attempt_items').n, 0);
  assert.equal(store.get('SELECT COUNT(*) AS n FROM delivery_transitions').n, 0);
  assert.equal(store.get('SELECT COUNT(*) AS n FROM delivery_attempts').n, 1);
});
