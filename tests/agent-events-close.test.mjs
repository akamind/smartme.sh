// Quadro `closed` do SSE de agentes (GET /api/agent/events?protocol=2). Antes de encerrar o fluxo por
// recusa da credencial do próprio fluxo, o servidor escreve `event: closed` com {reason, recoverable},
// sem id SSE: no reconcile (desativação, rotação, conversão, encerramento da conexão), na revogação e
// no tick que reautentica. Protocolo 1, queda do cliente, prazo de drain, erro de transporte e erro
// que não é recusa encerram sem ele. Ticks manuais (setInterval trocado só dentro de cada teste, como
// em agent-events-replay); a administração passa pelas rotas reais, com sessão e CSRF.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Store, AppError, secret, digest } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';

const publicDir = fileURLToPath(new URL('../public', import.meta.url)),
  tickMs = 25,
  // Contrato: motivo → recuperável (o receptor volta sem credencial nem conexão nova).
  contract = Object.freeze({
    connection_revoked: false,
    connection_closed: false,
    credential_replaced: false,
    disabled: true,
    credential_expired: true,
    refused: true,
  });

// Writable de teste; blockOn(chunk) → true simula consumidor lento (write → false, frame já aceito).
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
  _write(chunk, _encoding, callback) {
    this.output += chunk.toString();
    callback();
  }
}

function fixture(t, handlerOptions = {}) {
  let now = 1800000000000;
  const intervals = [],
    responses = [];
  t.mock.method(globalThis, 'setInterval', (callback, ms) => {
    const handle = { callback, ms, unref() {} };
    intervals.push(handle);
    return handle;
  });
  t.mock.method(globalThis, 'clearInterval', handle => {
    if (handle) handle.cleared = true;
  });
  const store = new Store(':memory:', { clock: () => now, log: null });
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Admin','human','admin','admin',?)",
    now,
  );
  const admin = store.principal('admin'),
    session = store.addSession(admin),
    adminHeaders = { cookie: '__Host-smartme_session=' + session.token, 'x-csrf-token': session.csrf };
  const handler = createHandler(store, {
    origin: 'https://smartme.example',
    publicDir,
    agentEventsTickMs: tickMs,
    ...handlerOptions,
  });
  t.after(async () => {
    for (const res of responses) res.destroy();
    await new Promise(resolve => setImmediate(resolve));
    store.close();
  });
  const bearer = token => ({ authorization: 'Bearer ' + token });
  // Pedido JSON comum: rotas de administração, de conexão e o manifesto.
  const request = async (path, { method = 'GET', headers = {}, data } = {}) => {
    const req = new PassThrough();
    Object.assign(req, {
      method,
      url: path,
      headers: { ...(data === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      socket: { remoteAddress: '127.0.0.1' },
    });
    const res = new Response(),
      handling = handler(req, res);
    req.end(data === undefined ? undefined : JSON.stringify(data));
    await handling;
    return { status: res.statusCode, json: res.output ? JSON.parse(res.output) : undefined };
  };
  const asAdmin = (method, path, data) => request(path, { method, headers: adminHeaders, data });
  // Abre um fluxo sem esperar o primeiro tick (um por vez: o intervalo é o próximo criado).
  const start = (token, query = '?protocol=2', res = new Response()) => {
    const req = new PassThrough();
    Object.assign(req, {
      method: 'GET',
      url: '/api/agent/events' + query,
      headers: bearer(token),
      socket: { remoteAddress: '127.0.0.1' },
    });
    const before = intervals.length;
    responses.push(res);
    const handling = handler(req, res);
    req.end();
    const interval = () => intervals[before];
    return {
      res,
      handling,
      interval,
      tick: async () => {
        assert(interval(), 'o fluxo não criou intervalo');
        await interval().callback();
      },
    };
  };
  const open = async (...args) => {
    const stream = start(...args);
    await stream.handling;
    return stream;
  };
  const sessionAgent = name => {
    const made = store.createPrincipal(admin, { name, provider: 'external' });
    return { id: made.participant.id, token: made.token };
  };
  const durableAgent = name =>
    store.createPrincipal(admin, { name, provider: 'external', identity_mode: 'durable' }).participant;
  // Conexão durável aprovada (escopo sem salas): devolve o id e a credencial control.
  const connect = durable => {
    const control = secret(),
      pending = store.requestConnection(control, { principal_id: durable.id, session_id: randomUUID() }, '127.0.0.1');
    store.decideConnectionRequest(admin, pending.id, { action: 'approve', rooms: [] });
    return { id: store.authenticateToken(control).connection_id, control };
  };
  // Credencial listen emitida (ou renovada) pela control, pela rota do conector.
  const listen = async control => {
    const out = await request('/api/connections/listen', { method: 'POST', headers: bearer(control), data: {} });
    assert.equal(out.status, 200);
    return out.json.token;
  };
  return {
    store,
    admin,
    bearer,
    request,
    asAdmin,
    start,
    open,
    sessionAgent,
    durableAgent,
    connect,
    listen,
    advance: ms => (now += ms),
  };
}

const closedFrames = stream => (stream.res.output.match(/^event: closed$/gm) ?? []).length;
// closed é o último quadro, único e sem id SSE; o fluxo terminou e o tick parou.
function assertClosed(stream, reason, recoverable) {
  assert.equal(contract[reason], recoverable, 'motivo e recuperação do contrato');
  assert.equal(stream.res.writableEnded, true, 'o fluxo terminou');
  assert.equal(stream.interval().cleared, true, 'o tick do fluxo parou');
  assert.equal(closedFrames(stream), 1, 'um só quadro closed');
  const frame = 'event: closed\ndata: ' + JSON.stringify({ reason, recoverable }) + '\n\n';
  assert(stream.res.output.endsWith('\n\n' + frame), 'closed por último, sem id: ' + stream.res.output.slice(-160));
}
function assertOpen(stream, message) {
  assert.equal(stream.res.writableEnded, false, message);
  assert.equal(closedFrames(stream), 0, message);
}
// Encerrado (tick parado) sem quadro closed.
function assertSilentEnd(stream, message) {
  assert.equal(stream.interval().cleared, true, message);
  assert.equal(closedFrames(stream), 0, message);
}

test('desativar participante de sessão: closed disabled recuperável; reativado, o mesmo token volta a abrir o fluxo', async t => {
  const f = fixture(t),
    agent = f.sessionAgent('Agente sessão'),
    stream = await f.open(agent.token);
  await stream.tick();
  assertOpen(stream);
  assert.equal((await f.asAdmin('PATCH', '/api/participants/' + agent.id, { enabled: false })).status, 200);
  assertClosed(stream, 'disabled', true);
  assert.equal((await f.open(agent.token)).res.statusCode, 401, 'desativado, o token é recusado');
  assert.equal((await f.asAdmin('PATCH', '/api/participants/' + agent.id, { enabled: true })).status, 200);
  const again = await f.open(agent.token);
  assert.equal(again.res.statusCode, 200);
  await again.tick();
  assertOpen(again, 'reativado, o mesmo token voltou a valer');
});

test('rotacionar o token: closed credential_replaced; o token antigo não volta e o novo abre', async t => {
  const f = fixture(t),
    agent = f.sessionAgent('Agente rotação'),
    stream = await f.open(agent.token);
  const rotated = await f.asAdmin('POST', '/api/participants/' + agent.id + '/rotate');
  assert.equal(rotated.status, 200);
  assertClosed(stream, 'credential_replaced', false);
  assert.equal((await f.open(agent.token)).res.statusCode, 401);
  assertOpen(await f.open(rotated.json.token), 'o token novo abre o fluxo');
});

test('revogar a conexão durável: closed connection_revoked nos fluxos dela (control e listen); a irmã segue', async t => {
  const f = fixture(t),
    durable = f.durableAgent('Agente durável'),
    a = f.connect(durable),
    b = f.connect(durable);
  const control = await f.open(a.control),
    listen = await f.open(await f.listen(a.control)),
    sibling = await f.open(b.control);
  assert.equal((await f.asAdmin('POST', '/api/connections/' + a.id + '/revoke', {})).status, 200);
  assertClosed(control, 'connection_revoked', false);
  assertClosed(listen, 'connection_revoked', false);
  await sibling.tick();
  assertOpen(sibling, 'a conexão irmã não é afetada');
});

test('desativar participante permanente revoga as conexões: closed connection_revoked, não disabled', async t => {
  const f = fixture(t),
    durable = f.durableAgent('Permanente desativado'),
    a = f.connect(durable),
    control = await f.open(a.control),
    listen = await f.open(await f.listen(a.control));
  assert.equal((await f.asAdmin('PATCH', '/api/participants/' + durable.id, { enabled: false })).status, 200);
  assertClosed(control, 'connection_revoked', false);
  assertClosed(listen, 'connection_revoked', false);
});

test('o agente encerra a própria conexão durável: closed connection_closed nos fluxos dela; a irmã segue', async t => {
  const f = fixture(t),
    durable = f.durableAgent('Agente que encerra'),
    a = f.connect(durable),
    b = f.connect(durable);
  const control = await f.open(a.control),
    listen = await f.open(await f.listen(a.control)),
    sibling = await f.open(b.control);
  const out = await f.request('/api/connection/close', { method: 'POST', headers: f.bearer(a.control), data: {} });
  assert.equal(out.status, 200);
  assertClosed(control, 'connection_closed', false);
  assertClosed(listen, 'connection_closed', false);
  await sibling.tick();
  assertOpen(sibling, 'a conexão irmã não é afetada');
});

test('listen renovada ou vencida: closed credential_expired recuperável, no tick e na listagem do painel', async t => {
  const f = fixture(t),
    durable = f.durableAgent('Agente receptor'),
    a = f.connect(durable),
    control = await f.open(a.control),
    renewed = await f.open(await f.listen(a.control));
  const fresh = await f.listen(a.control);
  assertOpen(renewed, 'a renovação não passa pelo reconcile: quem confere é o tick seguinte');
  await renewed.tick();
  assertClosed(renewed, 'credential_expired', true);
  // A listen nova vence pelo relógio do Store.
  const expiring = await f.open(fresh);
  f.advance(300001);
  await expiring.tick();
  assertClosed(expiring, 'credential_expired', true);
  // Vencida, a listagem de participantes do painel (reconcile) também encerra com o motivo.
  const listed = await f.open(await f.listen(a.control));
  f.advance(300001);
  assert.equal((await f.asAdmin('GET', '/api/participants')).status, 200);
  assertClosed(listed, 'credential_expired', true);
  await control.tick();
  assertOpen(control, 'a control da mesma conexão segue valendo');
});

test('tornar permanente (sessão → durável): closed credential_replaced; o token de sessão não volta', async t => {
  const f = fixture(t),
    agent = f.sessionAgent('Agente convertido'),
    stream = await f.open(agent.token);
  const converted = await f.asAdmin('PATCH', '/api/participants/' + agent.id, { identity_mode: 'durable' });
  assert.equal(converted.status, 200);
  assert.equal(converted.json.identity_mode, 'durable');
  assertClosed(stream, 'credential_replaced', false);
  assert.equal((await f.open(agent.token)).res.statusCode, 401);
});

test('mudança direto pelo Store, sem reconcile: o quadro sai no tick seguinte, com o motivo certo', async t => {
  const f = fixture(t);
  const viaTick = async (token, change, reason, recoverable) => {
    const stream = await f.open(token);
    change();
    assertOpen(stream, reason + ': sem reconcile, nada sai antes do tick');
    await stream.tick();
    assertClosed(stream, reason, recoverable);
  };
  const disabled = f.sessionAgent('Tick desativado'),
    rotated = f.sessionAgent('Tick rotacionado'),
    converted = f.sessionAgent('Tick convertido');
  await viaTick(
    disabled.token,
    () => f.store.updatePrincipal(f.admin, disabled.id, { enabled: false }),
    'disabled',
    true,
  );
  await viaTick(rotated.token, () => f.store.rotateToken(f.admin, rotated.id), 'credential_replaced', false);
  await viaTick(
    converted.token,
    () => f.store.updatePrincipal(f.admin, converted.id, { identity_mode: 'durable' }),
    'credential_replaced',
    false,
  );
  const durable = f.durableAgent('Durável do tick'),
    revoked = f.connect(durable),
    closed = f.connect(durable);
  await viaTick(revoked.control, () => f.store.revokeConnection(f.admin, revoked.id), 'connection_revoked', false);
  await viaTick(
    await f.listen(closed.control),
    () => f.store.closeSession(f.store.authenticateToken(closed.control)),
    'connection_closed',
    false,
  );
});

test('recusa 403 na reautenticação do tick também fecha com closed; sem estado de credencial alterado, refused', async t => {
  const f = fixture(t),
    agent = f.sessionAgent('Agente 403'),
    stream = await f.open(agent.token);
  t.mock.method(f.store, 'authorizeOperation', () => {
    throw new AppError(403, 'Esta operação não faz parte do escopo aprovado desta conexão.');
  });
  await stream.tick();
  assertClosed(stream, 'refused', true);
});

test('recusa durante a espera de drain: closed sai sem esperar o consumidor e o fluxo termina', async t => {
  const f = fixture(t),
    agent = f.sessionAgent('Agente lento');
  let blocked;
  const waiting = new Promise(resolve => (blocked = resolve));
  const res = new Response({
      blockOn: chunk => {
        if (!chunk.includes('event: cursor')) return false;
        blocked();
        return true;
      },
    }),
    stream = f.start(agent.token, '?protocol=2', res);
  await waiting;
  assert.equal(res.writableEnded, false, 'o tick espera o consumidor');
  assert.equal((await f.asAdmin('PATCH', '/api/participants/' + agent.id, { enabled: false })).status, 200);
  await stream.handling;
  assertClosed(stream, 'disabled', true);
  assert(!res.output.includes('replay_complete'), 'nada do tick interrompido sai depois do closed');
});

test('falha inesperada ao calcular o motivo: registra, encerra sem o quadro e não derruba o pedido do admin', async t => {
  const f = fixture(t),
    errors = t.mock.method(console, 'error', () => {}),
    agent = f.sessionAgent('Agente falha'),
    stream = await f.open(agent.token);
  t.mock.method(f.store, 'streamClosure', () => {
    throw new TypeError('motivo quebrou');
  });
  assert.equal((await f.asAdmin('PATCH', '/api/participants/' + agent.id, { enabled: false })).status, 200);
  assert.equal(stream.res.writableEnded, true);
  assertSilentEnd(stream, 'sem motivo, sem quadro');
  assert.equal(errors.mock.callCount(), 1);
  const entry = JSON.parse(errors.mock.calls[0].arguments[0]);
  assert.equal(entry.level, 'error');
  assert.equal(entry.message, 'motivo quebrou');
  assert.equal(entry.pathname, '/api/agent/events');
  assert(!errors.mock.calls[0].arguments[0].includes(agent.token));
});

test('protocolo 1 (sem parâmetro e protocol=1): os mesmos encerramentos sem quadro closed nem byte a mais', async t => {
  for (const query of ['', '?protocol=1'])
    await t.test(query || '(sem parâmetro)', async st => {
      const f = fixture(st);
      const opened = async token => {
        const stream = await f.open(token, query);
        await stream.tick();
        assert(!stream.res.output.includes('replay_head'), 'protocolo 1 de fato');
        return { stream, before: stream.res.output };
      };
      const silent = ({ stream, before }, label) => {
        assert.equal(stream.res.writableEnded, true, label + ': o fluxo terminou');
        assert.equal(stream.interval().cleared, true, label + ': o tick parou');
        assert.equal(stream.res.output, before, label + ': o encerramento não escreve nada');
      };
      const ok = async pending => assert.equal((await pending).status, 200);
      const disabled = f.sessionAgent('V1 desativado'),
        rotated = f.sessionAgent('V1 rotacionado'),
        converted = f.sessionAgent('V1 convertido'),
        direct = f.sessionAgent('V1 direto'),
        durable = f.durableAgent('V1 durável'),
        revoked = f.connect(durable),
        closed = f.connect(durable),
        renewed = f.connect(durable);
      const streams = {
        disabled: await opened(disabled.token),
        rotated: await opened(rotated.token),
        converted: await opened(converted.token),
        direct: await opened(direct.token),
        revoked: await opened(revoked.control),
        closed: await opened(await f.listen(closed.control)),
        renewed: await opened(await f.listen(renewed.control)),
      };
      await ok(f.asAdmin('PATCH', '/api/participants/' + disabled.id, { enabled: false }));
      silent(streams.disabled, 'desativação');
      await ok(f.asAdmin('POST', '/api/participants/' + rotated.id + '/rotate'));
      silent(streams.rotated, 'rotação');
      await ok(f.asAdmin('PATCH', '/api/participants/' + converted.id, { identity_mode: 'durable' }));
      silent(streams.converted, 'conversão em permanente');
      await ok(f.asAdmin('POST', '/api/connections/' + revoked.id + '/revoke', {}));
      silent(streams.revoked, 'revogação');
      await ok(f.request('/api/connection/close', { method: 'POST', headers: f.bearer(closed.control), data: {} }));
      silent(streams.closed, 'conexão encerrada pelo agente');
      await f.listen(renewed.control);
      await streams.renewed.stream.tick();
      silent(streams.renewed, 'listen renovada (tick)');
      f.store.updatePrincipal(f.admin, direct.id, { enabled: false });
      await streams.direct.stream.tick();
      silent(streams.direct, 'desativação direto no Store (tick)');
    });
});

test('queda do cliente, prazo de drain e erro de transporte encerram sem o quadro closed', async t => {
  const f = fixture(t, { sseDrainTimeoutMs: 30 }),
    errors = t.mock.method(console, 'error', () => {});
  // Queda do cliente: o transporte avisa o fechamento com o Writable ainda aberto; o fluxo sai do
  // registro sem escrever nada, e a desativação depois não o alcança.
  const dropped = f.sessionAgent('Cliente que caiu'),
    gone = await f.open(dropped.token),
    before = gone.res.output;
  gone.res.emit('close');
  assertSilentEnd(gone, 'queda do cliente');
  assert.equal((await f.asAdmin('PATCH', '/api/participants/' + dropped.id, { enabled: false })).status, 200);
  assert.equal(gone.res.output, before, 'nada sai depois da queda');
  const destroyed = f.sessionAgent('Conexão destruída'),
    cut = await f.open(destroyed.token);
  cut.res.destroy();
  await new Promise(resolve => setImmediate(resolve));
  assertSilentEnd(cut, 'conexão destruída');
  assert.equal((await f.asAdmin('PATCH', '/api/participants/' + destroyed.id, { enabled: false })).status, 200);
  // Prazo de drain: o consumidor nunca drena o primeiro frame.
  const slow = f.sessionAgent('Consumidor parado'),
    stalled = await f.open(slow.token, '?protocol=2', new Response({ blockOn: chunk => chunk.startsWith('retry:') }));
  assert.equal(stalled.res.writableEnded, true, 'o prazo de drain encerrou o fluxo');
  assert.equal(stalled.res.output, 'retry: 3000\n\n');
  assertSilentEnd(stalled, 'prazo de drain');
  // Erro de transporte.
  const broken = f.sessionAgent('Transporte com erro'),
    failing = await f.open(broken.token);
  failing.res.emit('error', new Error('EPIPE simulado'));
  assert.equal(failing.res.writableEnded, true);
  assertSilentEnd(failing, 'erro de transporte');
  assert.equal(errors.mock.callCount(), 0, 'nenhum desses encerramentos é falha interna');
});

test('erro que não é recusa da credencial (404 ou falha interna, no tick ou no reconcile) encerra sem o quadro', async t => {
  const f = fixture(t),
    errors = t.mock.method(console, 'error', () => {}),
    agent = f.sessionAgent('Agente sem quadro');
  const tickFailure = async (error, label) => {
    const stream = await f.open(agent.token),
      inbox = t.mock.method(f.store, 'inbox', () => {
        throw error;
      });
    await stream.tick();
    inbox.mock.restore();
    assert.equal(stream.res.writableEnded, true, label);
    assertSilentEnd(stream, label);
  };
  await tickFailure(new AppError(404, 'Recurso não encontrado.'), '404 no tick');
  assert.equal(errors.mock.callCount(), 0, '404 é recusa esperada: sem log');
  await tickFailure(new TypeError('inbox quebrou'), 'falha interna no tick');
  assert.equal(errors.mock.callCount(), 1);
  // Reconcile: a reautenticação falha por erro interno; o fluxo fecha sem quadro e o pedido do admin segue.
  const reconciled = await f.open(agent.token),
    authenticate = t.mock.method(f.store, 'authenticateToken', () => {
      throw new TypeError('autenticação quebrou');
    });
  assert.equal((await f.asAdmin('PATCH', '/api/participants/' + agent.id, { can_contact: true })).status, 200);
  authenticate.mock.restore();
  assert.equal(reconciled.res.writableEnded, true);
  assertSilentEnd(reconciled, 'falha interna no reconcile');
  assert.equal(errors.mock.callCount(), 2);
  assert.equal(JSON.parse(errors.mock.calls[1].arguments[0]).message, 'autenticação quebrou');
});

test('manifesto: close_events, close_reasons e close_recoverable_reasons do fluxo de eventos', async t => {
  const f = fixture(t),
    { notifications } = (await f.request('/.well-known/smartme.json')).json;
  assert.deepEqual(notifications.close_events, ['closed']);
  assert.deepEqual(notifications.close_reasons, [
    'connection_revoked',
    'connection_closed',
    'credential_replaced',
    'disabled',
    'credential_expired',
    'refused',
  ]);
  assert.deepEqual(notifications.close_recoverable_reasons, ['disabled', 'credential_expired', 'refused']);
  assert.deepEqual(
    notifications.close_reasons.filter(reason => contract[reason]),
    notifications.close_recoverable_reasons,
  );
  // 1.13: o protocolo 3 (diário de entregas) entra na lista; a lista do protocolo 2 não muda.
  assert.deepEqual(notifications.protocol_versions, [1, 2, 3], 'campos existentes intactos');
  assert.deepEqual(notifications.replay_events, ['replay_head', 'cursor_ahead', 'replay_complete']);
});

test('streamClosure: ordem do cálculo pela credencial do próprio fluxo, só leitura', t => {
  const f = fixture(t),
    changes = () => f.store.get('SELECT total_changes() AS n').n;
  const closure = (principalId, connectionId, credentialKind, credentialHash) => {
    const before = changes(),
      out = f.store.streamClosure({ principalId, connectionId, credentialKind, credentialHash });
    assert.equal(changes(), before, 'só leitura');
    assert.equal(contract[out.reason], out.recoverable);
    return out.reason;
  };
  // Token de sessão: vigente ou de participante ausente → refused; a troca vem antes da desativação.
  const session = f.sessionAgent('Ordem sessão'),
    hash = digest(session.token);
  assert.equal(closure(session.id, null, 'legacy', hash), 'refused');
  assert.equal(closure(randomUUID(), null, 'legacy', hash), 'refused');
  f.store.rotateToken(f.admin, session.id);
  f.store.updatePrincipal(f.admin, session.id, { enabled: false });
  assert.equal(closure(session.id, null, 'legacy', hash), 'credential_replaced', 'trocado e desativado');
  assert.equal(closure(session.id, null, 'legacy', f.store.principal(session.id).token_hash), 'disabled');
  // Conexão: revogada (ou ausente, ou de outro participante), encerrada, participante desativado, listen.
  const durable = f.durableAgent('Ordem durável'),
    a = f.connect(durable),
    b = f.connect(durable),
    other = f.durableAgent('Outro durável');
  assert.equal(closure(durable.id, a.id, 'control', digest(a.control)), 'refused');
  assert.equal(closure(durable.id, a.id, 'listen', digest(secret())), 'credential_expired');
  assert.equal(closure(durable.id, randomUUID(), 'control', digest(a.control)), 'connection_revoked');
  assert.equal(closure(other.id, a.id, 'control', digest(a.control)), 'connection_revoked');
  // Conexão ativa de participante desativado só existe por escrita direta (a API revoga as ativas).
  f.store.run('UPDATE principals SET enabled=0 WHERE id=?', durable.id);
  assert.equal(closure(durable.id, a.id, 'listen', digest(secret())), 'disabled');
  f.store.run('UPDATE principals SET enabled=1 WHERE id=?', durable.id);
  f.store.closeSession(f.store.authenticateToken(b.control));
  f.store.updatePrincipal(f.admin, durable.id, { enabled: false });
  assert.equal(closure(durable.id, a.id, 'control', digest(a.control)), 'connection_revoked', 'desativar revoga');
  assert.equal(closure(durable.id, b.id, 'listen', digest(secret())), 'connection_closed', 'encerrada continua');
});
