import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  statSync,
  existsSync,
  linkSync,
  symlinkSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  setup,
  status,
  closeConnection,
  refreshListen,
  readState,
  createState,
  watchEvents,
  watchExternalInbox,
  requestJson,
  codexDelivery,
  activityNotice,
} from '../public/client.mjs';
import { EventEmitter } from 'node:events';
import { Writable, PassThrough } from 'node:stream';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';

const PRINCIPAL = '11111111-2222-4333-8444-555555555555',
  CONNECTION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'smartme-connection-client-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const logs = [],
    calls = [],
    stateFile = join(directory, 'connection.json'),
    now = Date.now();
  let approval = 'pending',
    closed = false,
    mints = 0;
  const identity = {
    id: PRINCIPAL,
    name: 'AGY permanente',
    kind: 'agent',
    provider: 'external',
    enabled: true,
    identity_mode: 'durable',
    connection: { id: CONNECTION, generation: 3, state: 'active', credential_kind: 'control', rooms: [], routing: [] },
  };
  const request = async (state, path, options = {}) => {
    calls.push({ path, options, state: structuredClone(state) });
    if (path === '/api/connections/request' || path === '/api/connections/request/status')
      return {
        id: 'request-1',
        status: closed ? 'revoked' : approval,
        verification_code: 'A1B2C-D3E4F',
        participant_id: PRINCIPAL,
        expires_at: now + 600000,
        ...(approval === 'approved' ? { connection_id: CONNECTION, generation: 3 } : {}),
        token: state.token,
      };
    if (path === '/api/connection/close') {
      assert.deepEqual(options.data, {});
      closed = true;
      return { closed: true };
    }
    if (path === '/api/connections/listen') {
      assert.deepEqual(options.data, {});
      mints++;
      return {
        token: (mints === 1 ? 'L' : 'M').repeat(43),
        connection_id: CONNECTION,
        generation: 3,
        expires_at: now + 300000,
      };
    }
    assert.equal(path, '/mcp');
    assert.equal(options.data.params.name, 'whoami');
    return { jsonrpc: '2.0', id: options.data.id, result: { structuredContent: identity } };
  };
  const options = {
    url: 'https://smartme.example.test',
    client: 'antigravity',
    'state-file': stateFile,
    'participant-id': PRINCIPAL,
    'no-wait': true,
    json: true,
  };
  return {
    directory,
    logs,
    calls,
    stateFile,
    identity,
    request,
    options,
    now,
    dependencies: {
      request,
      log: line => logs.push(line),
      wait: () => assert.fail('modo curto não espera'),
      register: () => assert.fail('modo curto não instala'),
    },
    approve: () => {
      approval = 'approved';
    },
    get mints() {
      return mints;
    },
  };
}

function deliveryFixture(t) {
  const f = fixture(t),
    rpcCalls = [];
  f.identity.provider = 'codex';
  f.identity.connection.rooms = [{ room_id: 'room-1', role: 'speaker' }];
  f.identity.connection.routing = [
    { room_id: 'room-1', target_connection_id: CONNECTION, target_generation: 3, is_selected: true },
  ];
  const room = {
    id: 'room-1',
    state: 'active',
    participation_mode: 'open',
    limit_policy: 'time_only',
    deadline: null,
    participants: [{ id: PRINCIPAL, enabled: true, role: 'speaker' }],
    messages: [{ id: 12, body: 'Mensagem autorizada' }],
    permissions: { free_sending: true, can_send_message: true },
    turn_request: { after_message_id: 12 },
  };
  const pending = {
    id: 'response-1',
    room_id: 'room-1',
    message_id: 12,
    recipient_id: PRINCIPAL,
    state: 'pending',
    execution_state: 'pending',
    target_connection_id: CONNECTION,
    target_generation: 3,
  };
  const replies = { replies: [{ id: 12, room_id: 'room-1', reply_to: 8, author_id: 'another-agent' }] };
  let identityReads = 0,
    roomReads = 0;
  const routeAway = () => {
    f.identity.connection.routing = [
      {
        room_id: 'room-1',
        target_connection_id: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
        target_generation: 4,
        is_selected: false,
      },
    ];
  };
  const bridge = extra =>
    codexDelivery({
      threadId: 'thread-connection-123',
      principalId: PRINCIPAL,
      connection: structuredClone(f.identity.connection),
      getIdentity: async () => {
        identityReads++;
        return structuredClone(f.identity);
      },
      getRoom: async () => {
        roomReads++;
        return structuredClone(room);
      },
      getResponseRequests: async () => ({ response_requests: [structuredClone(pending)] }),
      getReplies: async args => {
        assert.deepEqual(args, { after_id: 11 });
        return structuredClone(replies);
      },
      rpc: {
        request: async (method, params) => {
          rpcCalls.push({ method, params });
          return method === 'thread/read'
            ? { thread: { id: 'thread-connection-123', status: { type: 'idle' } } }
            : { turn: { id: 'accepted-runtime' } };
        },
      },
      log: () => {},
      ...extra,
    });
  const notice = extra =>
    activityNotice({ key: 'message:12', event: 'mention', room_id: 'room-1', message_id: 12, ...extra });
  return {
    ...f,
    room,
    pending,
    replies,
    rpcCalls,
    routeAway,
    bridge,
    notice,
    get identityReads() {
      return identityReads;
    },
    get roomReads() {
      return roomReads;
    },
  };
}

test('ponte Codex revalida rota espontânea inicial, durante espera e após leitura idle antes de disparar', async t => {
  for (const timing of ['initial', 'busy', 'idle', 'during-body']) {
    const f = deliveryFixture(t);
    let reads = 0;
    const extra = {};
    if (timing === 'initial') f.routeAway();
    if (timing === 'busy' || timing === 'idle')
      extra.rpc = {
        request: async (method, params) => {
          f.rpcCalls.push({ method, params });
          assert.equal(method, 'thread/read');
          if (timing === 'idle') f.routeAway();
          return { thread: { id: 'thread-connection-123', status: { type: timing === 'busy' ? 'active' : 'idle' } } };
        },
      };
    if (timing === 'busy') extra.wait = async () => f.routeAway();
    if (timing === 'during-body')
      extra.getRoom = async () => {
        if (++reads === 2) f.routeAway();
        return structuredClone(f.room);
      };
    await f.bridge(extra)(f.notice());
    assert(f.identityReads > 0);
    assert(!f.rpcCalls.some(call => call.method === 'turn/start'), timing);
  }
});

test('ponte conserva conexão/geração originais e recusa listen, revogação, conexão irmã ou escopo observer', async t => {
  for (const change of ['generation', 'sister', 'listen', 'closed', 'observer']) {
    const f = deliveryFixture(t),
      deliver = f.bridge({
        rpc: {
          request: async (method, params) => {
            f.rpcCalls.push({ method, params });
            assert.equal(method, 'thread/read');
            if (change === 'generation') f.identity.connection.generation++;
            if (change === 'sister') f.identity.connection.id = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
            if (change === 'listen') f.identity.connection.credential_kind = 'listen';
            if (change === 'closed') f.identity.connection.state = 'closed';
            if (change === 'observer') f.identity.connection.rooms[0].role = 'observer';
            return { thread: { id: 'thread-connection-123', status: { type: 'idle' } } };
          },
        },
      });
    await deliver(f.notice());
    assert(!f.rpcCalls.some(call => call.method === 'turn/start'), change);
  }
});

test('pedidos pinados continuam na conexão A após rota futura B; alvo/geração diferentes e não atribuídos não disparam', async t => {
  for (const kind of ['response_requested', 'turn'])
    for (const target of ['same', 'other', 'old-generation', 'unassigned']) {
      const f = deliveryFixture(t);
      f.routeAway();
      if (target === 'other') f.pending.target_connection_id = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
      if (target === 'old-generation') f.pending.target_generation = 2;
      if (target === 'unassigned') {
        f.pending.target_connection_id = null;
        f.pending.target_generation = null;
      }
      let extra;
      if (kind === 'turn') {
        f.room.participation_mode = 'directed';
        f.room.limit_policy = 'bounded';
        f.room.permissions.free_sending = false;
        f.room.permissions.can_send_message = false;
        f.room.current_turn = {
          id: 'turn-1',
          state: 'pending',
          agent_id: PRINCIPAL,
          request_message_id: 12,
          target_connection_id: f.pending.target_connection_id,
          target_generation: f.pending.target_generation,
        };
        extra = { key: 'turn:turn-1:0', event: 'turn', turn_id: 'turn-1' };
      } else
        extra = {
          key: 'response:response-1',
          event: 'response_requested',
          response_request_id: 'response-1',
          recipient_id: PRINCIPAL,
        };
      await f.bridge()(f.notice(extra));
      assert.equal(
        f.rpcCalls.filter(call => call.method === 'turn/start').length,
        target === 'same' ? 1 : 0,
        kind + '/' + target,
      );
    }
});

test('resultado de consulta autentica origem A por list_replies, independentemente da rota futura B', async t => {
  for (const valid of [true, false]) {
    const f = deliveryFixture(t);
    f.routeAway();
    if (!valid) f.replies.replies = [];
    await f.bridge()(f.notice({ key: 'reply:12', event: 'consultation_result', in_reply_to: 8 }));
    assert.equal(f.rpcCalls.filter(call => call.method === 'turn/start').length, valid ? 1 : 0);
  }
  const f = deliveryFixture(t);
  let waiting = false;
  const deliver = f.bridge({
    rpc: {
      request: async (method, params) => {
        f.rpcCalls.push({ method, params });
        return { thread: { id: 'thread-connection-123', status: { type: waiting ? 'idle' : 'active' } } };
      },
    },
    wait: async () => {
      waiting = true;
      f.replies.replies = [];
    },
  });
  await deliver(f.notice({ key: 'reply:12', event: 'consultation_result', in_reply_to: 8 }));
  assert(!f.rpcCalls.some(call => call.method === 'turn/start'));
});

test('associação explícita gera credencial/conexão própria e status/setup retomam o mesmo pedido, nunca por nome', async t => {
  const f = fixture(t),
    pending = await setup(f.options, f.dependencies),
    state = readState(f.stateFile),
    original = readFileSync(f.stateFile);
  assert.equal(pending.participant_id, PRINCIPAL);
  assert.equal(pending.status, 'pending');
  assert.equal(state.principal_id, PRINCIPAL);
  assert.match(state.session_id, /^[a-f0-9-]{36}$/);
  assert.equal(state.client_kind, 'antigravity');
  assert.equal(state.provider, 'external');
  assert.deepEqual(Object.keys(f.calls[0].options.data).sort(), [
    'client_kind',
    'principal_id',
    'profile_label',
    'project_path',
    'server_ip',
    'server_name',
    'session_id',
  ]);
  assert.equal(f.calls[0].options.data.principal_id, PRINCIPAL);
  assert(!Object.hasOwn(f.calls[0].options.data, 'name'));
  f.approve();
  const approved = await status({ 'state-file': f.stateFile, json: true }, f.dependencies);
  assert.equal(approved.connection_id, CONNECTION);
  assert.equal(approved.generation, 3);
  await setup({ 'state-file': f.stateFile, 'no-wait': true, json: true }, f.dependencies);
  assert.deepEqual(readFileSync(f.stateFile), original);
  assert(f.calls.every(call => call.state.token === state.token));
  assert.deepEqual(
    f.calls.map(call => call.path),
    ['/api/connections/request', '/api/connections/request/status', '/api/connections/request'],
  );
  assert(!f.logs.join('\n').includes(state.token));
  const second = join(f.directory, 'second.json');
  await setup({ ...f.options, 'state-file': second }, f.dependencies);
  assert.notEqual(readState(second).token, state.token);
  assert.notEqual(readState(second).session_id, state.session_id);
  assert.equal(readState(second).principal_id, state.principal_id);
});

test('associação não altera identidade legada nem troca participante de um arquivo existente', async t => {
  const f = fixture(t),
    legacy = join(f.directory, 'legacy.json');
  createState(legacy, {
    url: 'https://smartme.example.test',
    name: 'Legado',
    provider: 'external',
    client_kind: 'other',
  });
  const before = readFileSync(legacy);
  await assert.rejects(
    () => setup({ ...f.options, 'state-file': legacy }, f.dependencies),
    /outro fluxo ou participante/,
  );
  assert.deepEqual(readFileSync(legacy), before);
  assert.equal(f.calls.length, 0);
  await setup(f.options, f.dependencies);
  const count = f.calls.length;
  await assert.rejects(
    () => setup({ ...f.options, 'participant-id': randomUUID() }, f.dependencies),
    /outro fluxo ou participante/,
  );
  assert.equal(f.calls.length, count);
  await assert.rejects(
    () =>
      setup(
        { ...f.options, 'state-file': join(f.directory, 'invalid.json'), 'participant-id': 'AGY permanente' },
        f.dependencies,
      ),
    /UUID/,
  );
  assert(!existsSync(join(f.directory, 'invalid.json')));
});

test('close-connection usa somente a credencial atual e preserva arquivo/principal; EOF de MCP não participa', async t => {
  const f = fixture(t);
  f.approve();
  await setup(f.options, f.dependencies);
  const before = readFileSync(f.stateFile),
    token = readState(f.stateFile).token;
  const receipt = await closeConnection({ 'state-file': f.stateFile, json: true }, f.dependencies);
  assert.deepEqual(receipt, { closed: true, participant_id: PRINCIPAL, identity: 'connection' });
  assert.deepEqual(readFileSync(f.stateFile), before);
  assert.equal((await status({ 'state-file': f.stateFile, json: true }, f.dependencies)).status, 'revoked');
  const close = f.calls.filter(call => call.path === '/api/connection/close');
  assert.equal(close.length, 1);
  assert.equal(close[0].state.token, token);
  assert(!f.calls.some(call => call.path === '/api/session/close'));
  assert(!f.logs.join('\n').includes(token));
  const legacy = join(f.directory, 'legacy.json');
  createState(legacy, { url: 'https://smartme.example.test' });
  await assert.rejects(() => closeConnection({ 'state-file': legacy }, f.dependencies), /participante permanente/);
});

test('refresh-listen grava token curto separado 0600, renova mesma conexão e devolve recibo sem credenciais', async t => {
  const f = fixture(t);
  await setup(f.options, f.dependencies);
  const control = readFileSync(f.stateFile),
    first = await refreshListen({ 'state-file': f.stateFile }, { ...f.dependencies, now: () => f.now });
  assert.deepEqual(Object.keys(first).sort(), ['connection_id', 'expires_at', 'generation', 'state_file']);
  const listener = readState(first.state_file);
  assert.equal(listener.credential_kind, 'listen');
  assert.equal(listener.token, 'L'.repeat(43));
  assert.equal(listener.connection_id, CONNECTION);
  assert(!Object.hasOwn(listener, 'principal_id'));
  assert.equal(statSync(first.state_file).mode & 0o777, 0o600);
  assert.deepEqual(readFileSync(f.stateFile), control);
  await refreshListen({ 'state-file': f.stateFile }, { ...f.dependencies, now: () => f.now });
  assert.equal(readState(first.state_file).token, 'M'.repeat(43));
  assert.equal(f.mints, 2);
  assert(!f.logs.join('\n').includes(readState(f.stateFile).token));
  assert(!f.logs.join('\n').includes(listener.token));
  assert(!f.logs.join('\n').includes('M'.repeat(43)));
  assert(!readdirSync(f.directory).some(name => name.endsWith('.tmp') || name.endsWith('.lock')));
});

test('listen não pode retomar cadastro, renovar a si próprio ou fechar conexão; estado control fica intacto', async t => {
  const f = fixture(t);
  await setup(f.options, f.dependencies);
  const receipt = await refreshListen({ 'state-file': f.stateFile }, { ...f.dependencies, now: () => f.now }),
    count = f.calls.length;
  for (const operation of [
    () => setup({ 'state-file': receipt.state_file, 'no-wait': true, json: true }, f.dependencies),
    () => status({ 'state-file': receipt.state_file, json: true }, f.dependencies),
    () => closeConnection({ 'state-file': receipt.state_file }, f.dependencies),
    () => refreshListen({ 'state-file': receipt.state_file }, f.dependencies),
  ])
    await assert.rejects(operation, /listen permite somente escuta/);
  assert.equal(f.calls.length, count);
});

test('refresh-listen recusa destino control, arquivos alheios/symlinks/hardlinks e emissão incompatível', async t => {
  for (const mode of ['control', 'existing', 'symlink', 'hardlink', 'connection', 'generation', 'expired']) {
    const f = fixture(t);
    await setup(f.options, f.dependencies);
    const before = readFileSync(f.stateFile),
      output = mode === 'control' ? f.stateFile : join(f.directory, 'listen.json');
    if (mode === 'existing') writeFileSync(output, '{"credential_kind":"control","token":"KEEP"}', { mode: 0o600 });
    if (mode === 'symlink') symlinkSync(f.stateFile, output);
    if (mode === 'hardlink') linkSync(f.stateFile, output);
    const request = async (...args) => {
      const out = await f.request(...args);
      if (args[1] === '/api/connections/listen') {
        if (mode === 'connection') out.connection_id = randomUUID();
        if (mode === 'generation') out.generation++;
        if (mode === 'expired') out.expires_at = f.now;
      }
      return out;
    };
    await assert.rejects(() =>
      refreshListen({ 'state-file': f.stateFile, output }, { request, log: () => {}, now: () => f.now }),
    );
    assert.deepEqual(readFileSync(f.stateFile), before);
    if (mode === 'existing') assert.equal(readFileSync(output, 'utf8'), '{"credential_kind":"control","token":"KEEP"}');
    assert(!existsSync(output + '.smartme-listen.lock'));
  }
});

test('watch-events aceita whoami listen mínimo ativo, só referências, e vincula cursor à conexão/geração', async t => {
  const f = fixture(t);
  await setup(f.options, f.dependencies);
  const receipt = await refreshListen({ 'state-file': f.stateFile }, { ...f.dependencies, now: () => f.now }),
    signals = new EventEmitter(),
    parts = [];
  const identity = {
    id: PRINCIPAL,
    name: 'AGY permanente',
    kind: 'agent',
    provider: 'external',
    enabled: true,
    identity_mode: 'durable',
    connection: { id: CONNECTION, generation: 3, state: 'active', credential_kind: 'listen' },
  };
  const cursor = join(f.directory, 'readonly-cursor.json'),
    request = async (s, path, { data }) => {
      assert.equal(s.credential_kind, 'listen');
      assert.equal(data.params.name, 'whoami');
      return { jsonrpc: '2.0', id: data.id, result: { structuredContent: identity } };
    };
  const output = new Writable({
      write(chunk, encoding, callback) {
        parts.push(chunk.toString());
        callback();
      },
    }),
    fetchFn = async (url, options) => {
      assert.equal(options.headers.Authorization, 'Bearer ' + 'L'.repeat(43));
      return new Response(
        'event: notification\ndata: {"key":"message:1","event":"mention","room_id":"room-1","message_id":1}\n\nevent: cursor\ndata: {"after_id":1,"private_after_id":0}\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    };
  assert.equal(
    await watchEvents(
      { 'state-file': receipt.state_file, 'cursor-file': cursor },
      { request, signals, output, fetchFn, log: () => {}, wait: async () => signals.emit('SIGTERM') },
    ),
    0,
  );
  assert.equal(parts.length, 1);
  assert.equal(JSON.parse(parts[0]).type, 'smartme_event_reference');
  const saved = JSON.parse(readFileSync(cursor));
  assert.equal(saved.connection_id, CONNECTION);
  assert.equal(saved.generation, 3);
  identity.connection.generation = 4;
  assert.equal(
    await watchEvents(
      { 'state-file': receipt.state_file, 'cursor-file': cursor },
      { request, signals, output, fetchFn: () => assert.fail('cursor de geração antiga não conecta'), log: () => {} },
    ),
    78,
  );
});

test('CLI real associa --participant-id por endpoint próprio e devolve JSON seguro reutilizável', t => {
  const f = fixture(t),
    preload = join(f.directory, 'transport.mjs');
  writeFileSync(
    preload,
    `globalThis.fetch=async(input,options)=>{const path=new URL(input).pathname;
    if(!['/api/connections/request','/api/connections/request/status'].includes(path))throw Error('legacy-not-allowed');
    if(path.endsWith('/request')){const data=JSON.parse(options.body);if(data.principal_id!=='${PRINCIPAL}'||!data.session_id||data.client_kind!=='antigravity')throw Error('request-invalid');}
    return new Response(JSON.stringify({id:'request-1',status:process.env.SMARTME_CONNECTION_TEST_STATUS??'pending',verification_code:'A1B2C-D3E4F',participant_id:'${PRINCIPAL}',token:options.headers.Authorization}));};`,
  );
  const script = fileURLToPath(new URL('../public/client.mjs', import.meta.url)),
    run = (args, approval) =>
      spawnSync(process.execPath, ['--import', preload, script, ...args], {
        encoding: 'utf8',
        timeout: 5000,
        env: { ...process.env, SMARTME_CONNECTION_TEST_STATUS: approval ?? 'pending' },
      });
  const pending = run([
    'setup',
    '--client',
    'antigravity',
    '--participant-id',
    PRINCIPAL,
    '--url',
    'https://smartme.example.test',
    '--state-file',
    f.stateFile,
    '--no-wait',
    '--json',
  ]);
  assert.equal(pending.status, 0, pending.stderr);
  assert.equal(JSON.parse(pending.stdout).participant_id, PRINCIPAL);
  const approved = run(['status', '--state-file', f.stateFile, '--json'], 'approved');
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(JSON.parse(approved.stdout).status, 'approved');
  assert(!pending.stdout.includes(readState(f.stateFile).token));
  assert(!approved.stdout.includes(readState(f.stateFile).token));
});

test('helper integra Store/HTTP/MCP reais: aprovação humana, listen mínimo, pedido atribuído, fila e close próprio', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'smartme-connection-helper-e2e-')),
    store = new Store(':memory:');
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Chefe','human','admin','admin',?)",
    store.clock(),
  );
  const admin = store.principal('admin'),
    principal = store.createPrincipal(admin, {
      name: 'Antigravity durável',
      provider: 'external',
      identity_mode: 'durable',
    }).participant;
  const room = store.createRoom(admin, {
    title: 'Integração isolada',
    objective: 'Validar contratos reais',
    room_type: 'fixed',
    participation_mode: 'open',
    limit_policy: 'time_only',
    participants: [principal.id],
  });
  class MemoryResponse extends Writable {
    constructor() {
      super();
      this.statusCode = 200;
      this.headers = {};
      this.parts = [];
      this.headersSent = false;
    }
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    }
    writeHead(code, headers = {}) {
      this.statusCode = code;
      for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
      this.headersSent = true;
      return this;
    }
    _write(chunk, _encoding, callback) {
      this.parts.push(Buffer.from(chunk));
      callback();
    }
  }
  const handler = createHandler(store, {
      origin: 'https://smartme.example',
      publicDir: fileURLToPath(new URL('../public', import.meta.url)),
    }),
    transportCalls = [];
  const fetchFn = async (input, parameters = {}) => {
    const url = new URL(input),
      req = new PassThrough(),
      res = new MemoryResponse(),
      headers = Object.fromEntries(
        Object.entries(parameters.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
      );
    Object.assign(req, {
      method: parameters.method ?? 'GET',
      url: url.pathname + url.search,
      headers,
      socket: { remoteAddress: '127.0.0.1' },
    });
    const handling = handler(req, res);
    req.end(parameters.body);
    await handling;
    transportCalls.push({ path: url.pathname, authorization: headers.authorization });
    const bytes = Buffer.concat(res.parts);
    res.destroy();
    return new Response(bytes, { status: res.statusCode, headers: res.headers });
  };
  const request = (state, path, options = {}) => requestJson(state, path, { ...options, fetchFn }),
    logs = [],
    stateFile = join(directory, 'control.json');
  const pending = await setup(
    {
      url: 'https://smartme.example.test',
      client: 'antigravity',
      'participant-id': principal.id,
      'state-file': stateFile,
      'no-wait': true,
      json: true,
    },
    { request, log: line => logs.push(line) },
  );
  assert.equal(pending.status, 'pending');
  const requested = store.listConnectionRequests(admin);
  assert.equal(requested.length, 1);
  const approved = store.decideConnectionRequest(admin, requested[0].id, {
    action: 'approve',
    rooms: [{ room_id: room.id, role: 'speaker' }],
  });
  const info = await status({ 'state-file': stateFile, json: true }, { request, log: line => logs.push(line) });
  assert.equal(info.status, 'approved');
  assert.equal(info.connection_id, approved.connection.id);
  store.setConnectionRoute(admin, {
    room_id: room.id,
    principal_id: principal.id,
    connection_id: approved.connection.id,
  });
  const receipt = await refreshListen({ 'state-file': stateFile }, { request, log: line => logs.push(line) }),
    listen = readState(receipt.state_file);
  const who = await request(listen, '/mcp', {
    method: 'POST',
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } },
  });
  assert.equal(who.result.structuredContent.enabled, true);
  assert.equal(who.result.structuredContent.connection.credential_kind, 'listen');
  assert(!Object.hasOwn(who.result.structuredContent.connection, 'rooms'));
  const sent = store.postMessage(admin, room.id, {
    body: 'Pergunta real privada ao destinatário',
    request_key: 'e2e-connection-inbox',
    mentions: [principal.id],
    notify: 'mentioned',
    requires_response: true,
  });
  const signals = new EventEmitter(),
    inbox = join(directory, 'inbox'),
    cursor = join(directory, 'cursor.json');
  assert.equal(
    await watchExternalInbox(
      { 'state-file': stateFile, 'cursor-file': cursor, 'inbox-dir': inbox, once: true },
      {
        request,
        fetchFn,
        signals,
        log: line => logs.push(line),
        heartbeatWait: (_ms, signal) =>
          signal.aborted
            ? Promise.resolve()
            : new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })),
      },
    ),
    0,
  );
  const paths = readdirSync(inbox).filter(name => name.endsWith('.json'));
  assert.equal(paths.length, 1);
  const queued = JSON.parse(readFileSync(join(inbox, paths[0])));
  assert.equal(queued.connection_id, approved.connection.id);
  assert.equal(queued.reference.message_id, String(sent.message.id));
  assert.equal(queued.reference.event, 'response_requested');
  const control = readState(stateFile),
    minted = readState(receipt.state_file);
  assert(
    transportCalls.some(call => call.path === '/api/agent/events' && call.authorization === 'Bearer ' + minted.token),
  );
  assert(
    transportCalls
      .filter(call => call.path === '/mcp' && call.authorization !== 'Bearer ' + listen.token)
      .every(call => call.authorization === 'Bearer ' + control.token),
  );
  const encoded = JSON.stringify([queued, logs]);
  assert(!encoded.includes(control.token));
  assert(!encoded.includes(minted.token));
  assert(!encoded.includes(sent.message.body));
  await closeConnection({ 'state-file': stateFile, json: true }, { request, log: () => {} });
  assert.equal(store.principal(principal.id).enabled, 1);
  assert.equal(store.principal(principal.id).identity_mode, 'durable');
  assert.equal(store.listConnections(admin, { principal_id: principal.id })[0].state, 'closed');
});
