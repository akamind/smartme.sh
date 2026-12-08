// Apoio dos testes do diário de entregas (1.13, F1): Store em memória com relógio controlado,
// handler HTTP com ticks manuais do SSE de agentes e as identidades de sempre (administrador,
// agentes de sessão, agente permanente com conexão). Não é teste: os arquivos tests/ledger-*.test.mjs
// o importam.
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Store, secret } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';

export const publicDir = fileURLToPath(new URL('../public', import.meta.url));
export const tickMs = 25;

// Writable de teste; blockOn(chunk) → true simula consumidor lento (write → false, frame já aceito).
export class Response extends Writable {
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

// Frames na ordem em que saíram: retry, comentário (heartbeat) e eventos com id e data.
export function parseFrames(text) {
  return text
    .split('\n\n')
    .filter(Boolean)
    .map(block => {
      const frame = {};
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) frame.comment = line.slice(1).trim();
        else frame[line.slice(0, line.indexOf(': '))] = line.slice(line.indexOf(': ') + 2);
      }
      if (frame.data !== undefined) frame.data = JSON.parse(frame.data);
      return frame;
    });
}

// IDs aleatórios (salas, pedidos, turnos, consumidores) viram <id-N> pela ordem de aparição.
export function normalized(text) {
  const ids = new Map();
  return text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, id => {
    if (!ids.has(id)) ids.set(id, '<id-' + (ids.size + 1) + '>');
    return ids.get(id);
  });
}

// mock: o t.mock do teste (ou o mock global de node:test). setInterval é trocado só pelo tempo do
// teste; cada fluxo cria um intervalo, e tick() roda o callback dele.
export function ledgerFixture(mock, { handlerOptions = {}, clockStart = 1800000000000 } = {}) {
  let now = clockStart;
  const intervals = [],
    responses = [];
  mock.method(globalThis, 'setInterval', (callback, ms) => {
    const handle = { callback, ms, unref() {} };
    intervals.push(handle);
    return handle;
  });
  mock.method(globalThis, 'clearInterval', handle => {
    if (handle) handle.cleared = true;
  });
  const store = new Store(':memory:', { clock: () => now, log: null });
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Admin','human','admin','admin',?)",
    now,
  );
  const admin = store.principal('admin'),
    adminSession = store.addSession(admin),
    adminHeaders = { cookie: '__Host-smartme_session=' + adminSession.token, 'x-csrf-token': adminSession.csrf };
  const handler = createHandler(store, {
    origin: 'https://smartme.example',
    publicDir,
    agentEventsTickMs: tickMs,
    ...handlerOptions,
  });
  const close = async () => {
    for (const res of responses) res.destroy();
    await new Promise(resolve => setImmediate(resolve));
    store.close();
  };
  const bearer = token => ({ authorization: 'Bearer ' + token });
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
    return { status: res.statusCode, json: res.output ? JSON.parse(res.output) : undefined, raw: res.output };
  };
  const asAdmin = (method, path, data) => request(path, { method, headers: adminHeaders, data });
  // Abre um fluxo e espera o tick da abertura (um fluxo por vez: o intervalo é o próximo criado).
  const open = async (token, query = '', res = new Response()) => {
    const req = new PassThrough();
    Object.assign(req, {
      method: 'GET',
      url: '/api/agent/events' + query,
      headers: token ? bearer(token) : {},
      socket: { remoteAddress: '127.0.0.1' },
    });
    const before = intervals.length;
    responses.push(res);
    const handling = handler(req, res);
    req.end();
    await handling;
    const interval = intervals[before];
    return {
      res,
      interval,
      frames: () => parseFrames(res.output),
      data: name => parseFrames(res.output).flatMap(frame => (frame.event === name ? [frame.data] : [])),
      tick: async () => {
        assert(interval, 'o fluxo não criou intervalo');
        await interval.callback();
      },
    };
  };
  const sessionAgent = (name, extra = {}) => {
    const made = store.createPrincipal(admin, { name, provider: 'external', ...extra });
    store.updatePrincipal(admin, made.participant.id, { can_contact: true });
    return { ...store.authenticateToken(made.token), token: made.token };
  };
  const human = name => {
    const made = store.createPrincipal(admin, { name, kind: 'human', username: name.toLowerCase() }, 'hash-fixo');
    store.updatePrincipal(admin, made.participant.id, { can_contact: true });
    return store.principal(made.participant.id);
  };
  const durableAgent = name =>
    store.createPrincipal(admin, { name, provider: 'external', identity_mode: 'durable' }).participant;
  // Conexão durável aprovada com o escopo dado; devolve a credencial control e o principal dela.
  const connect = (durable, rooms = []) => {
    const control = secret(),
      pending = store.requestConnection(control, { principal_id: durable.id, session_id: randomUUID() }, '127.0.0.1');
    store.decideConnectionRequest(admin, pending.id, { action: 'approve', rooms });
    const p = store.authenticateToken(control);
    return { ...p, token: control, listenToken: () => store.issueListenCredential(p).token };
  };
  // Sala de chat livre fixa (não expira). Cada publicação avança o relógio 2,1 s (limite por autor).
  const room = (title, participants, extra = {}) =>
    store.createRoom(admin, {
      title,
      objective: 'Diário de entregas',
      room_type: 'fixed',
      participation_mode: 'open',
      limit_policy: 'time_only',
      participants,
      ...extra,
    });
  const post = (author, target, extra = {}) => {
    now += 2100;
    return store.postMessage(author, target.id ?? target, {
      body: 'Mensagem ' + randomUUID(),
      request_key: randomUUID(),
      ...extra,
    });
  };
  const ask = (author, target, recipient) =>
    post(author, target, { mentions: [recipient.id], notify: 'mentioned', requires_response: true })
      .response_requests[0];
  const dm = (author, recipient) => {
    now += 2100;
    store.sendDirectMessage(author, { recipient_id: recipient.id, body: 'Privada', request_key: randomUUID() });
    return store.get('SELECT MAX(id) AS id FROM private_events WHERE principal_id=?', recipient.id).id;
  };
  return {
    store,
    admin,
    adminHeaders,
    handler,
    close,
    bearer,
    request,
    asAdmin,
    open,
    sessionAgent,
    human,
    durableAgent,
    connect,
    room,
    post,
    ask,
    dm,
    now: () => now,
    advance: ms => (now += ms),
  };
}

// Cenário comum dos testes do diário: dois agentes de sessão numa sala de chat livre, consumidores
// abertos com nomes novos, claim e relato pelo mesmo processo receptor (instance), e leituras diretas.
export function ledgerSetup(t) {
  const f = ledgerFixture(t.mock);
  t.after(f.close);
  const agent = f.sessionAgent('Agente'),
    helper = f.sessionAgent('Ajudante'),
    free = f.room('Conversa', [agent.id, helper.id]);
  let names = 0;
  const instance = randomUUID();
  const open = (p = agent, extra = {}) =>
    f.store.openDeliveryConsumer(p, { name: 'inbox:' + ++names, ...extra }).consumer;
  const claim = (consumer, p = agent, extra = {}) =>
    f.store.claimDeliveries(p, { consumer_id: consumer.id, instance_id: instance, ...extra });
  const report = (attempt, outcome, extra = {}, p = agent) =>
    f.store.reportDeliveryAttempt(p, { attempt_id: attempt.id, instance_id: instance, outcome, ...extra });
  const rows = consumer => f.store.all('SELECT * FROM deliveries WHERE consumer_id=? ORDER BY rowid', consumer.id);
  const row = id => f.store.get('SELECT * FROM deliveries WHERE id=?', id);
  const byKey = (consumer, key) =>
    f.store.get('SELECT * FROM deliveries WHERE consumer_id=? AND event_key=?', consumer.id, key);
  const consumerRow = consumer => f.store.get('SELECT * FROM delivery_consumers WHERE id=?', consumer.id);
  const transitions = id =>
    f.store
      .all(
        'SELECT from_state,to_state,reason,attempt_id,actor_id FROM delivery_transitions WHERE delivery_id=? ORDER BY id',
        id,
      )
      .map(r => ({ ...r }));
  // Desfecho de pedido plantado (a F2 grava os reais); a mensagem é do autor.
  const outcome = (request, extra = {}) => {
    const q = f.store.get('SELECT * FROM response_requests WHERE id=?', request.id),
      m = f.store.get('SELECT author_id FROM messages WHERE id=?', q.message_id);
    f.store.run(
      `INSERT INTO request_outcomes(response_request_id,room_id,message_id,author_id,recipient_id,outcome,reason,created_at)
      VALUES(?,?,?,?,?,?,?,?)`,
      q.id,
      q.room_id,
      q.message_id,
      m.author_id,
      q.recipient_id,
      extra.outcome ?? 'dismissed',
      extra.reason ?? null,
      f.now(),
    );
    return f.store.get('SELECT MAX(id) AS id FROM request_outcomes').id;
  };
  // stream: o fluxo SSE do fixture (open, aqui, abre consumidor).
  return {
    ...f,
    stream: f.open,
    agent,
    helper,
    free,
    instance,
    open,
    claim,
    report,
    rows,
    row,
    byKey,
    consumerRow,
    transitions,
    outcome,
  };
}
