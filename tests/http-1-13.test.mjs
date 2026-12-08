// Rotas HTTP novas da 1.13 (docs/ARQUITETURA.md §2 e §6), ligadas na F0 como costuras: o portão de sessão e o CSRF
// valem antes delas, a lista de campos vem do contrato, o Store confere o administrador humano e só
// então responde not_implemented (501, `code` do catálogo no corpo). /healthz traz as features finais.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';

const publicDir = join(fileURLToPath(new URL('..', import.meta.url)), 'public'),
  origin = 'https://smartme.example';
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
async function request(handler, method, path, { headers = {}, data } = {}) {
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
  return { status: res.statusCode, json: res.output ? JSON.parse(res.output) : null };
}
function fixture(t) {
  const store = new Store(':memory:', { clock: () => 1_800_000_000_000, log: null });
  t.after(() => store.close());
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Chefe','human','admin','chefe',1)",
  );
  const admin = store.principal('admin'),
    reader = store.principal(
      store.createPrincipal(admin, { name: 'Leitora', kind: 'human', username: 'leitora' }, 'hash').participant.id,
    ),
    agent = store.createPrincipal(admin, { name: 'Agente' }).token;
  const session = (principal, csrf = true) => {
    const made = store.addSession(principal);
    return { cookie: '__Host-smartme_session=' + made.token, ...(csrf ? { 'x-csrf-token': made.csrf } : {}) };
  };
  return { store, handler: createHandler(store, { origin, publicDir }), admin, reader, agent, session };
}
const routes = [
  ['GET', '/api/deliveries?state=uncertain', undefined],
  ['POST', '/api/deliveries/entrega-1/resolve', { decision: 'abandon', reason: 'Conferido no destino' }],
  ['POST', '/api/delivery-consumers/consumidor-1/stop', { reason: 'user' }],
  ['POST', '/api/executions/reassign', { turn_id: 't', connection_id: 'c', reason: 'Outra conexão' }],
  ['POST', '/api/executions/reopen', { turn_id: 't', reason: 'Tentar de novo' }],
  ['GET', '/api/executions/events?job_type=turn&job_id=t', undefined],
  ['POST', '/api/response-requests/pedido-1/cancel', { reason: 'Sem uso' }],
  ['POST', '/api/connections/conexao-1/rooms', { room_id: 'sala', role: null }],
];
const stub = { error: 'Esta função ainda não está disponível neste servidor.', code: 'not_implemented' };
// Rotas implementadas: o administrador chega ao Store e recebe a recusa do item inexistente (F2) ou
// a medida do identificador (F1, diário de entregas).
const implemented = {
  '/api/deliveries?state=uncertain': { status: 200, json: { consumers: [] } },
  '/api/deliveries/entrega-1/resolve': { status: 400, json: { error: 'Entrega: informe um UUID.' } },
  '/api/delivery-consumers/consumidor-1/stop': { status: 400, json: { error: 'Consumidor: informe um UUID.' } },
  '/api/executions/reassign': { status: 404, json: { error: 'Execução não encontrada.' } },
  '/api/executions/reopen': { status: 404, json: { error: 'Execução não encontrada.' } },
  '/api/executions/events?job_type=turn&job_id=t': { status: 200, json: { job_type: 'turn', job_id: 't', events: [] } },
  '/api/response-requests/pedido-1/cancel': { status: 404, json: { error: 'Pedido de resposta não encontrado.' } },
  '/api/connections/conexao-1/rooms': { status: 404, json: { error: 'Conexão não encontrada.' } },
};

test('rotas novas: sessão, CSRF e administrador antes da costura; o administrador recebe 501 com code (o diário já atende)', async t => {
  const f = fixture(t);
  for (const [method, path, data] of routes) {
    const call = headers => request(f.handler, method, path, { headers, data });
    assert.deepEqual(await call({}), { status: 401, json: { error: 'Faça login para continuar.' } }, path);
    assert.equal((await call({ authorization: 'Bearer ' + f.agent })).status, 401, path);
    if (method === 'POST')
      assert.deepEqual(
        await call(f.session(f.admin, false)),
        { status: 403, json: { error: 'Atualize a página e tente novamente.' } },
        path,
      );
    assert.deepEqual(
      await call(f.session(f.reader)),
      { status: 403, json: { error: 'Apenas o administrador pode realizar esta ação.' } },
      path,
    );
    assert.deepEqual(await call(f.session(f.admin)), implemented[path] ?? { status: 501, json: stub }, path);
  }
});

test('rotas novas com corpo recusam campo fora do contrato antes do Store', async t => {
  const f = fixture(t);
  for (const [method, path, data] of routes.filter(([method]) => method === 'POST')) {
    const out = await request(f.handler, method, path, {
      headers: f.session(f.admin),
      data: { ...data, campo_inventado: 1 },
    });
    assert.deepEqual(out, { status: 400, json: { error: 'Há campos não permitidos nesta operação.' } }, path);
  }
  // O recibo é do receptor: o administrador não o informa na reconciliação.
  const receipt = await request(f.handler, 'POST', '/api/deliveries/entrega-1/resolve', {
    headers: f.session(f.admin),
    data: { decision: 'abandon', reason: 'x', receipt: 'r' },
  });
  assert.equal(receipt.status, 400);
});

test('/healthz publica a lista final de features da 1.13', async t => {
  const f = fixture(t),
    { json } = await request(f.handler, 'GET', '/healthz');
  for (const feature of [
    'agent-events-v2',
    'delivery-ledger',
    'agent-events-v3',
    'credential-licenses',
    'execution-reassignment',
    'request-deadlines',
    'request-outcomes',
    'session-presence',
    'content-guard',
    'file-versions',
    'file-withdrawal',
  ])
    assert(json.features.includes(feature), feature);
  assert.equal(new Set(json.features).size, json.features.length);
});

test('manifesto: seções delivery e requests com o contrato congelado; o diário atende', async t => {
  const f = fixture(t),
    { json } = await request(f.handler, 'GET', '/.well-known/smartme.json');
  assert.deepEqual(json.delivery.tools, [
    'open_delivery_consumer',
    'claim_deliveries',
    'report_delivery_attempt',
    'list_deliveries',
    'resolve_delivery',
    'stop_delivery_consumer',
  ]);
  assert.deepEqual(json.delivery.states, [
    'queued',
    'dispatching',
    'accepted',
    'retry_wait',
    'uncertain',
    'failed',
    'cancelled',
  ]);
  assert.deepEqual(json.delivery.lease_ms, { min: 10000, max: 600000, default: 120000 });
  assert.deepEqual(json.delivery.retry, { max_attempts: 151, backoff_ms: [5000, 600000], budget_hours: 24 });
  assert.equal(json.delivery.requeue_limit, 3);
  // 1.13.1: a incerteza de consumidor parado é abandonada depois de 14 dias, com motivo próprio.
  assert.deepEqual(json.delivery.retention_days, { terminal: 14, outcomes: 90, stopped_uncertain: 14 });
  assert(json.delivery.state_reasons.includes('abandoned_after_stop'));
  assert.equal(json.delivery.backlog_limit, 2000);
  assert.deepEqual(json.delivery.guarantees, {
    exactly_once: false,
    accepted_means: 'aceitação técnica, não leitura nem resposta',
  });
  assert.deepEqual(json.requests.respond_within_seconds, { min: 60, max: 2592000 });
  assert.deepEqual(json.requests.reopen, { tool: 'reopen_execution', max_attempts: 3, automatic: false });
  // O diário em funcionamento (F1): protocolo 3 e delivery_ledger_implemented.
  assert.equal(json.notifications.delivery_ledger_implemented, true);
  assert.deepEqual(json.notifications.protocol_versions, [1, 2, 3]);
});
