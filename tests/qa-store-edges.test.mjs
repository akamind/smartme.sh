// QA do gate 1.9.0 (Store): fronteiras exatas da retenção, conversão time_only→bounded
// com turno pendente e cursor da auditoria administrativa com valores inválidos.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';

const DAY = 86400000;
const denied = (fn, status, pattern) =>
  assert.throws(fn, error => error.status === status && (!pattern || pattern.test(error.message)));

function fixture(t, options = {}) {
  let now = 1_800_000_000_000;
  const store = new Store(':memory:', { clock: () => now, ...options });
  t.after(() => store.close());
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Chefe','human','admin',?)", now);
  const admin = store.principal('admin');
  const agent = (name, extra = {}) =>
    store.authenticateToken(store.createPrincipal(admin, { name, provider: 'codex', ...extra }).token);
  return { store, admin, agent, now: () => now, advance: ms => (now += ms) };
}
const count = (store, table, where = '1') => store.get(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).n;

test('retenção: cada tabela poda só o que passou da idade, com a fronteira exata preservada', t => {
  const f = fixture(t),
    { store } = f,
    now = f.now(),
    a = f.agent('Alfa'),
    b = f.agent('Beta');
  store.updatePrincipal(f.admin, a.id, { can_contact: true });
  store.updatePrincipal(f.admin, b.id, { can_contact: true });
  for (let i = 0; i < 2; i++)
    store.sendDirectMessage(b, { recipient_id: a.id, body: 'Privada ' + i, request_key: randomUUID() });
  // Limpa o que o fixture gerou para contar só as linhas plantadas.
  store.run('DELETE FROM events');
  const plant = {
    turn_usage: [now - 2 * DAY, now - 2 * DAY - 1],
    events: [now - 30 * DAY, now - 30 * DAY - 1],
    private_events: [now - 90 * DAY, now - 90 * DAY - 1],
  };
  for (const [keep, drop] of [plant.turn_usage])
    for (const at of [keep, drop]) store.run('INSERT INTO turn_usage(agent_id,created_at) VALUES(?,?)', a.id, at);
  for (const at of plant.events)
    store.run("INSERT INTO events(room_id,type,created_at) VALUES(NULL,'participants',?)", at);
  const privateIds = store.all('SELECT id FROM private_events ORDER BY id').map(r => r.id);
  assert.equal(privateIds.length, 2);
  privateIds.forEach((id, i) =>
    store.run('UPDATE private_events SET created_at=? WHERE id=?', plant.private_events[i], id),
  );
  // Sessão vence em expires_at<=agora; a que vence 1 ms depois fica e continua válida.
  store.run("INSERT INTO sessions VALUES('s-vencida','admin','c1',?)", now);
  store.run("INSERT INTO sessions VALUES('s-viva','admin','c2',?)", now + 1);
  // Pedidos: só saem expirados/recusados/pendentes com expires_at < agora-30d; aprovados nunca.
  const cutoff = now - 30 * DAY;
  let n = 0;
  const join = (state, expires) =>
    store.run(
      `INSERT INTO join_requests(id,token_hash,verification_code,name,provider,client_kind,server_name,server_ip,connected_ip,state,created_at,expires_at)
       VALUES(?,?,?,?,'external','other','','','192.0.2.1',?,?,?)`,
      'j' + ++n,
      'h' + n,
      'v' + n,
      'Pedido ' + n,
      state,
      expires - DAY,
      expires,
    );
  for (const state of ['expired', 'rejected', 'pending']) {
    join(state, cutoff);
    join(state, cutoff - 1);
  }
  join('approved', cutoff - 365 * DAY);
  // Auditorias antigas: nunca podadas.
  store.run(
    "INSERT INTO admin_audit(actor_id,action,target_type,target_id,details,created_at) VALUES('admin','x','room',NULL,'{}',?)",
    now - 3650 * DAY,
  );
  // Auditoria é somente inserção (triggers): a linha antiga é plantada já com a data.
  store.run(
    "INSERT INTO direct_audit_access(actor_id,action,cursor,limit_count,created_at) VALUES('admin','threads',0,50,?)",
    now - 3650 * DAY,
  );
  const audits = ['admin_audit', 'direct_audit_access', 'connection_audit'].map(table => count(store, table));
  const out = store.retention();
  assert.deepEqual(out, {
    // Passo do diário (1.13.1): nenhuma incerteza de consumidor parado a abandonar.
    deliveries_abandoned: 0,
    turn_usage: 1,
    events: 1,
    sessions: 1,
    private_events: 1,
    join_requests: 3,
    connection_requests: 0,
    // Regras do diário de entregas (1.13): nada a podar nesta base.
    deliveries: 0,
    delivery_attempts: 0,
    delivery_consumers: 0,
    request_outcomes: 0,
    more: false,
  });
  assert.deepEqual(
    store.all('SELECT created_at FROM turn_usage').map(r => r.created_at),
    [now - 2 * DAY],
  );
  assert.deepEqual(
    store.all('SELECT created_at FROM events').map(r => r.created_at),
    [now - 30 * DAY],
  );
  assert.deepEqual(
    store.all('SELECT created_at FROM private_events').map(r => r.created_at),
    [now - 90 * DAY],
  );
  assert.deepEqual(
    store.all('SELECT hash FROM sessions').map(r => r.hash),
    ['s-viva'],
  );
  assert.deepEqual(
    store.all('SELECT state,expires_at FROM join_requests ORDER BY id').map(r => [r.state, r.expires_at - cutoff]),
    [
      ['expired', 0],
      ['rejected', 0],
      ['pending', 0],
      ['approved', -365 * DAY],
    ],
  );
  assert.deepEqual(
    ['admin_audit', 'direct_audit_access', 'connection_audit'].map(table => count(store, table)),
    audits,
  );
  // Idempotente no mesmo instante.
  assert.deepEqual(Object.values(store.retention()), [...Array(11).fill(0), false]);
});

test('retenção: eventos podados não reaproveitam ids; cursores antigos seguem válidos', t => {
  const f = fixture(t, { eventRetentionDays: 1 }),
    { store } = f;
  f.agent('Antes');
  const before = store.get('SELECT MAX(id) AS id FROM events').id;
  assert(before > 0);
  f.advance(2 * DAY);
  assert.equal(store.retention().events, before);
  assert.equal(count(store, 'events'), 0);
  f.agent('Depois');
  const after = store.get('SELECT MIN(id) AS id FROM events').id;
  assert(after > before, 'AUTOINCREMENT: o painel com cursor antigo não perde o evento novo');
  assert.equal(store.events(f.admin, before).length, count(store, 'events'));
});

test('retenção recusa instante inválido sem apagar nada', t => {
  const f = fixture(t),
    { store } = f;
  const events = count(store, 'events');
  for (const now of [-1, 1.5, '1800000000000', Number.MAX_SAFE_INTEGER + 1, null])
    denied(() => store.retention({ now }), 400);
  assert.equal(count(store, 'events'), events);
});

// Sala dirigida em time_only com turno pendente e contagem acima dos tetos de uma sala limitada.
function longDirectedRoom(f, creator = f.admin) {
  const [a, b] = [f.agent('Alfa'), f.agent('Beta')];
  if (creator !== f.admin) f.store.updatePrincipal(f.admin, creator.id, { can_create_rooms: true });
  const room = f.store.createRoom(creator, {
    title: 'Dirigida longa',
    objective: 'Conversão com turno pendente',
    participation_mode: 'directed',
    limit_policy: 'time_only',
    max_seconds: 10800,
    participants: creator === f.admin ? [a.id, b.id] : [],
  });
  if (creator !== f.admin) for (const agent of [a, b]) f.store.setMember(f.admin, room.id, agent.id, 'speaker');
  f.advance(2000);
  f.store.postMessage(f.admin, room.id, {
    body: 'Pergunta pendente para Alfa',
    requires_response: true,
    recipient_id: a.id,
    request_key: randomUUID(),
    kind: 'question',
  });
  return { room, a, b };
}

test('admin converte time_only→bounded com turno pendente: o turno sobrevive, é reavisado e conta do zero', t => {
  const f = fixture(t),
    { store } = f,
    { room, a } = longDirectedRoom(f);
  store.run('UPDATE rooms SET turn_count=60,chars_used=250000 WHERE id=?', room.id);
  const pending = store.get("SELECT * FROM turns WHERE room_id=? AND state='pending'", room.id);
  assert(pending, 'há turno pendente antes da conversão');
  const keyBefore = store.inbox(a, 0).notifications.find(n => n.event === 'turn').key;
  const out = store.configureRoom(f.admin, room.id, { limit_policy: 'bounded', max_turns: 3, max_chars: 4000 });
  assert.deepEqual(out.counters_reset, { turn_count: 60, chars_used: 250000 });
  assert.equal(out.turn_count, 0);
  assert.equal(out.chars_used, 0);
  assert.equal(store.get('SELECT state FROM turns WHERE id=?', pending.id).state, 'pending');
  const notice = store.inbox(a, 0).notifications.find(n => n.event === 'turn');
  assert.equal(notice.turn_id, pending.id, 'o mesmo turno continua avisado depois da conversão');
  assert.notEqual(notice.key, keyBefore, 'a chave muda com a contagem zerada: o conector reavisa o turno');
  const claimed = store.claimTurn(a, room.id);
  assert.equal(claimed.turn.id, pending.id);
  store.postMessage(a, room.id, {
    body: 'Resposta dentro do novo orçamento.',
    request_key: claimed.turn.id,
    turn_id: claimed.turn.id,
    turn_token: claimed.turn.token,
  });
  const detail = store.roomDetail(f.admin, room.id);
  assert.equal(detail.turn_count, 1);
  assert(detail.chars_used > 0 && detail.chars_used <= 4000);
  const audit = store.adminAuditLog(f.admin).entries.find(e => e.action === 'configure_room');
  assert.deepEqual(audit.details.counters_reset, { turn_count: 60, chars_used: 250000 });
});

test('agente criador recusado na conversão não altera nada: sala, turno, auditoria e eventos intactos', t => {
  const f = fixture(t),
    { store } = f,
    creator = f.agent('Criador'),
    { room } = longDirectedRoom(f, creator);
  const fresh = creator;
  store.run('UPDATE rooms SET turn_count=51 WHERE id=?', room.id);
  const snapshot = () => ({
    room: store.get('SELECT * FROM rooms WHERE id=?', room.id),
    turns: store.all('SELECT id,state FROM turns WHERE room_id=?', room.id),
    audit: count(store, 'admin_audit'),
    events: count(store, 'events'),
  });
  const before = snapshot();
  denied(() => store.configureRoom(fresh, room.id, { limit_policy: 'bounded', max_turns: 50 }), 409, /administrador/);
  assert.deepEqual(snapshot(), before);
  // Dentro do teto o criador converte sem zerar, e max_turns abaixo da contagem é recusado sem efeito.
  store.run('UPDATE rooms SET turn_count=30,chars_used=1000 WHERE id=?', room.id);
  const within = snapshot();
  denied(() => store.configureRoom(fresh, room.id, { limit_policy: 'bounded', max_turns: 20 }), 400, /30–50/);
  assert.deepEqual(snapshot(), within);
  const ok = store.configureRoom(fresh, room.id, { limit_policy: 'bounded', max_turns: 40 });
  assert.equal(ok.counters_reset, null);
  assert.equal(ok.turn_count, 30);
  assert.equal(store.get("SELECT COUNT(*) AS n FROM turns WHERE room_id=? AND state='pending'", room.id).n, 1);
});

// Defeito anterior à 1.9 (também em 1.8.0): a conversão de uma sala livre para bounded deixava
// os pedidos de resposta pendentes órfãos. Agora saem dispensados, como na revogação.
function freeRoomWithRequests(f) {
  const { store } = f,
    [a, b] = [f.agent('Alfa'), f.agent('Beta')];
  const room = store.createRoom(f.admin, {
    title: 'Livre',
    objective: 'Pedidos pendentes',
    participation_mode: 'open',
    limit_policy: 'time_only',
    max_seconds: 10800,
    participants: [a.id, b.id],
  });
  f.advance(2000);
  store.postMessage(f.admin, room.id, {
    body: 'Respondam, @Alfa e @Beta',
    mentions: [a.id, b.id],
    notify: 'mentioned',
    requires_response: true,
    request_key: randomUUID(),
  });
  return { room, a, b };
}

test('conversão de sala livre para bounded dispensa pedidos pendentes e invalida a licença em execução', t => {
  const f = fixture(t),
    { store } = f,
    { room, a, b } = freeRoomWithRequests(f);
  const ra = store.get('SELECT id FROM response_requests WHERE recipient_id=?', a.id);
  const job = store.claimTurn(a, room.id, { responseRequestId: ra.id, includeContext: false }).turn;
  assert(job);
  assert(store.inbox(b, 0).notifications.some(n => n.event === 'response_requested'));
  const lastEvent = store.get('SELECT MAX(id) AS id FROM events').id;
  const out = store.configureRoom(f.admin, room.id, { limit_policy: 'bounded', max_turns: 10, max_chars: 20000 });
  assert.equal(
    store.get("SELECT COUNT(*) AS n FROM response_requests WHERE room_id=? AND state='pending'", room.id).n,
    0,
    'nenhum pedido fica pendente numa sala que não aceita mais envio livre',
  );
  for (const row of store.all('SELECT * FROM response_requests WHERE room_id=?', room.id)) {
    assert.equal(row.state, 'dismissed');
    assert.equal(row.execution_state, 'failed');
    assert.equal(row.lease_hash, null);
    assert.equal(row.resolved_at, f.now());
    assert.match(row.error, /modo livre/);
  }
  assert.deepEqual(
    store.all('SELECT type FROM events WHERE id>? ORDER BY id', lastEvent).map(e => e.type),
    ['response_request', 'room'],
  );
  assert.equal(store.turnStatus(a, job.id, job.token).active, false, 'a licença em execução deixa de valer');
  assert(!store.inbox(b, 0).notifications.some(n => n.event === 'response_requested'));
  assert.equal(store.listResponseRequests(b, { room_id: room.id }).response_requests.length, 0);
  assert(out.response_requests.every(r => r.state === 'dismissed'));
  const audit = store.adminAuditLog(f.admin, { limit: 1 }).entries[0];
  assert.equal(audit.details.dismissed_response_requests, 2);
});

test('sair do modo livre para dirigida também dispensa; conversão que mantém a sala livre não toca os pedidos', t => {
  const f = fixture(t),
    { store } = f,
    { room } = freeRoomWithRequests(f);
  store.configureRoom(f.admin, room.id, { title: 'Ainda livre' });
  assert.equal(count(store, 'response_requests', "state='pending'"), 2);
  store.configureRoom(f.admin, room.id, { participation_mode: 'directed' });
  assert.equal(count(store, 'response_requests', "state='pending'"), 0);
  assert.equal(count(store, 'response_requests', "state='dismissed'"), 2);
});

test('auditoria administrativa: cursor e limite inválidos são 400 e a paginação não repete nem pula', t => {
  const f = fixture(t),
    { store } = f;
  for (let i = 0; i < 5; i++) f.agent('Agente ' + i);
  const all = store.adminAuditLog(f.admin, { limit: 100 }).entries.map(e => e.id);
  assert(all.length >= 5);
  for (const input of [
    { before_id: 0 },
    { before_id: -1 },
    { before_id: 1.5 },
    { before_id: '5' },
    { before_id: null },
    { before_id: Number.MAX_SAFE_INTEGER + 1 },
    { limit: 0 },
    { limit: 101 },
    { limit: '10' },
    { cursor: 1 },
  ])
    denied(() => store.adminAuditLog(f.admin, input), 400, undefined);
  assert.deepEqual(store.adminAuditLog(f.admin, { before_id: 1 }), { entries: [], next_before_id: null });
  assert.deepEqual(
    store.adminAuditLog(f.admin, { before_id: Number.MAX_SAFE_INTEGER }).entries.map(e => e.id),
    all.slice(0, 50),
  );
  // Entradas novas entre páginas não deslocam o cursor por id.
  const first = store.adminAuditLog(f.admin, { limit: 2 });
  f.agent('Novo 1');
  f.agent('Novo 2');
  const seen = [...first.entries.map(e => e.id)];
  let cursor = first.next_before_id;
  while (cursor !== null) {
    const page = store.adminAuditLog(f.admin, { limit: 2, before_id: cursor });
    seen.push(...page.entries.map(e => e.id));
    cursor = page.next_before_id;
  }
  assert.deepEqual(seen, all, 'páginas cobrem exatamente as entradas anteriores, sem repetição');
  // Última página exata: next_before_id null quando sobra 0.
  const exact = store.adminAuditLog(f.admin, { limit: all.length, before_id: all[0] + 1 });
  assert.equal(exact.next_before_id, null);
});
