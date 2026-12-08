// Revisão do Store (2026-11-02): conversão de sala livre, retenção, escada de
// migrações, auditoria administrativa, convites e caminhos quentes sem N+1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Store, SCHEMA_VERSION, MIGRATIONS, assertMigrationLadder, digest } from '../src/store.mjs';

const HOUR = 3600000,
  DAY = 24 * HOUR;
const denied = (fn, status, pattern) =>
  assert.throws(fn, error => error.status === status && (!pattern || pattern.test(error.message)));

function fixture(t, { disk = false, eventRetentionDays } = {}) {
  let now = 1000000;
  const dir = disk ? mkdtempSync(join(tmpdir(), 'smartme-store-review-')) : null,
    file = disk ? join(dir, 'review.sqlite') : ':memory:';
  const logs = [];
  const store = new Store(file, {
    clock: () => now,
    log: entry => logs.push(entry),
    ...(eventRetentionDays ? { eventRetentionDays } : {}),
  });
  t.after(() => {
    try {
      store.close();
    } catch {
      // O teste já fechou o banco para reabri-lo.
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", now);
  const admin = store.principal('admin');
  const issued = {};
  const agent = (name, extra = {}) => {
    const out = store.createPrincipal(admin, { name, ...extra });
    issued[name] = out.token;
    return store.authenticateToken(out.token);
  };
  const [p, q, r] = ['Codex A', 'Claude B', 'Grok C'].map(name => agent(name));
  const human = store.principal(
    store.createPrincipal(admin, { name: 'Pessoa', kind: 'human', username: 'pessoa' }, 'hash-de-senha-secreto')
      .participant.id,
  );
  const post = (author, room, extra = {}) =>
    store.postMessage(author, room.id, { body: 'Mensagem de ' + author.name, request_key: randomUUID(), ...extra });
  return {
    store,
    file,
    dir,
    logs,
    admin,
    p,
    q,
    r,
    human,
    issued,
    agent,
    post,
    now: () => now,
    advance: ms => (now += ms),
  };
}
// Publica n mensagens livres alternando autores, respeitando os limites por minuto.
function fill(f, room, n, body = null) {
  const authors = [f.admin, f.p, f.q, f.r];
  for (let i = 0; i < n; i++) {
    f.advance(2000);
    f.post(authors[i % authors.length], room, body ? { body } : {});
  }
}
const freeRoom = (f, actor = f.admin, extra = {}) =>
  f.store.createRoom(actor, {
    title: 'Chat livre',
    objective: 'Conversa sem teto',
    participation_mode: 'open',
    max_seconds: 10800,
    participants: [f.p.id, f.q.id, f.r.id].filter(id => actor.id === f.admin.id || id !== actor.id),
    ...extra,
  });

test('admin converte sala livre longa em bounded zerando contadores e declara isso na resposta', t => {
  const f = fixture(t),
    room = freeRoom(f);
  fill(f, room, 51);
  const before = f.store.get('SELECT turn_count,chars_used FROM rooms WHERE id=?', room.id);
  assert.equal(before.turn_count, 51);
  const out = f.store.configureRoom(f.admin, room.id, { limit_policy: 'bounded', max_turns: 10 });
  assert.equal(out.limit_policy, 'bounded');
  assert.equal(out.max_turns, 10);
  assert.equal(out.turn_count, 0);
  assert.equal(out.chars_used, 0);
  assert.deepEqual(out.counters_reset, { turn_count: 51, chars_used: before.chars_used });
  const entry = f.store.adminAuditLog(f.admin, { limit: 1 }).entries[0];
  assert.equal(entry.action, 'configure_room');
  assert.deepEqual(entry.details.counters_reset, { turn_count: 51, chars_used: before.chars_used });
  // Configuração seguinte não volta a zerar nem declara reinício.
  assert.equal(f.store.configureRoom(f.admin, room.id, { max_turns: 12 }).counters_reset, null);
});

test('admin zera também o texto acima do teto de 200000 caracteres ao limitar a sala', t => {
  const f = fixture(t),
    room = freeRoom(f);
  fill(f, room, 13, 'x'.repeat(16000));
  assert(f.store.get('SELECT chars_used FROM rooms WHERE id=?', room.id).chars_used > 200000);
  const out = f.store.configureRoom(f.admin, room.id, { limit_policy: 'bounded', max_chars: 4000 });
  assert.equal(out.chars_used, 0);
  assert.equal(out.counters_reset.turn_count, 13);
});

test('agente criador não zera contadores e recebe 409 claro quando passam do teto possível', t => {
  const f = fixture(t);
  f.store.updatePrincipal(f.admin, f.p.id, { can_create_rooms: true, allowed_invites: [f.q.id, f.r.id] });
  const room = freeRoom(f, f.p);
  assert.equal(room.limit_policy, 'time_only');
  fill(f, room, 51);
  denied(
    () => f.store.configureRoom(f.p, room.id, { limit_policy: 'bounded', max_turns: 50 }),
    409,
    /administrador humano/,
  );
  assert.equal(f.store.get('SELECT limit_policy,turn_count FROM rooms WHERE id=?', room.id).turn_count, 51);
  const small = freeRoom(f, f.p, { title: 'Pequena' });
  fill(f, small, 4);
  const out = f.store.configureRoom(f.p, small.id, { limit_policy: 'bounded', max_turns: 10 });
  assert.equal(out.counters_reset, null);
  assert.equal(out.turn_count, 4, 'o agente não reinicia a contagem alternando a política');
  denied(() => f.store.configureRoom(f.p, small.id, { limit_policy: 'bounded', max_turns: 3 }), 400);
});

test('agente criador também recebe 409 quando o texto livre passa de 200000 caracteres', t => {
  const f = fixture(t);
  f.store.updatePrincipal(f.admin, f.p.id, { can_create_rooms: true, allowed_invites: [f.q.id, f.r.id] });
  const room = freeRoom(f, f.p);
  fill(f, room, 13, 'y'.repeat(16000));
  denied(() => f.store.configureRoom(f.p, room.id, { limit_policy: 'bounded', max_turns: 20 }), 409, /200000/);
});

test('retenção poda históricos vencidos, preserva aprovados e nunca toca auditoria', t => {
  const f = fixture(t),
    { store } = f;
  const durable = store.createPrincipal(f.admin, { name: 'Permanente', identity_mode: 'durable' }).participant;
  const joinTokens = [0, 1, 2].map(() => randomBytes(32).toString('base64url'));
  const joins = joinTokens.map((token, i) => store.requestJoin(token, { name: 'Pedido ' + i }, '192.0.2.' + (i + 1)));
  store.decideJoin(f.admin, joins[0].id, { action: 'approve' });
  store.decideJoin(f.admin, joins[1].id, { action: 'reject' });
  const connection = token =>
    store.requestConnection(token, { principal_id: durable.id, session_id: randomUUID() }, '127.0.0.1');
  const connectionTokens = [0, 1, 2].map(() => randomBytes(32).toString('base64url'));
  const requests = connectionTokens.map(connection);
  store.decideConnectionRequest(f.admin, requests[0].id, { action: 'approve' });
  store.decideConnectionRequest(f.admin, requests[1].id, { action: 'reject' });
  store.updatePrincipal(f.admin, f.p.id, { can_contact: true });
  store.updatePrincipal(f.admin, f.q.id, { can_contact: true });
  store.sendDirectMessage(f.p, { recipient_id: f.q.id, body: 'Privada', request_key: randomUUID() });
  store.auditDirectThreads(f.admin);
  store.addSession(f.admin);
  store.run('INSERT INTO turn_usage(agent_id,created_at) VALUES(?,?)', f.p.id, f.now());
  const audits = ['connection_audit', 'direct_audit_access', 'admin_audit'].map(
    table => store.get(`SELECT COUNT(*) AS n FROM ${table}`).n,
  );
  assert(audits.every(n => n > 0));
  // 47 h: nada vence; o turno recente fica.
  f.advance(47 * HOUR);
  assert.deepEqual(store.retention(), {
    // Passo do diário (1.13.1): nenhuma incerteza de consumidor parado a abandonar.
    deliveries_abandoned: 0,
    turn_usage: 0,
    events: 0,
    sessions: 1,
    private_events: 0,
    join_requests: 0,
    connection_requests: 0,
    // Regras do diário de entregas (1.13): nada a podar nesta base.
    deliveries: 0,
    delivery_attempts: 0,
    delivery_consumers: 0,
    request_outcomes: 0,
    more: false,
  });
  f.advance(2 * HOUR);
  const recentEvents = store.get('SELECT COUNT(*) AS n FROM events').n;
  assert.equal(store.retention().turn_usage, 1);
  // Pedidos expirados/recusados só saem 30 dias depois do vencimento.
  f.advance(31 * DAY);
  store.run('INSERT INTO events(room_id,type,created_at) VALUES(NULL,?,?)', 'participants', f.now());
  const out = store.retention();
  assert.equal(out.events, recentEvents, 'eventos com mais de 30 dias saem; o recente fica');
  assert.equal(out.join_requests, 2);
  assert.equal(out.connection_requests, 2);
  assert.equal(out.private_events, 0);
  assert.deepEqual(
    store.all('SELECT state FROM join_requests').map(row => row.state),
    ['approved'],
  );
  assert.deepEqual(
    store.all('SELECT state FROM connection_requests').map(row => row.state),
    ['approved'],
  );
  assert.equal(store.joinStatus(joinTokens[0]).status, 'approved');
  f.advance(60 * DAY);
  assert.equal(store.retention().private_events, 1);
  assert.equal(store.get('SELECT COUNT(*) AS n FROM direct_messages').n, 1, 'a mensagem direta continua');
  assert.deepEqual(
    ['connection_audit', 'direct_audit_access', 'admin_audit'].map(
      table => store.get(`SELECT COUNT(*) AS n FROM ${table}`).n,
    ),
    audits,
  );
});

test('retenção de eventos é configurável no construtor e aceita instante explícito', t => {
  const f = fixture(t, { eventRetentionDays: 7 }),
    { store } = f;
  const base = store.get('SELECT COUNT(*) AS n FROM events').n;
  assert(base > 0);
  store.run('INSERT INTO events(room_id,type,created_at) VALUES(NULL,?,?)', 'participants', f.now() + 6 * DAY);
  assert.equal(store.retention({ now: f.now() + 7 * DAY + 1 }).events, base);
  assert.equal(store.get('SELECT COUNT(*) AS n FROM events').n, 1);
  assert.throws(
    () => new Store(':memory:', { eventRetentionDays: 0 }),
    error => error.status === 400,
  );
});

test('banco versão 9 sobe para 10 em transação, preservando dados e credenciais', t => {
  const f = fixture(t, { disk: true });
  const room = freeRoom(f);
  f.post(f.admin, room);
  f.store.close();
  const legacy = new DatabaseSync(f.file);
  legacy.exec(`DROP TABLE admin_audit; DROP TABLE room_uploads;
    DROP INDEX turn_usage_agent; DROP INDEX messages_author; DROP INDEX members_principal; DROP INDEX sessions_principal;
    PRAGMA user_version=9;`);
  const tables = legacy
    .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map(row => row.name);
  const snapshot = Object.fromEntries(
    tables.map(name => [name, legacy.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]),
  );
  legacy.close();
  const logs = [];
  const upgraded = new Store(f.file, { clock: f.now, log: entry => logs.push(entry) });
  t.after(() => upgraded.close());
  assert.equal(upgraded.schemaVersion(), SCHEMA_VERSION);
  assert.deepEqual(
    logs.map(({ ms: _ms, ...entry }) => entry),
    [{ level: 'info', message: 'schema_migrated', from: 9, to: SCHEMA_VERSION, healed: false }],
  );
  assert(Number.isSafeInteger(logs[0].ms) && logs[0].ms >= 0);
  for (const name of tables) assert.deepEqual(upgraded.all(`SELECT * FROM "${name}" ORDER BY rowid`), snapshot[name]);
  assert.deepEqual(upgraded.all('PRAGMA foreign_key_check'), [], 'nenhuma referência órfã depois da migração');
  for (const index of ['turn_usage_agent', 'messages_author', 'members_principal', 'sessions_principal'])
    assert(upgraded.get("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?", index), index);
  assert.equal(upgraded.get('SELECT COUNT(*) AS n FROM admin_audit').n, 0);
  assert.equal(upgraded.get('SELECT COUNT(*) AS n FROM room_uploads').n, 0);
  const p = upgraded.authenticateToken(f.issued['Codex A']);
  assert.equal(upgraded.roomDetail(p, room.id).messages.length, 1);
});

test('banco que declara versão 9 ou 10 mas perdeu índice ou coluna da base é corrigido no boot', t => {
  const f = fixture(t, { disk: true }),
    room = freeRoom(f);
  f.post(f.admin, room);
  f.store.close();
  const exists = (db, sql, ...args) => !!db.prepare(sql).get(...args);
  const index = (db, name) => exists(db, "SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?", name),
    column = (db, table, name) =>
      db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .some(row => row.name === name);
  for (const declared of [9, SCHEMA_VERSION]) {
    const damaged = new DatabaseSync(f.file);
    damaged.exec(`DROP INDEX turns_agent; DROP INDEX events_room; DROP INDEX members_principal;
      ALTER TABLE messages DROP COLUMN artifact_review; PRAGMA user_version=${declared};`);
    assert(!index(damaged, 'turns_agent') && !column(damaged, 'messages', 'artifact_review'));
    damaged.close();
    const logs = [];
    const healed = new Store(f.file, { clock: f.now, log: entry => logs.push(entry) });
    try {
      assert.equal(healed.schemaVersion(), SCHEMA_VERSION);
      assert.deepEqual(
        logs.map(({ ms: _ms, ...entry }) => entry),
        [
          {
            level: 'info',
            message: 'schema_migrated',
            from: declared,
            to: SCHEMA_VERSION,
            healed: declared === SCHEMA_VERSION,
          },
        ],
        'a cura registra só metadados',
      );
      for (const name of ['turns_agent', 'events_room', 'members_principal']) assert(index(healed.db, name), name);
      assert(column(healed.db, 'messages', 'artifact_review'));
      const p = healed.authenticateToken(f.issued['Codex A']);
      assert.equal(healed.roomDetail(p, room.id).messages[0].artifact_review, null);
    } finally {
      healed.close();
    }
  }
});

test('boot no esquema atual não grava nada e esquema futuro é recusado antes de qualquer escrita', t => {
  const f = fixture(t, { disk: true });
  f.store.close();
  const watcher = new DatabaseSync(f.file),
    version = () => watcher.prepare('PRAGMA data_version').get().data_version;
  const before = version(),
    logs = [];
  assert.deepEqual(
    f.logs.map(entry => [entry.message, entry.from, entry.to, entry.healed]),
    [['schema_migrated', 0, SCHEMA_VERSION, false]],
    'o banco novo registra a criação do esquema',
  );
  const reopened = new Store(f.file, { log: entry => logs.push(entry) });
  assert.equal(version(), before, 'abrir um banco já migrado não regrava user_version nem DDL');
  assert.deepEqual(logs, [], 'sem migração nem cura, sem registro');
  assert.equal(reopened.schemaVersion(), SCHEMA_VERSION);
  reopened.close();
  watcher.close();
  const future = join(f.dir, 'future.sqlite'),
    db = new DatabaseSync(future);
  db.exec(`CREATE TABLE marker(value TEXT); PRAGMA user_version=${SCHEMA_VERSION + 1};`);
  db.close();
  denied(() => new Store(future), 503);
  const after = new DatabaseSync(future);
  try {
    assert.equal(after.prepare('PRAGMA journal_mode').get().journal_mode, 'delete', 'nem o modo WAL é ativado');
    assert.equal(after.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION + 1);
  } finally {
    after.close();
  }
});

test('auditoria administrativa registra ações sem segredos, pagina por id e é só do admin humano', t => {
  const f = fixture(t),
    { store } = f;
  const temp = store.createPrincipal(f.admin, { name: 'Sessão temporária', session_id: randomUUID() });
  store.updatePrincipal(f.admin, f.p.id, {
    name: 'Codex Renomeado',
    can_create_rooms: true,
    allowed_invites: [f.q.id],
    server_ip: '203.0.113.3',
  });
  const rotated = store.rotateToken(f.admin, f.q.id).token;
  const joinToken = randomBytes(32).toString('base64url'),
    join = store.requestJoin(joinToken, { name: 'Novo agente' }, '192.0.2.9');
  const room = store.createRoom(f.admin, {
    title: 'Sala auditada',
    objective: 'Segredo do objetivo',
    participants: [],
  });
  store.decideJoin(f.admin, join.id, { action: 'approve', rooms: [{ room_id: room.id, role: 'observer' }] });
  store.setMember(f.admin, room.id, f.r.id, 'speaker');
  store.control(f.admin, room.id, 'pause');
  store.control(f.admin, room.id, 'resume');
  store.configureRoom(f.admin, room.id, { objective: 'Outro objetivo sigiloso', max_turns: 9 });
  store.createRoom(store.principal(f.p.id), { title: 'Sala do agente', objective: 'Rotina', participants: [] });
  store.closeSession(store.authenticateToken(temp.token));
  const all = store.adminAuditLog(f.admin, { limit: 100 }).entries;
  assert.deepEqual(
    all.map(entry => entry.action),
    [
      'close_session',
      'configure_room',
      'resume_room',
      'pause_room',
      'set_member',
      'approve_join',
      'create_room',
      'rotate_token',
      'update_principal',
      'create_principal',
      'create_principal',
      'create_principal',
      'create_principal',
      'create_principal',
    ],
  );
  assert(all.every((entry, i) => i === 0 || entry.id < all[i - 1].id));
  const byAction = action => all.find(entry => entry.action === action);
  assert.deepEqual(Object.keys(byAction('set_member')).sort(), [
    'action',
    'actor_id',
    'actor_name',
    'created_at',
    'details',
    'id',
    'room_id',
    'target_id',
    'target_type',
  ]);
  assert.equal(byAction('rotate_token').actor_name, 'Admin');
  assert.equal(byAction('rotate_token').target_id, f.q.id);
  assert.deepEqual(byAction('update_principal').details.fields.sort(), [
    'allowed_invites',
    'can_create_rooms',
    'name',
    'server_ip',
  ]);
  assert.equal(byAction('update_principal').details.values.name, 'Codex Renomeado');
  assert(!('server_ip' in byAction('update_principal').details.values), 'IP informado entra só como nome de campo');
  assert.deepEqual(byAction('set_member').details, { role: 'speaker', previous_role: null });
  assert.equal(byAction('set_member').room_id, room.id);
  assert.equal(byAction('approve_join').target_id, join.id);
  assert.deepEqual(byAction('approve_join').details.rooms, [{ room_id: room.id, role: 'observer' }]);
  assert.deepEqual(byAction('configure_room').details.fields.sort(), ['max_turns', 'objective']);
  assert.equal(byAction('close_session').actor_id, temp.participant.id);
  assert(!all.some(entry => entry.details.title === 'Sala do agente'), 'criação por agente não é auditada');
  const serialized = JSON.stringify(all);
  for (const secret of [
    rotated,
    digest(rotated),
    joinToken,
    digest(joinToken),
    temp.token,
    f.issued['Codex A'],
    'hash-de-senha-secreto',
    'Segredo do objetivo',
    'Outro objetivo sigiloso',
    '203.0.113.3',
  ])
    assert(!serialized.includes(secret), 'auditoria não contém ' + secret.slice(0, 8));
  const first = store.adminAuditLog(f.admin, { limit: 3 });
  assert.deepEqual(
    first.entries.map(entry => entry.id),
    all.slice(0, 3).map(entry => entry.id),
  );
  assert.equal(first.next_before_id, all[2].id);
  const second = store.adminAuditLog(f.admin, { before_id: first.next_before_id, limit: 100 });
  assert.deepEqual(
    second.entries.map(entry => entry.id),
    all.slice(3).map(entry => entry.id),
  );
  assert.equal(second.next_before_id, null);
  assert.equal(store.adminAuditLog(f.admin).entries.length, all.length, 'limite padrão 50 cobre esta página');
  denied(() => store.adminAuditLog(f.admin, { limit: 101 }), 400);
  denied(() => store.adminAuditLog(f.admin, { before_id: 0 }), 400);
  denied(() => store.adminAuditLog(f.admin, { cursor: 1 }), 400);
  denied(() => store.adminAuditLog(store.authenticateToken(f.issued['Grok C']), {}), 403);
  denied(() => store.adminAuditLog(f.human, {}), 403);
});

test('histórico de acesso à auditoria de DMs é paginado e restrito ao admin humano', t => {
  const f = fixture(t),
    { store } = f;
  for (const agent of [f.p, f.q]) store.updatePrincipal(f.admin, agent.id, { can_contact: true });
  store.sendDirectMessage(f.p, { recipient_id: f.q.id, body: 'Privada', request_key: randomUUID() });
  store.auditDirectThreads(f.admin, { limit: 5 });
  store.auditDirectMessages(f.admin, { participant_a: f.p.id, participant_b: f.q.id, limit: 7 });
  const log = store.directAuditAccessLog(f.admin, { limit: 1 });
  assert.equal(log.entries.length, 1);
  assert.deepEqual(log.entries[0], {
    id: log.entries[0].id,
    actor_id: 'admin',
    actor_name: 'Admin',
    action: 'messages',
    participant_a: f.p.id,
    participant_b: f.q.id,
    cursor: 0,
    limit_count: 7,
    created_at: f.now(),
  });
  assert.equal(log.next_before_id, log.entries[0].id);
  const rest = store.directAuditAccessLog(f.admin, { before_id: log.next_before_id });
  assert.deepEqual(
    rest.entries.map(entry => [entry.action, entry.participant_a, entry.limit_count]),
    [['threads', null, 5]],
  );
  assert.equal(rest.next_before_id, null);
  denied(() => store.directAuditAccessLog(f.p, {}), 403);
  denied(() => store.directAuditAccessLog(f.human, {}), 403);
});

test('convite recusado explica o motivo mantendo o status e sem revelar destinatários fora da lista', t => {
  const f = fixture(t),
    { store } = f;
  const outsider = f.agent('Fora da lista'),
    revokedOutsider = f.agent('Fora e revogado');
  store.updatePrincipal(f.admin, revokedOutsider.id, { enabled: false });
  store.updatePrincipal(f.admin, f.p.id, { can_create_rooms: true, allowed_invites: [f.q.id, f.r.id, f.human.id] });
  const room = store.createRoom(f.p, { title: 'Convites', objective: 'Motivos claros', participation_mode: 'open' });
  const invite = (recipient, extra = {}) =>
    store.inviteToRoom(f.p, {
      room_id: room.id,
      recipient_id: recipient.id ?? recipient,
      role: 'speaker',
      request_key: randomUUID(),
      ...extra,
    });
  denied(() => invite(f.human), 403, /humanos só podem ser convidados como observadores/);
  const permission = /não tem permissão para convidar este participante/;
  denied(() => invite(outsider), 403, permission);
  denied(() => invite(revokedOutsider), 403, permission);
  denied(() => invite(randomUUID()), 403, permission);
  store.updatePrincipal(f.admin, f.r.id, { enabled: false });
  denied(() => invite(f.r), 403, /destinatário está indisponível/);
  store.control(f.admin, room.id, 'pause');
  denied(() => invite(f.q), 409, /pausada/);
  store.control(f.admin, room.id, 'resume');
  store.updatePrincipal(f.admin, f.p.id, { can_create_rooms: false });
  denied(() => invite(f.q), 403, permission);
  store.updatePrincipal(f.admin, f.p.id, { can_create_rooms: true });
  assert.equal(invite(f.q).invitation.state, 'pending');
  store.control(f.admin, room.id, 'close');
  denied(() => invite(f.human, { role: 'observer' }), 409, /encerrada/);
  const hidden = store.createRoom(f.admin, { title: 'Oculta', objective: 'Sem acesso', participants: [f.q.id] });
  store.control(f.admin, hidden.id, 'pause');
  denied(() => invite(f.q, { room_id: hidden.id }), 404, /Sala não encontrada/);
});

test('varredura e convites ociosos não abrem transação de escrita; com prazo vencido a varredura atua', t => {
  const f = fixture(t),
    { store } = f;
  let writes = 0;
  const tx = store.tx.bind(store);
  store.tx = fn => {
    writes++;
    return tx(fn);
  };
  const room = freeRoom(f, f.admin, { max_seconds: 60 });
  writes = 0;
  store.sweep();
  store.privateInbox(f.p, 0);
  store.inbox(f.p, 0);
  store.listInvitations(f.p);
  assert.equal(writes, 0);
  f.post(f.admin, room);
  writes = 0;
  f.advance(61000);
  store.sweep();
  assert.equal(writes, 1);
  assert.equal(store.get('SELECT state FROM rooms WHERE id=?', room.id).state, 'closed');
});

test('inbox consulta salas e pedidos diretamente, sem montar roomList', t => {
  const f = fixture(t),
    { store } = f;
  const room = freeRoom(f);
  const asked = f.post(f.admin, room, { requires_response: true, mentions: [f.p.id], notify: 'mentioned' });
  const bounded = store.createRoom(f.admin, { title: 'Turnos', objective: 'Legado', participants: [f.p.id] });
  store.postMessage(f.admin, bounded.id, {
    body: 'Pergunta direta',
    requires_response: true,
    recipient_id: f.p.id,
    request_key: randomUUID(),
  });
  store.roomList = () => assert.fail('inbox não deve listar salas inteiras');
  const events = store.inbox(f.p, 0).notifications.filter(n => ['turn', 'response_requested'].includes(n.event));
  assert.deepEqual(events.map(n => [n.event, n.room_id]).sort(), [
    ['response_requested', room.id],
    ['turn', bounded.id],
  ]);
  assert.equal(events.find(n => n.event === 'response_requested').message_id, asked.message.id);
});

test('get/all/run reutilizam instruções preparadas e o esquema 10 traz os índices das consultas quentes', t => {
  const f = fixture(t),
    { store } = f;
  let prepared = 0;
  const prepare = store.db.prepare.bind(store.db);
  store.db.prepare = sql => {
    prepared++;
    return prepare(sql);
  };
  for (let i = 0; i < 3; i++) {
    store.get('SELECT id FROM rooms WHERE id=?', 'nenhuma');
    store.all('SELECT id FROM principals WHERE kind=?', 'agent');
    store.run('UPDATE principals SET last_seen_at=last_seen_at WHERE id=?', 'nenhum');
  }
  assert.equal(prepared, 3);
  for (const name of [
    'turn_usage_agent',
    'messages_author',
    'rooms_creator',
    'sessions_principal',
    'members_principal',
    'join_requests_origin',
    'connection_requests_origin',
    'room_uploads_reserved',
    'turns_running',
    'response_requests_running',
    'events_time',
  ])
    assert(store.get("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?", name), name);
  const plan = store
    .all('EXPLAIN QUERY PLAN SELECT created_at FROM turn_usage WHERE agent_id=? ORDER BY created_at DESC LIMIT 1', 'x')
    .map(row => row.detail)
    .join(' ');
  assert.match(plan, /turn_usage_agent/);
});

test('salas de sinais de atividade excluem pausadas, encerradas e vencidas', t => {
  const f = fixture(t),
    { store } = f;
  const active = freeRoom(f, f.admin, { title: 'Ativa' }),
    paused = freeRoom(f, f.admin, { title: 'Pausada' }),
    closed = freeRoom(f, f.admin, { title: 'Encerrada' }),
    expiring = freeRoom(f, f.admin, { title: 'Vence', max_seconds: 30 }),
    fixed = store.createRoom(f.admin, {
      title: 'Fixa',
      objective: 'Sem prazo',
      room_type: 'fixed',
      participants: [f.p.id],
    });
  store.control(f.admin, paused.id, 'pause');
  store.control(f.admin, closed.id, 'close');
  f.post(f.admin, expiring);
  store.tx = () => assert.fail('a consulta não varre nem grava');
  f.advance(31000);
  const expected = [active.id, fixed.id].sort();
  assert.deepEqual(store.activitySignals.rooms(f.admin), expected);
  assert.deepEqual(store.activitySignals.rooms(f.p), expected);
  assert.deepEqual(store.activitySignals.rooms(f.q), [active.id]);
});

test('escada de migrações é contígua a partir de 9 e termina em SCHEMA_VERSION; forma inválida é recusada', () => {
  assert.deepEqual(
    MIGRATIONS.map(step => step.version),
    Array.from({ length: SCHEMA_VERSION - 8 }, (_, i) => 9 + i),
  );
  assert(MIGRATIONS.every(step => typeof step.up === 'function' && Object.isFrozen(step)));
  assert(Object.isFrozen(MIGRATIONS));
  const up = () => {};
  assert.doesNotThrow(() => assertMigrationLadder(MIGRATIONS));
  for (const [steps, target] of [
    [[], SCHEMA_VERSION],
    [[{ version: 10, up }], 10],
    [
      [
        { version: 9, up },
        { version: 11, up },
      ],
      11,
    ],
    [
      [
        { version: 9, up },
        { version: 10, up },
      ],
      11,
    ],
    [
      [
        { version: 9, up },
        { version: 10, up },
        { version: 11, up },
      ],
      10,
    ],
    [[{ version: 9, up: null }], 9],
  ])
    assert.throws(() => assertMigrationLadder(steps, target), /Escada de migrações inválida/);
});

test('auditorias recusam UPDATE e DELETE no próprio banco e a retenção segue funcionando', t => {
  const f = fixture(t),
    { store } = f;
  const durable = store.createPrincipal(f.admin, { name: 'Permanente', identity_mode: 'durable' }).participant;
  const request = store.requestConnection(
    randomBytes(32).toString('base64url'),
    { principal_id: durable.id, session_id: randomUUID() },
    '127.0.0.1',
  );
  store.decideConnectionRequest(f.admin, request.id, { action: 'approve' });
  store.auditDirectThreads(f.admin);
  for (const table of ['admin_audit', 'direct_audit_access', 'connection_audit']) {
    const rows = store.get(`SELECT COUNT(*) AS n FROM ${table}`).n;
    assert(rows > 0, table);
    assert.throws(() => store.run(`UPDATE ${table} SET created_at=0`), /auditoria somente inserção/);
    assert.throws(() => store.run(`DELETE FROM ${table}`), /auditoria somente inserção/);
    assert.throws(() => store.db.exec(`DELETE FROM ${table} WHERE id=1`), /auditoria somente inserção/);
    assert.equal(store.get(`SELECT COUNT(*) AS n FROM ${table}`).n, rows);
  }
  f.advance(400 * DAY);
  const out = store.retention();
  assert.equal(out.more, false);
  assert(out.events > 0 && out.connection_requests === 0);
  f.store.updatePrincipal(f.admin, f.p.id, { can_contact: true });
  assert.equal(store.adminAuditLog(f.admin, { limit: 1 }).entries[0].action, 'update_principal');
});

test('agente criador não renova o prazo além de 3 h desde o início por duração ou prorrogação', t => {
  const f = fixture(t),
    { store } = f;
  store.updatePrincipal(f.admin, f.p.id, { can_create_rooms: true, allowed_invites: [f.q.id] });
  const room = store.createRoom(f.p, {
    title: 'Prazo do agente',
    objective: 'Sem renovação infinita',
    participation_mode: 'open',
    max_seconds: 3600,
    participants: [f.q.id],
  });
  f.post(f.p, room);
  const start = f.now(),
    cap = start + 10800 * 1000,
    deadline = () => store.get('SELECT deadline FROM rooms WHERE id=?', room.id).deadline;
  assert.equal(deadline(), start + 3600 * 1000);
  // Dentro do total de 3 h: prorrogar e redefinir a duração funcionam.
  store.configureRoom(f.p, room.id, { extend_seconds: 3600 });
  assert.equal(deadline(), start + 7200 * 1000);
  f.advance(3600 * 1000);
  store.configureRoom(f.p, room.id, { max_seconds: 7200 });
  assert.equal(deadline(), cap);
  // Repetir a duração máxima mais tarde empurraria o prazo para além do total.
  f.advance(1800 * 1000);
  const before = store.get('SELECT * FROM rooms WHERE id=?', room.id);
  denied(() => store.configureRoom(f.p, room.id, { max_seconds: 10800 }), 400, /3 horas desde o início/);
  assert.deepEqual(store.get('SELECT * FROM rooms WHERE id=?', room.id), before, 'a recusa não altera a sala');
  store.configureRoom(f.p, room.id, { max_seconds: 60 });
  denied(() => store.configureRoom(f.p, room.id, { extend_seconds: 7200 }), 400, /3 horas desde o início/);
  assert.equal(deadline(), f.now() + 60 * 1000);
  store.configureRoom(f.p, room.id, { extend_seconds: 3600 });
  assert(deadline() <= cap, 'prorrogação dentro do total continua aceita');
  // Converter para time_only continua permitido, mas o teto de tempo vale igual.
  store.configureRoom(f.p, room.id, { limit_policy: 'time_only' });
  denied(() => store.configureRoom(f.p, room.id, { max_seconds: 10800 }), 400, /3 horas/);
  // O administrador humano não tem esse teto.
  const admin = store.configureRoom(f.admin, room.id, { extend_seconds: 86400 });
  assert(admin.deadline > cap);
  // Com o prazo do admin já além do total, o agente só pode encurtá-lo.
  denied(() => store.configureRoom(f.p, room.id, { extend_seconds: 60 }), 400, /Duração fora do limite autorizado/);
  assert.equal(store.configureRoom(f.p, room.id, { max_seconds: 600 }).deadline, f.now() + 600 * 1000);
  // Sala ainda não iniciada: sem prazo corrente, a duração só fica registrada.
  const fresh = store.createRoom(f.p, {
    title: 'Ainda não iniciada',
    objective: 'Prazo nasce no primeiro envio',
    participation_mode: 'open',
    participants: [f.q.id],
  });
  assert.equal(store.configureRoom(f.p, fresh.id, { max_seconds: 10800 }).deadline, null);
});

test('retenção apaga em lotes, uma transação por tabela, e sinaliza more até esgotar', t => {
  const f = fixture(t),
    { store } = f;
  store.run('DELETE FROM events');
  const old = f.now() - 3 * DAY;
  for (let i = 0; i < 12; i++) store.run('INSERT INTO turn_usage(agent_id,created_at) VALUES(?,?)', f.p.id, old - i);
  for (let i = 0; i < 5; i++)
    store.run("INSERT INTO events(room_id,type,created_at) VALUES(NULL,'participants',?)", old - 40 * DAY);
  store.run('INSERT INTO turn_usage(agent_id,created_at) VALUES(?,?)', f.p.id, f.now());
  let writes = 0;
  const tx = store.tx.bind(store);
  store.tx = fn => {
    writes++;
    return tx(fn);
  };
  const first = store.retention({ batchSize: 5 });
  assert.equal(writes, 11, 'uma transação por tabela em cada chamada (6 de sempre e 4 do diário) e o passo do diário');
  assert.deepEqual(
    [first.turn_usage, first.events, first.more],
    [5, 5, true],
    'cinco eventos vencidos exatos não deixam resto, mas turn_usage ainda tem',
  );
  const second = store.retention({ batchSize: 5 });
  assert.deepEqual([second.turn_usage, second.events, second.more], [5, 0, true]);
  const third = store.retention({ batchSize: 5 });
  assert.deepEqual([third.turn_usage, third.more], [2, false]);
  assert.deepEqual(Object.keys(third), [
    'deliveries_abandoned',
    'turn_usage',
    'events',
    'sessions',
    'private_events',
    'join_requests',
    'connection_requests',
    'deliveries',
    'delivery_attempts',
    'delivery_consumers',
    'request_outcomes',
    'more',
  ]);
  assert.equal(store.get('SELECT COUNT(*) AS n FROM turn_usage').n, 1, 'o uso recente fica');
  assert.deepEqual(Object.values(store.retention({ batchSize: 5 })), [...Array(11).fill(0), false]);
  for (const batchSize of [0, -1, 1.5, '5', 100001, null]) denied(() => store.retention({ batchSize }), 400);
  // Padrão de 5000 por lote.
  store.db.exec('BEGIN');
  const insert = store.db.prepare('INSERT INTO turn_usage(agent_id,created_at) VALUES(?,?)');
  for (let i = 0; i < 5001; i++) insert.run(f.p.id, old);
  store.db.exec('COMMIT');
  const big = store.retention();
  assert.deepEqual([big.turn_usage, big.more], [5000, true]);
  assert.deepEqual([store.retention().turn_usage, store.retention().more], [1, false]);
});
