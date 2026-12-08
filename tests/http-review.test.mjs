import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { createServer, request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { Store, AppError, digest } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { hashPassword } from '../src/auth.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)),
  publicDir = join(root, 'public'),
  sha256 = value => createHash('sha256').update(value).digest('hex');

// Writable de teste: blockOn(chunk) → true simula consumidor lento (write → false).
class Response extends Writable {
  constructor({ blockOn } = {}) {
    super();
    this.headers = {};
    this.statusCode = 200;
    this.headersSent = false;
    this.output = '';
    this.blockOn = blockOn;
  }
  setHeader(key, value) {
    this.headers[key.toLowerCase()] = value;
  }
  writeHead(status, headers = {}) {
    this.statusCode = status;
    for (const [key, value] of Object.entries(headers)) this.setHeader(key, value);
    this.headersSent = true;
    return this;
  }
  write(chunk, ...args) {
    const accepted = super.write(chunk, ...args);
    return this.blockOn?.(String(chunk)) ? false : accepted;
  }
  _write(chunk, encoding, callback) {
    this.output += chunk.toString();
    callback();
  }
}
function begin(handler, path, { method = 'GET', headers = {}, remoteAddress = '127.0.0.1', res } = {}) {
  const req = new PassThrough();
  Object.assign(req, { method, url: path, headers, socket: { remoteAddress } });
  const response = res ?? new Response(),
    handling = handler(req, response);
  return { req, res: response, handling };
}
async function request(handler, path, { data, bytes, headers = {}, ...options } = {}) {
  const type =
    data !== undefined
      ? { 'content-type': 'application/json' }
      : bytes !== undefined
        ? { 'content-type': 'application/octet-stream' }
        : {};
  const pending = begin(handler, path, { ...options, headers: { ...type, ...headers } });
  pending.req.end(data !== undefined ? JSON.stringify(data) : bytes);
  await pending.handling;
  let json;
  try {
    json = JSON.parse(pending.res.output);
  } catch {
    // Resposta sem JSON (SSE ou corpo vazio).
  }
  return { status: pending.res.statusCode, headers: pending.res.headers, text: pending.res.output, json };
}
const frames = text =>
  text
    .split('\n\n')
    .filter(frame => frame.includes('data: '))
    .map(frame => ({
      event: frame.match(/^event: (.+)$/m)?.[1],
      id: frame.match(/^id: (.+)$/m)?.[1],
      data: JSON.parse(frame.match(/^data: (.+)$/m)[1]),
    }));
const ofEvent = (text, event) => frames(text).filter(frame => frame.event === event);

async function fixture(t, { timers = false, files = false, ...handlerOptions } = {}) {
  const intervals = new Set();
  if (timers) {
    t.mock.method(globalThis, 'setInterval', callback => {
      const handle = { callback, unref() {} };
      intervals.add(handle);
      return handle;
    });
    t.mock.method(globalThis, 'clearInterval', handle => intervals.delete(handle));
  }
  const store = new Store(':memory:'),
    responses = [];
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Administrador','human','admin','admin',?)",
    Date.now(),
  );
  const admin = store.principal('admin');
  const human = (name, hash = 'fixture-password-hash') => {
    const made = store.createPrincipal(admin, { name, kind: 'human', username: name.toLowerCase() }, hash);
    store.updatePrincipal(admin, made.participant.id, { can_contact: true });
    return store.principal(made.participant.id);
  };
  const alice = human('Alice'),
    made = store.createPrincipal(admin, { name: 'Agente lento', provider: 'codex' }),
    agentToken = made.token,
    agent = store.authenticateToken(agentToken);
  store.updatePrincipal(admin, agent.id, { can_contact: true });
  const room = store.createRoom(admin, {
    title: 'Revisão HTTP',
    objective: 'Contrapressão, prazos e auditoria',
    participants: [agent.id],
    participation_mode: 'open',
    limit_policy: 'time_only',
  });
  let fileService, directory;
  if (files) {
    directory = await mkdtemp(join(tmpdir(), 'smartme-http-review-'));
    fileService = await createRoomFileService(store, { rootDir: directory });
    store.fileService = fileService;
  }
  const auth = p => {
    const session = store.addSession(p);
    return { cookie: '__Host-smartme_session=' + session.token, 'x-csrf-token': session.csrf, token: session.token };
  };
  const handler = createHandler(store, {
    origin: 'https://smartme.example',
    publicDir,
    ...(fileService ? { fileService } : {}),
    ...handlerOptions,
  });
  t.after(async () => {
    for (const res of responses) res.destroy();
    store.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  });
  // Abre um fluxo SSE e devolve o timer de intervalo criado por ele.
  const stream = (path, headers, res) => {
    const before = new Set(intervals),
      pending = begin(handler, path, { headers, res });
    responses.push(pending.res);
    pending.req.end();
    const timer = () => [...intervals].find(handle => !before.has(handle));
    return { ...pending, tick: () => timer()?.callback() };
  };
  return {
    store,
    admin,
    alice,
    agent,
    agentToken,
    agentAuth: { authorization: 'Bearer ' + agentToken },
    room,
    auth,
    handler,
    stream,
    intervals,
    sendDirect: count => {
      for (let i = 1; i <= count; i++)
        store.sendDirectMessage(alice, {
          recipient_id: agent.id,
          body: 'Mensagem privada ' + i,
          request_key: 'dm-' + randomUUID(),
        });
    },
  };
}
// Consumidor que recusa somente a primeira notificação e avisa quando isso acontece.
function slowOnFirstNotification() {
  let paused;
  const blocked = new Promise(resolve => (paused = resolve));
  let refused = false;
  const res = new Response({
    blockOn: chunk => {
      if (refused || !chunk.includes('event: notification')) return false;
      refused = true;
      paused();
      return true;
    },
  });
  return { res, blocked };
}

test('SSE de agente espera drain: cursor só após o lote aceito e tick concorrente não duplica', async t => {
  const f = await fixture(t, { timers: true });
  f.sendDirect(3);
  const slow = slowOnFirstNotification(),
    sse = f.stream('/api/agent/events?private_after=0', f.agentAuth, slow.res);
  await slow.blocked;
  assert.equal(slow.res.writableEnded, false);
  assert.equal(ofEvent(slow.res.output, 'notification').length, 1);
  assert(!slow.res.output.includes('event: cursor'));
  const length = slow.res.output.length;
  await sse.tick();
  assert.equal(slow.res.output.length, length, 'tick concorrente durante drain não escreve outro lote');
  slow.res.emit('drain');
  await sse.handling;
  const notices = ofEvent(slow.res.output, 'notification'),
    cursors = ofEvent(slow.res.output, 'cursor');
  assert.equal(notices.length, 3);
  assert.equal(new Set(notices.map(n => n.data.key)).size, 3);
  assert.equal(cursors.length, 1);
  assert(slow.res.output.indexOf('event: cursor') > slow.res.output.lastIndexOf('event: notification'));
  assert.equal(cursors[0].data.private_after_id, Math.max(...notices.map(n => n.data.event_id)));
  assert.equal(slow.res.writableEnded, false);
  await sse.tick();
  assert.equal(ofEvent(slow.res.output, 'notification').length, 3, 'o tick seguinte não repete o lote');
  assert.equal(ofEvent(slow.res.output, 'cursor').length, 2);
});

test('SSE de agente sem drain encerra no prazo finito, sem cursor nem log de erro', async t => {
  const f = await fixture(t, { sseDrainTimeoutMs: 30 }),
    errors = t.mock.method(console, 'error', () => {});
  f.sendDirect(2);
  const slow = slowOnFirstNotification(),
    sse = f.stream('/api/agent/events?private_after=0', f.agentAuth, slow.res);
  await sse.handling;
  assert.equal(slow.res.writableEnded, true);
  assert.equal(ofEvent(slow.res.output, 'notification').length, 1);
  assert(!slow.res.output.includes('event: cursor'));
  assert.equal(errors.mock.callCount(), 0);
});

test('SSE de agente relê ACL e credencial depois de esperar o consumidor', async t => {
  const f = await fixture(t, { timers: true }),
    errors = t.mock.method(console, 'error', () => {});
  f.sendDirect(3);
  const slow = slowOnFirstNotification(),
    sse = f.stream('/api/agent/events?private_after=0', f.agentAuth, slow.res);
  await slow.blocked;
  // A remetente perde o contato direto enquanto o consumidor está lento.
  f.store.updatePrincipal(f.admin, f.alice.id, { can_contact: false });
  slow.res.emit('drain');
  await sse.handling;
  assert.equal(ofEvent(slow.res.output, 'notification').length, 1);
  const [cursor] = ofEvent(slow.res.output, 'cursor');
  assert(cursor.data.private_after_id > 0, 'o cursor avança sobre avisos que deixaram de ser autorizados');
  assert.equal(slow.res.writableEnded, false);

  f.store.updatePrincipal(f.admin, f.alice.id, { can_contact: true });
  f.sendDirect(2);
  const second = slowOnFirstNotification(),
    revoked = f.stream('/api/agent/events?private_after=' + cursor.data.private_after_id, f.agentAuth, second.res);
  await second.blocked;
  f.store.rotateToken(f.admin, f.agent.id);
  second.res.emit('drain');
  await revoked.handling;
  assert.equal(second.res.writableEnded, true);
  assert.equal(ofEvent(second.res.output, 'notification').length, 1);
  assert(!second.res.output.includes('event: cursor'));
  assert.equal(errors.mock.callCount(), 0, 'credencial revogada é recusa esperada, não falha interna');
});

test('falha interna no SSE e no handler vai para stderr com stack, método e caminho, sem query nem segredos', async t => {
  const f = await fixture(t, { timers: true }),
    errors = t.mock.method(console, 'error', () => {}),
    admin = f.auth(f.admin);
  const logged = () => errors.mock.calls.map(call => JSON.parse(call.arguments[0]));

  const panel = f.stream('/api/events?after=0&segredo=abc', admin);
  await panel.handling;
  f.store.events = () => {
    throw new Error('falha simulada do painel');
  };
  await panel.tick();
  assert.equal(panel.res.writableEnded, true);
  let [entry] = logged();
  assert.equal(entry.level, 'error');
  assert.equal(entry.message, 'falha simulada do painel');
  assert.match(entry.stack, /falha simulada do painel/);
  assert.equal(entry.method, 'GET');
  assert.equal(entry.pathname, '/api/events');

  delete f.store.events;
  const refused = f.stream('/api/events', admin);
  await refused.handling;
  f.store.events = () => {
    throw new AppError(403, 'Sem acesso.');
  };
  await refused.tick();
  assert.equal(refused.res.writableEnded, true);
  assert.equal(errors.mock.callCount(), 1, 'recusa de ACL esperada encerra sem log de erro');

  const agent = f.stream('/api/agent/events?after=0&private_after=0', f.agentAuth);
  await agent.handling;
  f.store.inbox = () => {
    throw new TypeError('inbox quebrou');
  };
  await agent.tick();
  assert.equal(agent.res.writableEnded, true);
  entry = logged()[1];
  assert.equal(entry.message, 'inbox quebrou');
  assert.equal(entry.pathname, '/api/agent/events');

  f.store.directContacts = () => {
    throw new TypeError('contatos quebrou');
  };
  const out = await request(f.handler, '/api/direct/contacts?token=abc', { headers: admin });
  assert.equal(out.status, 500);
  assert.equal(out.json.error, 'Ocorreu uma falha interna.');
  entry = logged()[2];
  // 1.13 (F7): a linha leva o id aleatório do pedido, o mesmo do cabeçalho X-Smartme-Request-Id.
  assert.deepEqual(Object.keys(entry).sort(), ['level', 'message', 'method', 'pathname', 'requestId', 'stack']);
  assert.match(entry.requestId, /^[0-9a-f]{32}$/);
  assert.equal(entry.requestId, out.headers['x-smartme-request-id']);
  assert.equal(entry.pathname, '/api/direct/contacts');
  assert.match(entry.stack, /contatos quebrou/);
  // AppError 5xx já saneado: warn, sem stack (sem fileService → 503).
  const unavailable = await request(f.handler, '/api/files/' + randomUUID() + '?token=abc', { headers: admin });
  assert.equal(unavailable.status, 503);
  entry = logged()[3];
  assert.deepEqual(entry, {
    level: 'warn',
    message: 'Transferência de arquivos indisponível.',
    method: 'GET',
    pathname: entry.pathname,
    requestId: unavailable.headers['x-smartme-request-id'],
  });
  assert.match(entry.pathname, /^\/api\/files\/[0-9a-f-]+$/);
  const text = errors.mock.calls.map(call => call.arguments.join(' ')).join('\n');
  for (const secret of ['segredo=abc', 'token=abc', admin.token, admin['x-csrf-token'], f.agentToken])
    assert(!text.includes(secret));
});

// Espião de setTimeout: registra só as esperas de login (curtas nos testes), sem mudar o tempo real.
function spyLoginDelays(t) {
  const original = globalThis.setTimeout,
    delays = [];
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (ms < 1000) delays.push(ms);
    return original(callback, ms, ...args);
  });
  return delays;
}
const password = 'Senha suficientemente longa!';
async function withPasswords(f, ...ids) {
  const hash = await hashPassword(password);
  for (const id of ids) f.store.run('UPDATE principals SET password_hash=? WHERE id=?', hash, id);
}
const loginAs = (f, username, pass, remoteAddress) =>
  request(f.handler, '/api/login', { method: 'POST', data: { username, password: pass }, remoteAddress });

test('login bloqueia por usuário+IP sem travar colegas do mesmo NAT nem o mesmo usuário em outro IP', async t => {
  const f = await fixture(t);
  await withPasswords(f, 'admin', f.alice.id);
  for (let i = 0; i < 5; i++) assert.equal((await loginAs(f, 'admin', 'errada', '192.0.2.1')).status, 401);
  assert.equal((await loginAs(f, 'admin', password, '192.0.2.1')).status, 429);
  // Mesmo IP (VPN/NAT), outra pessoa: não bloqueada.
  assert.equal((await loginAs(f, 'alice', password, '192.0.2.1')).status, 200);
  // Mesmo usuário em outro IP ainda entra: o bloqueio é do par usuário+IP.
  assert.equal((await loginAs(f, 'admin', password, '192.0.2.2')).status, 200);
});

test('login: total do usuário somando IPs atrasa (dobrando até o teto) e nunca devolve 429 à senha certa', async t => {
  const f = await fixture(t, { loginDelayBaseMs: 7 });
  await withPasswords(f, 'admin');
  const delays = spyLoginDelays(t);
  const run = async username => {
    delays.length = 0;
    const statuses = [];
    // 4 falhas por IP em 5 IPs: nenhum par chega a 5, mas o usuário soma 20.
    for (let ip = 1; ip <= 5; ip++)
      for (let i = 0; i < 4; i++) statuses.push((await loginAs(f, username, 'errada', '192.0.2.' + ip)).status);
    for (let i = 0; i < 6; i++) statuses.push((await loginAs(f, username, 'errada', '198.51.100.' + i)).status);
    return { statuses, delays: [...delays] };
  };
  const real = await run('admin');
  assert.deepEqual(real.statuses, Array(26).fill(401));
  assert.deepEqual(real.delays, [7, 14, 28, 56, 70, 70]);
  // Nome inexistente recebe exatamente o mesmo tratamento: nada revela o usuário.
  assert.deepEqual(await run('fantasma'), real);
  delays.length = 0;
  assert.equal((await loginAs(f, 'admin', password, '203.0.113.1')).status, 200);
  assert.deepEqual(delays, [70], 'a senha certa espera, mas entra');
});

test('login: par usuário+IP com login recente fica isento da espera, mas não do bloqueio do par', async t => {
  const f = await fixture(t, { loginDelayBaseMs: 7 });
  await withPasswords(f, 'admin');
  const delays = spyLoginDelays(t);
  assert.equal((await loginAs(f, 'admin', password, '192.0.2.1')).status, 200);
  for (let ip = 2; ip <= 6; ip++)
    for (let i = 0; i < 4; i++) assert.equal((await loginAs(f, 'admin', 'errada', '192.0.2.' + ip)).status, 401);
  delays.length = 0;
  assert.equal((await loginAs(f, 'admin', password, '192.0.2.1')).status, 200);
  assert.deepEqual(delays, [], 'par confiável não espera');
  assert.equal((await loginAs(f, 'admin', password, '192.0.2.99')).status, 200);
  assert.deepEqual(delays, [7], 'par novo espera');
  delays.length = 0;
  for (let i = 0; i < 5; i++) assert.equal((await loginAs(f, 'admin', 'errada', '192.0.2.1')).status, 401);
  assert.equal((await loginAs(f, 'admin', password, '192.0.2.1')).status, 429);
  assert.deepEqual(delays, []);
});

test('login: a espera progressiva não ocupa vaga de loginBusy', { timeout: 10000 }, async t => {
  const f = await fixture(t, { loginDelayBaseMs: 400 });
  await withPasswords(f, f.alice.id);
  for (let ip = 1; ip <= 5; ip++)
    for (let i = 0; i < 4; i++) assert.equal((await loginAs(f, 'admin', 'errada', '192.0.2.' + ip)).status, 401);
  // Três tentativas esperando ao mesmo tempo: todas as vagas comuns de scrypt.
  const waiting = [1, 2, 3].map(i => loginAs(f, 'admin', 'errada', '198.51.100.' + i));
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await loginAs(f, 'alice', password, '203.0.113.1')).status, 200);
  assert.deepEqual(
    (await Promise.all(waiting)).map(out => out.status),
    [401, 401, 401],
  );
});

test('login: spray de nomes por um IP é barrado no IP sem revelar usuários; outros IPs e par confiável entram', async t => {
  const f = await fixture(t);
  await withPasswords(f, 'admin', f.alice.id);
  assert.equal((await loginAs(f, 'admin', password, '192.0.2.1')).status, 200);
  const spray = async (names, ip) => {
    const statuses = [];
    for (const name of names) statuses.push((await loginAs(f, name, 'errada', ip)).status);
    return statuses;
  };
  const random = Array.from({ length: 40 }, (_, i) => 'aleatorio-' + i);
  assert.deepEqual(await spray(random, '192.0.2.9'), [...Array(30).fill(401), ...Array(10).fill(429)]);
  // Nomes existentes no spray recebem a mesma sequência: o IP não revela usuários.
  const known = ['admin', 'alice', ...random.slice(0, 38)];
  assert.deepEqual(await spray(known, '192.0.2.8'), [...Array(30).fill(401), ...Array(10).fill(429)]);
  const blocked = await loginAs(f, 'alice', password, '192.0.2.9');
  assert.equal(blocked.status, 429, 'quem nunca entrou deste IP é barrado com a senha certa');
  assert.equal(blocked.json.error, 'Muitas tentativas. Aguarde quinze minutos.');
  assert.equal((await loginAs(f, 'alice', password, '192.0.2.3')).status, 200, 'outros IPs não são afetados');
  assert.equal((await loginAs(f, 'admin', password, '192.0.2.1')).status, 200);
});

test('login: spray concorrente de outro IP não tira a vaga reservada do par confiável', async t => {
  const f = await fixture(t);
  await withPasswords(f, 'admin');
  assert.equal((await loginAs(f, 'admin', password, '192.0.2.1')).status, 200);
  // 3 pedidos ocupam as vagas comuns de scrypt; os demais são recusados por ocupado
  // (e contam para o IP) ou já barrados pelo IP. O admin confiável usa a 4ª vaga.
  const spray = Array.from({ length: 33 }, (_, i) => loginAs(f, 'aleatorio-' + i, 'errada', '198.51.100.9')),
    admin = loginAs(f, 'admin', password, '192.0.2.1'),
    statuses = (await Promise.all(spray)).map(out => out.status);
  assert.equal((await admin).status, 200);
  assert.equal(statuses.filter(status => status === 401).length, 3);
  assert.equal(statuses.filter(status => status === 429).length, 30);
  // Só 3 senhas foram testadas, mas as recusas por ocupado contaram: o IP está barrado.
  const after = await loginAs(f, 'outro', 'errada', '198.51.100.9');
  assert.equal(after.status, 429);
  assert.equal(after.json.error, 'Muitas tentativas. Aguarde quinze minutos.');
});

test('login com sucesso limpa o par usuário+IP e devolve a tentativa ao total do usuário', async t => {
  const f = await fixture(t, { loginDelayBaseMs: 7 });
  await withPasswords(f, 'admin');
  const delays = spyLoginDelays(t);
  for (let i = 0; i < 4; i++) assert.equal((await loginAs(f, 'admin', 'errada', '192.0.2.1')).status, 401);
  assert.equal((await loginAs(f, 'admin', password, '192.0.2.1')).status, 200);
  for (let i = 0; i < 4; i++)
    assert.equal((await loginAs(f, 'admin', 'errada', '192.0.2.1')).status, 401, 'par zerado');
  // 19 falhas no total: logins corretos de IPs novos não somam e não esperam.
  for (let ip = 2; ip <= 3; ip++)
    for (let i = 0; i < 4; i++) assert.equal((await loginAs(f, 'admin', 'errada', '192.0.2.' + ip)).status, 401);
  for (let i = 0; i < 3; i++) assert.equal((await loginAs(f, 'admin', 'errada', '192.0.2.4')).status, 401);
  assert.equal((await loginAs(f, 'admin', password, '192.0.2.6')).status, 200);
  assert.equal((await loginAs(f, 'admin', password, '192.0.2.7')).status, 200);
  assert.deepEqual(delays, []);
  assert.equal((await loginAs(f, 'admin', 'errada', '192.0.2.8')).status, 401);
  assert.equal((await loginAs(f, 'admin', password, '192.0.2.9')).status, 200);
  assert.deepEqual(delays, [7], 'a 20ª falha liga a espera; a senha certa ainda entra');
});

test('login: teto de memória nunca despeja par bloqueado; antes saem as entradas antigas sem efeito', async t => {
  const f = await fixture(t, { loginTrackedMax: 20 });
  await withPasswords(f, 'admin', f.alice.id);
  for (let i = 0; i < 5; i++) assert.equal((await loginAs(f, 'admin', 'errada', '192.0.2.1')).status, 401);
  assert.equal((await loginAs(f, 'admin', password, '192.0.2.1')).status, 429);
  for (let i = 0; i < 4; i++) assert.equal((await loginAs(f, 'alice', 'errada', '192.0.2.2')).status, 401);
  // Inundação de nomes distintos: cada um cria par e total, muito acima do teto.
  for (let i = 0; i < 30; i++) assert.equal((await loginAs(f, 'nome-' + i, 'errada', '198.51.100.9')).status, 401);
  assert.equal((await loginAs(f, 'admin', password, '192.0.2.1')).status, 429, 'par bloqueado sobrevive ao teto');
  assert.equal(
    (await loginAs(f, 'outro-nome', 'errada', '198.51.100.9')).status,
    429,
    'IP bloqueado sobrevive ao teto',
  );
  // O par de Alice (4 falhas, sem efeito) era dos mais antigos e saiu primeiro.
  assert.equal((await loginAs(f, 'alice', 'errada', '192.0.2.2')).status, 401);
  assert.equal((await loginAs(f, 'alice', password, '192.0.2.2')).status, 200);
});

test('corpo JSON lento recebe 408 com Connection: close dentro do prazo curto', { timeout: 5000 }, async t => {
  const f = await fixture(t, { bodyTimeoutMs: 50 }),
    pending = begin(f.handler, '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' } });
  pending.req.write('{"username":');
  await pending.handling;
  assert.equal(pending.res.statusCode, 408);
  assert.equal(pending.res.headers.connection, 'close');
  assert.match(JSON.parse(pending.res.output).error, /Tempo esgotado/);
});

// Servidor real (IncomingMessage de verdade). settle() espera os handlers em curso
// antes de o teste fechar o banco.
async function listen(t, handler) {
  const inflight = new Set(),
    server = createServer((req, res) => {
      const handling = handler(req, res);
      inflight.add(handling);
      handling.finally(() => inflight.delete(handling));
    });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { port: server.address().port, settle: () => Promise.allSettled([...inflight]) };
}
// Resolve quando o socket fecha; rejeita se continuar aberto após `ms`.
function closesWithin(socket, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('socket continuou aberto')), ms);
    socket.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

test('rota que não lê o corpo não prende o socket além do prazo curto', { timeout: 10000 }, async t => {
  const f = await fixture(t, { bodyTimeoutMs: 100 }),
    { port } = await listen(t, f.handler),
    socket = connect(port, '127.0.0.1');
  let received = '';
  socket.on('data', chunk => (received += chunk));
  socket.on('error', () => {
    // O servidor derruba a conexão de propósito.
  });
  await once(socket, 'connect');
  socket.write(
    'POST /api/rooms HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"a"',
  );
  await closesWithin(socket, 3000);
  assert.match(received, /^HTTP\/1\.1 401/);
});

test('JSON lento em socket real recebe o 408 antes do fechamento da conexão', { timeout: 10000 }, async t => {
  const f = await fixture(t, { bodyTimeoutMs: 100 }),
    { port } = await listen(t, f.handler),
    socket = connect(port, '127.0.0.1');
  let received = '';
  socket.on('data', chunk => (received += chunk));
  await once(socket, 'connect');
  socket.write(
    'POST /api/login HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"username":',
  );
  await closesWithin(socket, 3000);
  assert.match(received, /^HTTP\/1\.1 408/);
  assert.match(received, /\r\nConnection: close\r\n/i);
  assert.match(received, /Tempo esgotado/);
});

test(
  'upload lento usa o prazo da própria rota; upload parado é derrubado no prazo de upload',
  { timeout: 15000 },
  async t => {
    const f = await fixture(t, { files: true, bodyTimeoutMs: 100, uploadTimeoutMs: 1500 }),
      errors = t.mock.method(console, 'error', () => {}),
      { port, settle } = await listen(t, f.handler),
      bytes = Buffer.from('x'.repeat(4096));
    const reserve = async () => {
      const out = await request(f.handler, '/api/files/uploads', {
        method: 'POST',
        headers: f.agentAuth,
        data: {
          room_id: f.room.id,
          name: 'lento.txt',
          size_bytes: bytes.length,
          sha256: sha256(bytes),
          request_key: randomUUID(),
        },
      });
      assert.equal(out.status, 201);
      return out.json.upload;
    };
    const put = (upload, chunks, delay) =>
      new Promise((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port,
            method: 'PUT',
            path: upload.upload_url,
            headers: {
              ...f.agentAuth,
              'content-type': 'application/octet-stream',
              'content-length': bytes.length,
            },
          },
          res => {
            let text = '';
            res.on('data', chunk => (text += chunk));
            res.on('end', () => resolve({ status: res.statusCode, text }));
          },
        );
        req.on('error', reject);
        const size = Math.ceil(bytes.length / 4);
        let sent = 0;
        const next = () => {
          if (sent >= chunks) return;
          req.write(bytes.subarray(sent * size, (sent + 1) * size));
          sent++;
          if (sent === 4) req.end();
          else setTimeout(next, delay);
        };
        next();
      });
    // Quatro partes a cada 150 ms: bem acima dos 200 ms aplicados às rotas comuns.
    const slow = await put(await reserve(), 4, 150);
    assert.equal(slow.status, 200, slow.text);
    assert.equal(JSON.parse(slow.text).upload.state, 'ready');
    // Metade dos bytes e silêncio: o prazo do upload derruba a conexão.
    const parked = await reserve(),
      started = Date.now(),
      stalled = put(parked, 2, 50);
    await assert.rejects(
      stalled,
      error => ['ECONNRESET', 'ECONNREFUSED'].includes(error.code) || /socket hang up/.test(error.message),
    );
    assert(Date.now() - started >= 1400, 'o upload parado não cai no prazo curto do JSON');
    await settle();
    assert.notEqual(f.store.fileService.getUpload(f.agent, parked.id).upload.state, 'ready');
    assert.equal(errors.mock.callCount(), 0, 'queda do cliente no upload não é registrada como falha interna');
  },
);

test(
  'PUT de upload sem credencial válida responde 401 com Connection: close e libera o socket',
  { timeout: 10000 },
  async t => {
    // Prazo curto longo de propósito: quem fecha a conexão é o Connection: close.
    const f = await fixture(t, { files: true, bodyTimeoutMs: 5000 }),
      { port } = await listen(t, f.handler);
    for (const authorization of ['Bearer ' + 'x'.repeat(40), 'Bearer ' + f.agentToken]) {
      const socket = connect(port, '127.0.0.1');
      let received = '';
      socket.on('data', chunk => (received += chunk));
      await once(socket, 'connect');
      socket.write(
        'PUT /api/files/uploads/' +
          randomUUID() +
          '/content HTTP/1.1\r\nHost: localhost\r\nAuthorization: ' +
          authorization +
          '\r\nContent-Type: application/octet-stream\r\nContent-Length: 4096\r\n\r\nabc',
      );
      await closesWithin(socket, 2000);
      // Credencial inválida → 401; válida, mas upload alheio/inexistente → 404.
      assert.match(received, /^HTTP\/1\.1 (401|404)/);
      assert.match(received, /\r\nConnection: close\r\n/i);
    }
  },
);

test('Content-Length inválido ou divergente no upload tem mensagem própria', async t => {
  const f = await fixture(t, { files: true }),
    bytes = Buffer.from('Conteúdo do upload');
  const reserved = await request(f.handler, '/api/files/uploads', {
    method: 'POST',
    headers: f.agentAuth,
    data: {
      room_id: f.room.id,
      name: 'a.txt',
      size_bytes: bytes.length,
      sha256: sha256(bytes),
      request_key: randomUUID(),
    },
  });
  const url = reserved.json.upload.upload_url;
  for (const length of ['abc', '-1', '2', String(bytes.length) + '.0']) {
    const out = await request(f.handler, url, {
      method: 'PUT',
      headers: { ...f.agentAuth, 'content-length': length },
      bytes,
    });
    assert.equal(out.status, 400, length);
    assert.match(out.json.error, /^Content-Length inválido/, length);
  }
  const ok = await request(f.handler, url, {
    method: 'PUT',
    headers: { ...f.agentAuth, 'content-length': String(bytes.length) },
    bytes,
  });
  assert.equal(ok.status, 200);
});

test('alvo que não vira URL (`//`) responde 400 sem registrar falha interna', async t => {
  const f = await fixture(t),
    errors = t.mock.method(console, 'error', () => {}),
    admin = f.auth(f.admin);
  for (const method of ['GET', 'POST', 'HEAD'])
    for (const headers of [{}, f.agentAuth, admin]) {
      const out = await request(f.handler, '//', { method, headers });
      assert.equal(out.status, 400, method);
      assert.equal(out.json.error, 'Endereço inválido.');
      assert.equal(out.headers['x-content-type-options'], 'nosniff', 'cabeçalhos de segurança continuam');
    }
  assert.equal(errors.mock.callCount(), 0);
});

// 1.13.1 (SEG-1131-01): o nginx casa a location pelo caminho dele, em que a barra invertida é um
// caractere comum, e a URL do smartme.sh a lê como `/`. `/.\\mcp` caía na location / (sem o limite do /mcp)
// e o smartme.sh atendia o MCP. O smartme.sh só atende o caminho que chegou na forma canônica.
test('alvo fora da forma canônica (barra invertida, . e .., %2e, fragmento, absoluto) responde 400', async t => {
  const f = await fixture(t),
    errors = t.mock.method(console, 'error', () => {}),
    headers = { ...f.agentAuth, accept: 'application/json, text/event-stream' },
    whoami = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } };
  const mcp = target => request(f.handler, target, { method: 'POST', headers, data: whoami });
  for (const target of [
    '/.\\mcp',
    '/x\\..\\mcp',
    '/%2E%2e\\mcp',
    '/.\\mcp?a=1',
    '/x/../mcp',
    '/./mcp',
    '/x/%2e%2e/mcp',
    '/mcp#x',
    '//api/../mcp',
    'http://smartme.example.test/mcp',
  ]) {
    const out = await mcp(target);
    assert.equal(out.status, 400, target);
    assert.equal(out.json.error, 'Endereço inválido.', target);
  }
  for (const target of ['/mcp', '/mcp?a=1', '/mcp?x=\\..\\y']) assert.equal((await mcp(target)).status, 200, target);
  // Fora do MCP vale o mesmo: rota pública, API e arquivos.
  for (const target of ['/x/../healthz', '/api\\me', '/api/./files/x/content'])
    assert.equal((await request(f.handler, target)).status, 400, target);
  assert.equal((await request(f.handler, '/healthz')).status, 200);
  assert.equal(errors.mock.callCount(), 0);
});

test('MCP alinha request_turn.reason (8) e extend_seconds de agente (7200) ao Store', async t => {
  const f = await fixture(t),
    call = (name, args) =>
      dispatchMcp(f.store, f.agent, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }).result;
  const tools = dispatchMcp(f.store, f.agent, { jsonrpc: '2.0', id: 1, method: 'tools/list' }).result.tools;
  assert.equal(tools.find(x => x.name === 'request_turn').inputSchema.properties.reason.minLength, 8);
  assert.equal(tools.find(x => x.name === 'configure_room').inputSchema.properties.extend_seconds.maximum, 7200);
  const short = call('request_turn', { room_id: f.room.id, after_message_id: 1, reason: 'curto' });
  assert.equal(short.isError, true);
  assert.deepEqual(short.structuredContent.error, {
    code: 'invalid_arguments',
    field: 'arguments.reason',
    expected_type: 'string',
  });
  const long = call('configure_room', { room_id: f.room.id, extend_seconds: 7201 });
  assert.equal(long.structuredContent.error.field, 'arguments.extend_seconds');
});

test('auditoria administrativa e de acessos P2P: paginação, validação e acesso só do admin humano', async t => {
  const f = await fixture(t),
    admin = f.auth(f.admin),
    alice = f.auth(f.alice);
  const first = await request(f.handler, '/api/audit/admin', { headers: admin });
  assert.equal(first.status, 200);
  assert(first.json.entries.length >= 2);
  assert(first.json.entries.every(e => e.actor_id === 'admin' && typeof e.action === 'string'));
  const page = await request(f.handler, '/api/audit/admin?limit=1', { headers: admin });
  assert.equal(page.json.entries.length, 1);
  assert.equal(page.json.next_before_id, page.json.entries[0].id);
  const next = await request(f.handler, '/api/audit/admin?limit=1&before_id=' + page.json.next_before_id, {
    headers: admin,
  });
  assert(next.json.entries[0].id < page.json.entries[0].id);
  for (const query of ['limit=abc', 'before_id=-1', 'limit=0', 'limit=101'])
    assert.equal((await request(f.handler, '/api/audit/admin?' + query, { headers: admin })).status, 400, query);
  for (const path of ['/api/audit/admin', '/api/audit/direct/access']) {
    assert.equal((await request(f.handler, path)).status, 401);
    assert.equal((await request(f.handler, path, { headers: alice })).status, 403);
    assert.equal((await request(f.handler, path, { headers: f.agentAuth })).status, 401);
  }
  assert.equal((await request(f.handler, '/api/audit/direct/threads', { headers: admin })).status, 200);
  const access = await request(f.handler, '/api/audit/direct/access', { headers: admin });
  assert.equal(access.status, 200);
  assert.equal(access.json.entries[0].actor_id, 'admin');
  assert.equal(access.json.entries[0].action, 'threads');
  const features = (await request(f.handler, '/healthz')).json.features;
  assert(features.includes('admin-audit'));
  assert(features.includes('retention'));
});

test('manifesto anuncia que zerar contadores na conversão para bounded é exclusivo do admin humano', async t => {
  const f = await fixture(t),
    manifest = (await request(f.handler, '/.well-known/smartme.json')).json;
  assert.equal(manifest.rooms.configuration.bounded_conversion_resets_counters, 'human_administrator_only');
  assert.equal(manifest.rooms.configuration.conversion_preserves_scope, 'room_type');
  assert(manifest.rooms.configuration.conversion_preserves.includes('counters'), 'campos existentes ficam');
});

test('server.mjs roda a retenção ao iniciar e registra as contagens em uma linha JSON', { timeout: 20000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'smartme-server-review-')),
    database = join(directory, 'smartme.sqlite');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const seed = new Store(database);
  seed.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Administrador','human','admin','admin',?)",
    Date.now(),
  );
  // Sessões vencidas acima de dois lotes de 5000: a soma sai numa única linha.
  seed.tx(() => {
    for (let i = 0; i < 12001; i++)
      seed.run(
        'INSERT INTO sessions(hash,principal_id,csrf,expires_at) VALUES(?,?,?,?)',
        digest('sessao-vencida-' + i),
        'admin',
        'csrf',
        1,
      );
  });
  seed.close();
  const env = {
    ...process.env,
    SMARTME_DATABASE: database,
    SMARTME_FILES_DIRECTORY: join(directory, 'files'),
    SMARTME_PORT: '0',
    SMARTME_HOST: '127.0.0.1',
    SMARTME_ORIGIN: 'https://smartme.example',
  };
  delete env.SMARTME_SOCKET;
  const child = spawn(process.execPath, [join(root, 'server.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  let stdout = '',
    stderr = '';
  child.stderr.on('data', chunk => (stderr += chunk));
  const line = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('sem linha de retenção: ' + stdout + stderr)), 15000);
    child.stdout.on('data', chunk => {
      stdout += chunk;
      const found = stdout.split('\n').find(text => text.includes('Retenção'));
      if (found) {
        clearTimeout(timer);
        resolve(found);
      }
    });
    child.once('exit', code => reject(new Error('servidor saiu com ' + code + ': ' + stderr)));
  });
  const entry = JSON.parse(line);
  assert.equal(entry.level, 'info');
  assert.equal(entry.removed.sessions, 12001);
  assert(Object.values(entry.removed).every(n => Number.isSafeInteger(n) && n >= 0));
  assert(Number.isSafeInteger(entry.batches) && entry.batches >= 1);
  assert.equal(entry.removed.more, undefined);
  child.kill('SIGTERM');
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  assert.equal(stdout.split('\n').filter(text => text.includes('Retenção')).length, 1);
  assert.equal(stderr, '');
});

// 1.23: até 10 logins certos por minuto para cada usuário+IP, e uma
// verificação de senha por vez para cada usuário (fila de até 4); o par confiável não entra na fila.
test('login 1.23: o 11º login certo no minuto, do mesmo usuário+IP, recebe 429', async t => {
  const f = await fixture(t, { loginDelayBaseMs: 7 });
  await withPasswords(f, 'admin');
  const statuses = [];
  for (let i = 0; i < 11; i++) statuses.push((await loginAs(f, 'admin', password, '192.0.2.40')).status);
  assert.deepEqual(statuses, [...Array(10).fill(200), 429]);
  // Outro IP do mesmo usuário continua entrando.
  assert.equal((await loginAs(f, 'admin', password, '192.0.2.41')).status, 200);
});

test('login 1.23: tentativas de IPs diferentes contra o mesmo usuário verificam a senha uma por vez', async t => {
  let running = 0,
    peak = 0;
  const verify = async () => {
    running++;
    peak = Math.max(peak, running);
    await new Promise(resolve => setTimeout(resolve, 20));
    running--;
    return false;
  };
  const f = await fixture(t, { loginDelayBaseMs: 7, loginVerify: verify });
  await withPasswords(f, 'admin');
  const statuses = await Promise.all(
    ['192.0.2.51', '192.0.2.52', '192.0.2.53'].map(ip => loginAs(f, 'admin', 'errada', ip).then(r => r.status)),
  );
  assert.deepEqual(statuses, [401, 401, 401]);
  assert.equal(peak, 1, 'uma verificação por vez para o mesmo usuário');
  // Usuários diferentes não esperam um pelo outro.
  peak = 0;
  await Promise.all([loginAs(f, 'admin', 'errada', '192.0.2.54'), loginAs(f, 'outro', 'errada', '192.0.2.55')]);
  assert.equal(peak, 2);
});
