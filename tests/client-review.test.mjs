// Revisão do conector (public/client.mjs) e do adaptador scripts/mcp-stdio.mjs.
// Cada teste reproduz um defeito confirmado; o comentário cita o item da revisão.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  symlinkSync,
  chownSync,
  chmodSync,
  mkdirSync,
  lstatSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Store } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import {
  serve,
  serveOnDemand,
  watchAgentEvents,
  watchEvents,
  watchExternalInbox,
  watchCodex,
  launch,
  readState,
  createState,
  activityNotice,
  installAntigravityMcp,
  appServerRpc,
  readReplyCursor,
  writeInboxReference,
  requestJson,
} from '../public/client.mjs';

const ORIGIN = 'https://smartme-review.example.test';
const clientPath = fileURLToPath(new URL('../public/client.mjs', import.meta.url));
const stdioAdapter = fileURLToPath(new URL('../scripts/mcp-stdio.mjs', import.meta.url));
const frame = (event, data) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
const sse = text => new Response(text, { headers: { 'Content-Type': 'text/event-stream' } });
// Stream que entrega os quadros e fica aberto até o cancelamento, como o servidor real.
const openStream = (text, signal) =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        signal?.addEventListener('abort', () => controller.close(), { once: true });
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
const refusal = status =>
  Object.assign(new Error('Credencial recusada. Confira a aprovação ou a revogação no painel.'), {
    clientSafe: true,
    status,
  });
const offline = () => Object.assign(new Error('Não foi possível conectar ao smartme.sh.'), { clientSafe: true });

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function fixture(t, { provider = 'claude' } = {}) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.run(
    "INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)",
    Date.now(),
  );
  const admin = store.principal('admin'),
    claude = store.createPrincipal(admin, { name: 'Claude QA', provider: 'claude' }),
    room = store.createRoom(admin, {
      title: 'Revisão',
      objective: 'Avisos do canal',
      participants: [claude.participant.id],
    });
  store.postMessage(admin, room.id, {
    request_key: 'ask-1',
    body: 'Pergunta de terceiro.',
    kind: 'question',
    requires_response: true,
    recipient_id: claude.participant.id,
  });
  const state = { url: ORIGIN, token: claude.token, provider },
    calls = [],
    dir = directory(t),
    file = join(dir, 'claude.json');
  writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  const request = async (s, path, { data, signal } = {}) => {
    if (signal?.aborted) throw signal.reason;
    assert.equal(path, '/mcp');
    calls.push(data.params?.name ?? data.method);
    return dispatchMcp(store, store.authenticateToken(s.token), data);
  };
  const turn = () => {
    const detail = store.roomDetail(admin, room.id);
    return {
      key: 'turn:' + detail.current_turn.id + ':' + detail.turn_count,
      event: 'turn',
      room_id: room.id,
      turn_id: detail.current_turn.id,
      message_id: detail.current_turn.request_message_id,
    };
  };
  return { store, admin, claude, room, state, calls, dir, file, request, turn };
}
function stdio() {
  const input = new PassThrough(),
    output = new PassThrough(),
    messages = [],
    waiting = [];
  let buffer = '';
  output.on('data', chunk => {
    buffer += chunk.toString();
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      messages.push(message);
      for (let i = waiting.length - 1; i >= 0; i--)
        if (waiting[i].predicate(message)) waiting.splice(i, 1)[0].resolve(message);
    }
  });
  const next = predicate => {
    const found = messages.find(predicate);
    return found ? Promise.resolve(found) : new Promise(resolve => waiting.push({ predicate, resolve }));
  };
  const send = (id, method, params) =>
    input.write(
      JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, ...(params ? { params } : {}) }) +
        '\n',
    );
  const channel = () => messages.filter(m => m.method === 'notifications/claude/channel');
  return { input, output, messages, next, send, channel };
}
// Espera controlada pelo teste: registra cada chamada e só libera quando pedido.
function gate() {
  const calls = [];
  let changed = () => {};
  return {
    calls,
    wait: (ms, signal) =>
      new Promise(resolve => {
        calls.push({ ms, resolve });
        changed();
        signal?.addEventListener('abort', resolve, { once: true });
      }),
    until: async count => {
      while (calls.length < count) await new Promise(resolve => (changed = resolve));
    },
  };
}
// npm test roda os arquivos em paralelo no mesmo processo (--test-isolation=none) e outros arquivos
// simulam fetch e timers globais. Estes testes não tocam em globais: o smartme.sh simulado entra por
// `request`/`fetchFn`, e o cenário com o servidor HTTP real roda num processo próprio.
// /mcp usa o dispatcher real do Store; as demais rotas vão para `events`.
function fakeSmartme(f, events, { offline = () => false } = {}) {
  const fetchFn = async (input, options = {}) => {
    const url = new URL(String(input));
    assert.equal(url.origin, ORIGIN);
    // Manifesto de um servidor sem o diário de entregas (1.12): o canal segue no protocolo 2.
    if (url.pathname === '/.well-known/smartme.json')
      return Response.json({ notifications: { protocol_versions: [1, 2], delivery_ledger_implemented: false } });
    if (url.pathname !== '/mcp') return events(url, options);
    const data = JSON.parse(options.body);
    if (offline(data)) throw new TypeError('fetch failed');
    f.calls.push(data.params?.name ?? data.method);
    try {
      const principal = f.store.authenticateToken(options.headers.Authorization.slice('Bearer '.length));
      const out = await dispatchMcp(f.store, principal, data);
      return out == null ? new Response(null, { status: 202 }) : Response.json(out);
    } catch (error) {
      return new Response('{}', { status: error.status ?? 500 });
    }
  };
  // O transporte das ferramentas é o requestJson real sobre o mesmo fetch simulado.
  return { fetchFn, request: (state, path, options) => requestJson(state, path, { ...options, fetchFn }) };
}
// Espera mínima sem setTimeout global (pode estar simulado por outro arquivo).
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
async function handshake(io) {
  io.send(1, 'initialize', { protocolVersion: '2025-06-18' });
  const hello = await io.next(m => m.id === 1);
  io.send(undefined, 'notifications/initialized');
  return hello;
}
const cursorFrame = frame('cursor', { after_id: 0, private_after_id: 0 });
const moduleUrl = path => JSON.stringify(new URL(path, import.meta.url).href);

// Item 1: serve() com os padrões de produção (requestJson e receptor real, sem injeção) contra o
// servidor HTTP real, num processo separado: relógio, fetch e servidor não dependem de outros testes.
// O 2.º argumento escolhe o protocolo: `p2` tira o diário do manifesto (servidor sem diário) e o canal
// fica no watchAgentEvents; `p3` usa o manifesto real e o canal entrega pelo diário (1.13).
const realChannelScenario = `
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createServer } from 'node:http';
import { Store } from ${moduleUrl('../src/store.mjs')};
import { createHandler } from ${moduleUrl('../src/http.mjs')};
import { serve } from ${moduleUrl('../public/client.mjs')};
setTimeout(() => process.exit(3), 15000).unref();
const ORIGIN = ${JSON.stringify(ORIGIN)};
const store = new Store(':memory:');
store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", Date.now());
const admin = store.principal('admin'),
  claude = store.createPrincipal(admin, { name: 'Claude QA', provider: 'claude' }),
  room = store.createRoom(admin, { title: 'Revisão', objective: 'Avisos do canal', participants: [claude.participant.id] });
store.postMessage(admin, room.id, {
  request_key: 'ask-1', body: 'Pergunta de terceiro.', kind: 'question', requires_response: true,
  recipient_id: claude.participant.id,
});
const file = join(process.argv[2], 'claude.json');
writeFileSync(file, JSON.stringify({ url: ORIGIN, token: claude.token, provider: 'claude' }), { mode: 0o600 });
const server = createServer(createHandler(store, { origin: ORIGIN }));
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port, original = globalThis.fetch, protocol = process.argv[3];
let streams = 0;
// Processo próprio: o fetch padrão do conector chega ao servidor local.
globalThis.fetch = async (input, options) => {
  const url = new URL(String(input));
  if (url.pathname === '/api/agent/events') streams++;
  const response = await original(base + url.pathname + url.search, options);
  if (protocol !== 'p2' || url.pathname !== '/.well-known/smartme.json') return response;
  const manifest = await response.json();
  manifest.notifications.delivery_ledger_implemented = false;
  return new Response(JSON.stringify(manifest), { status: response.status, headers: response.headers });
};
const readJson = path => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};
const dispatchSeq = id => store.get('SELECT dispatch_seq FROM turns WHERE id=?', id).dispatch_seq;
const input = new PassThrough(), output = new PassThrough(), messages = [], logs = [];
let buffer = '';
output.on('data', chunk => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\\n')) >= 0) {
    messages.push(JSON.parse(buffer.slice(0, end)));
    buffer = buffer.slice(end + 1);
  }
});
const until = async (predicate, ms) => {
  for (const deadline = Date.now() + ms; !predicate() && Date.now() < deadline; )
    await new Promise(resolve => setTimeout(resolve, 20));
};
const turns = () => messages.filter(m => m.params?.meta?.event === 'turn');
const running = serve(file, { channel: true, input, output, log: line => logs.push(JSON.parse(line)) });
input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\\n');
await until(() => messages.some(m => m.id === 1), 5000);
input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n');
await until(() => turns().length >= 1, 5000);
const detail = store.roomDetail(admin, room.id), seqBefore = dispatchSeq(detail.current_turn.id);
store.control(admin, room.id, 'pause');
await new Promise(resolve => setTimeout(resolve, 1500)); // Pelo menos um ciclo do servidor com a sala pausada.
store.control(admin, room.id, 'resume');
await until(() => turns().length >= 2, 6000);
const seqAfter = dispatchSeq(detail.current_turn.id);
input.end();
await running;
server.closeAllConnections();
server.close();
console.log(JSON.stringify({
  capabilities: messages.find(m => m.id === 1)?.result?.capabilities?.experimental ?? null,
  turnId: detail.current_turn.id,
  turnCount: detail.turn_count,
  seqBefore,
  seqAfter,
  turns: turns().map(m => m.params.meta),
  streams,
  cursor: readJson(file + '.replies.json'),
  journal: readJson(file + '.replies.json.attempt.json'),
  deliveries: store.all('SELECT event_key,state FROM deliveries ORDER BY rowid'),
  events: logs.map(item => item.event),
  tokenInLogs: JSON.stringify(logs).includes(claude.token),
}));
store.close();
process.exit(0);
`;
async function runRealChannel(t, protocol) {
  const dir = directory(t),
    script = join(dir, 'scenario.mjs');
  writeFileSync(script, realChannelScenario);
  const child = spawn(process.execPath, [script, dir, protocol], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.exitCode === null && child.kill('SIGKILL'));
  let stdout = '',
    stderr = '';
  child.stdout.on('data', chunk => (stdout += chunk));
  child.stderr.on('data', chunk => (stderr += chunk));
  const code = await new Promise(resolve => child.once('close', resolve));
  assert.equal(code, 0, stderr);
  const result = JSON.parse(stdout.trim().split('\n').at(-1));
  assert.deepEqual(result.capabilities, { 'claude/channel': {} });
  assert.equal(result.turns.length, 2, 'o turno retomado precisa de um novo aviso');
  assert.equal(result.streams, 1, 'o reaviso chegou no mesmo stream, sem reconexão');
  assert(!result.events.includes('reconnecting'));
  assert.equal(result.tokenInLogs, false);
  return result;
}

test(
  'canal SSE real sem diário (p2) reavisa o mesmo turno após pausa e retomada e não persiste chaves de estado atual',
  { timeout: 20000 },
  async t => {
    const result = await runRealChannel(t, 'p2');
    assert.equal(result.turns[0].key, 'turn:' + result.turnId + ':' + result.turnCount);
    assert.deepEqual(result.turns[1], result.turns[0]);
    assert(!result.cursor.seen.some(key => key.startsWith('turn:') || key.startsWith('response:')));
    assert.equal(result.journal, null, 'sem diário, nenhum diário local de tentativa');
    assert(!result.events.includes('ledger_mode'));
  },
);

// Pelo diário (1.13), a chave do turno leva o dispatch_seq: a retomada sobe a geração e o reaviso
// chega como entrega nova, com chave própria; o diário local termina sem tentativa e sem chaves.
test(
  'canal SSE real pelo diário (p3) reavisa o turno após pausa e retomada com dispatch_seq novo e não persiste chaves',
  { timeout: 20000 },
  async t => {
    const result = await runRealChannel(t, 'p3');
    assert(result.events.includes('ledger_mode'));
    assert(result.seqAfter > result.seqBefore, 'a retomada sobe o dispatch_seq do turno');
    const keys = [result.seqBefore, result.seqAfter].map(seq => 'turn:' + result.turnId + ':' + seq);
    assert.deepEqual(
      result.turns.map(meta => meta.key),
      keys,
    );
    assert.deepEqual(
      result.turns.map(meta => meta.dispatch_seq),
      [result.seqBefore, result.seqAfter].map(String),
      'o aviso do turno leva o despacho (1.40)',
    );
    const { key: _first, dispatch_seq: _firstSeq, ...firstMeta } = result.turns[0],
      { key: _second, dispatch_seq: _secondSeq, ...secondMeta } = result.turns[1];
    assert.deepEqual(secondMeta, firstMeta, 'o mesmo turno, só a chave e o despacho mudam');
    assert.deepEqual(
      result.deliveries,
      keys.map(key => ({ event_key: key, state: 'accepted' })),
    );
    assert.equal(result.cursor, null, 'pelo diário, o cursor do protocolo 2 não é gravado');
    assert.equal(result.journal.attempt, null);
    assert(!JSON.stringify(result.journal).includes('turn:'));
  },
);

test('reiniciar o canal reavisa o turno pendente mesmo com cursor antigo que guardava a chave', async t => {
  const f = fixture(t),
    io = stdio(),
    notice = f.turn();
  writeFileSync(
    f.file + '.replies.json',
    JSON.stringify({ principal_id: f.claude.participant.id, after_id: 0, private_after_id: 0, seen: [notice.key] }),
    { mode: 0o600 },
  );
  const smartme = fakeSmartme(f, (_url, options) =>
    openStream(frame('notification', notice) + cursorFrame, options.signal),
  );
  t.after(() => io.input.end());
  const running = serve(f.file, { channel: true, input: io.input, output: io.output, log: () => {}, ...smartme });
  await handshake(io);
  assert.equal((await io.next(m => m.params?.meta?.event === 'turn')).params.meta.key, notice.key);
  io.input.end();
  await running;
});

test('claim_turn com turn=null esquece o aviso da sala e a reconexão reavisa; sem ele, não repete', async t => {
  for (const claim of [false, true]) {
    const f = fixture(t),
      io = stdio(),
      waits = gate(),
      notice = f.turn(),
      later = { key: 'message:900', event: 'mention', room_id: f.room.id, message_id: 900 };
    let streams = 0;
    const smartme = fakeSmartme(f, () =>
      ++streams === 1
        ? sse(frame('notification', notice) + cursorFrame)
        : sse(frame('notification', notice) + frame('notification', later) + cursorFrame),
    );
    const running = serve(f.file, {
      channel: true,
      input: io.input,
      output: io.output,
      wait: waits.wait,
      log: () => {},
      ...smartme,
    });
    await handshake(io);
    await io.next(m => m.params?.meta?.key === notice.key);
    await waits.until(1); // O primeiro stream terminou; o receptor aguarda para reconectar.
    if (claim) {
      f.store.control(f.admin, f.room.id, 'pause');
      io.send(2, 'tools/call', { name: 'claim_turn', arguments: { room_id: f.room.id } });
      assert.equal((await io.next(m => m.id === 2)).result.structuredContent.turn, null);
    }
    waits.calls[0].resolve();
    await waits.until(2);
    assert.deepEqual(
      io.channel().map(m => m.params.meta.key),
      claim ? [notice.key, notice.key, later.key] : [notice.key, later.key],
      claim ? 'com turn=null' : 'sem turn=null',
    );
    io.input.end();
    await running;
  }
});

// Item 2: o canal não derruba o processo MCP e volta depois de indisponibilidade ou recusa.
test('smartme.sh indisponível no initialized não derruba o transporte; canal tenta de novo e ferramentas seguem', async t => {
  const f = fixture(t),
    io = stdio(),
    logs = [],
    notice = f.turn();
  // Cada whoami repete até 3 vezes por conta própria (callTool, 1.13): 8 falhas = 2 rodadas perdidas.
  let whoamiFailures = 8;
  const smartme = fakeSmartme(
    f,
    (_url, options) => openStream(frame('notification', notice) + cursorFrame, options.signal),
    {
      offline: data =>
        data.method === 'notifications/initialized' || (data.params?.name === 'whoami' && whoamiFailures-- > 0),
    },
  );
  t.after(() => io.input.end());
  const running = serve(f.file, {
    channel: true,
    input: io.input,
    output: io.output,
    wait: nextTurn,
    log: line => logs.push(JSON.parse(line)),
    ...smartme,
  });
  await handshake(io);
  assert.equal((await io.next(m => m.params?.meta?.event === 'turn')).params.meta.key, notice.key);
  io.send(2, 'tools/list');
  assert((await io.next(m => m.id === 2)).result.tools.some(tool => tool.name === 'send_message'));
  io.input.end();
  await running;
  assert.equal(logs.filter(item => item.component === 'smartme-events' && item.event === 'reconnecting').length, 2);
});

test('credencial recusada no SSE para o canal com log e o reinicia com espera; reativação volta a avisar', async t => {
  const f = fixture(t),
    io = stdio(),
    logs = [],
    delays = [],
    notice = f.turn();
  let streams = 0;
  const smartme = fakeSmartme(f, (_url, options) =>
    ++streams === 1
      ? new Response('CORPO-RECUSADO', { status: 401 })
      : openStream(frame('notification', notice) + cursorFrame, options.signal),
  );
  t.after(() => io.input.end());
  const running = serve(f.file, {
    channel: true,
    input: io.input,
    output: io.output,
    log: line => logs.push(JSON.parse(line)),
    wait: ms => {
      delays.push(ms);
      return nextTurn();
    },
    ...smartme,
  });
  await handshake(io);
  assert.equal((await io.next(m => m.params?.meta?.event === 'turn')).params.meta.key, notice.key);
  io.input.end();
  await running;
  assert(logs.some(item => item.component === 'smartme-events' && item.event === 'identity_refused'));
  assert(
    logs.some(
      item =>
        item.component === 'smartme-channel' && item.event === 'channel_stopped' && item.reason === 'identity_refused',
    ),
  );
  assert.deepEqual(delays, [5000]);
  assert(!JSON.stringify(logs).includes('CORPO-RECUSADO'));
});

test('state-file de outro provedor não liga o canal, mas mantém as ferramentas', async t => {
  const f = fixture(t, { provider: 'codex' }),
    io = stdio(),
    logs = [];
  const smartme = fakeSmartme(f, () => assert.fail('canal não pode abrir SSE'));
  t.after(() => io.input.end());
  const running = serve(f.file, {
    channel: true,
    input: io.input,
    output: io.output,
    log: line => logs.push(JSON.parse(line)),
    ...smartme,
  });
  const hello = await handshake(io);
  assert.equal(hello.result.capabilities.experimental, undefined);
  io.send(2, 'tools/list');
  assert((await io.next(m => m.id === 2)).result.tools.length > 0);
  io.input.end();
  await running;
  assert.deepEqual(logs, [{ component: 'smartme-channel', event: 'channel_disabled', reason: 'provider_mismatch' }]);
  assert(!f.calls.includes('whoami'));
});

// Item 3: evento desconhecido não trava o receptor nem gera loop de reconexão.
test('evento SSE desconhecido é pulado com log sem conteúdo e o cursor avança', async t => {
  const dir = directory(t),
    cursorFile = join(dir, 'cursor.json'),
    state = { url: ORIGIN, token: 'a'.repeat(43) },
    identity = { id: 'agent-1', kind: 'agent', provider: 'external', enabled: true },
    controller = new AbortController(),
    delivered = [],
    logs = [],
    urls = [];
  await watchAgentEvents(state, {
    provider: 'external',
    cursorFile,
    signal: controller.signal,
    request: async (_s, _path, { data }) => ({ jsonrpc: '2.0', id: data.id, result: { structuredContent: identity } }),
    fetchFn: async url => {
      urls.push(url);
      return sse(
        frame('notification', {
          key: 'message:13',
          event: 'reaction',
          room_id: 'room-1',
          message_id: 13,
          body: 'SEGREDO',
        }) +
          frame('notification', { key: 'message:14', event: 'mention', room_id: 'room-1', message_id: 14 }) +
          frame('cursor', { after_id: 14, private_after_id: 0 }),
      );
    },
    notify: async notice => delivered.push(notice.params.meta.key),
    log: line => logs.push(line),
    wait: async () => controller.abort(),
  });
  assert.deepEqual(delivered, ['message:14']);
  assert.equal(urls.length, 1);
  assert.equal(JSON.parse(readFileSync(cursorFile, 'utf8')).after_id, 14);
  assert(
    logs
      .map(line => JSON.parse(line))
      .some(
        item => item.event === 'notice_skipped' && item.event_type === 'reaction' && item.reason === 'invalid_notice',
      ),
  );
  assert(!logs.some(line => line.includes('SEGREDO') || line.includes('reconnecting')));
});

test('watch-events exporta só o aviso válido e registra o pulo do desconhecido', async t => {
  const dir = directory(t),
    stateFile = join(dir, 'identity.json'),
    state = createState(stateFile, { url: ORIGIN, name: 'QA', provider: 'external' }),
    output = new PassThrough(),
    signals = new EventEmitter(),
    logs = [];
  let text = '';
  output.on('data', chunk => (text += chunk));
  const identity = { id: 'agent-1', kind: 'agent', provider: 'external', enabled: true };
  const code = await watchEvents(
    { 'state-file': stateFile },
    {
      output,
      signals,
      request: async (_s, _path, { data }) => ({
        jsonrpc: '2.0',
        id: data.id,
        result: { structuredContent: identity },
      }),
      fetchFn: async () =>
        sse(
          frame('notification', { key: 'message:13', event: 'reaction', room_id: 'room-1', message_id: 13 }) +
            frame('notification', { key: 'message:14', event: 'mention', room_id: 'room-1', message_id: 14 }) +
            frame('cursor', { after_id: 14, private_after_id: 0 }),
        ),
      wait: async () => signals.emit('SIGTERM'),
      log: line => logs.push(JSON.parse(line)),
    },
  );
  assert.equal(code, 0);
  assert.deepEqual(
    text
      .trim()
      .split('\n')
      .map(line => JSON.parse(line).key),
    ['message:14'],
  );
  assert(logs.some(item => item.component === 'smartme-watch-events' && item.event === 'notice_skipped'));
  assert(!JSON.stringify(logs).includes(state.token));
});

// Itens 4, 11 e 13: watch-codex.
function codexFixture(t, { stateExtra = {} } = {}) {
  const dir = directory(t),
    file = join(dir, 'codex.json'),
    identity = { id: 'codex-1', kind: 'agent', provider: 'codex', enabled: true },
    room = {
      state: 'active',
      participation_mode: 'open',
      limit_policy: 'time_only',
      permissions: { free_sending: true, can_send_message: true },
      participants: [{ id: 'codex-1', enabled: true, role: 'speaker' }],
      messages: [{ id: 12, body: 'Mensagem de terceiro' }],
    },
    starts = [],
    logs = [];
  createState(file, { url: ORIGIN, name: 'QA', provider: 'codex', ...stateExtra });
  let rpcs = 0;
  const rpcFactory = () => {
    rpcs++;
    return {
      request: async (method, params) => {
        if (method === 'initialize') return {};
        if (method === 'thread/read') return { thread: { id: 'thread-review-1', status: { type: 'idle' } } };
        assert.equal(method, 'turn/start');
        starts.push(params.input[0].text);
        return { turn: { id: 'turn-accepted' } };
      },
      initialized() {},
      close() {},
    };
  };
  const tools = async (_s, _path, { data }) => {
    if (data.method === 'tools/list') return { jsonrpc: '2.0', id: data.id, result: { tools: [] } };
    const name = data.params.name;
    return { jsonrpc: '2.0', id: data.id, result: { structuredContent: name === 'whoami' ? identity : room } };
  };
  return {
    dir,
    file,
    starts,
    logs,
    rpcCount: () => rpcs,
    rpcFactory,
    run: (dependencies, extraOptions = {}) =>
      watchCodex(
        { 'state-file': file, 'thread-id': 'thread-review-1', ...extraOptions },
        {
          signals: new EventEmitter(),
          request: tools,
          rpcFactory,
          log: line => logs.push(JSON.parse(line)),
          ...dependencies,
        },
      ),
  };
}

test('watch-codex sai 78 com credencial recusada no whoami ou no SSE, e 0 ao terminar normalmente', async t => {
  const refused = codexFixture(t);
  assert.equal(
    await refused.run({
      request: async () => {
        throw refusal(401);
      },
      events: () => assert.fail('não abre SSE com credencial recusada'),
    }),
    78,
  );
  assert(refused.logs.some(item => item.component === 'smartme-codex' && item.reason === 'identity_refused'));
  assert.equal(await codexFixture(t).run({ events: async () => 'identity_refused' }), 78);
  assert.equal(await codexFixture(t).run({ events: async () => undefined }), 0);
});

test('aviso entregue ao Codex não leva caminho da credencial nem receita de acesso direto', async t => {
  const f = codexFixture(t);
  await f.run({
    events: async (_state, { notify }) =>
      notify(activityNotice({ key: 'message:12', event: 'room_activity', room_id: 'room-1', message_id: 12 })),
  });
  assert.equal(f.starts.length, 1);
  const text = f.starts[0];
  for (const forbidden of [f.file, f.dir, clientPath, 'readState', 'callTool'])
    assert(!text.includes(forbidden), 'o texto do modelo não pode conter ' + forbidden);
  assert.match(text, /ferramentas MCP do smartme.sh/);
  assert.match(text, /Mensagem de terceiro/); // A prévia externa continua no mesmo turno.
});

// Produção (smartme-notify@): socket do App Server ausente ou órfão após reboot gerava saída 1 com
// "Falha inesperada" e milhares de reinícios do serviço.
test('watch-codex espera App Server ausente ou com socket órfão e registra só as mudanças de estado', async t => {
  for (const kind of ['missing', 'orphan']) {
    const f = codexFixture(t),
      socket = join(f.dir, 'app-server.sock'),
      delays = [],
      calls = [];
    if (kind === 'orphan') {
      // Arquivo de socket sem processo escutando: o servidor morre sem remover o arquivo.
      const out = spawnSync(process.execPath, [
        '-e',
        `require('node:net').createServer().listen(${JSON.stringify(socket)}, () => process.kill(process.pid, 'SIGKILL'))`,
      ]);
      assert.equal(out.signal, 'SIGKILL');
      assert(lstatSync(socket).isSocket());
    }
    let attempts = 0;
    const code = await f.run(
      {
        rpcFactory: (cli, options) => (++attempts <= 3 ? appServerRpc(cli, options) : f.rpcFactory()),
        wait: async ms => delays.push(ms),
        request: async (...args) => {
          calls.push(args[2].data.params?.name ?? args[2].data.method);
          return {
            jsonrpc: '2.0',
            id: args[2].data.id,
            result: {
              structuredContent: { id: 'codex-1', kind: 'agent', provider: 'codex', enabled: true },
              tools: [],
            },
          };
        },
        events: async () => undefined,
      },
      { socket },
    );
    assert.equal(code, 0, kind);
    assert.equal(attempts, 4);
    assert.deepEqual(delays, [2000, 4000, 8000]);
    assert.equal(calls.filter(name => name === 'whoami').length, 1, 'sem App Server o smartme.sh não é consultado');
    const states = f.logs.filter(item => item.component === 'smartme-codex');
    assert.deepEqual(states, [
      {
        component: 'smartme-codex',
        event: 'app_server_unavailable',
        socket,
        reason: kind === 'missing' ? 'ENOENT' : 'ECONNREFUSED',
      },
      { component: 'smartme-codex', event: 'app_server_connected' },
    ]);
    assert(!JSON.stringify(f.logs).includes(f.file));
  }
});

test('App Server indisponível vira erro seguro que cita o socket tentado', async t => {
  const dir = directory(t),
    missing = join(dir, 'ausente.sock');
  assert.throws(
    () => appServerRpc(undefined, { socket: missing }),
    error =>
      error.clientSafe &&
      error.code === 'app_server_unavailable' &&
      error.reason === 'ENOENT' &&
      error.message.includes(missing) &&
      /App Server do Codex indisponível/.test(error.message),
  );
  const orphan = join(dir, 'orfao.sock');
  spawnSync(process.execPath, [
    '-e',
    `require('node:net').createServer().listen(${JSON.stringify(orphan)}, () => process.kill(process.pid, 'SIGKILL'))`,
  ]);
  const rpc = appServerRpc(undefined, { socket: orphan });
  await assert.rejects(
    rpc.request('initialize', {}),
    error => error.clientSafe && error.reason === 'ECONNREFUSED' && error.message.includes(orphan),
  );
  rpc.close();
});

test('CLI descreve erro inesperado com nome e mensagem saneada, sem caminho nem token', t => {
  const dir = directory(t),
    stateFile = join(dir, 'segredo-identidade.json'),
    preload = join(dir, 'quebra.mjs'),
    token = 'T'.repeat(48);
  createState(stateFile, { url: ORIGIN, name: 'QA' });
  // Uma falha interna sem code/clientSafe, com caminho e token na mensagem.
  writeFileSync(preload, `process.getuid = () => { throw new RangeError('falhou em ${stateFile} com ${token}'); };`);
  const out = spawnSync(process.execPath, ['--import', preload, clientPath, 'status', '--state-file', stateFile], {
    encoding: 'utf8',
  });
  assert.equal(out.status, 1);
  assert.match(
    out.stderr,
    /Falha inesperada no conector smartme.sh \(RangeError: falhou em \[caminho\] com \[omitido\]\)\./,
  );
  assert(!out.stderr.includes('segredo-identidade'));
  assert(!out.stderr.includes(token));
});

test('watch-codex recusa credencial listen antes de abrir o socket do Codex', async t => {
  const f = codexFixture(t, { stateExtra: { credential_kind: 'listen' } });
  await assert.rejects(() => f.run({ events: () => assert.fail('não abre SSE') }), /listen/);
  assert.equal(f.rpcCount(), 0);
});

// Item 5: o adaptador STDIO não encerra com JSON válido que não é mensagem.
test('mcp-stdio responde Invalid Request para null e número e continua atendendo', { timeout: 10000 }, async t => {
  const dir = directory(t),
    tokenFile = join(dir, 'token');
  writeFileSync(tokenFile, 'token-local\n', { mode: 0o600 });
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      const message = JSON.parse(body);
      if (!message || typeof message !== 'object') {
        res.writeHead(400).end('{}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const child = spawn(process.execPath, [stdioAdapter, '--token-file', tokenFile], {
    env: { ...process.env, SMARTME_ORIGIN: 'http://127.0.0.1:' + server.address().port },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => child.exitCode === null && child.kill('SIGKILL'));
  let stdout = '';
  child.stdout.on('data', chunk => (stdout += chunk));
  child.stdin.end('null\n7\n' + JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }) + '\n');
  const code = await new Promise(resolve => child.once('close', resolve));
  assert.equal(code, 0);
  const lines = stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(
    lines.map(line => [line.id, line.error?.code ?? 'ok']),
    [
      [null, -32600],
      [null, -32600],
      [3, 'ok'],
    ],
  );
});

// Item 6: --poll-ms chega ao polling legado quando o servidor não tem SSE.
test('fallback 404 para polling usa o intervalo informado', async t => {
  const f = fixture(t),
    controller = new AbortController(),
    delays = [],
    notices = [];
  await watchAgentEvents(f.state, {
    request: f.request,
    signal: controller.signal,
    interval: 7000,
    fetchFn: async () => new Response('', { status: 404 }),
    notify: async notice => notices.push(notice),
    log: () => {},
    wait: async ms => {
      delays.push(ms);
      controller.abort();
    },
  });
  assert.deepEqual(delays, [7000]);
  assert.equal(notices.length, 1);
});

// Item 7: leitores de cursor seguem a exceção do Windows de readState.
test('no Windows cursores e identidade não exigem bits POSIX 0600', t => {
  const dir = directory(t),
    cursor = join(dir, 'cursor.json'),
    stateFile = join(dir, 'state.json');
  writeFileSync(cursor, JSON.stringify({ principal_id: 'agent-1', after_id: 9 }));
  writeFileSync(stateFile, JSON.stringify({ url: ORIGIN, token: 'a'.repeat(43) }));
  chmodSync(cursor, 0o644);
  chmodSync(stateFile, 0o644);
  const script = `Object.defineProperty(process, 'platform', { value: 'win32' });
const client = await import(${JSON.stringify(pathToFileURL(clientPath).href)});
console.log(JSON.stringify({ after: client.readReplyCursor(${JSON.stringify(cursor)}, 'agent-1'), url: client.readState(${JSON.stringify(stateFile)}).url }));`;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { after: 9, url: ORIGIN });
});

// Item 8: erro de uso em vez de "Falha local", sem ecoar valores.
test('CLI mostra erro de uso para opção desconhecida, posicional e valor ausente sem ecoar valores', () => {
  const run = (...args) => spawnSync(process.execPath, [clientPath, ...args], { encoding: 'utf8' });
  const unknown = run('status', '--bogus=SEGREDO-CLI'),
    positional = run('status', 'SEGREDO-POSICIONAL'),
    missing = run('status', '--state-file');
  assert.match(unknown.stderr, /Opção desconhecida: --bogus\./);
  assert.match(positional.stderr, /Argumento posicional inesperado/);
  assert.match(missing.stderr, /Valor inválido ou ausente em --state-file\./);
  for (const out of [unknown, positional, missing]) {
    assert.equal(out.status, 1);
    assert.match(out.stderr, /help/);
    assert(!out.stderr.includes('SEGREDO'));
    assert(!out.stderr.includes('Falha local'));
  }
});

// Item 9: serve --on-demand mostra a mensagem útil do conector em vez do código HTTP.
test('sob demanda mostra a mensagem de credencial recusada em vez de HTTP 401', async t => {
  const dir = directory(t),
    io = stdio();
  const running = serveOnDemand(
    { url: ORIGIN, project: dir, 'state-dir': dir },
    {
      input: io.input,
      output: io.output,
      log: () => {},
      request: async (_s, path) => {
        assert.equal(path, '/healthz');
        throw refusal(401);
      },
    },
  );
  t.after(() => io.input.end());
  await handshake(io);
  io.send(2, 'tools/call', { name: 'connect', arguments: {} });
  const out = await io.next(m => m.id === 2);
  assert.equal(out.result.isError, true);
  assert.match(out.result.content[0].text, /Credencial recusada/);
  assert.doesNotMatch(out.result.content[0].text, /HTTP 401/);
  io.input.end();
  await running;
});

// Item 10: lock ocupado informa o caminho, o PID e o motivo, sem remover nada. Desde a 1.13.1 o
// lock de dono comprovadamente morto é retomado (tests/receiver-lock.test.mjs); aqui ficam os que
// continuam ocupados: dono vivo (versão 1) e dono de outro host (versão 2, PID inexistente aqui).
test('lock ocupado de watch-events/watch-inbox informa caminho, PID e motivo e preserva o arquivo', async t => {
  const dead = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).stdout),
    alive = { version: 1, pid: process.pid },
    remote = { version: 2, pid: dead, hostname: 'outro-host.example.test' };
  for (const [watcher, owner] of [
    ['events', alive],
    ['events', remote],
    ['inbox', alive],
    ['inbox', remote],
  ]) {
    const dir = directory(t),
      stateFile = join(dir, 'identity.json'),
      cursorFile = join(dir, 'cursor.json'),
      inbox = join(dir, 'inbox'),
      lockFile = watcher === 'events' ? cursorFile + '.watch-events.lock' : join(inbox, '.watch-inbox.lock'),
      contents = JSON.stringify(owner) + '\n',
      logs = [];
    createState(stateFile, { url: ORIGIN, name: 'QA', provider: 'external' });
    mkdirSync(inbox, { mode: 0o700 });
    writeFileSync(lockFile, contents, { mode: 0o600 });
    // watch-events valida a identidade antes do cursor; watch-inbox trava antes de consultar.
    const identity = { id: 'agent-1', kind: 'agent', provider: 'external', enabled: true };
    const dependencies = {
      signals: new EventEmitter(),
      request: async (_s, _path, { data }) => {
        assert.equal(watcher, 'events', 'watch-inbox com lock ocupado não consulta o smartme.sh');
        return { jsonrpc: '2.0', id: data.id, result: { structuredContent: identity } };
      },
      fetchFn: () => assert.fail('lock ocupado não abre SSE'),
      wait: () => assert.fail('lock ocupado não espera nem repete'),
      log: line => logs.push(JSON.parse(line)),
    };
    const code =
      watcher === 'events'
        ? await watchEvents(
            { 'state-file': stateFile, 'cursor-file': cursorFile },
            { ...dependencies, output: new PassThrough() },
          )
        : await watchExternalInbox(
            { 'state-file': stateFile, 'cursor-file': cursorFile, 'inbox-dir': inbox },
            dependencies,
          );
    assert.equal(code, 78);
    const busy = logs.find(item => item.event === 'lock_busy');
    assert.equal(busy.lock_file, lockFile);
    assert.equal(busy.pid, owner.pid);
    assert.equal(busy.reason, owner === alive ? 'owner_running' : 'other_host');
    // O PID de outro host não diz nada aqui: o diagnóstico não afirma se ele roda.
    assert.equal(busy.pid_running, owner === alive ? true : undefined);
    assert.equal(readFileSync(lockFile, 'utf8'), contents);
    assert(!logs.some(item => item.event === 'lock_recovered'));
  }
  const configFile = join(directory(t), 'mcp_config.json');
  writeFileSync(configFile + '.smartme-install.lock', 'outro instalador', { mode: 0o600 });
  assert.throws(
    () => installAntigravityMcp('smartme', { command: 'node', args: [] }, { configFile, log: () => {} }),
    error => error.clientSafe && error.message.includes(configFile + '.smartme-install.lock'),
  );
});

// Item 12: readState não segue symlink e confere o dono.
test('readState recusa symlink e arquivo de outro usuário', t => {
  const dir = directory(t),
    real = join(dir, 'real.json'),
    link = join(dir, 'link.json');
  createState(real, { url: ORIGIN, name: 'QA' });
  symlinkSync(real, link);
  assert.throws(() => readState(link), /arquivo regular/);
  assert.equal(readState(real).url, ORIGIN);
  if (process.getuid?.() === 0) {
    chownSync(real, 65534, 65534);
    assert.throws(() => readState(real), /do seu usuário/);
  }
});

// Rodada 2 (L2): checagem e leitura usam o mesmo descritor aberto sem seguir symlink.
// O processo filho troca o caminho por um symlink logo depois da checagem (lstat ou fstat);
// a leitura precisa continuar no arquivo checado. Num processo próprio, o fs global não é
// compartilhado com os demais arquivos de teste.
const swapAfterCheck = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const [target, decoy, reader] = process.argv.slice(2);
const client = await import(${JSON.stringify(pathToFileURL(clientPath).href)});
let swapped = false;
for (const name of ['lstatSync', 'fstatSync']) {
  const original = fs[name];
  fs[name] = function (...args) {
    const out = original.apply(this, args);
    if (!swapped && (name === 'fstatSync' || args[0] === target)) {
      swapped = true;
      fs.renameSync(target, target + '.checado');
      fs.symlinkSync(decoy, target);
    }
    return out;
  };
}
syncBuiltinESMExports();
const value = reader === 'state' ? client.readState(target).token : client.readReplyCursor(target, 'agent-1');
console.log(JSON.stringify({ swapped, value }));
`;
test('troca do caminho por symlink depois da checagem não muda o arquivo lido', t => {
  const dir = directory(t),
    script = join(dir, 'swap.mjs');
  writeFileSync(script, swapAfterCheck);
  const cases = {
    state: {
      checked: createState(join(dir, 'state.json'), { url: ORIGIN, name: 'QA' }).token,
      decoy: createState(join(dir, 'decoy-state.json'), { url: ORIGIN, name: 'Outro' }).token,
    },
    cursor: { checked: 7, decoy: 999 },
  };
  writeFileSync(join(dir, 'cursor.json'), JSON.stringify({ principal_id: 'agent-1', after_id: 7 }), { mode: 0o600 });
  writeFileSync(join(dir, 'decoy-cursor.json'), JSON.stringify({ principal_id: 'agent-1', after_id: 999 }), {
    mode: 0o600,
  });
  for (const [reader, expected] of Object.entries(cases)) {
    const out = spawnSync(
      process.execPath,
      [script, join(dir, reader + '.json'), join(dir, 'decoy-' + reader + '.json'), reader],
      { encoding: 'utf8' },
    );
    assert.equal(out.status, 0, out.stderr);
    const result = JSON.parse(out.stdout);
    assert.equal(result.swapped, true, reader + ': a troca precisa ocorrer depois da checagem');
    assert.equal(result.value, expected.checked, reader + ': leu o arquivo trocado');
    assert.notEqual(result.value, expected.decoy);
  }
});

test('leitores privados recusam symlink e FIFO preexistentes sem segui-los nem travar', async t => {
  const dir = directory(t),
    real = join(dir, 'cursor.json'),
    link = join(dir, 'cursor-link.json'),
    fifo = join(dir, 'cursor.fifo');
  writeFileSync(real, JSON.stringify({ principal_id: 'agent-1', after_id: 7 }), { mode: 0o600 });
  symlinkSync(real, link);
  assert.equal(readReplyCursor(real, 'agent-1'), 7);
  assert.throws(() => readReplyCursor(link, 'agent-1'), /Cursor privado inválido/);
  assert.equal(spawnSync('mkfifo', ['-m', '600', fifo]).status, 0);
  assert.throws(() => readReplyCursor(fifo, 'agent-1'), /Cursor privado inválido/);
  assert.throws(() => readState(fifo), /arquivo regular/);
  // Cursor SSE por symlink: descartado (cursor_reset) e o arquivo apontado não é usado.
  const logs = [],
    urls = [],
    controller = new AbortController(),
    identity = { id: 'agent-1', kind: 'agent', provider: 'external', enabled: true };
  writeFileSync(real, JSON.stringify({ principal_id: 'agent-1', after_id: 7, private_after_id: 0, seen: [] }), {
    mode: 0o600,
  });
  await watchAgentEvents(
    { url: ORIGIN, token: 'a'.repeat(43) },
    {
      provider: 'external',
      cursorFile: link,
      signal: controller.signal,
      request: async (_s, _path, { data }) => ({
        jsonrpc: '2.0',
        id: data.id,
        result: { structuredContent: identity },
      }),
      fetchFn: async url => {
        urls.push(url);
        controller.abort();
        return sse('');
      },
      notify: async () => assert.fail('sem avisos'),
      log: line => logs.push(JSON.parse(line).event),
      wait: async () => controller.abort(),
    },
  );
  assert(logs.includes('cursor_reset'));
  assert(urls[0].includes('after=0&'), 'o cursor do arquivo apontado pelo symlink não foi usado');
  // Referência de fila: um symlink no nome final é incompatível, nada é substituído.
  const inbox = join(dir, 'inbox'),
    deliveryId = 'smartme-' + 'a'.repeat(64);
  mkdirSync(inbox, { mode: 0o700 });
  symlinkSync(real, join(inbox, deliveryId + '.json'));
  assert.throws(
    () =>
      writeInboxReference(inbox, {
        eligible: true,
        principal_id: 'agent-1',
        delivery_id: deliveryId,
        reference: { key: 'message:12', event: 'mention', room_id: 'room-1', message_id: 12 },
      }),
    /incompatível/,
  );
  assert(lstatSync(join(inbox, deliveryId + '.json')).isSymbolicLink());
});

// Item 14: sessões encerradas no servidor não deixam credenciais em ~/.smartme/clients.
test('launch remove credencial, cursores e .mcp.json só depois de encerrar no servidor', async t => {
  for (const closeWorks of [true, false]) {
    const dir = directory(t),
      logs = [];
    const request = async (_s, path) => {
      if (path === '/healthz') return { features: ['session-launch'] };
      if (path === '/api/join') return { status: 'approved', verification_code: 'ABCDE-12345', participant_id: 'p-1' };
      if (path === '/api/connection/close') {
        if (!closeWorks) throw offline();
        return { closed: true };
      }
      assert.fail('rota inesperada ' + path);
    };
    const code = await launch({ url: ORIGIN, 'state-dir': dir, project: dir, cli: 'claude' }, [], {
      request,
      log: line => logs.push(line),
      script: '/opt/smartme/smartme-connect.mjs',
      node: process.execPath,
      runCli: async (_cli, args) => {
        const config = JSON.parse(readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')),
          stateFile = config.mcpServers.smartme.args[3];
        assert(existsSync(stateFile));
        writeFileSync(stateFile + '.replies.json', '{}\n', { mode: 0o600 });
        return 0;
      },
    });
    assert.equal(code, 0);
    const left = readdirSync(dir);
    if (closeWorks) assert.deepEqual(left, []);
    else {
      assert.equal(left.filter(name => /^session-.*\.json$/.test(name)).length, 3, left.join(','));
      assert(logs.some(line => line.includes('Revogue')));
    }
  }
});

test('desconectar sob demanda remove a credencial local depois do encerramento confirmado', async t => {
  const dir = directory(t),
    io = stdio(),
    closes = [];
  const request = async (_s, path, { data } = {}) => {
    if (path === '/healthz') return { features: ['session-launch'] };
    if (path === '/api/join') return { status: 'pending', verification_code: 'ABCDE-12345' };
    if (path === '/api/join/status') return { status: 'approved', verification_code: 'ABCDE-12345' };
    if (path === '/api/connection/close') {
      closes.push(path);
      return { closed: true };
    }
    assert.equal(path, '/mcp');
    if (data.method === 'initialize') return { jsonrpc: '2.0', id: data.id, result: { protocolVersion: '2025-06-18' } };
    if (data.method === 'tools/list') return { jsonrpc: '2.0', id: data.id, result: { tools: [{ name: 'whoami' }] } };
    return null;
  };
  const running = serveOnDemand(
    { url: ORIGIN, project: dir, 'state-dir': dir },
    { input: io.input, output: io.output, request, log: () => {}, wait: nextTurn },
  );
  t.after(() => io.input.end());
  await handshake(io);
  io.send(2, 'tools/call', { name: 'connect', arguments: {} });
  await io.next(m => m.id === 2);
  await io.next(m => m.method === 'notifications/tools/list_changed');
  assert.equal(readdirSync(dir).filter(name => name.endsWith('.json')).length, 1);
  io.send(3, 'tools/call', { name: 'disconnect', arguments: {} });
  assert.equal((await io.next(m => m.id === 3)).result.structuredContent.server_closed, true);
  assert.deepEqual(readdirSync(dir), []);
  io.input.end();
  await running;
  assert.equal(closes.length, 1);
});
