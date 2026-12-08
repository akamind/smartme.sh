// Presença declarada (1.13, B02; F3): set_presence grava o runtime declarado da identidade de sessão
// (principals) ou da conexão permanente (como o heartbeat, com motivo). Vale por 150 s, sobrevive ao
// reinício do servidor (fica no banco) e aparece em whoami.presence e em
// get_room.participants[].runtime_presence, ao lado de declared_fields. listen é recusada.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store, secret } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';

const TTL = 150000;
function fixture(t, path = ':memory:', clock = { now: 1_000_000 }) {
  const store = new Store(path, { clock: () => clock.now, log: null });
  t.after(() => store.db.isOpen && store.close());
  if (!store.principal('admin'))
    store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", 1);
  return { store, clock, admin: store.principal('admin') };
}
function world(f) {
  const { store, admin } = f;
  const made = store.createPrincipal(admin, { name: 'Sessão', provider: 'claude', session_id: randomUUID() }),
    session = store.authenticateToken(made.token),
    durable = store.createPrincipal(admin, { name: 'Permanente', identity_mode: 'durable' }).participant;
  const room = title =>
    store.createRoom(admin, {
      title,
      objective: 'Presença',
      participation_mode: 'open',
      limit_policy: 'time_only',
      participants: [session.id, durable.id],
    });
  const x = room('Sala X'),
    y = room('Sala Y');
  const connect = rooms => {
    const token = secret(),
      request = store.requestConnection(
        token,
        { principal_id: durable.id, session_id: randomUUID(), client_kind: 'codex' },
        '127.0.0.1',
      );
    const { connection } = store.decideConnectionRequest(admin, request.id, {
      action: 'approve',
      rooms: rooms.map(r => ({ room_id: r.id, role: 'speaker' })),
    });
    return { token, connection, p: store.authenticateToken(token) };
  };
  return { ...f, made, session, durable, x, y, connect };
}
const mcp = (store, p, name, args = {}) =>
  dispatchMcp(store, p, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }).result;
const participant = (store, roomId, id) =>
  store.roomDetail(store.principal('admin'), roomId).participants.find(member => member.id === id);
const events = (store, type = 'presence') => store.get('SELECT COUNT(*) AS n FROM events WHERE type=?', type).n;

test('sessão: set_presence aparece em whoami e get_room, com motivo e declared_fields', t => {
  const w = world(fixture(t));
  const before = participant(w.store, w.x.id, w.session.id);
  assert.deepEqual(before.declared_fields, ['provider', 'client_kind']);
  assert.equal(before.runtime_presence.state, 'unknown');
  assert.equal(before.runtime_presence.fresh, false);
  const out = mcp(w.store, w.session, 'set_presence', { runtime: 'busy', reason: 'user' });
  assert.deepEqual(out.structuredContent, {
    presence: {
      runtime: {
        state: 'busy',
        reason: 'user',
        reported_at: 1_000_000,
        fresh: true,
        source: 'client_reported',
        ttl_ms: TTL,
      },
    },
  });
  const me = w.store.whoami(w.session);
  assert.deepEqual(me.presence.runtime, out.structuredContent.presence.runtime);
  assert.deepEqual(me.declared_fields, ['provider', 'client_kind']);
  assert.deepEqual(me.license_modes, ['token', 'credential']);
  for (const room of [w.x, w.y]) {
    const seen = participant(w.store, room.id, w.session.id);
    assert.equal(seen.runtime_presence.state, 'busy');
    assert.equal(seen.runtime_presence.reason, 'user');
  }
  // list_rooms traz a mesma presença; a identidade permanente não tem runtime de sessão.
  const listed = w.store.roomList(w.session).find(r => r.id === w.x.id).participants;
  assert.equal(listed.find(m => m.id === w.session.id).runtime_presence.state, 'busy');
  assert.equal(listed.find(m => m.id === w.durable.id).runtime_presence, null);
  assert.deepEqual(listed.find(m => m.id === w.durable.id).declared_fields, ['provider', 'client_kind']);
  // Valores fora da lista: a mensagem do contrato, sem gravar nada.
  assert.throws(() => w.store.setPresence(w.session, { runtime: 'offline' }), {
    status: 400,
    message: 'Estado de runtime inválido.',
  });
  assert.throws(() => w.store.setPresence(w.session, { runtime: 'busy', reason: 'cansado' }), {
    status: 400,
    message: 'Motivo de presença inválido.',
  });
  assert.throws(() => w.store.setPresence(w.session, { runtime: 'busy', extra: 1 }), { status: 400 });
  assert.equal(w.store.whoami(w.session).presence.runtime.reason, 'user');
});

test('prazo de 150 s: volta a unknown sem motivo; nova declaração renova', t => {
  const w = world(fixture(t));
  w.store.setPresence(w.session, { runtime: 'available' });
  w.clock.now += TTL - 1;
  assert.equal(w.store.sessionPresence(w.session).state, 'available');
  w.clock.now += 1;
  assert.deepEqual((({ state, reason, fresh }) => ({ state, reason, fresh }))(w.store.sessionPresence(w.session)), {
    state: 'unknown',
    reason: null,
    fresh: false,
  });
  w.store.setPresence(w.session, { runtime: 'unavailable', reason: 'client_exited' });
  assert.equal(participant(w.store, w.x.id, w.session.id).runtime_presence.reason, 'client_exited');
});

test('reinício do servidor: o runtime declarado sobrevive no banco, com o mesmo prazo', t => {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-presence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'smartme.db'),
    clock = { now: 1_000_000 };
  const first = world(fixture(t, path, clock));
  first.store.setPresence(first.session, { runtime: 'busy', reason: 'user' });
  first.store.close();
  clock.now += 60000;
  const second = fixture(t, path, clock),
    again = second.store.authenticateToken(first.made.token);
  const kept = second.store.sessionPresence(again);
  assert.deepEqual([kept.state, kept.reason, kept.reported_at, kept.fresh], ['busy', 'user', 1_000_000, true]);
  clock.now += TTL;
  assert.equal(second.store.sessionPresence(again).state, 'unknown');
});

test('close_session e desativação: presença unknown; listen é recusada; humano não é sessão', t => {
  const w = world(fixture(t));
  w.store.setPresence(w.session, { runtime: 'available' });
  w.store.closeSession(w.session);
  assert.equal(participant(w.store, w.x.id, w.session.id).runtime_presence.state, 'unknown');
  assert.throws(() => w.store.setPresence(w.session, { runtime: 'available' }), { status: 401 });
  const a = w.connect([w.x]),
    listen = w.store.authenticateToken(w.store.issueListenCredential(a.p).token);
  const refused = mcp(w.store, listen, 'set_presence', { runtime: 'available' });
  assert.equal(refused.isError, true);
  assert.equal(refused.content[0].text, 'Esta credencial permite somente identidade mínima e escuta de referências.');
  assert.equal(w.store.sessionPresence(w.admin), null);
  // whoami da listen continua mínimo.
  const minimal = w.store.whoami(listen);
  assert.equal(minimal.presence, undefined);
  assert.equal(minimal.license_modes, undefined);
});

test('conexão: set_presence equivale ao heartbeat com motivo; duas conexões em várias salas', t => {
  const w = world(fixture(t));
  const a = w.connect([w.x, w.y]),
    b = w.connect([w.x]);
  const base = events(w.store);
  const out = w.store.setPresence(a.p, { runtime: 'busy', reason: 'thread_closed' });
  assert.equal(out.presence.runtime.state, 'busy');
  assert.equal(out.presence.runtime.reason, 'thread_closed');
  assert.equal(events(w.store), base + 2, 'um aviso de presença por sala da conexão');
  w.store.setPresence(a.p, { runtime: 'busy', reason: 'thread_closed' });
  assert.equal(events(w.store), base + 2, 'repetir a mesma declaração não gera aviso');
  const presences = roomId =>
    Object.fromEntries(
      participant(w.store, roomId, w.durable.id).connection_presence.map(c => [c.id, c.presence.runtime.state]),
    );
  assert.deepEqual(presences(w.x.id), { [a.connection.id]: 'busy', [b.connection.id]: 'unknown' });
  assert.deepEqual(presences(w.y.id), { [a.connection.id]: 'busy' });
  assert.equal(participant(w.store, w.x.id, w.durable.id).runtime_presence, null);
  // O heartbeat grava o estado sem motivo.
  w.store.connectionHeartbeat(a.p, { runtime: 'available' });
  const own = w.store.whoami(a.p);
  assert.deepEqual(
    [own.connection.presence.runtime.state, own.connection.presence.runtime.reason],
    ['available', null],
  );
  assert.equal(own.presence, undefined, 'a conexão traz a presença em connection.presence');
  // Encerrada a conexão, a presença dela volta a unknown e a credencial deixa de declarar.
  w.store.revokeConnection(w.admin, a.connection.id);
  assert.deepEqual(presences(w.y.id), { [a.connection.id]: 'unknown' });
  assert.throws(() => w.store.setPresence(a.p, { runtime: 'available' }), { status: 401 });
});

test('sessão: aviso de presença nas salas só quando estado ou motivo mudam', t => {
  const w = world(fixture(t));
  const base = events(w.store);
  w.store.setPresence(w.session, { runtime: 'available' });
  assert.equal(events(w.store), base + 2);
  w.store.setPresence(w.session, { runtime: 'available' });
  assert.equal(events(w.store), base + 2);
  w.store.setPresence(w.session, { runtime: 'available', reason: 'user' });
  assert.equal(events(w.store), base + 4);
});

test('manifesto: licença, presença de sessão, lista filtrada e guarda de conteúdo', async () => {
  const { discoveryManifest } = await import('../src/discovery.mjs');
  const { contentGuardSection } = await import('../src/discovery/connection.mjs');
  const manifest = discoveryManifest('https://smartme.example', ['2025-06-18']);
  assert.deepEqual(manifest.connections.execution_license.modes, ['token', 'credential']);
  assert.equal(manifest.connections.execution_license.bridge_default, 'credential');
  assert.equal(manifest.connections.tools_list_filtered_by_authorization, true);
  assert.equal(manifest.presence.session_presence, true);
  assert.deepEqual(manifest.presence.runtime_reasons, ['client_exited', 'thread_closed', 'user']);
  assert.deepEqual(manifest.presence.declared_fields, ['provider', 'client_kind']);
  assert.equal(manifest.presence.runtime_ttl_ms, TTL);
  const guard = contentGuardSection();
  assert.deepEqual(guard.refuses, ['credential_in_content', 'secret_in_content']);
  assert.equal(guard.echoes_match, false);
  assert.equal(guard.file_contents_scanned, false);
});
