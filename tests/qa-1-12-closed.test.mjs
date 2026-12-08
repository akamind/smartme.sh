// QA 1.12.0 (gate): bordas do quadro `closed` que a suíte do autor não fixa. (1) O teto da espera do
// canal depois de recusas (300 s) e o recomeço depois de um fluxo longo; (2) onStreamClosed que lança
// com motivo final não pode virar reconexão; (3) streamClosure: identidade permanente por escrita
// direta com o token antigo ainda gravado continua credential_replaced (a troca de modo encerra o
// token de sessão, mesmo que o hash não tenha sido apagado).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { createState, requestJson, serve, serveOnDemand, watchAgentEvents } from '../public/client.mjs';
import { Store, digest } from '../src/store.mjs';

const ORIGIN = 'https://smartme.example';
const frame = (event, data) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
const closedFrame = (reason, recoverable) => frame('closed', { reason, recoverable });
const cursor = after => frame('cursor', { after_id: after, private_after_id: 0 });
const sse = text => new Response(text, { headers: { 'Content-Type': 'text/event-stream' } });
const refused = () => new Response('{"error":"recusado"}', { status: 401 });
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate, label) {
  for (let i = 0; i < 20000; i++) {
    if (predicate()) return;
    await tick();
  }
  assert.fail('não aconteceu: ' + label);
}
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-qa112-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('canal: depois de recusas seguidas a espera chega ao teto de 300 s e para nele', async t => {
  const file = join(directory(t), 'claude.json'),
    _state = createState(file, { url: ORIGIN, name: 'Claude QA', provider: 'claude' }),
    identity = { id: 'claude-1', kind: 'agent', provider: 'claude', enabled: true };
  let enabled = true,
    streams = 0;
  const fetchFn = async (input, options = {}) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/agent/events') {
      if (!enabled) return refused();
      streams++;
      // Primeiro fluxo: quadro recuperável e fim, como o servidor 1.12.0 ao desativar.
      enabled = false;
      return sse(cursor(0) + closedFrame('disabled', true));
    }
    const data = JSON.parse(options.body);
    if (!enabled) return refused();
    if (data.id === undefined) return new Response(null, { status: 202 });
    const result =
      data.method === 'initialize'
        ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, instructions: 'smartme.sh.' }
        : { structuredContent: identity };
    return Response.json({ jsonrpc: '2.0', id: data.id, result });
  };
  const input = new PassThrough(),
    output = new PassThrough(),
    waits = [];
  const messages = [];
  let buffer = '';
  output.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      messages.push(JSON.parse(buffer.slice(0, end)));
      buffer = buffer.slice(end + 1);
    }
  });
  const running = serve(file, {
    channel: true,
    input,
    output,
    fetchFn,
    request: (s, path, o) => requestJson(s, path, { ...o, fetchFn }),
    now: () => 1000000,
    log: () => {},
    // Cada espera resolve na hora; com 10 esperas o teste encerra o transporte.
    wait: async ms => {
      waits.push(ms);
      if (waits.length >= 10) input.end();
      await tick();
    },
  });
  input.write(
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n',
  );
  await until(() => messages.some(m => m.id === 1), 'initialize');
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await running;
  assert.equal(streams, 1);
  // 2000: reconexão do receptor depois do quadro; depois o supervisor: 5 s dobrando até o teto de 300 s.
  assert.deepEqual(waits, [2000, 5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000, 300000]);
  assert.equal(messages.filter(m => m.params?.meta?.event === 'connection_refused').length, 1);
});

test('watchAgentEvents: onStreamClosed que lança com motivo final não reconecta nem perde o motivo', async t => {
  for (const reason of ['connection_revoked', 'credential_replaced', 'connection_closed']) {
    const urls = [],
      logs = [];
    const outcome = await watchAgentEvents(
      { url: ORIGIN, token: 'a'.repeat(43) },
      {
        provider: 'external',
        cursorFile: join(directory(t), 'cursor.json'),
        request: async (_s, _p, { data }) => ({
          jsonrpc: '2.0',
          id: data.id,
          result: { structuredContent: { id: 'agent-1', kind: 'agent', provider: 'external', enabled: true } },
        }),
        fetchFn: async url => {
          urls.push(url);
          return urls.length === 1 ? sse(cursor(1) + closedFrame(reason, false)) : refused();
        },
        notify: async () => {},
        onStreamClosed: () => {
          throw new Error('callback quebrou');
        },
        log: line => logs.push(JSON.parse(line)),
        wait: async () => {},
      },
    );
    assert.equal(outcome, 'identity_refused', reason);
    assert.equal(urls.length, 1, reason + ': nenhuma reconexão depois do quadro final');
    assert.deepEqual(
      logs.filter(item => item.event === 'identity_refused'),
      [{ component: 'smartme-events', event: 'identity_refused', reason }],
      reason,
    );
    assert(!logs.some(item => item.event === 'reconnecting'), reason);
  }
});

test('streamClosure: permanente por escrita direta com o hash antigo ainda gravado continua credential_replaced', t => {
  const store = new Store(':memory:', { clock: () => 1800000000000, log: null });
  t.after(() => store.close());
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Admin','human','admin','admin',?)",
    1800000000000,
  );
  const admin = store.principal('admin'),
    made = store.createPrincipal(admin, { name: 'Agente convertido à mão', provider: 'external' }),
    hash = digest(made.token);
  assert.equal(
    store.streamClosure({
      principalId: made.participant.id,
      connectionId: null,
      credentialKind: 'legacy',
      credentialHash: hash,
    }).reason,
    'refused',
  );
  // Conversão fora da API (a API apaga o hash): o modo permanente sozinho já encerra o token de sessão.
  store.run("UPDATE principals SET identity_mode='durable' WHERE id=?", made.participant.id);
  assert.deepEqual(
    store.streamClosure({
      principalId: made.participant.id,
      connectionId: null,
      credentialKind: 'legacy',
      credentialHash: hash,
    }),
    { reason: 'credential_replaced', recoverable: false },
  );
});

test('canal: stdout que falha no aviso de recusa é registrado (notice_failed) e o serve termina sem rejeitar', async t => {
  const file = join(directory(t), 'claude.json');
  createState(file, { url: ORIGIN, name: 'Claude QA', provider: 'claude' });
  const identity = { id: 'claude-1', kind: 'agent', provider: 'claude', enabled: true };
  const fetchFn = async (input, options = {}) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/agent/events') return sse(cursor(0) + closedFrame('connection_revoked', false));
    const data = JSON.parse(options.body);
    if (data.id === undefined) return new Response(null, { status: 202 });
    const result =
      data.method === 'initialize'
        ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, instructions: 'smartme.sh.' }
        : { structuredContent: identity };
    return Response.json({ jsonrpc: '2.0', id: data.id, result });
  };
  const input = new PassThrough(),
    logs = [],
    written = [];
  // stdout que recusa só a escrita do aviso de estado (EPIPE do cliente nesse instante).
  const output = new Writable({
    write(chunk, _encoding, callback) {
      const text = chunk.toString();
      if (JSON.parse(text).params?.meta?.event === 'connection_refused')
        return callback(Object.assign(new Error('EPIPE'), { code: 'EPIPE' }));
      written.push(text);
      callback();
    },
  });
  t.after(() => input.end());
  const running = serve(file, {
    channel: true,
    input,
    output,
    fetchFn,
    request: (s, path, o) => requestJson(s, path, { ...o, fetchFn }),
    log: line => logs.push(JSON.parse(line)),
    wait: async () => {},
  });
  input.write(
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n',
  );
  await until(() => written.some(text => text.includes('"id":1')), 'initialize');
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await assert.doesNotReject(running, 'falha de escrita do aviso não vira rejeição do serve');
  assert(logs.some(item => item.event === 'notice_failed' && item.notice === 'connection_refused'));
});

test('sob demanda: motivo de um quadro recuperável é esquecido quando o fluxo volta; a recusa seguinte sem quadro não o herda', async t => {
  const dir = directory(t),
    input = new PassThrough(),
    output = new PassThrough(),
    messages = [],
    identity = { id: 'claude-demand', kind: 'agent', provider: 'claude', enabled: true };
  let buffer = '',
    streams = 0,
    id = 0;
  output.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      messages.push(JSON.parse(buffer.slice(0, end)));
      buffer = buffer.slice(end + 1);
    }
  });
  const rpc = (data, result) => ({ jsonrpc: '2.0', id: data.id, result });
  const request = async (_state, path, { data } = {}) => {
    if (path === '/healthz') return { features: ['session-launch'] };
    if (path === '/api/join') return { status: 'pending', verification_code: 'ABCD-EFGH' };
    if (path === '/api/join/status') return { status: 'approved', participant_id: identity.id };
    if (path === '/api/connection/close') return { closed: true };
    if (data.method === 'notifications/initialized') return null;
    if (data.method === 'initialize') return rpc(data, { protocolVersion: '2025-06-18' });
    if (data.method === 'tools/list') return rpc(data, { tools: [] });
    return rpc(data, { structuredContent: identity });
  };
  // 1º fluxo: recusa recuperável (403 passageiro); 2º: volta e termina sem quadro; 3º: 401 sem quadro.
  const fetchFn = async () => {
    streams++;
    if (streams === 1) return sse(cursor(0) + closedFrame('refused', true));
    if (streams === 2) return sse(cursor(0));
    return refused();
  };
  const running = serveOnDemand(
    { url: ORIGIN, channel: true, project: dir, 'state-dir': dir },
    { input, output, request, fetchFn, log: () => {}, wait: async () => {} },
  );
  t.after(() => input.end());
  const send = (method, params, notify = false) =>
    input.write(JSON.stringify({ jsonrpc: '2.0', ...(notify ? {} : { id: ++id }), method, params }) + '\n');
  send('initialize', { protocolVersion: '2025-06-18' });
  await until(() => messages.some(m => m.id === 1), 'initialize');
  send('notifications/initialized', undefined, true);
  send('tools/call', { name: 'connect', arguments: {} });
  await until(() => messages.some(m => m.params?.meta?.event === 'connection_refused'), 'recusa');
  const meta = messages.find(m => m.params?.meta?.event === 'connection_refused').params.meta;
  assert.equal(streams, 3);
  assert.equal(Object.hasOwn(meta, 'reason'), false, 'sem quadro na recusa final: o meta não leva motivo velho');
  input.end();
  await running;
});
