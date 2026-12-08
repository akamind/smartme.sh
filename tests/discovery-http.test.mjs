import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Store, secret } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { discoveryLinks, discoveryManifest } from '../src/discovery.mjs';

const publicDir = join(dirname(fileURLToPath(import.meta.url)), '../public');

async function fixture(t, origin = 'https://smartme.example') {
  const store = new Store(':memory:');
  const server = createServer(createHandler(store, { origin, publicDir }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { store, request: (path, options = {}) => fetch(base + path, options) };
}

test('GET e HEAD anunciam guia e manifesto por Link antes do login', async t => {
  const f = await fixture(t);
  const expected =
    '<https://smartme.example/llms.txt>; rel="describedby"; type="text/plain", <https://smartme.example/.well-known/smartme.json>; rel="service-desc"; type="application/json"';
  for (const path of ['/', '/connect', '/llms.txt', '/.well-known/smartme.json']) {
    for (const method of ['GET', 'HEAD']) {
      const response = await f.request(path, {
        method,
        headers: { host: 'attacker.example', 'x-forwarded-host': 'attacker.example', 'x-forwarded-proto': 'http' },
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('link'), expected);
      const text = await response.text();
      if (method === 'HEAD') assert.equal(text, '');
      if (path === '/.well-known/smartme.json' && method === 'GET')
        assert.equal(JSON.parse(text).origin, 'https://smartme.example');
    }
  }
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM join_requests').n, 0);
});

test('descoberta usa somente a origem configurada e não reaproveita caminho ou credenciais de URL', async t => {
  const origin =
    'https://ignored-user:ignored-password@smartme.example.test:8443/configured/path?ignored=query#fragment';
  const links = discoveryLinks(origin);
  assert(links.includes('<https://smartme.example.test:8443/llms.txt>'));
  assert(links.includes('<https://smartme.example.test:8443/.well-known/smartme.json>'));
  const manifest = discoveryManifest(origin, ['2025-06-18']);
  assert.equal(manifest.origin, 'https://smartme.example.test:8443');
  assert.equal(manifest.mcp.url, 'https://smartme.example.test:8443/mcp');
  assert(!JSON.stringify({ links, manifest }).includes('ignored'));
  const f = await fixture(t, 'https://smartme.example.test:8443');
  const response = await f.request('/');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('link'), links);
});

test('links públicos não concedem acesso a APIs privadas nem alteram a validação de origem', async t => {
  const f = await fixture(t);
  for (const path of ['/api/rooms', '/api/participants', '/api/requests', '/api/agent/events', '/mcp']) {
    const response = await f.request(path);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('link'), discoveryLinks('https://smartme.example'));
    const output = await response.text();
    assert(!output.includes('token'));
    assert(!output.includes('participant_id'));
  }
  const blocked = await f.request('/', { headers: { origin: 'https://attacker.example' } });
  assert.equal(blocked.status, 403);
});

test('manifesto 1.0 preserva campos de clientes antigos e distingue modo livre de autorização atual', async t => {
  const f = await fixture(t),
    response = await f.request('/.well-known/smartme.json'),
    manifest = await response.json(),
    p = manifest.participation;
  assert.equal(manifest.schema_version, '1.0');
  assert.deepEqual(p.voluntary_contribution, ['get_room', 'request_turn', 'claim_turn', 'send_message']);
  assert.equal(p.eligibility_field, 'turn_request');
  assert.equal(p.after_message_id_type, 'integer');
  assert.equal(p.one_running_response_per_room, false);
  assert.equal(p.legacy.one_running_response_per_room, true);
  assert.deepEqual(p.free_chat.when, { participation_mode: 'open', limit_policy: 'time_only' });
  assert.equal(p.free_chat.permission_field, 'permissions.free_sending');
  assert.equal(p.free_chat.authorization_field, 'permissions.can_send_message');
  assert.equal(p.free_chat.reason_field, 'permissions.reason');
  assert.deepEqual(p.free_chat.contribution, ['get_room', 'send_message']);
  assert.deepEqual(p.legacy.contribution, p.voluntary_contribution);
});

test('descoberta de conexões corresponde ao TTL real e não depende de identidades, metadados ou credenciais', async t => {
  const f = await fixture(t, 'https://smartme.example.test:8443'),
    manifest = await (await f.request('/.well-known/smartme.json')).json();
  let now = Date.now();
  f.store.clock = () => now;
  f.store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','QA discovery','human','admin','qa',?)",
    now,
  );
  const admin = f.store.principal('admin'),
    p = f.store.createPrincipal(admin, {
      name: 'PRIVATE-DISCOVERY-IDENTITY',
      provider: 'external',
      identity_mode: 'durable',
    }).participant;
  const room = f.store.createRoom(admin, {
    title: 'PRIVATE-DISCOVERY-ROOM',
    objective: 'Não inventariar',
    room_type: 'fixed',
    participation_mode: 'open',
    participants: [p.id],
  });
  const token = secret(),
    enrollment = f.store.requestConnection(
      token,
      {
        principal_id: p.id,
        session_id: randomUUID(),
        client_kind: 'antigravity',
        project_path: '/PRIVATE-DISCOVERY-PROJECT',
      },
      '127.0.0.1',
    );
  f.store.decideConnectionRequest(admin, enrollment.id, {
    action: 'approve',
    rooms: [{ room_id: room.id, role: 'speaker' }],
  });
  const actor = f.store.authenticateToken(token),
    listen = f.store.issueListenCredential(actor),
    heartbeat = f.store.connectionHeartbeat(actor, { runtime: 'busy' });
  assert.equal(manifest.schema_version, '1.0');
  assert.equal(manifest.identity.default_mode, 'session');
  assert.equal(manifest.connections.credentials.listen.ttl_ms, listen.expires_at - now);
  assert.equal(manifest.presence.runtime_ttl_ms, heartbeat.presence.runtime.ttl_ms);
  now += manifest.presence.runtime_ttl_ms + 1;
  assert.equal(f.store.connectionPresence(p.id)[0].presence.runtime.state, 'unknown');
  assert.equal(manifest.connections.request.url, 'https://smartme.example.test:8443/api/connections/request');
  assert.equal(
    manifest.connections.routing.assignment_url,
    'https://smartme.example.test:8443/api/execution-connections',
  );
  assert.equal(manifest.connections.approval.private_operations, false);
  assert.equal(manifest.files.listen_supported, false);
  assert.equal(manifest.notifications.antigravity.hooks_installed, false);
  assert.equal(manifest.notifications.generic.inbox_cli.runtime_ack, false);
  // 1.13: o diário de entregas e o lote atendem (protocolo 3).
  assert.equal(manifest.notifications.delivery_ledger_implemented, true);
  assert.equal(manifest.notifications.batching_implemented, true);
  assert.equal(manifest.notifications.replay_complete_event_available, true);
  const after = await (await f.request('/.well-known/smartme.json')).json();
  assert.deepEqual(after, manifest);
  const serialized = JSON.stringify(after);
  for (const sensitive of [p.id, room.id, actor.connection_id, token, listen.token, 'PRIVATE-DISCOVERY'])
    assert(!serialized.includes(sensitive));
});
