// Montagem comum dos testes do ciclo do pedido e da execução (1.13, F2): Store em memória com
// relógio do teste, administrador humano, dois agentes de sessão (autor e executor) numa sala livre
// e numa legada, e um agente permanente com duas conexões de controle (A e B) com fala na sala livre.
import { randomUUID } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, secret } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { createHandler } from '../src/http.mjs';

const publicDir = join(fileURLToPath(new URL('..', import.meta.url)), 'public');
class Response extends Writable {
  constructor() {
    super();
    this.headers = {};
    this.statusCode = 200;
    this.output = '';
  }
  setHeader(key, value) {
    this.headers[key.toLowerCase()] = value;
  }
  getHeader(key) {
    return this.headers[key.toLowerCase()];
  }
  writeHead(status, headers = {}) {
    this.statusCode = status;
    for (const [key, value] of Object.entries(headers)) this.setHeader(key, value);
    this.headersSent = true;
    return this;
  }
  _write(chunk, _encoding, callback) {
    this.output += chunk.toString();
    callback();
  }
}
// Pedido HTTP pelo painel, como o administrador humano (sessão e CSRF).
async function adminRequest(store, handler, method, path, data) {
  const session = store.addSession(store.principal('admin')),
    req = new PassThrough();
  Object.assign(req, {
    method,
    url: path,
    headers: {
      cookie: '__Host-smartme_session=' + session.token,
      'x-csrf-token': session.csrf,
      ...(data === undefined ? {} : { 'content-type': 'application/json' }),
    },
    socket: { remoteAddress: '127.0.0.1' },
  });
  const res = new Response(),
    handling = handler(req, res);
  req.end(data === undefined ? undefined : JSON.stringify(data));
  await handling;
  return { status: res.statusCode, json: res.output ? JSON.parse(res.output) : null };
}

export const NOW = 5_000_000;
export function executionFixture(t) {
  let now = NOW;
  const store = new Store(':memory:', { clock: () => now, log: null });
  t.after(() => store.close());
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Chefe','human','admin','chefe',?)",
    now,
  );
  const admin = store.principal('admin'),
    agent = name => store.authenticateToken(store.createPrincipal(admin, { name }).token);
  const asker = agent('Autor'),
    worker = agent('Executor');
  const room = extra =>
    store.createRoom(admin, { title: 'Sala', objective: 'Ciclo', participants: [asker.id, worker.id], ...extra });
  // Sala livre fixa: sem prazo automático, o relógio do teste não a encerra.
  const free = room({ participation_mode: 'open', limit_policy: 'time_only', room_type: 'fixed' }),
    legacy = room({});
  const durable = store.createPrincipal(admin, { name: 'Permanente', identity_mode: 'durable' }).participant;
  store.setMember(admin, free.id, durable.id, 'speaker');
  // Conexão de controle aprovada com o escopo dado (fala na sala livre por padrão).
  const connect = (rooms = [{ room_id: free.id, role: 'speaker' }]) => {
    const token = secret(),
      request = store.requestConnection(token, { principal_id: durable.id, session_id: randomUUID() }, '127.0.0.1');
    store.decideConnectionRequest(admin, request.id, { action: 'approve', rooms });
    return store.authenticateToken(token);
  };
  const a = connect(),
    b = connect();
  // Rota da sala livre para A: os pedidos novos ao permanente nascem com executor A.
  store.setConnectionRoute(admin, { room_id: free.id, principal_id: durable.id, connection_id: a.connection_id });
  // Pergunta do autor na sala livre; devolve o pedido (linha) aberto ao destinatário.
  const ask = (recipient = worker, extra = {}) => {
    const out = store.postMessage(asker, free.id, {
      body: 'Pergunta ' + randomUUID(),
      request_key: randomUUID(),
      mentions: [recipient.id],
      requires_response: true,
      ...extra,
    });
    return row(out.response_requests[0].id);
  };
  const row = id => store.get('SELECT * FROM response_requests WHERE id=?', id);
  const claim = (p, requestId) =>
    store.claimTurn(p, free.id, { includeContext: false, responseRequestId: requestId }).turn;
  const outcomes = requestId =>
    store
      .all(
        'SELECT outcome,reason,actor_id,author_id,recipient_id FROM request_outcomes WHERE response_request_id=? ORDER BY id',
        requestId,
      )
      .map(out => ({ ...out }));
  const events = (jobType, jobId) =>
    store.executionEvents(admin, { job_type: jobType, job_id: jobId }).events.map(event => ({ ...event }));
  // Consumidor do diário e entrega plantados direto (a materialização é da F1).
  const consumer = p => {
    const id = randomUUID();
    store.run(
      `INSERT INTO delivery_consumers(id,principal_id,connection_id,connection_generation,name,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?)`,
      id,
      p.id,
      p.connection_id ?? null,
      p.connection_generation ?? null,
      'inbox:' + id.slice(0, 8),
      now,
      now,
    );
    return id;
  };
  const delivery = (consumerId, state, request) => {
    const id = randomUUID();
    store.run(
      `INSERT INTO deliveries(id,consumer_id,event_key,event,room_id,response_request_id,dispatch_seq,reference,state,
      queued_at,updated_at) VALUES(?,?,?,'response_requested',?,?,?,'{}',?,?,?)`,
      id,
      consumerId,
      `response:${request.id}:${request.dispatch_seq}`,
      request.room_id,
      request.id,
      request.dispatch_seq,
      state,
      now,
      now,
    );
    return id;
  };
  const handler = createHandler(store, { origin: 'https://smartme.example', publicDir });
  const http = (method, path, data) => adminRequest(store, handler, method, path, data);
  const mcp = (p, name, args) =>
    dispatchMcp(store, p, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }).result;
  return {
    store,
    admin,
    asker,
    worker,
    durable,
    free,
    legacy,
    a,
    b,
    connect,
    ask,
    row,
    claim,
    outcomes,
    events,
    consumer,
    delivery,
    mcp,
    http,
    advance: ms => (now += ms),
    now: () => now,
  };
}
// Recusa do Store: [status, mensagem, código do catálogo ou null].
export function refusal(action) {
  try {
    action();
  } catch (error) {
    if (error.status === undefined) throw error;
    return [error.status, error.message, error.code ?? null];
  }
  throw new Error('A operação deveria ter sido recusada.');
}
