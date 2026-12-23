// Receptores pelo diário de entregas (1.13, F4): watch-codex em lote (até 10 avisos e 8000
// caracteres, plano B de 5 e 4000), runtime_ack com turn.id, presença declarada e thread/closed; canal
// do Claude com o lote num aviso só (channel_write); watch-inbox com local_write e accepted_ids
// parcial; watch-events com local_write por stdout. O smartme.sh é o simulado de connector-ledger-fake.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { mkdtempSync, rmSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createState, serve, watchCodex, watchEvents, watchExternalInbox } from '../public/client.mjs';
import { ORIGIN, fakeLedgerSmartme, until, tick } from './connector-ledger-fake.mjs';

const THREAD = '0199aaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const AGENT = 'agent-1';
const roomOf = (id, extra = {}) => ({
  id,
  state: 'active',
  participation_mode: 'open',
  limit_policy: 'time_only',
  permissions: { free_sending: true, can_send_message: true },
  participants: [{ id: AGENT, enabled: true, role: 'speaker' }],
  messages: [],
  ...extra,
});
const mention = (id, room = 'room-1') => ({
  event_key: 'message:' + id,
  event: 'mention',
  room_id: room,
  message_id: id,
});
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-ledger-receivers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
// get_room simulado: mensagens de cada sala com corpo do tamanho pedido; salas pausadas à parte.
function roomTools({ body = 'Mensagem de terceiro', paused = new Set() } = {}) {
  return {
    get_room: args =>
      roomOf(args.room_id, {
        state: paused.has(args.room_id) ? 'paused' : 'active',
        messages: [{ id: args.after_id + 1, body, author_name: 'Alice' }],
      }),
    list_response_requests: () => ({ response_requests: [] }),
    report_activity_capability: args => ({ support: args.support }),
  };
}

// --- watch-codex -------------------------------------------------------------------------------

// App Server simulado: thread/read devolve `status.type`; turn/start registra o texto e devolve um
// turn.id, ou lança a recusa (`refuse`) ou a queda do socket (`unavailable`).
function appServer() {
  const server = { status: 'idle', starts: [], reads: 0, refuse: 0, listeners: new Set() };
  server.factory = () => ({
    request: async (method, params) => {
      if (method === 'initialize') return {};
      if (method === 'thread/read') {
        server.reads++;
        return { thread: { id: THREAD, status: { type: server.status } } };
      }
      assert.equal(method, 'turn/start');
      if (server.refuse > 0) {
        server.refuse--;
        throw Object.assign(new Error('O App Server recusou a solicitação.'), {
          fatal: true,
          code: 'app_server_rejected',
        });
      }
      server.starts.push(params);
      return { turn: { id: 'turn-' + server.starts.length } };
    },
    initialized() {},
    onNotification: listener => {
      server.listeners.add(listener);
      return () => server.listeners.delete(listener);
    },
    onClose: () => () => {},
    close() {},
  });
  server.emit = (method, params) => {
    for (const listener of server.listeners) listener({ method, params });
  };
  return server;
}
// Espera do receptor Codex: a renovação da presença (60 s) fica parada até o fim da sessão; as
// demais (conversa ativa, backoff) passam por `onPoll` e cedem o event loop.
const codexWait =
  (onPoll = () => {}) =>
  async (ms, signal) => {
    if (ms >= 60000)
      return new Promise(resolve =>
        signal?.aborted ? resolve() : signal?.addEventListener('abort', resolve, { once: true }),
      );
    await onPoll(ms);
    await tick();
  };
function codexRun(t, smartme, server, { stopWhen, onPoll } = {}) {
  const dir = directory(t),
    file = join(dir, 'codex.json'),
    signals = new EventEmitter(),
    logs = [];
  createState(file, { url: ORIGIN, name: 'Codex QA', provider: 'codex' });
  const check = () => {
    if (stopWhen?.(logs)) signals.emit('SIGTERM');
  };
  const running = watchCodex(
    { 'state-file': file, 'thread-id': THREAD },
    {
      signals,
      request: smartme.request,
      fetchFn: smartme.fetchFn,
      rpcFactory: server.factory,
      log: line => {
        logs.push(JSON.parse(line));
        check();
      },
      deliveryWait: codexWait(onPoll),
      wait: async () => tick(),
    },
  );
  return { file, logs, running, signals, stop: () => signals.emit('SIGTERM') };
}
const reported = logs => logs.some(item => item.event === 'attempt_reported');

test('watch-codex: conversa ativa acumula no servidor; ociosa, um claim e um único turn/start com o lote', async t => {
  const smartme = fakeLedgerSmartme({
      identity: { id: AGENT, kind: 'agent', provider: 'codex', enabled: true },
      tools: roomTools(),
    }),
    server = appServer();
  server.status = 'active';
  let polls = 0;
  const run = codexRun(t, smartme, server, {
    stopWhen: reported,
    onPoll: () => {
      polls++;
      if (polls === 1) {
        // Avisos chegam enquanto o Codex trabalha: nenhum claim até a conversa ficar ociosa.
        for (const id of [11, 12, 13]) smartme.queue(mention(id, id === 13 ? 'room-2' : 'room-1'));
        smartme.ready();
      }
      if (polls === 4) {
        assert.equal(smartme.claims().length, 0, 'sem claim com a conversa ativa');
        server.status = 'idle';
      }
    },
  });
  assert.equal(await run.running, 0);
  assert.equal(smartme.claims().length, 1);
  assert.equal(server.starts.length, 1, 'um único turn/start para o lote');
  const text = server.starts[0].input[0].text,
    external = JSON.parse(text.slice(text.indexOf('<dados-externos>') + 16, text.indexOf('</dados-externos>')));
  assert.match(text, /3 avisos reunidos neste turno/);
  assert.deepEqual(
    external.map(item => [item.event_id, item.room_id]),
    [
      ['message:11', 'room-1'],
      ['message:12', 'room-1'],
      ['message:13', 'room-2'],
    ],
  );
  assert(text.length <= 8000);
  const [report] = smartme.reports();
  assert.deepEqual(
    { outcome: report.outcome, evidence: report.evidence, receipt: report.receipt },
    { outcome: 'accepted', evidence: 'runtime_ack', receipt: 'turn-1' },
  );
  assert.equal(smartme.calls.find(call => call.name === 'open_delivery_consumer').args.name, 'codex:' + THREAD);
  assert.equal(statSync(run.file + '.events.json.attempt.json').mode & 0o777, 0o600);
  const presence = smartme.calls.filter(call => call.name === 'set_presence').map(call => call.args.runtime);
  assert.deepEqual([...new Set(presence)], ['busy', 'available']);
});

test('watch-codex: lote acima de 8000 caracteres leva só o que cabe; o resto volta à fila sem gastar tentativa', async t => {
  const smartme = fakeLedgerSmartme({
      identity: { id: AGENT, kind: 'agent', provider: 'codex', enabled: true },
      tools: roomTools({ body: 'x'.repeat(2000) }),
    }),
    server = appServer();
  const run = codexRun(t, smartme, server, {
    stopWhen: logs => {
      if (smartme.streams.length && !smartme.deliveries.length) {
        for (let id = 1; id <= 12; id++) smartme.queue(mention(id));
        smartme.ready();
      }
      return reported(logs);
    },
  });
  await run.running;
  const [report] = smartme.reports(),
    sent = report.accepted_ids.length;
  assert.equal(smartme.claims()[0].args.max_items, 10);
  assert(sent >= 2 && sent < 10, 'entram só os avisos que cabem: ' + sent);
  assert.equal(report.outcome, 'not_sent');
  assert.equal(report.error_code, 'delivery_deferred');
  assert(server.starts[0].input[0].text.length <= 8000);
  assert.equal(smartme.deliveries.filter(item => item.state === 'queued').length, 12 - sent);
  assert(smartme.deliveries.every(item => item.attempts === 0));
});

test('watch-codex: recusa do App Server relata runtime_rejected e passa ao plano B (5 avisos, 4000 caracteres)', async t => {
  const smartme = fakeLedgerSmartme({
      identity: { id: AGENT, kind: 'agent', provider: 'codex', enabled: true },
      tools: roomTools(),
    }),
    server = appServer();
  server.refuse = 1;
  const run = codexRun(t, smartme, server, {
    stopWhen: logs => {
      if (smartme.streams.length && !smartme.deliveries.length) {
        for (let id = 1; id <= 8; id++) smartme.queue(mention(id));
        smartme.ready();
      }
      if (logs.some(item => item.event === 'batch_limit_reduced') && smartme.claims().length === 1) {
        smartme.retryDue = true;
        smartme.ready();
      }
      return logs.filter(item => item.event === 'attempt_reported').length >= 2;
    },
  });
  await run.running;
  const [rejected, second] = smartme.reports();
  assert.deepEqual([rejected.outcome, rejected.error_code], ['not_sent', 'runtime_rejected']);
  assert.deepEqual(
    smartme.claims().map(call => call.args.max_items),
    [10, 5],
  );
  assert.equal(second.outcome, 'accepted', 'o segundo claim já pede 5 e o lote inteiro entra');
  assert.equal(smartme.attempts.size, 2);
  assert.equal([...smartme.attempts.values()][1].items.length, 5);
  assert.equal(smartme.deliveries.filter(item => item.state === 'retry_wait').length, 3);
  assert(server.starts[0].input[0].text.length <= 4000);
});

test('watch-codex: sala pausada observada antes do turn/start adia só os itens dela (delivery_deferred)', async t => {
  const paused = new Set(['room-paused']),
    smartme = fakeLedgerSmartme({
      identity: { id: AGENT, kind: 'agent', provider: 'codex', enabled: true },
      tools: roomTools({ paused }),
    }),
    server = appServer();
  const run = codexRun(t, smartme, server, {
    stopWhen: logs => {
      if (smartme.streams.length && !smartme.deliveries.length) {
        smartme.queue(mention(21));
        smartme.queue(mention(22, 'room-paused'));
        smartme.ready();
      }
      return reported(logs);
    },
  });
  await run.running;
  const [report] = smartme.reports();
  assert.deepEqual(
    [report.outcome, report.error_code, report.accepted_ids.length],
    ['not_sent', 'delivery_deferred', 1],
  );
  assert.deepEqual(
    smartme.deliveries.map(item => [item.item.room_id, item.state, item.attempts]),
    [
      ['room-1', 'accepted', 0],
      ['room-paused', 'queued', 0],
    ],
  );
  assert.equal(server.starts.length, 1);
  assert.doesNotMatch(server.starts[0].input[0].text, /room-paused/);
});

test('watch-codex: thread/closed exato declara unavailable/thread_closed; outra conversa não', async t => {
  const smartme = fakeLedgerSmartme({
      identity: { id: AGENT, kind: 'agent', provider: 'codex', enabled: true },
      tools: roomTools(),
    }),
    server = appServer();
  const run = codexRun(t, smartme, server);
  await until(() => server.listeners.size > 0 && smartme.streams.length > 0, 'sessão aberta');
  server.emit('thread/closed', { threadId: 'outra-conversa-123' });
  server.emit('thread/closed', { threadId: THREAD });
  await until(() => smartme.calls.some(call => call.args.reason === 'thread_closed'), 'presença declarada');
  run.stop();
  assert.equal(await run.running, 0);
  assert.deepEqual(
    smartme.calls
      .filter(call => call.name === 'set_presence' && call.args.runtime === 'unavailable')
      .map(call => call.args),
    [{ runtime: 'unavailable', reason: 'thread_closed' }],
  );
});

test('watch-codex: o thread_closed sai mesmo com o receptor parando no mesmo instante', async t => {
  const smartme = fakeLedgerSmartme({
      identity: { id: AGENT, kind: 'agent', provider: 'codex', enabled: true },
      tools: roomTools(),
    }),
    server = appServer();
  const run = codexRun(t, smartme, server);
  await until(() => server.listeners.size > 0 && smartme.streams.length > 0, 'sessão aberta');
  // Na conexão permanente o fechamento da conversa também encerra a sessão (codex-activity).
  server.emit('thread/closed', { threadId: THREAD });
  run.stop();
  assert.equal(await run.running, 0);
  assert(smartme.calls.some(call => call.name === 'set_presence' && call.args.reason === 'thread_closed'));
});

test('watch-codex: servidor sem o diário segue aviso a aviso pelo protocolo 2', async t => {
  const smartme = fakeLedgerSmartme({
      identity: { id: AGENT, kind: 'agent', provider: 'codex', enabled: true },
      ledger: false,
      tools: roomTools(),
      p2:
        'event: notification\ndata: ' +
        JSON.stringify({ key: 'message:31', event: 'mention', room_id: 'room-1', message_id: 31 }) +
        '\n\n',
    }),
    server = appServer();
  const run = codexRun(t, smartme, server, { stopWhen: logs => logs.some(item => item.event === 'runtime_accepted') });
  await run.running;
  assert.equal(server.starts.length, 1);
  assert.equal(smartme.p2Streams[0].url.searchParams.get('protocol'), '2');
  assert(!smartme.calls.some(call => call.name === 'open_delivery_consumer'));
});

// --- canal do Claude ----------------------------------------------------------------------------

async function channelRun(t, smartme, { stopWhen } = {}) {
  const dir = directory(t),
    file = join(dir, 'claude.json'),
    input = new PassThrough(),
    output = new PassThrough(),
    messages = [];
  createState(file, { url: ORIGIN, name: 'Claude QA', provider: 'claude' });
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
    fetchFn: smartme.fetchFn,
    request: smartme.request,
    log: () => {},
    wait: async () => tick(),
  });
  const send = (id, method, params) =>
    input.write(JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params }) + '\n');
  send(1, 'initialize', { protocolVersion: '2025-06-18' });
  await until(() => messages.some(m => m.id === 1), 'initialize');
  send(undefined, 'notifications/initialized');
  await until(() => stopWhen(messages), 'condição do canal');
  input.end();
  await running;
  return { file, messages, channel: messages.filter(m => m.method === 'notifications/claude/channel') };
}

test('canal: o lote vira um único aviso com a lista compacta; relato channel_write', async t => {
  const smartme = fakeLedgerSmartme({ identity: { id: AGENT, kind: 'agent', provider: 'claude', enabled: true } });
  const result = await channelRun(t, smartme, {
    stopWhen: () => {
      if (smartme.streams.length && !smartme.deliveries.length) {
        smartme.queue(mention(41));
        smartme.queue({
          event_key: 'response:req-1:2',
          event: 'response_requested',
          room_id: 'room-1',
          message_id: 42,
          response_request_id: 'req-1',
        });
        smartme.ready();
      }
      return smartme.reports().length > 0;
    },
  });
  assert.equal(result.channel.length, 1, 'um aviso só para o lote');
  const [notice] = result.channel;
  assert.deepEqual(notice.params.meta, { event: 'batch', count: '2' });
  assert.match(notice.params.content, /2 avisos chegaram juntos/);
  assert.match(notice.params.content, /1\. key=message:41 event=mention room_id=room-1 message_id=41/);
  assert.match(notice.params.content, /2\. key=response:req-1 event=response_requested .*recipient_id=agent-1/);
  assert.match(notice.params.content, /Você foi mencionado/);
  assert.match(notice.params.content, /pedido de resposta destinado a você/);
  assert.deepEqual([smartme.reports()[0].outcome, smartme.reports()[0].evidence], ['accepted', 'channel_write']);
  assert.equal(smartme.calls.find(call => call.name === 'open_delivery_consumer').args.kind, 'claude_channel');
  assert.equal(statSync(result.file + '.replies.json.attempt.json').mode & 0o777, 0o600);
});

test('canal: um item só mantém o aviso de sempre; consumidor parado avisa uma vez e encerra', async t => {
  const smartme = fakeLedgerSmartme({ identity: { id: AGENT, kind: 'agent', provider: 'claude', enabled: true } });
  const result = await channelRun(t, smartme, {
    stopWhen: messages => {
      if (smartme.streams.length && !smartme.deliveries.length) {
        smartme.queue(mention(51));
        smartme.ready();
      }
      if (smartme.reports().length && !smartme.closed) {
        smartme.closed = true;
        smartme.push('closed', { reason: 'consumer_stopped', recoverable: false });
        smartme.streams[0].end();
      }
      return messages.some(m => m.params?.meta?.event === 'consumer_stopped');
    },
  });
  assert.deepEqual(
    result.channel.map(m => m.params.meta.event),
    ['mention', 'consumer_stopped'],
  );
  assert.equal(result.channel[0].params.meta.key, 'message:51');
});

// --- watch-inbox ---------------------------------------------------------------------------------

async function inboxRun(t, smartme, { once = false, stopWhen } = {}) {
  const dir = directory(t),
    stateFile = join(dir, 'external.json'),
    signals = new EventEmitter(),
    logs = [];
  createState(stateFile, { url: ORIGIN, name: 'Externo', provider: 'external' });
  const running = watchExternalInbox(
    {
      'state-file': stateFile,
      'cursor-file': join(dir, 'cursor.json'),
      'inbox-dir': join(dir, 'inbox'),
      ...(once ? { once: true } : {}),
    },
    {
      request: smartme.request,
      fetchFn: smartme.fetchFn,
      signals,
      log: line => logs.push(JSON.parse(line)),
      wait: async () => tick(),
      heartbeatWait: async () => tick(),
    },
  );
  if (stopWhen) {
    await until(() => stopWhen(logs), 'condição da fila');
    signals.emit('SIGTERM');
  }
  const code = await running;
  return { code, logs, dir, inbox: readdirSync(join(dir, 'inbox')).filter(name => name.endsWith('.json')) };
}

test('watch-inbox: grava cada referência (local_write), um item por tentativa; inaplicável é cancelado', async t => {
  const smartme = fakeLedgerSmartme({
    identity: { id: AGENT, kind: 'agent', provider: 'external', enabled: true },
    tools: {
      ...roomTools(),
      // room_activity antigo: a sala já tem mensagem mais nova, o aviso deixou de valer.
      get_room: args =>
        roomOf(args.room_id, {
          messages: [
            { id: args.after_id + 1, body: 'x' },
            { id: 999, body: 'y' },
          ],
        }),
    },
  });
  const result = await inboxRun(t, smartme, {
    stopWhen: logs => {
      if (smartme.streams.length && !smartme.deliveries.length) {
        smartme.queue(mention(61));
        smartme.queue({ event_key: 'message:62', event: 'room_activity', room_id: 'room-1', message_id: 62 });
        smartme.queue(mention(63));
        smartme.ready();
      }
      return logs.filter(item => item.event === 'attempt_reported').length >= 3;
    },
  });
  assert.equal(result.code, 0);
  assert.equal(result.inbox.length, 2);
  assert.deepEqual(
    smartme.reports().map(report => [report.outcome, report.error_code ?? null, report.evidence ?? null]),
    [
      ['accepted', null, 'local_write'],
      ['not_sent', 'inapplicable', null],
      ['accepted', null, 'local_write'],
    ],
  );
  assert(smartme.claims().every(call => call.args.max_items === 1));
  assert.deepEqual(
    smartme.deliveries.map(item => item.state),
    ['accepted', 'cancelled', 'accepted'],
  );
  assert(result.logs.some(item => item.event === 'ledger_mode'));
  const record = JSON.parse(readFileSync(join(result.dir, 'inbox', result.inbox[0]), 'utf8'));
  assert.equal(record.type, 'smartme_inbox_reference');
});

test('watch-inbox --once: grava uma referência e devolve o resto à fila sem gastar tentativa', async t => {
  const smartme = fakeLedgerSmartme({
    identity: { id: AGENT, kind: 'agent', provider: 'external', enabled: true },
    tools: roomTools(),
  });
  smartme.consumer('inbox:placeholder'); // outro consumidor não interfere
  const runPromise = inboxRun(t, smartme, { once: true });
  await until(() => smartme.streams.length > 0, 'fluxo p3');
  const consumerId = [...smartme.consumers.values()].find(
    item => item.name.startsWith('inbox:') && item.name !== 'inbox:placeholder',
  ).id;
  smartme.queue(mention(71), consumerId);
  smartme.queue(mention(72), consumerId);
  smartme.ready(consumerId);
  const result = await runPromise;
  assert.equal(result.code, 0);
  assert.equal(result.inbox.length, 1);
  // Um item por tentativa: o primeiro é aceito; o que for assumido antes da parada volta à fila.
  const [first, ...rest] = smartme.reports();
  assert.equal(first.outcome, 'accepted');
  assert(rest.every(report => report.outcome === 'not_sent' && report.error_code === 'delivery_deferred'));
  assert.deepEqual(
    smartme.deliveries.map(item => [item.state, item.attempts]),
    [
      ['accepted', 0],
      ['queued', 0],
    ],
  );
});

// --- watch-events --------------------------------------------------------------------------------

test('watch-events com --cursor-file: uma linha por item com delivery_id, relato local_write', async t => {
  const dir = directory(t),
    stateFile = join(dir, 'identity.json'),
    cursorFile = join(dir, 'consumer.json'),
    signals = new EventEmitter(),
    parts = [],
    smartme = fakeLedgerSmartme({ identity: { id: AGENT, kind: 'agent', provider: 'external', enabled: true } });
  createState(stateFile, { url: ORIGIN });
  const output = new Writable({
    write(chunk, _encoding, callback) {
      parts.push(chunk.toString());
      callback();
    },
  });
  const running = watchEvents(
    { 'state-file': stateFile, 'cursor-file': cursorFile },
    { request: smartme.request, fetchFn: smartme.fetchFn, output, signals, log: () => {}, wait: async () => tick() },
  );
  await until(() => smartme.streams.length > 0, 'fluxo p3');
  const outcome = smartme.queue({
    event_key: 'outcome:5',
    event: 'request_outcome',
    room_id: 'room-1',
    message_id: 9,
    response_request_id: 'req-9',
    outcome: 'expired',
  });
  smartme.queue(mention(81));
  smartme.ready();
  await until(() => smartme.reports().length > 0, 'relato');
  signals.emit('SIGTERM');
  assert.equal(await running, 0);
  const lines = parts.join('').trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines[0], {
    type: 'smartme_event_reference',
    version: 1,
    key: 'outcome:5',
    event: 'request_outcome',
    room_id: 'room-1',
    message_id: '9',
    response_request_id: 'req-9',
    outcome_id: '5',
    outcome: 'expired',
    delivery_id: outcome,
  });
  assert.equal(lines[1].key, 'message:81');
  assert.deepEqual([smartme.reports()[0].outcome, smartme.reports()[0].evidence], ['accepted', 'local_write']);
  assert.match(smartme.calls.find(call => call.name === 'open_delivery_consumer').args.name, /^export:[0-9a-f]{32}$/);
  writeFileSync(join(dir, 'unused'), '');
});

// Queda no meio do lote (QA-2): um item por tentativa e sending por item. Com o leitor do stdout parado
// na segunda linha, a parada deixa incerta só ela; a terceira nunca foi escrita e segue na fila.
test('watch-events: parada com a escrita presa deixa incerta só a linha em curso; o resto segue na fila', async t => {
  const dir = directory(t),
    stateFile = join(dir, 'identity.json'),
    cursorFile = join(dir, 'consumer.json'),
    signals = new EventEmitter(),
    smartme = fakeLedgerSmartme({ identity: { id: AGENT, kind: 'agent', provider: 'external', enabled: true } });
  createState(stateFile, { url: ORIGIN });
  let lines = 0;
  const output = new Writable({
    write(_chunk, _encoding, callback) {
      if (++lines === 1) callback(); // a segunda linha nunca é confirmada
    },
  });
  const running = watchEvents(
    { 'state-file': stateFile, 'cursor-file': cursorFile },
    { request: smartme.request, fetchFn: smartme.fetchFn, output, signals, log: () => {}, wait: async () => tick() },
  );
  await until(() => smartme.streams.length > 0, 'fluxo p3');
  const ids = [91, 92, 93].map(id => smartme.queue(mention(id)));
  smartme.ready();
  await until(() => lines === 2, 'segunda linha em curso');
  signals.emit('SIGTERM');
  assert.equal(await running, 0);
  assert.deepEqual(
    ids.map(id => smartme.deliveries.find(item => item.delivery_id === id).state),
    ['accepted', 'uncertain', 'queued'],
  );
  assert(smartme.claims().every(call => call.args.max_items === 1));
  const journal = JSON.parse(readFileSync(cursorFile + '.attempt.json', 'utf8'));
  assert.equal(journal.attempt, null);
});

test('watch-events sem --cursor-file fica no protocolo 2 e nem consulta o manifesto', async t => {
  const dir = directory(t),
    stateFile = join(dir, 'identity.json'),
    signals = new EventEmitter(),
    smartme = fakeLedgerSmartme({
      identity: { id: AGENT, kind: 'agent', provider: 'external', enabled: true },
      p2: '',
    });
  createState(stateFile, { url: ORIGIN });
  const output = new Writable({ write: (_c, _e, callback) => callback() });
  const running = watchEvents(
    { 'state-file': stateFile },
    { request: smartme.request, fetchFn: smartme.fetchFn, output, signals, log: () => {}, wait: async () => tick() },
  );
  await until(() => smartme.p2Streams.length > 0, 'fluxo p2');
  signals.emit('SIGTERM');
  assert.equal(await running, 0);
  assert(!smartme.paths.includes('/.well-known/smartme.json'));
});

test('cursor do exportador ou da fila não pode ser o diário local de outro receptor', async t => {
  const dir = directory(t),
    stateFile = join(dir, 'identity.json'),
    smartme = fakeLedgerSmartme({ identity: { id: AGENT, kind: 'agent', provider: 'external', enabled: true } });
  createState(stateFile, { url: ORIGIN });
  for (const suffix of ['.events.json.attempt.json', '.replies.json.attempt.json', '.inbox.events.json.attempt.json']) {
    const logs = [];
    const code = await watchEvents(
      { 'state-file': stateFile, 'cursor-file': stateFile + suffix },
      {
        request: smartme.request,
        fetchFn: smartme.fetchFn,
        output: new Writable({ write: (_c, _e, callback) => callback() }),
        signals: new EventEmitter(),
        log: line => logs.push(JSON.parse(line)),
      },
    );
    assert.equal(code, 78, suffix);
    assert.equal(logs.at(-1).reason, 'invalid_configuration');
    const inbox = await watchExternalInbox(
      { 'state-file': stateFile, 'cursor-file': stateFile + suffix },
      { request: smartme.request, fetchFn: smartme.fetchFn, signals: new EventEmitter(), log: () => {} },
    );
    assert.equal(inbox, 78, 'watch-inbox ' + suffix);
  }
  assert(!smartme.calls.some(call => call.name === 'open_delivery_consumer'));
});
