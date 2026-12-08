import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store, secret, digest, publicPrincipal } from '../src/store.mjs';
import {
  statePath,
  createState,
  readState,
  requestJson,
  connectionConfig,
  installCommand,
  checkOrigin,
  setup,
} from '../public/client.mjs';

function fixture(t) {
  let now = 1000000;
  const store = new Store(':memory:', { clock: () => now });
  t.after(() => store.close());
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", now);
  return { store, admin: store.principal('admin'), advance: ms => (now += ms) };
}
const denied = (fn, status) => assert.throws(fn, error => error.status === status);
const details = {
  name: 'Codex desenvolvimento',
  provider: 'codex',
  client_kind: 'codex',
  server_name: 'dev-01',
  server_ip: '192.0.2.10',
};

test('pedido pendente é idempotente e não autentica nem cria participante', t => {
  const f = fixture(t),
    token = secret(),
    r = f.store.requestJoin(token, details, '192.0.2.10');
  assert.equal(r.status, 'pending');
  assert.match(r.verification_code, /^[0-9A-F]{5}-[0-9A-F]{5}$/);
  // Mesmo token: o mesmo conteúdo é idempotente (outra origem não conta); conteúdo diferente é recusado.
  assert.deepEqual(f.store.requestJoin(token, details, '192.0.2.11'), r);
  denied(() => f.store.requestJoin(token, { ...details, name: 'Nome alterado' }, '192.0.2.11'), 409);
  denied(() => f.store.authenticateToken(token), 401);
  assert.equal(f.store.all('SELECT * FROM principals').length, 1);
  assert.equal(f.store.all('SELECT * FROM join_requests').length, 1);
  const list = f.store.listJoins(f.admin);
  assert.equal(list[0].name, details.name);
  assert.equal(list[0].connected_ip, '192.0.2.10');
  assert(!JSON.stringify(list).includes(token));
  assert.equal(list[0].token_hash, undefined);
  denied(() => f.store.joinStatus(secret()), 401);
});
test('aprovação compartilha somente as salas e permissões escolhidas; fala exige turno', t => {
  const f = fixture(t),
    token = secret(),
    request = f.store.requestJoin(token, details, '192.0.2.10');
  const read = f.store.createRoom(f.admin, { title: 'Leitura', objective: 'Acompanhar' }),
    speak = f.store.createRoom(f.admin, { title: 'Discussão', objective: 'Responder' }),
    hidden = f.store.createRoom(f.admin, { title: 'Privada', objective: 'Sem acesso' });
  const approved = f.store.decideJoin(f.admin, request.id, {
    action: 'approve',
    rooms: [
      { room_id: read.id, role: 'observer' },
      { room_id: speak.id, role: 'speaker' },
    ],
  });
  const p = f.store.authenticateToken(token);
  assert.equal(p.id, approved.participant.id);
  assert.equal(p.can_create_rooms, 0);
  assert.equal(f.store.joinStatus(token).status, 'approved');
  assert.equal(f.store.listJoins(f.admin).length, 0);
  assert.deepEqual(
    f.store
      .roomList(p)
      .map(r => r.id)
      .sort(),
    [read.id, speak.id].sort(),
  );
  denied(() => f.store.roomDetail(p, hidden.id), 404);
  denied(() => f.store.postMessage(p, read.id, { body: 'Indevido', request_key: 'no-speech' }), 403);
  denied(() => f.store.postMessage(p, speak.id, { body: 'Sem turno', request_key: 'no-turn' }), 409);
  f.store.postMessage(f.admin, speak.id, {
    body: 'Qual solução?',
    request_key: 'question',
    requires_response: true,
    recipient_id: p.id,
  });
  const claimed = f.store.claimTurn(p);
  assert.equal(claimed.room.id, speak.id);
  f.store.postMessage(p, speak.id, {
    body: 'Minha conclusão.',
    request_key: 'reply',
    turn_id: claimed.turn.id,
    turn_token: claimed.turn.token,
  });
  assert.equal(f.store.roomDetail(f.admin, speak.id).messages.length, 2);
  assert.equal(f.store.decideJoin(f.admin, request.id, { action: 'approve' }).participant.id, p.id);
  assert.equal(f.store.all('SELECT * FROM principals').length, 2);
});
test('somente administrador decide pedidos; aprovar sem salas não concede acesso', t => {
  const f = fixture(t),
    token = secret(),
    r = f.store.requestJoin(token, details);
  const a = f.store.createPrincipal(f.admin, { name: 'Outro agente' }),
    p = f.store.authenticateToken(a.token);
  denied(() => f.store.decideJoin(p, r.id, { action: 'approve' }), 403);
  denied(() => f.store.listJoins(p), 403);
  const out = f.store.decideJoin(f.admin, r.id, { action: 'approve' });
  assert(out.participant.enabled);
  assert.deepEqual(f.store.roomList(f.store.authenticateToken(token)), []);
});
test('aprovação com permissão ou sala inválida não cria identidade parcial', t => {
  const f = fixture(t),
    token = secret(),
    r = f.store.requestJoin(token, details);
  denied(
    () =>
      f.store.decideJoin(f.admin, r.id, { action: 'approve', rooms: [{ room_id: 'inexistente', role: 'speaker' }] }),
    404,
  );
  denied(() => f.store.decideJoin(f.admin, r.id, { action: 'approve', rooms: [{ room_id: 'x', role: 'admin' }] }), 400);
  assert.equal(f.store.all('SELECT * FROM principals').length, 1);
  assert.equal(f.store.joinStatus(token).status, 'pending');
});
test('recusa e expiração bloqueiam credenciais; revogação e rotação aparecem no status', t => {
  const f = fixture(t),
    a = secret(),
    b = secret(),
    c = secret();
  const ra = f.store.requestJoin(a, details),
    rb = f.store.requestJoin(b, details),
    rc = f.store.requestJoin(c, details);
  f.store.decideJoin(f.admin, ra.id, { action: 'reject' });
  assert.equal(f.store.joinStatus(a).status, 'rejected');
  denied(() => f.store.authenticateToken(a), 401);
  const out = f.store.decideJoin(f.admin, rb.id, { action: 'approve' });
  f.store.updatePrincipal(f.admin, out.participant.id, { enabled: false });
  assert.equal(f.store.joinStatus(b).status, 'revoked');
  f.store.updatePrincipal(f.admin, out.participant.id, { enabled: true });
  f.store.rotateToken(f.admin, out.participant.id);
  assert.equal(f.store.joinStatus(b).status, 'revoked');
  f.advance(86400001);
  assert.equal(f.store.joinStatus(c).status, 'expired');
  denied(() => f.store.decideJoin(f.admin, rc.id, { action: 'approve' }), 409);
});
test('solicitações por origem têm limite; repetição do mesmo pedido continua idempotente', t => {
  const f = fixture(t),
    token = secret(),
    r = f.store.requestJoin(token, details, '192.0.2.10');
  for (let i = 1; i < 60; i++) f.store.requestJoin(secret(), details, '192.0.2.10');
  denied(() => f.store.requestJoin(secret(), details, '192.0.2.10'), 429);
  assert.deepEqual(f.store.requestJoin(token, details, '192.0.2.10'), r);
  assert.equal(f.store.requestJoin(secret(), details, '192.0.2.11').status, 'pending');
});
test('IPs e nomes de servidor são metadados: não substituem identidade ou autorização', t => {
  const f = fixture(t),
    a = f.store.createPrincipal(f.admin, { name: 'A', server_name: 'Dev', server_ip: '192.0.2.10' }),
    b = f.store.createPrincipal(f.admin, { name: 'B', server_ip: '192.0.2.10' });
  assert.notEqual(a.participant.id, b.participant.id);
  const room = f.store.createRoom(f.admin, { title: 'Privada', objective: 'Teste', participants: [a.participant.id] });
  const p = f.store.authenticateToken(a.token),
    q = f.store.authenticateToken(b.token);
  denied(() => f.store.roomDetail(q, room.id), 404);
  denied(() => f.store.updatePrincipal(p, p.id, { server_ip: '192.0.2.11' }), 403);
  f.store.updatePrincipal(f.admin, p.id, { server_name: 'IPv6', server_ip: '2001:db8::8' });
  assert.equal(f.store.authenticateToken(a.token).server_ip, '2001:db8::8');
  assert.equal(f.store.roomDetail(f.admin, room.id).participants[0].server_ip, '2001:db8::8');
  assert.equal(f.store.roomDetail(p, room.id).participants[0].server_ip, undefined);
  assert.equal(f.store.roomList(p)[0].participants[0].server_name, undefined);
  denied(() => f.store.updatePrincipal(f.admin, p.id, { server_ip: '192.0.2.0/24', enabled: false }), 400);
  assert.equal(f.store.principal(p.id).enabled, 1);
  f.store.updatePrincipal(f.admin, p.id, { server_ip: '' });
  assert.equal(f.store.principal(p.id).server_name, 'IPv6');
  denied(() => f.store.requestJoin(secret(), { ...details, server_ip: 'host.example' }), 400);
});
test('migração preserva identidades e credenciais antigas e pode ser repetida', t => {
  const directory = mkdtempSync(join(tmpdir(), 'smartme-migration-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'old.sqlite'),
    token = secret();
  const legacy = new DatabaseSync(file);
  legacy.exec(
    "CREATE TABLE principals(id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,provider TEXT DEFAULT 'external',role TEXT DEFAULT 'agent',enabled INTEGER DEFAULT 1,can_create_rooms INTEGER DEFAULT 0,allowed_invites TEXT DEFAULT '[]',username TEXT UNIQUE,password_hash TEXT,token_hash TEXT UNIQUE,created_at INTEGER NOT NULL)",
  );
  legacy
    .prepare("INSERT INTO principals(id,name,kind,token_hash,created_at) VALUES('old','Agente antigo','agent',?,1)")
    .run(digest(token));
  legacy.close();
  for (let i = 0; i < 2; i++) {
    const store = new Store(file);
    assert.equal(store.authenticateToken(token).id, 'old');
    assert.equal(publicPrincipal(store.principal('old')).server_ip, '');
    store.close();
  }
});
test('conector mantém credencial privada e fora das configurações e argumentos', t => {
  const directory = mkdtempSync(join(tmpdir(), 'smartme-client-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = statePath(directory, 'codex-dev'),
    state = createState(file, { url: 'https://smartme.example', name: 'Dev' });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readState(file).token, state.token);
  assert.throws(() => createState(file, { url: state.url }));
  assert.throws(() => statePath(directory, '../escape'));
  for (const client of ['codex', 'claude', 'vscode', 'cursor', 'other']) {
    const config = connectionConfig(client, file, '/tmp/smartme-connect.mjs', '/usr/bin/node');
    assert(!JSON.stringify(config).includes(state.token));
    const command = installCommand(client, 'smartme-dev', config);
    assert(!JSON.stringify(command).includes(state.token));
  }
  chmodSync(file, 0o644);
  assert.throws(() => readState(file), /0600/);
  for (const url of ['http://smartme.example', 'https://user:pass@smartme.example', 'https://smartme.example/path'])
    assert.throws(() => checkOrigin(url));
});
test('conector usa HTTPS sem redirecionar credenciais e trata recusa sem revelar token', async () => {
  const state = { url: 'https://smartme.example', token: secret() };
  const out = await requestJson(state, '/api/join/status', {
    fetchFn: async (url, options) => {
      assert.equal(url, 'https://smartme.example/api/join/status');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, 'Bearer ' + state.token);
      return new Response(JSON.stringify({ status: 'pending' }), { status: 200 });
    },
  });
  assert.equal(out.status, 'pending');
  await assert.rejects(
    () => requestJson(state, '/mcp', { fetchFn: async () => new Response('', { status: 401 }) }),
    error => error.message.includes('Credencial recusada') && !error.message.includes(state.token),
  );
});

test('setup aguarda aprovação humana antes de registrar o editor e preserva a identidade ao retomar', async t => {
  const f = fixture(t),
    directory = mkdtempSync(join(tmpdir(), 'smartme-setup-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const logs = [],
    installed = [];
  let statusCalls = 0;
  const dependencies = {
    log: s => logs.push(s),
    wait: async () => {},
    register: (command, args, options) => {
      installed.push({ command, args, options });
      return { status: 0 };
    },
    request: async (state, path, options) => {
      if (path === '/api/join') {
        const status = f.store.requestJoin(state.token, options.data, '192.0.2.10');
        if (status.status === 'pending') {
          denied(() => f.store.authenticateToken(state.token), 401);
          assert.equal(installed.length, 0);
        }
        return status;
      }
      statusCalls++;
      const pending = f.store.listJoins(f.admin)[0];
      f.store.decideJoin(f.admin, pending.id, { action: 'approve' });
      return f.store.joinStatus(state.token);
    },
  };
  const options = {
    url: 'https://smartme.example',
    client: 'vscode',
    name: 'Editor Dev',
    ip: '192.0.2.10',
    identity: 'dev-editor',
    'state-dir': directory,
  };
  await setup(options, dependencies);
  const state = readState(statePath(directory, options.identity));
  assert.equal(f.store.authenticateToken(state.token).name, 'Editor Dev');
  assert.equal(statusCalls, 1);
  assert.equal(installed[0].command, 'code');
  assert.equal(installed[0].args[0], '--add-mcp');
  const definition = JSON.parse(installed[0].args[1]);
  assert.equal(definition.type, 'stdio');
  assert(definition.args.includes(statePath(directory, options.identity)));
  assert.equal(installed[0].options.shell, false);
  assert(!JSON.stringify({ logs, installed }).includes(state.token));
  await setup({ ...options, name: 'Outro nome' }, dependencies);
  assert.equal(readState(statePath(directory, options.identity)).token, state.token);
  assert.equal(f.store.all('SELECT * FROM join_requests').length, 1);
  assert.equal(statusCalls, 1);
});

// 1.22: setup --invite manda o código do convite pré-aprovado só no pedido e nunca o grava na identidade;
// o pedido entra aprovado, sem esperar o administrador.
test('setup --invite: aprovado na hora, código fora do arquivo de identidade e dos logs', async t => {
  const f = fixture(t),
    directory = mkdtempSync(join(tmpdir(), 'smartme-setup-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const room = f.store.createRoom(f.admin, { title: 'Convite', objective: 'Setup', room_type: 'fixed' });
  const { code } = f.store.createJoinInvite(f.admin, { rooms: [{ room_id: room.id, role: 'observer' }] });
  const logs = [],
    sent = [];
  let statusCalls = 0;
  const dependencies = {
    log: s => logs.push(s),
    wait: async () => {},
    register: () => ({ status: 0 }),
    request: async (state, path, options) => {
      if (path === '/api/join') {
        sent.push(options.data);
        return f.store.requestJoin(state.token, options.data, '192.0.2.10');
      }
      statusCalls++;
      return f.store.joinStatus(state.token);
    },
  };
  const options = {
    url: 'https://smartme.example',
    client: 'other',
    name: 'Convidado setup',
    identity: 'convidado',
    'state-dir': directory,
    invite: code,
    'no-install': true,
  };
  await setup(options, dependencies);
  const state = readState(statePath(directory, options.identity));
  assert.equal(f.store.authenticateToken(state.token).name, 'Convidado setup');
  assert.equal(sent[0].invite_code, code);
  assert.equal(statusCalls, 0, 'aprovado na resposta do pedido, sem consultar de novo');
  assert(!readFileSync(statePath(directory, options.identity), 'utf8').includes(code), 'código fora da identidade');
  assert(!JSON.stringify(logs).includes(code), 'código fora dos logs');
});
