// 1.13 (F7) no HTTP: X-Smartme-Request-Id aleatório em toda resposta (e na linha de falha do journal),
// Retry-After em todo 429 e drenagem (store.draining): 503 draining igual para qualquer rota e
// credencial, com Retry-After: 5 e Connection: close; claim_turn que já passou do portão devolve
// {turn: null, draining, retry_after_ms}. SMARTME_ORIGIN não canônica: o servidor sai 78.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, AppError, secret } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { codedError } from '../src/contracts.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { EX_CONFIG, originFromEnv } from '../src/config.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)),
  ORIGIN = 'https://smartme.example.test';

async function fixture(t) {
  const store = new Store(':memory:');
  store.run(
    "INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)",
    Date.now(),
  );
  const admin = store.principal('admin'),
    agent = store.createPrincipal(admin, { name: 'Agente', provider: 'claude' }),
    session = store.addSession(admin);
  const server = createServer(
    createHandler(store, { origin: ORIGIN, publicDir: join(root, 'public'), secureCookies: false }),
  );
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = 'GET', headers = {}, body } = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // asset ou corpo vazio
    }
    return { status: response.status, headers: response.headers, text, json };
  };
  const panel = { Cookie: `smartme_session=${session.token}`, 'X-CSRF-Token': session.csrf };
  const mcp = (name, args = {}) =>
    call('/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${agent.token}`, Accept: 'application/json, text/event-stream' },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });
  return { store, admin, agent, session, base, call, panel, mcp };
}
const requestId = response => response.headers.get('x-smartme-request-id');

test('X-Smartme-Request-Id: 128 bits aleatórios em toda resposta, sucesso, erro, asset e SSE', async t => {
  const f = await fixture(t);
  const responses = [
    await f.call('/healthz'),
    await f.call('/.well-known/smartme.json'),
    await f.call('/llms.txt'),
    await f.call('/nao-existe'),
    await f.call('/api/me'),
    await f.call('/api/me', { headers: f.panel }),
    await f.call('/healthz', { headers: { Origin: 'https://outra.example' } }),
    await f.mcp('whoami'),
    await f.call('/mcp', { method: 'POST', body: {} }),
  ];
  assert.deepEqual(
    responses.map(r => r.status),
    [200, 200, 200, 404, 401, 200, 403, 200, 401],
  );
  const ids = responses.map(requestId);
  for (const id of ids) assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(new Set(ids).size, ids.length, 'um id por pedido');
  // Nada do pedido no id: nem relógio, nem contador, nem a credencial.
  for (const id of ids) {
    assert(!id.includes(String(Date.now()).slice(0, 8)));
    assert(!f.agent.token.includes(id) && !id.includes(f.session.token.slice(0, 8)));
  }
  // SSE: o id sai nos cabeçalhos do fluxo, antes do primeiro quadro.
  const controller = new AbortController();
  t.after(() => controller.abort());
  const stream = await fetch(f.base + '/api/agent/events?protocol=2', {
    headers: { Authorization: `Bearer ${f.agent.token}` },
    signal: controller.signal,
  });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type'), /^text\/event-stream/);
  assert.match(requestId(stream), /^[0-9a-f]{32}$/);
  assert(!ids.includes(requestId(stream)));
  controller.abort();
});

test('falha interna leva o id do pedido na linha do journal, sem corpo nem credencial', async t => {
  const f = await fixture(t),
    errors = t.mock.method(console, 'error', () => {});
  f.store.directContacts = () => {
    throw new TypeError('contatos quebrou');
  };
  const out = await f.call('/api/direct/contacts?token=abc', { headers: f.panel });
  assert.equal(out.status, 500);
  const [entry] = errors.mock.calls.map(c => JSON.parse(c.arguments[0]));
  assert.equal(entry.requestId, requestId(out));
  assert.deepEqual(Object.keys(entry).sort(), ['level', 'message', 'method', 'pathname', 'requestId', 'stack']);
  assert(!JSON.stringify(entry).includes('token=abc') && !JSON.stringify(entry).includes(f.session.token));
});

test('Retry-After em todo 429: limite real do Store, recusa com retry_after_ms e sem prazo conhecido', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 60; i++)
    f.store.requestJoin(secret(), { name: `Pedido ${i}`, provider: 'codex', client_kind: 'codex' }, '127.0.0.1');
  const limited = await f.call('/api/join', {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret()}` },
    body: { name: 'Mais um', provider: 'codex', client_kind: 'codex' },
  });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60', 'sem prazo conhecido: a menor janela dos limites');
  assert.deepEqual(limited.json, { error: 'Limite de solicitações por origem atingido. Aguarde uma hora.' });
  for (const [ms, expected] of [
    [1, '1'],
    [1500, '2'],
    [5000, '5'],
    [0, '1'],
  ]) {
    f.store.directContacts = () => {
      throw codedError('rate_limited', 'Aguarde.', { retry_after_ms: ms });
    };
    const out = await f.call('/api/direct/contacts', { headers: f.panel });
    assert.equal(out.status, 429);
    assert.equal(out.headers.get('retry-after'), expected, `${ms} ms`);
    assert.deepEqual(out.json, { error: 'Aguarde.', code: 'rate_limited' });
  }
  f.store.directContacts = () => {
    throw new AppError(409, 'Conflito.');
  };
  assert.equal((await f.call('/api/direct/contacts', { headers: f.panel })).headers.get('retry-after'), null);
});

test('drenagem: 503 draining idêntico em qualquer rota e credencial, sem log e sem estado', async t => {
  const f = await fixture(t),
    errors = t.mock.method(console, 'error', () => {});
  f.store.draining = true;
  const probes = [
    await f.call('/healthz'),
    await f.call('/.well-known/smartme.json'),
    await f.call('/client.mjs'),
    await f.call('/nao-existe'),
    await f.call('/api/me'),
    await f.call('/api/me', { headers: f.panel }),
    await f.call('/api/rooms', { method: 'POST', headers: f.panel, body: { title: 'x' } }),
    await f.mcp('claim_turn'),
    await f.call('/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + secret() }, body: {} }),
    await f.call('/api/agent/events?protocol=2', { headers: { Authorization: `Bearer ${f.agent.token}` } }),
    await f.call('/api/files/' + secret(), { headers: { Authorization: `Bearer ${f.agent.token}` } }),
  ];
  for (const out of probes) {
    assert.equal(out.status, 503);
    assert.equal(out.headers.get('retry-after'), '5');
    assert.equal(out.headers.get('connection'), 'close');
    assert.match(requestId(out), /^[0-9a-f]{32}$/);
    assert.equal(out.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(out.text, probes[0].text, 'o mesmo corpo para todos: nada sobre rota, credencial ou estado');
  }
  assert.deepEqual(probes[0].json, {
    error: 'O serviço está reiniciando. Tente de novo em instantes.',
    code: 'draining',
  });
  assert.equal(errors.mock.callCount(), 0, 'recusa prevista do encerramento não vai ao journal');
  // Origin errada continua 403 antes de tudo.
  assert.equal((await f.call('/healthz', { headers: { Origin: 'https://outra.example' } })).status, 403);
  f.store.draining = false;
  assert.equal((await f.call('/healthz')).status, 200);
});

test('drenagem no Store: claim_turn que passou do portão não assume trabalho e pede nova tentativa', async t => {
  const f = await fixture(t);
  const room = f.store.createRoom(f.admin, {
    title: 'Drenagem',
    objective: 'Turno pendente durante o encerramento',
    participants: [f.store.authenticateToken(f.agent.token).id],
    participation_mode: 'open',
    limit_policy: 'time_only',
    max_seconds: 600,
  });
  f.store.postMessage(f.admin, room.id, {
    body: 'Pergunta',
    requires_response: true,
    mentions: [f.store.authenticateToken(f.agent.token).id],
    notify: 'mentioned',
    request_key: 'drenagem',
  });
  f.store.draining = true;
  const actor = f.store.authenticateToken(f.agent.token);
  const out = dispatchMcp(f.store, actor, {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'claim_turn', arguments: {} },
  });
  assert.deepEqual(out.result.structuredContent, { turn: null, draining: true, retry_after_ms: 5000 });
  assert.equal(
    f.store.get("SELECT COUNT(*) AS n FROM response_requests WHERE execution_state='running'").n,
    0,
    'nenhuma licença nova durante o encerramento',
  );
  f.store.draining = false;
  const after = dispatchMcp(f.store, actor, {
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'claim_turn', arguments: {} },
  });
  assert(after.result.structuredContent.turn?.token, 'depois do reinício o trabalho continua lá');
});

test('SMARTME_ORIGIN não canônica: originFromEnv canônico recusa; server.mjs sai 78 sem criar base', async t => {
  for (const value of [
    'https://smartme.example/',
    'https://Smartme.example',
    'https://smartme.example:443',
    'https://user:senha@smartme.example',
    'https://smartme.example/painel',
    'https://smartme.example?x=1',
    'https://smartme.example#y',
  ])
    assert.throws(
      () => originFromEnv({ SMARTME_ORIGIN: value }, { canonical: true }),
      { name: 'ConfigError', message: /^SMARTME_ORIGIN não canônica: use https:\/\/smartme\.example \(/ },
      value,
    );
  assert.throws(() => originFromEnv({ SMARTME_ORIGIN: 'https://meu_host.example' }, { canonical: true }), {
    message: /^SMARTME_ORIGIN não canônica: o host só aceita/,
  });
  for (const value of [
    'https://smartme.example',
    'http://127.0.0.1:8787',
    'https://[::1]:8443',
    'https://xn--ao-dla.example',
  ])
    assert.equal(originFromEnv({ SMARTME_ORIGIN: value }, { canonical: true }), value);
  // Sem canonical (worker, adaptador, bootstrap) a forma com barra continua aceita e canonicalizada.
  assert.equal(originFromEnv({ SMARTME_ORIGIN: 'https://smartme.example/' }), 'https://smartme.example');

  const directory = await mkdtemp(join(tmpdir(), 'smartme-origin-113-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SMARTME_')));
  const run = extra =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [join(root, 'server.mjs')], {
        env: {
          ...env,
          SMARTME_SOCKET: join(directory, 'smartme.sock'),
          SMARTME_DATABASE: join(directory, 'smartme.sqlite'),
          SMARTME_FILES_DIRECTORY: join(directory, 'files'),
          ...extra,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '',
        stderr = '';
      child.stdout.on('data', chunk => (stdout += chunk));
      child.stderr.on('data', chunk => (stderr += chunk));
      child.once('error', reject);
      child.once('close', code => resolve({ code, stdout, stderr }));
    });
  const slash = await run({ SMARTME_ORIGIN: 'https://user:senha@smartme.example/' });
  assert.equal(slash.code, EX_CONFIG, slash.stderr);
  assert.equal(slash.stdout, '');
  assert.equal(
    slash.stderr.trim(),
    'SMARTME_ORIGIN não canônica: use https://smartme.example (sem caminho, barra final, porta padrão, consulta, fragmento ou credencial).',
  );
  assert(!slash.stderr.includes('senha'), 'a mensagem não ecoa a credencial da URL');
  const budget = await run({ SMARTME_ORIGIN: 'https://smartme.example', SMARTME_STARTUP_RETENTION_MS: '10s' });
  assert.equal(budget.code, EX_CONFIG, budget.stderr);
  assert.match(budget.stderr, /^SMARTME_STARTUP_RETENTION_MS inválida: informe milissegundos, de 0 a 3600000\.$/m);
  for (const path of ['smartme.sock', 'smartme.sqlite'])
    await assert.rejects(access(join(directory, path)), { code: 'ENOENT' }, path);
});
