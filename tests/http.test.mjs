import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, secret } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { hashPassword } from '../src/auth.mjs';
import { randomUUID } from 'node:crypto';
import { rootHomePattern } from './host-marks.mjs';
const publicDir = join(dirname(fileURLToPath(import.meta.url)), '../public');
class Response extends Writable {
  constructor() {
    super();
    this.headers = {};
    this.statusCode = 200;
    this.headersSent = false;
    this.output = '';
  }
  setHeader(k, v) {
    this.headers[k.toLowerCase()] = v;
  }
  writeHead(code, headers = {}) {
    this.statusCode = code;
    for (const [k, v] of Object.entries(headers)) this.setHeader(k, v);
    this.headersSent = true;
    return this;
  }
  _write(chunk, encoding, cb) {
    this.output += chunk.toString();
    cb();
  }
}
async function request(handler, path, { method = 'GET', data, headers = {}, remoteAddress = '127.0.0.1' } = {}) {
  const req = new PassThrough();
  req.method = method;
  req.url = path;
  req.headers = { ...(data !== undefined ? { 'content-type': 'application/json' } : {}), ...headers };
  req.socket = { remoteAddress };
  const res = new Response();
  const finished = new Promise(resolve => res.on('finish', resolve));
  req.end(data !== undefined ? JSON.stringify(data) : undefined);
  await handler(req, res);
  await finished;
  let json;
  try {
    json = JSON.parse(res.output);
  } catch {
    // resposta não-JSON: json fica undefined
  }
  return { status: res.statusCode, headers: res.headers, text: res.output, json };
}
function fixture(t) {
  const store = new Store(':memory:');
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Admin','human','admin','admin',?)",
    Date.now(),
  );
  t.after(() => store.close());
  const admin = store.principal('admin'),
    s = store.addSession(admin);
  return {
    store,
    admin,
    handler: createHandler(store, { origin: 'https://smartme.example', publicDir }),
    auth: { cookie: `__Host-smartme_session=${s.token}`, 'x-csrf-token': s.csrf },
  };
}

test('painel exige sessão para dados e nunca serve código, banco ou credenciais', async t => {
  const f = fixture(t);
  for (const path of ['/api/rooms', '/api/participants']) assert.equal((await request(f.handler, path)).status, 401);
  for (const path of ['/private/initial-access.txt', '/data/smartme.sqlite', '/server.mjs', '/.env'])
    assert.equal((await request(f.handler, path)).status, 404);
  // Caminho com `..` não chega à rota (1.13.1): 400, fora da forma canônica.
  for (const path of ['/../private/initial-access.txt', '/..\\private/initial-access.txt'])
    assert.equal((await request(f.handler, path)).status, 400);
  const page = await request(f.handler, '/');
  assert.equal(page.status, 200);
  assert(page.headers['content-security-policy'].includes("script-src 'self'"));
});
test('onboarding é público, anuncia URLs confiáveis e não revela participantes ou segredos', async t => {
  const f = fixture(t),
    secretName = 'Pessoa que só existe em sala privada';
  f.store.createPrincipal(f.admin, { name: secretName, provider: 'codex' });
  for (const path of ['/connect', '/connect.js', '/llms.txt', '/.well-known/smartme.json']) {
    const out = await request(f.handler, path, { headers: { host: 'evil.example' } });
    assert.equal(out.status, 200);
    assert(!out.text.includes(secretName));
    assert.doesNotMatch(out.text, rootHomePattern);
    assert(!out.text.includes('/home/smartme/private'));
    const head = await request(f.handler, path, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.text, '');
  }
  const manifest = (await request(f.handler, '/.well-known/smartme.json')).json;
  assert.equal(manifest.schema_version, '1.0');
  assert.equal(manifest.origin, 'https://smartme.example');
  assert.equal(manifest.enrollment.approval_required, true);
  assert.equal(manifest.mcp.url, 'https://smartme.example/mcp');
  assert(manifest.notifications.automatic_delivery_requires_client_receiver);
  assert(!JSON.stringify(manifest).includes('evil.example'));
  for (const path of ['/api/rooms', '/api/participants', '/api/requests', '/api/agent/events'])
    assert.equal((await request(f.handler, path)).status, 401);
  const guide = await request(f.handler, '/llms.txt');
  assert(guide.headers['content-type'].startsWith('text/plain'));
  assert(guide.text.includes('verification_code'));
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM join_requests').n, 0);
});
test('mutação exige CSRF e rejeita origem de outro site', async t => {
  const f = fixture(t),
    data = { title: 'Sala', objective: 'Teste' };
  assert.equal(
    (await request(f.handler, '/api/rooms', { method: 'POST', data, headers: { cookie: f.auth.cookie } })).status,
    403,
  );
  assert.equal(
    (
      await request(f.handler, '/api/rooms', {
        method: 'POST',
        data,
        headers: { ...f.auth, origin: 'https://evil.example' },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await request(f.handler, '/api/rooms', {
        method: 'POST',
        data,
        headers: { ...f.auth, origin: 'https://smartme.example' },
      })
    ).status,
    201,
  );
});
test('MCP exige credencial válida inclusive no handshake e na descoberta', async t => {
  const f = fixture(t),
    data = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } };
  const headers = { accept: 'application/json, text/event-stream' };
  const denied = await request(f.handler, '/mcp', { method: 'POST', headers, data });
  assert.equal(denied.status, 401);
  assert(denied.headers['www-authenticate']);
  const participant = f.store.createPrincipal(f.admin, { name: 'Claude', provider: 'claude' });
  headers.authorization = `Bearer ${participant.token}`;
  const out = await request(f.handler, '/mcp', { method: 'POST', headers, data });
  assert.equal(out.status, 200);
  assert.equal(out.json.result.serverInfo.name, 'smartme');
  assert.equal(
    (
      await request(f.handler, '/mcp', {
        method: 'POST',
        headers: { ...headers, origin: 'https://evil.example' },
        data,
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await request(f.handler, '/mcp', {
        method: 'POST',
        headers: { ...headers, 'mcp-protocol-version': 'invalid' },
        data,
      })
    ).status,
    400,
  );
});
test('Streamable HTTP aceita notificação sem corpo e recusa GET com 405', async t => {
  const f = fixture(t);
  const p = f.store.createPrincipal(f.admin, { name: 'Agente' });
  const headers = { authorization: `Bearer ${p.token}`, accept: 'application/json, text/event-stream' };
  const out = await request(f.handler, '/mcp', {
    method: 'POST',
    headers,
    data: { jsonrpc: '2.0', method: 'notifications/initialized' },
  });
  assert.equal(out.status, 202);
  assert.equal(out.text, '');
  assert.equal((await request(f.handler, '/mcp', { headers })).status, 405);
});
test('encerramento por bearer exige uma sessão própria e não aceita outro destinatário', async t => {
  const f = fixture(t),
    a = f.store.createPrincipal(f.admin, { name: 'Sessão A', session_id: randomUUID() }),
    b = f.store.createPrincipal(f.admin, { name: 'Sessão B', session_id: randomUUID() }),
    fixed = f.store.createPrincipal(f.admin, { name: 'Fixo' });
  const post = (headers, data = {}) => request(f.handler, '/api/connection/close', { method: 'POST', headers, data });
  assert.equal((await post(f.auth)).status, 401);
  assert.equal((await post({ authorization: 'Bearer ' + fixed.token })).status, 403);
  assert.equal((await post({ authorization: 'Bearer ' + a.token }, { principal_id: b.participant.id })).status, 400);
  assert.equal((await post({ authorization: 'Bearer ' + a.token })).status, 200);
  assert.throws(
    () => f.store.authenticateToken(a.token),
    e => e.status === 401,
  );
  assert(f.store.authenticateToken(b.token));
});
test('health público anuncia compatibilidade com sessões sem expor identidades', async t => {
  const f = fixture(t),
    out = await request(f.handler, '/healthz');
  assert.equal(out.status, 200);
  assert(out.json.features.includes('session-launch'));
  assert(out.json.features.includes('consultations'));
  assert.equal(out.json.participants, undefined);
});
test('login cria cookie protegido, logout revoga sessão', async t => {
  const f = fixture(t);
  f.store.run(
    'UPDATE principals SET password_hash=? WHERE id=?',
    await hashPassword('Senha suficientemente longa!'),
    'admin',
  );
  const out = await request(f.handler, '/api/login', {
    method: 'POST',
    data: { username: 'admin', password: 'Senha suficientemente longa!' },
  });
  assert.equal(out.status, 200);
  assert(out.headers['set-cookie'].includes('HttpOnly'));
  assert(out.headers['set-cookie'].includes('Secure'));
  assert(out.headers['set-cookie'].includes('SameSite=Strict'));
  const auth = { cookie: out.headers['set-cookie'].split(';')[0], 'x-csrf-token': out.json.csrf };
  assert.equal((await request(f.handler, '/api/me', { headers: auth })).status, 200);
  assert.equal((await request(f.handler, '/api/logout', { method: 'POST', headers: auth })).status, 200);
  assert.equal((await request(f.handler, '/api/me', { headers: auth })).status, 401);
});
test('tentativas repetidas de login são limitadas', async t => {
  const f = fixture(t);
  for (let i = 0; i < 5; i++)
    assert.equal(
      (await request(f.handler, '/api/login', { method: 'POST', data: { username: 'admin', password: 'errada' } }))
        .status,
      401,
    );
  assert.equal(
    (await request(f.handler, '/api/login', { method: 'POST', data: { username: 'admin', password: 'errada' } }))
      .status,
    429,
  );
});
test('revogar um observador encerra sua sessão e bloqueia exportação', async t => {
  const f = fixture(t);
  const p = f.store.createPrincipal(f.admin, { name: 'Pessoa', kind: 'human', username: 'pessoa' }, 'hash');
  const observer = f.store.principal(p.participant.id),
    s = f.store.addSession(observer);
  const room = f.store.createRoom(f.admin, { title: 'Privada', objective: 'Teste', participants: [observer.id] });
  const headers = { cookie: `__Host-smartme_session=${s.token}` };
  assert.equal((await request(f.handler, `/api/rooms/${room.id}/export`, { headers })).status, 200);
  f.store.updatePrincipal(f.admin, observer.id, { enabled: false });
  assert.equal((await request(f.handler, `/api/rooms/${room.id}/export`, { headers })).status, 401);
});
test('corpos inválidos e grandes são recusados antes de criar registros', async t => {
  const f = fixture(t);
  assert.equal((await request(f.handler, '/api/rooms', { method: 'POST', data: null, headers: f.auth })).status, 400);
  assert.equal(
    (
      await request(f.handler, '/api/rooms', {
        method: 'POST',
        data: { title: 'A', objective: 'a'.repeat(70000) },
        headers: f.auth,
      })
    ).status,
    413,
  );
  assert.equal(f.store.all('SELECT * FROM rooms').length, 0);
});

test('cliente solicita conexão e administrador aprova; MCP continua privado até a decisão', async t => {
  const f = fixture(t),
    token = secret(),
    headers = { authorization: 'Bearer ' + token };
  const out = await request(f.handler, '/api/join', {
    method: 'POST',
    headers,
    data: { name: 'CLI dev', provider: 'codex', server_ip: '192.0.2.8' },
  });
  assert.equal(out.status, 202);
  assert.equal((await request(f.handler, '/api/requests')).status, 401);
  const list = await request(f.handler, '/api/requests', { headers: f.auth });
  assert.equal(list.json.requests[0].id, out.json.id);
  assert.equal(list.json.requests[0].token_hash, undefined);
  const mcp = { jsonrpc: '2.0', id: 1, method: 'initialize' },
    mcpHeaders = { ...headers, accept: 'application/json, text/event-stream' };
  assert.equal((await request(f.handler, '/mcp', { method: 'POST', headers: mcpHeaders, data: mcp })).status, 401);
  assert.equal((await request(f.handler, '/api/join/status', { headers })).json.status, 'pending');
  assert.equal(
    (await request(f.handler, '/api/join/status', { headers: { authorization: 'Bearer ' + secret() } })).status,
    401,
  );
  assert.equal(
    (
      await request(f.handler, `/api/requests/${out.json.id}`, {
        method: 'POST',
        headers: { cookie: f.auth.cookie },
        data: { action: 'approve' },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await request(f.handler, `/api/requests/${out.json.id}`, {
        method: 'POST',
        headers: { ...f.auth, origin: 'https://evil.example' },
        data: { action: 'approve' },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await request(f.handler, `/api/requests/${out.json.id}`, {
        method: 'POST',
        headers: f.auth,
        data: { action: 'approve' },
      })
    ).status,
    200,
  );
  assert.equal((await request(f.handler, '/api/join/status', { headers })).json.status, 'approved');
  assert.equal((await request(f.handler, '/mcp', { method: 'POST', headers: mcpHeaders, data: mcp })).status, 200);
  const p = f.store.authenticateToken(token),
    s = f.store.addSession(p);
  assert.equal(
    (await request(f.handler, '/api/requests', { headers: { cookie: `__Host-smartme_session=${s.token}` } })).status,
    403,
  );
});
test('IP observado ignora cabeçalhos do visitante e aceita somente o proxy Unix confiável', async t => {
  const f = fixture(t),
    handler = createHandler(f.store, { origin: 'https://smartme.example', publicDir, trustUnixProxy: true });
  const a = await request(handler, '/api/join', {
    method: 'POST',
    remoteAddress: '192.0.2.8',
    headers: { authorization: 'Bearer ' + secret(), 'x-real-ip': '192.0.2.99' },
    data: { name: 'Direto' },
  });
  const b = await request(handler, '/api/join', {
    method: 'POST',
    remoteAddress: null,
    headers: { authorization: 'Bearer ' + secret(), 'x-real-ip': '192.0.2.9' },
    data: { name: 'Nginx' },
  });
  const list = f.store.listJoins(f.admin);
  assert.equal(list.find(r => r.id === a.json.id).connected_ip, '192.0.2.8');
  assert.equal(list.find(r => r.id === b.json.id).connected_ip, '192.0.2.9');
  const agent = f.store.createPrincipal(f.admin, { name: 'Agent' });
  await request(handler, '/mcp', {
    method: 'POST',
    remoteAddress: '192.0.2.10',
    headers: {
      authorization: 'Bearer ' + agent.token,
      accept: 'application/json, text/event-stream',
      'x-real-ip': '192.0.2.99',
    },
    data: { jsonrpc: '2.0', id: 1, method: 'ping' },
  });
  assert.equal(f.store.principal(agent.participant.id).connected_ip, '192.0.2.10');
});
test('conector pode ser baixado sem expor o código interno ou credenciais', async t => {
  const f = fixture(t),
    client = await request(f.handler, '/client.mjs');
  assert.equal(client.status, 200);
  assert(client.text.includes('export async function main'));
  assert.equal((await request(f.handler, '/src/store.mjs')).status, 404);
});
test('createHandler exige origem válida e compara Origin pela forma canônica', async t => {
  const f = fixture(t);
  for (const origin of [undefined, '', 'smartme.example', 'ftp://smartme.example'])
    assert.throws(() => createHandler(f.store, { origin, publicDir }), { name: 'ConfigError' }, String(origin));
  // Caminho, porta padrão e maiúsculas são descartados: vale esquema://host[:porta].
  const handler = createHandler(f.store, { origin: 'https://Smartme.Example:443/painel/', publicDir }),
    data = { title: 'Sala', objective: 'Teste' };
  assert.equal((await request(handler, '/.well-known/smartme.json')).json.origin, 'https://smartme.example');
  const post = origin =>
    request(handler, '/api/rooms', { method: 'POST', data, headers: { ...f.auth, origin } }).then(out => out.status);
  assert.equal(await post('https://smartme.example'), 201);
  assert.equal(await post('https://smartme.example.evil'), 403);
});

// 1.22: convite pré-aprovado pelo HTTP: só sessão do administrador cria (CSRF), lista e revoga; o código
// sai só na criação; POST /api/join com o código entra aprovado.
test('convite pré-aprovado: criar, listar sem código, entrar com ele e revogar', async t => {
  const f = fixture(t);
  const room = f.store.createRoom(f.admin, { title: 'Convite', objective: 'HTTP', room_type: 'fixed' });
  const headers = { ...f.auth, origin: 'https://smartme.example' };
  assert.equal((await request(f.handler, '/api/join-invites')).status, 401);
  const created = await request(f.handler, '/api/join-invites', {
    method: 'POST',
    data: { rooms: [{ room_id: room.id, role: 'observer' }], expires_in_seconds: 600 },
    headers,
  });
  assert.equal(created.status, 201, created.text);
  assert.match(created.json.code, /^inv_/);
  const listed = await request(f.handler, '/api/join-invites', { headers });
  assert.equal(listed.json.invites.length, 1);
  assert.doesNotMatch(listed.text, /inv_/);
  const token = secret();
  const joined = await request(f.handler, '/api/join', {
    method: 'POST',
    data: { name: 'Convidado HTTP', invite_code: created.json.code },
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(joined.status, 202, joined.text);
  assert.equal(joined.json.status, 'approved');
  const other = await request(f.handler, '/api/join-invites', {
    method: 'POST',
    data: { rooms: [{ room_id: room.id, role: 'speaker' }] },
    headers,
  });
  const revoked = await request(f.handler, `/api/join-invites/${other.json.invite.id}/revoke`, {
    method: 'POST',
    data: {},
    headers,
  });
  assert.equal(revoked.json.invite.state, 'revoked');
});
