import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store, secret, SCHEMA_VERSION } from '../src/store.mjs';

function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.run(
    "INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)",
    store.clock(),
  );
  const admin = store.principal('admin'),
    p = store.createPrincipal(admin, { name: 'Permanent', identity_mode: 'durable' }).participant;
  const room = store.createRoom(admin, {
    title: 'Room',
    objective: 'Test',
    room_type: 'fixed',
    participation_mode: 'open',
    participants: [p.id],
  });
  const token = secret(),
    request = store.requestConnection(token, { principal_id: p.id, session_id: randomUUID(), client_kind: 'other' });
  return { store, admin, p, room, token, request };
}

test('a human can reject a stale request after disabling its participant without reopening it', t => {
  const f = fixture(t);
  f.store.updatePrincipal(f.admin, f.p.id, { enabled: false });
  assert.equal(
    f.store.decideConnectionRequest(f.admin, f.request.id, { action: 'reject', rooms: [] }).status,
    'rejected',
  );
  assert.equal(f.store.connectionRequestStatus(f.token).status, 'rejected');
  assert.equal(f.store.listConnections(f.admin, { principal_id: f.p.id }).length, 0);
  assert.equal(f.store.decideConnectionRequest(f.admin, f.request.id, { action: 'reject' }).duplicate, true);
  assert.equal(f.store.principal(f.p.id).enabled, 0);
});

test('approval retry cannot change scope and revocation is not reported as an active approval', t => {
  const f = fixture(t),
    body = { action: 'approve', rooms: [{ room_id: f.room.id, role: 'observer' }] };
  const first = f.store.decideConnectionRequest(f.admin, f.request.id, body);
  assert.equal(f.store.decideConnectionRequest(f.admin, f.request.id, body).duplicate, true);
  assert.throws(
    () =>
      f.store.decideConnectionRequest(f.admin, f.request.id, {
        action: 'approve',
        rooms: [{ room_id: f.room.id, role: 'speaker' }],
      }),
    e => e.status === 409,
  );
  assert.equal(f.store.listConnections(f.admin, { principal_id: f.p.id })[0].rooms[0].role, 'observer');
  f.store.revokeConnection(f.admin, first.connection.id);
  assert.equal(f.store.decideConnectionRequest(f.admin, f.request.id, body).status, 'revoked');
  assert.throws(
    () => f.store.authenticateToken(f.token),
    e => e.status === 401,
  );
});

test('a scoped WHOAMI does not expose the durable participant global contact directory', t => {
  const f = fixture(t),
    peer = f.store.createPrincipal(f.admin, { name: 'Private peer' }).participant;
  f.store.updatePrincipal(f.admin, f.p.id, { can_contact: true, can_create_rooms: true, allowed_invites: [peer.id] });
  f.store.decideConnectionRequest(f.admin, f.request.id, {
    action: 'approve',
    rooms: [{ room_id: f.room.id, role: 'observer' }],
  });
  const current = f.store.authenticateToken(f.token),
    identity = f.store.whoami(current);
  assert.equal(identity.can_contact, false);
  assert.equal(identity.can_create_rooms, false);
  assert.deepEqual(identity.allowed_invites, []);
  assert(!JSON.stringify(identity).includes(peer.id));
  assert.throws(
    () => f.store.contacts(current),
    e => e.status === 403,
  );
});

test('an unknown future schema is refused without rewriting its version or existing records', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'smartme-future-schema-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'future.sqlite'),
    db = new DatabaseSync(file);
  const future = SCHEMA_VERSION + 1;
  db.exec(
    `CREATE TABLE future_data(value TEXT); INSERT INTO future_data VALUES('preserved'); PRAGMA user_version=${future};`,
  );
  db.close();
  assert.throws(
    () => new Store(file),
    e => e.status === 503,
  );
  const after = new DatabaseSync(file);
  try {
    assert.equal(after.prepare('PRAGMA user_version').get().user_version, future);
    assert.equal(after.prepare('SELECT value FROM future_data').get().value, 'preserved');
    assert.equal(after.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='principals'").get().n, 0);
  } finally {
    after.close();
  }
});
