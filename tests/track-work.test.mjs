import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createState, trackWork, watchCodex, codexActivityObserver } from '../public/client.mjs';

const THREAD = 'thread-explicit-123',
  TURN = 'runtime-explicit-turn-123',
  ROOM = 'room-explicit-1',
  PRINCIPAL = 'agent-codex-1',
  CONNECTION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  SECRET = 'PRIVATE-CONTEXT-MUST-NOT-LEAVE';
function fixture(t, { connection = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'smartme-track-work-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const stateFile = join(directory, 'control.json'),
    state = createState(stateFile, {
      url: 'https://smartme.example.test',
      provider: 'codex',
      client_kind: 'codex',
      ...(connection ? { principal_id: PRINCIPAL } : {}),
    }),
    signals = new EventEmitter(),
    calls = [],
    rpcCalls = [],
    logs = [],
    rpcs = [];
  const identity = {
    id: PRINCIPAL,
    name: 'Codex teste',
    kind: 'agent',
    provider: 'codex',
    enabled: true,
    ...(connection
      ? {
          connection: {
            id: CONNECTION,
            generation: 2,
            credential_kind: 'control',
            state: 'active',
            rooms: [{ room_id: ROOM, role: 'speaker' }],
          },
        }
      : {}),
  };
  const room = {
    id: ROOM,
    state: 'active',
    deadline: null,
    participants: [{ id: PRINCIPAL, enabled: true, role: 'speaker' }],
    messages: [{ id: 12, body: SECRET }],
    permissions: { free_sending: true, can_send_message: true },
  };
  let clock = 0,
    status = 'inProgress',
    readType = 'active',
    readId = THREAD,
    pageId = TURN,
    pageMissing = false,
    readFailure = false,
    pageUnsupported = false,
    ticks = 0,
    onWait,
    setHook,
    heartbeatFailure = false,
    readHook;
  const request = async (s, path, options = {}) => {
    assert.equal(s.token, state.token);
    calls.push({ path, options: structuredClone({ ...options, signal: undefined }), at: clock });
    if (path === '/api/connections/heartbeat') {
      if (heartbeatFailure) throw Error(SECRET);
      return { ok: true };
    }
    if (path === '/api/connection/close') return { closed: true };
    assert.equal(path, '/mcp');
    const message = options.data;
    if (message.method === 'tools/list')
      return {
        jsonrpc: '2.0',
        id: message.id,
        result: {
          tools: ['list_room_activity', 'set_room_activity', 'report_activity_capability'].map(name => ({ name })),
        },
      };
    const name = message.params.name,
      args = message.params.arguments;
    if (name === 'set_room_activity' && setHook) await setHook(args);
    const out =
      name === 'whoami'
        ? identity
        : name === 'get_room'
          ? room
          : name === 'report_activity_capability'
            ? { support: args.support }
            : ['list_room_activity', 'set_room_activity'].includes(name)
              ? { room_id: ROOM, generation: 'generation-explicit-1', server_now: clock, activities: [] }
              : assert.fail('API que inicia trabalho não pertence ao monitor: ' + name);
    return { jsonrpc: '2.0', id: message.id, result: { structuredContent: structuredClone(out) } };
  };
  const factory = () => {
    const notices = new Set(),
      closed = new Set(),
      rpc = {
        request: async (method, params) => {
          rpcCalls.push({ method, params: structuredClone(params), at: clock });
          if (method === 'initialize') {
            assert.deepEqual(params.capabilities, {});
            return { protocolVersion: 'fixture' };
          }
          if (method === 'thread/read') {
            assert.equal(params.threadId, THREAD);
            assert.equal(params.includeTurns, false);
            if (readFailure) throw Error(SECRET);
            if (readHook) return readHook();
            return { thread: { id: readId, status: { type: readType }, turns: [], preview: SECRET } };
          }
          assert.equal(method, 'thread/turns/list', 'monitor só lê runtime, sem turn/start/resume/interrupção');
          assert.deepEqual(params, { threadId: THREAD, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
          if (pageUnsupported) throw Error('unsupported');
          return { data: pageMissing ? [] : [{ id: pageId, status, items: [] }] };
        },
        initialized() {
          rpc.initializedCount = (rpc.initializedCount ?? 0) + 1;
        },
        onNotification(callback) {
          notices.add(callback);
          return () => notices.delete(callback);
        },
        onClose(callback) {
          closed.add(callback);
          return () => closed.delete(callback);
        },
        emit(method, params) {
          for (const callback of [...notices]) callback({ method, params });
        },
        disconnect() {
          for (const callback of [...closed]) callback();
        },
        close() {
          rpc.closed = true;
          for (const callback of [...closed]) callback();
        },
      };
    rpcs.push(rpc);
    return rpc;
  };
  const options = {
    'state-file': stateFile,
    'thread-id': THREAD,
    'turn-id': TURN,
    'room-id': ROOM,
    'trigger-message-id': '12',
  };
  const run = (overrides = {}, extra = {}) =>
    trackWork(
      { ...options, ...extra },
      {
        signals,
        request,
        rpcFactory: factory,
        now: () => clock,
        log: line => logs.push(JSON.parse(line)),
        wait: async (ms, signal) => {
          clock += ms;
          ticks++;
          if (onWait) await onWait(ticks, signal);
          else status = 'completed';
        },
        ...overrides,
      },
    );
  return {
    directory,
    stateFile,
    state,
    signals,
    calls,
    rpcCalls,
    logs,
    rpcs,
    identity,
    room,
    options,
    request,
    factory,
    run,
    status: value => {
      status = value;
    },
    readType: value => {
      readType = value;
    },
    readId: value => {
      readId = value;
    },
    pageId: value => {
      pageId = value;
    },
    pageMissing: value => {
      pageMissing = value;
    },
    readFailure: value => {
      readFailure = value;
    },
    pageUnsupported: value => {
      pageUnsupported = value;
    },
    onWait: value => {
      onWait = value;
    },
    setHook: value => {
      setHook = value;
    },
    readHook: value => {
      readHook = value;
    },
    heartbeatFailure: value => {
      heartbeatFailure = value;
    },
    advance: ms => (clock += ms),
    get clock() {
      return clock;
    },
  };
}
const updates = f =>
  f.calls
    .filter(call => call.options.data?.params?.name === 'set_room_activity')
    .map(call => ({ args: call.options.data.params.arguments, at: call.at }));
const toolNames = f =>
  f.calls.filter(call => call.options.data?.method === 'tools/call').map(call => call.options.data.params.name);

test('track-work vincula somente turno/sala/mensagem explícitos, renova tarefa longa e termina sem inferência/publicação', async t => {
  const f = fixture(t),
    before = readFileSync(f.stateFile);
  f.onWait(tick => {
    if (tick === 26) f.status('completed');
  });
  assert.equal(await f.run(), 0);
  const sent = updates(f);
  assert.deepEqual(
    sent.map(item => item.args.action),
    ['start', 'renew', 'renew', 'renew', 'renew', 'renew', 'end'],
  );
  assert.deepEqual(
    sent.map(item => item.at),
    [0, 10000, 20000, 30000, 40000, 50000, 52000],
  );
  assert.equal(new Set(sent.map(item => item.args.activity_id)).size, 1);
  assert.deepEqual(
    sent.map(item => item.args.seq),
    [1, 2, 3, 4, 5, 6, 7],
  );
  assert(sent.every(item => item.args.room_id === ROOM));
  assert(
    sent
      .filter(item => item.args.action !== 'end')
      .every(
        item =>
          item.args.phase === 'working' &&
          JSON.stringify(item.args.trigger_message_ids) === '[12]' &&
          item.args.response_request_ids.length === 0,
      ),
  );
  assert(!Object.hasOwn(sent.at(-1).args, 'outcome'));
  assert.deepEqual(readFileSync(f.stateFile), before);
  assert.deepEqual(readdirSync(f.directory), ['control.json']);
  assert(f.rpcCalls.every(call => ['initialize', 'thread/read', 'thread/turns/list'].includes(call.method)));
  assert(
    toolNames(f).every(name =>
      ['whoami', 'get_room', 'report_activity_capability', 'list_room_activity', 'set_room_activity'].includes(name),
    ),
  );
  const output = JSON.stringify(f.logs);
  assert(!output.includes(SECRET));
  assert(!output.includes(f.state.token));
  assert(f.logs.some(log => log.event === 'stopped' && log.reason === 'turn_ended'));
});

test('track-work não fabrica atividade para turno ausente/diferente, thread errado, API sem paginação ou runtime indisponível', async t => {
  for (const mode of ['missing', 'other-turn', 'other-thread', 'unsupported', 'notLoaded', 'read-failure']) {
    const f = fixture(t);
    if (mode === 'missing') f.pageMissing(true);
    if (mode === 'other-turn') f.pageId('another-private-turn');
    if (mode === 'other-thread') f.readId('another-private-thread');
    if (mode === 'unsupported') f.pageUnsupported(true);
    if (mode === 'notLoaded') f.readType('notLoaded');
    if (mode === 'read-failure') f.readFailure(true);
    assert.equal(await f.run(), 1, mode);
    assert.equal(updates(f).length, 0, mode);
    assert(!f.calls.some(call => call.path === '/api/connection/close'));
    assert(!f.logs.some(log => log.support === 'none'));
  }
});

test('turno já terminal não é ressuscitado; falha/cancelamento observado encerra apenas sua própria atividade', async t => {
  for (const status of ['completed', 'failed', 'interrupted']) {
    const old = fixture(t);
    old.status(status);
    assert.equal(await old.run(), 0);
    assert.equal(updates(old).length, 0);
    const f = fixture(t);
    f.onWait(() => f.status(status));
    assert.equal(await f.run(), 0);
    const sent = updates(f);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].args.activity_id, sent[0].args.activity_id);
    assert.equal(sent[1].args.action, 'end');
    assert.equal(
      sent[1].args.outcome,
      status === 'failed' ? 'failed' : status === 'interrupted' ? 'cancelled' : undefined,
    );
  }
});

test('perder socket ou observação não confirma cancelamento; SIGTERM só para monitor e deixa TTL expirar', async t => {
  for (const mode of ['socket', 'read', 'signal', 'next-turn', 'thread-close']) {
    const f = fixture(t);
    f.onWait(() => {
      if (mode === 'socket') f.rpcs[0].disconnect();
      if (mode === 'read') f.readFailure(true);
      if (mode === 'signal') f.signals.emit('SIGTERM');
      if (mode === 'next-turn') f.pageId('newer-private-turn');
      if (mode === 'thread-close') f.rpcs[0].emit('thread/closed', { threadId: THREAD });
    });
    assert.equal(await f.run(), mode === 'signal' ? 0 : 1);
    assert.deepEqual(
      updates(f).map(item => item.args.action),
      ['start'],
    );
    assert(!f.calls.some(call => call.path === '/api/connection/close'));
    assert(f.rpcCalls.every(call => ['initialize', 'thread/read', 'thread/turns/list'].includes(call.method)));
  }
});

test('fim durante start em voo drena o end correto antes de sair e não associa turno futuro', async t => {
  const f = fixture(t);
  let emitted = false;
  f.setHook(async args => {
    if (args.action === 'start' && !emitted) {
      emitted = true;
      f.rpcs[0].emit('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'completed' } });
      f.rpcs[0].emit('turn/started', { threadId: THREAD, turn: { id: 'private-next-turn', status: 'inProgress' } });
    }
  });
  assert.equal(await f.run(), 0);
  assert.deepEqual(
    updates(f).map(item => item.args.action),
    ['start', 'end'],
  );
  assert.equal(updates(f)[1].args.activity_id, updates(f)[0].args.activity_id);
});

test('turno futuro diferente sem terminal do alvo encerra1 sem end inferido ou espera indefinida', async t => {
  const f = fixture(t);
  let ticks = 0;
  f.onWait(tick => {
    ticks = tick;
    assert.equal(tick, 1, 'o monitor não deve continuar após perder o turno alvo');
    f.rpcs[0].emit('turn/started', { threadId: THREAD, turn: { id: 'private-future-turn', status: 'inProgress' } });
  });
  assert.equal(await f.run(), 1);
  assert.equal(ticks, 1);
  assert.deepEqual(
    updates(f).map(item => item.args.action),
    ['start'],
  );
  assert(f.logs.some(log => log.event === 'stopped' && log.reason === 'runtime_unknown'));
});

test('statusactive novo vence idle antigo tanto no observer como no contador local de track-work', async t => {
  const f = fixture(t);
  let ticks = 0;
  f.onWait(tick => {
    ticks = tick;
    if (tick === 1) {
      f.rpcs[0].emit('turn/started', { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } });
      f.readHook(async () => {
        f.rpcs[0].emit('thread/status/changed', { threadId: THREAD, status: { type: 'active' } });
        return { thread: { id: THREAD, status: { type: 'idle' }, turns: [] } };
      });
    } else {
      f.readHook(undefined);
      f.signals.emit('SIGTERM');
    }
  });
  assert.equal(await f.run(), 0);
  assert.equal(ticks, 2);
  assert.deepEqual(
    updates(f).map(item => item.args.action),
    ['start'],
  );
  assert(f.logs.some(log => log.event === 'stopped' && log.reason === 'cancelled'));
  assert(!f.logs.some(log => log.reason === 'turn_ended'));
});

test('configuração, listen, identidade errada, papel e mensagem de outra sala são recusados antes do socket', async t => {
  for (const mode of ['missing', 'number', 'listen', 'provider', 'disabled', 'observer', 'scope', 'message']) {
    const f = fixture(t, { connection: mode === 'scope' }),
      extra = {};
    if (mode === 'missing') extra['turn-id'] = '';
    if (mode === 'number') extra['trigger-message-id'] = '12.5';
    if (mode === 'listen')
      writeFileSync(f.stateFile, JSON.stringify({ ...f.state, credential_kind: 'listen' }), { mode: 0o600 });
    if (mode === 'provider') f.identity.provider = 'external';
    if (mode === 'disabled') f.identity.enabled = false;
    if (mode === 'observer') f.room.participants[0].role = 'observer';
    if (mode === 'scope') f.identity.connection.rooms[0].role = 'observer';
    if (mode === 'message') f.room.messages = [];
    assert.equal(await f.run({}, extra), 78, mode);
    assert.equal(f.rpcs.length, 0);
    assert.equal(updates(f).length, 0);
  }
});

test('observação opcional expõe busy/available/unknown reais; socket/notLoaded não equivalem a thread/closed', async t => {
  const f = fixture(t),
    rpc = f.factory(),
    states = [];
  // Sem origem, uma paginação válida pode declarar a capacidade; isso não cria atividade.
  const safeObserver = codexActivityObserver({
    threadId: THREAD,
    rpc,
    callSmartme: async name => {
      assert.equal(name, 'report_activity_capability');
      return { support: 'adapter' };
    },
    onRuntimeObservation: value => states.push(value),
    log: () => {},
  });
  t.after(() => safeObserver.close());
  await safeObserver.poll();
  f.readType('idle');
  await safeObserver.poll();
  f.readType('notLoaded');
  await safeObserver.poll();
  rpc.emit('thread/closed', { threadId: 'another-private-thread' });
  rpc.disconnect();
  assert(!states.some(value => value.closed));
  rpc.emit('thread/closed', { threadId: THREAD });
  assert(states.some(value => value.state === 'busy'));
  assert(states.some(value => value.state === 'available'));
  assert(states.some(value => value.state === 'unknown'));
  assert.equal(states.filter(value => value.closed).length, 1);
});

test('watchCodex control informa disponibilidade por observação real a cada30s/mudança sem trabalho falso ou fechamento por perda', async t => {
  const f = fixture(t, { connection: true });
  let ticks = 0;
  await watchCodex(
    { 'state-file': f.stateFile, 'thread-id': THREAD },
    {
      request: f.request,
      rpcFactory: f.factory,
      signals: f.signals,
      log: line => f.logs.push(JSON.parse(line)),
      runtimeNow: () => f.clock,
      events: async (_state, { signal }) => {
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      },
      activityWait: async () => {
        ticks++;
        f.advance(2000);
        if (ticks === 5) f.readType('idle');
        if (ticks === 22) f.readFailure(true);
        if (ticks === 24) f.rpcs[0].disconnect();
        if (ticks === 25) f.signals.emit('SIGTERM');
      },
    },
  );
  const heartbeats = f.calls.filter(call => call.path === '/api/connections/heartbeat');
  assert(heartbeats.some(call => call.options.data.runtime === 'busy'));
  assert(heartbeats.some(call => call.options.data.runtime === 'available'));
  assert(heartbeats.some(call => call.options.data.runtime === 'unknown'));
  for (let i = 1; i < heartbeats.length; i++)
    if (heartbeats[i].options.data.runtime === heartbeats[i - 1].options.data.runtime)
      assert(heartbeats[i].at - heartbeats[i - 1].at >= 30000);
  assert.equal(updates(f).length, 0, 'ocupação real do thread sem origem não é atividade de sala');
  assert(!f.calls.some(call => call.path === '/api/connection/close'));
});

test('watchCodex fecha somente própria conexão por thread/closed exato; legacy não recebe APIs novas de conexão', async t => {
  for (const connection of [false, true]) {
    const f = fixture(t, { connection });
    let tick = 0;
    await watchCodex(
      { 'state-file': f.stateFile, 'thread-id': THREAD },
      {
        request: f.request,
        rpcFactory: f.factory,
        signals: f.signals,
        log: () => {},
        runtimeNow: () => f.clock,
        events: async (_state, { signal }) => {
          if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        },
        activityWait: async () => {
          tick++;
          f.advance(2000);
          if (tick === 1) f.rpcs[0].emit('thread/closed', { threadId: 'another-thread' });
          if (tick === 2) f.rpcs[0].emit('thread/closed', { threadId: THREAD });
          if (tick === 3) f.signals.emit('SIGTERM');
        },
      },
    );
    const closes = f.calls.filter(call => call.path === '/api/connection/close');
    assert.equal(closes.length, connection ? 1 : 0);
    if (connection) assert.deepEqual(closes[0].options.data, {});
    // O manifesto (detecção do diário de entregas, 1.13) é público e não é API de conexão.
    else assert(f.calls.every(call => ['/mcp', '/.well-known/smartme.json'].includes(call.path)));
  }
});

test('falha de heartbeat control não impede receptor ou observação e não vira fechamento', async t => {
  const f = fixture(t, { connection: true });
  f.heartbeatFailure(true);
  let ticks = 0,
    delivered = false;
  await watchCodex(
    { 'state-file': f.stateFile, 'thread-id': THREAD },
    {
      request: f.request,
      rpcFactory: f.factory,
      signals: f.signals,
      log: line => f.logs.push(JSON.parse(line)),
      runtimeNow: () => f.clock,
      events: async (_state, { signal }) => {
        delivered = true;
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      },
      activityWait: async () => {
        f.advance(2000);
        if (++ticks === 4) f.signals.emit('SIGTERM');
      },
    },
  );
  assert(delivered);
  assert(f.logs.some(log => log.event === 'heartbeat_unavailable'));
  assert(!JSON.stringify(f.logs).includes(SECRET));
  assert(!f.calls.some(call => call.path === '/api/connection/close'));
});

test(
  'CLI real track-work usa socket simulado só para leituras leves e termina com stdout vazio',
  { timeout: 10000 },
  async t => {
    const f = fixture(t),
      socket = join(f.directory, 'runtime.sock'),
      preload = join(f.directory, 'smartme-api.mjs'),
      record = join(f.directory, 'calls.jsonl'),
      methods = [],
      sockets = new Set();
    let pageCalls = 0;
    const wsFrame = payload => {
      const bytes = Buffer.from(JSON.stringify(payload));
      if (bytes.length < 126) return Buffer.concat([Buffer.from([0x81, bytes.length]), bytes]);
      const header = Buffer.alloc(4);
      header[0] = 0x81;
      header[1] = 126;
      header.writeUInt16BE(bytes.length, 2);
      return Buffer.concat([header, bytes]);
    };
    const server = createServer();
    server.on('upgrade', (req, connection) => {
      sockets.add(connection);
      connection.on('close', () => sockets.delete(connection));
      const accept = createHash('sha1')
        .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');
      connection.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' +
          accept +
          '\r\n\r\n',
      );
      let buffer = Buffer.alloc(0);
      connection.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 6) {
          let length = buffer[1] & 127,
            offset = 2;
          if (length === 126) {
            if (buffer.length < 8) return;
            length = buffer.readUInt16BE(2);
            offset = 4;
          }
          assert(length < 65536);
          if (buffer.length < offset + 4 + length) return;
          const mask = buffer.subarray(offset, offset + 4),
            body = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
          buffer = buffer.subarray(offset + 4 + length);
          for (let i = 0; i < body.length; i++) body[i] ^= mask[i % 4];
          const message = JSON.parse(body.toString());
          methods.push(message);
          if (message.id === undefined) continue;
          let result;
          if (message.method === 'initialize') result = { protocolVersion: 'fixture' };
          else if (message.method === 'thread/read') {
            assert.deepEqual(message.params, { threadId: THREAD, includeTurns: false });
            result = { thread: { id: THREAD, status: { type: 'active' }, turns: [], preview: SECRET } };
          } else {
            assert.equal(message.method, 'thread/turns/list');
            assert.equal(message.params.itemsView, 'notLoaded');
            result = { data: [{ id: TURN, status: ++pageCalls === 1 ? 'inProgress' : 'completed' }] };
          }
          connection.write(wsFrame({ id: message.id, result }));
        }
      });
    });
    await new Promise(resolve => server.listen(socket, resolve));
    t.after(async () => {
      for (const connection of sockets) connection.destroy();
      await new Promise(resolve => server.close(resolve));
    });
    writeFileSync(
      preload,
      `import {appendFileSync} from 'node:fs';globalThis.fetch=async(input,options)=>{if(new URL(input).pathname!=='/mcp')throw Error('unexpected');const data=JSON.parse(options.body);appendFileSync(${JSON.stringify(record)},JSON.stringify(data)+'\\n');const name=data.params?.name;const value=name==='whoami'?${JSON.stringify(f.identity)}:name==='get_room'?${JSON.stringify(f.room)}:name==='report_activity_capability'?{support:'adapter'}:{room_id:'${ROOM}',generation:'generation-1',activities:[]};return new Response(JSON.stringify({jsonrpc:'2.0',id:data.id,result:data.method==='tools/list'?{tools:['list_room_activity','set_room_activity','report_activity_capability'].map(name=>({name}))}:{structuredContent:value}}));};`,
    );
    const script = fileURLToPath(new URL('../public/client.mjs', import.meta.url)),
      child = spawn(
        process.execPath,
        [
          '--import',
          preload,
          script,
          'track-work',
          ...Object.entries(f.options).flatMap(([key, value]) => ['--' + key, value]),
          '--socket',
          socket,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
    let stdout = '',
      stderr = '';
    child.stdout.on('data', chunk => (stdout += chunk));
    child.stderr.on('data', chunk => (stderr += chunk));
    t.after(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    });
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    assert.equal(code, 0, stderr);
    assert.equal(stdout, '');
    assert(!stderr.includes(SECRET));
    assert(!stderr.includes(f.state.token));
    assert(
      methods.every(message =>
        ['initialize', 'initialized', 'thread/read', 'thread/turns/list'].includes(message.method),
      ),
    );
    const calls = readFileSync(record, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(
      calls.filter(call => call.params?.name === 'set_room_activity').map(call => call.params.arguments.action),
      ['start', 'end'],
    );
  },
);
