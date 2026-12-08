import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Store } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import {
  createState,
  readState,
  connectionConfig,
  configureChannel,
  serve,
  watchTurns,
  pendingTurns,
  callTool,
} from '../public/client.mjs';

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-channel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function fixture(t) {
  let now = 1000000;
  const store = new Store(':memory:', { clock: () => now });
  t.after(() => store.close());
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", now);
  const admin = store.principal('admin'),
    claude = store.createPrincipal(admin, { name: 'Claude 2', provider: 'claude' }),
    codex = store.createPrincipal(admin, { name: 'Codex', provider: 'codex' });
  const state = { url: 'https://smartme.example', token: claude.token },
    calls = [];
  const room = (participants = [claude.participant.id], extra = {}) =>
    store.createRoom(admin, { title: 'Discussão', objective: 'Comparar soluções', participants, ...extra });
  const ask = (r, recipient = claude.participant.id) =>
    store.postMessage(admin, r.id, {
      request_key: 'ask-' + r.id,
      body: 'Uma pergunta de terceiro.',
      kind: 'question',
      requires_response: true,
      recipient_id: recipient,
    });
  const request = async (state, path, { data, signal } = {}) => {
    assert.equal(path, '/mcp');
    if (signal?.aborted) throw signal.reason;
    calls.push({ method: data.method, name: data.params?.name, args: data.params?.arguments });
    return dispatchMcp(store, store.authenticateToken(state.token), data);
  };
  return { store, admin, claude, codex, state, calls, room, ask, request, now: () => now, advance: ms => (now += ms) };
}
function collect(output) {
  const messages = [],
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
  return {
    messages,
    next: predicate => {
      const existing = messages.find(predicate);
      return existing ? Promise.resolve(existing) : new Promise(resolve => waiting.push({ predicate, resolve }));
    },
  };
}
const rpc = (id, method, params) => ({
  jsonrpc: '2.0',
  ...(id === undefined ? {} : { id }),
  method,
  ...(params ? { params } : {}),
});

test(
  'canal STDIO anuncia capacidade, espera initialized e envia aviso sem novo pedido do cliente',
  { timeout: 3000 },
  async t => {
    const f = fixture(t),
      r = f.room();
    f.ask(r);
    const file = join(directory(t), 'claude2.json');
    writeFileSync(file, JSON.stringify(f.state), { mode: 0o600 });
    const input = new PassThrough(),
      output = new PassThrough(),
      received = collect(output),
      logs = [];
    t.after(() => input.end());
    const running = serve(file, {
      channel: true,
      input,
      output,
      request: f.request,
      now: f.now,
      log: s => logs.push(s),
    });
    // Uma notificação anterior ao handshake não pode iniciar a vigilância.
    input.write(JSON.stringify(rpc(undefined, 'notifications/initialized')) + '\n');
    input.write(
      JSON.stringify(
        rpc(1, 'initialize', {
          protocolVersion: '2025-06-18',
          clientInfo: { name: 'claude-code', version: '2.1.300' },
        }),
      ) + '\n',
    );
    const initialized = await received.next(m => m.id === 1);
    assert.deepEqual(initialized.result.capabilities.experimental, { 'claude/channel': {} });
    assert.deepEqual(initialized.result.capabilities.tools, {});
    assert.match(initialized.result.instructions, /claim_turn/);
    assert.equal(initialized.result.capabilities.experimental['claude/channel/permission'], undefined);
    // Antes do initialized, só a presença declarada pela ponte (1.13, B02).
    assert(!f.calls.some(c => c.name && c.name !== 'set_presence'));
    input.write(JSON.stringify(rpc(undefined, 'notifications/initialized')) + '\n');
    const notice = await received.next(m => m.method === 'notifications/claude/channel');
    assert.equal(notice.id, undefined);
    assert.equal(notice.params.meta.room_id, r.id);
    assert.equal(notice.params.meta.turn_id, f.store.roomDetail(f.admin, r.id).current_turn.id);
    assert(Object.values(notice.params.meta).every(v => typeof v === 'string'));
    assert(!notice.params.content.includes('Uma pergunta de terceiro.'));
    input.write(JSON.stringify(rpc(2, 'tools/list')) + '\n');
    assert((await received.next(m => m.id === 2)).result.tools.some(tool => tool.name === 'send_message'));
    input.end();
    await running;
    assert.equal(received.messages.filter(m => m.method === 'notifications/claude/channel').length, 1);
    assert.deepEqual(
      f.calls.filter(c => c.name && c.name !== 'set_presence').map(c => c.name),
      ['whoami', 'list_rooms', 'list_replies'],
    );
    assert(!JSON.stringify({ messages: received.messages, logs }).includes(f.state.token));
    assert(logs.every(s => JSON.parse(s).component === 'smartme-channel'));
    assert.equal(f.store.roomDetail(f.admin, r.id).current_turn.state, 'pending');
    assert.equal(f.store.roomDetail(f.admin, r.id).turn_count, 0); // O Node não assume a licença.
  },
);

test('transporte padrão continua somente com pedidos e respostas, sem canal ou polling', async t => {
  const f = fixture(t),
    r = f.room();
  f.ask(r);
  const file = join(directory(t), 'claude2.json');
  writeFileSync(file, JSON.stringify(f.state), { mode: 0o600 });
  const input = new PassThrough(),
    output = new PassThrough(),
    received = collect(output);
  const running = serve(file, { input, output, request: f.request, log: () => assert.fail('Log inesperado') });
  input.end(
    [
      rpc(1, 'initialize', { protocolVersion: '2025-06-18' }),
      rpc(undefined, 'notifications/initialized'),
      rpc(2, 'tools/list'),
    ]
      .map(JSON.stringify)
      .join('\n') + '\n',
  );
  await running;
  assert.equal(received.messages.length, 2);
  assert.equal(received.messages[0].result.capabilities.experimental, undefined);
  assert.deepEqual(
    f.calls.filter(c => c.name !== 'set_presence').map(c => c.method),
    ['initialize', 'notifications/initialized', 'tools/list'],
  );
  // Presença declarada pela ponte (1.13, B02): available no initialize e saída no EOF; sem resposta ao cliente.
  assert.deepEqual(
    f.calls.filter(c => c.name === 'set_presence').map(c => c.args),
    [{ runtime: 'available' }, { runtime: 'unavailable', reason: 'client_exited' }],
  );
});

test('conector continua avisando turnos quando o backend ainda não oferece list_replies', async t => {
  const f = fixture(t),
    r = f.room();
  f.ask(r);
  const notices = [],
    controller = new AbortController();
  const request = async (state, path, options) => {
    const out = await f.request(state, path, options);
    if (options.data.method === 'tools/list')
      out.result.tools = out.result.tools.filter(tool => tool.name !== 'list_replies');
    return out;
  };
  await watchTurns(f.state, {
    request,
    signal: controller.signal,
    now: f.now,
    notify: async n => notices.push(n),
    log: () => {},
    wait: async () => controller.abort(),
  });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].params.meta.room_id, r.id);
  assert(!f.calls.some(c => c.name === 'list_replies'));
});

test('pausa e retomada entre consultas reavisam quando o Claude recebeu turn=null', { timeout: 3000 }, async t => {
  const f = fixture(t),
    r = f.room();
  f.ask(r);
  const file = join(directory(t), 'claude2.json');
  writeFileSync(file, JSON.stringify(f.state), { mode: 0o600 });
  const input = new PassThrough(),
    output = new PassThrough(),
    received = collect(output),
    polls = [];
  let pollReady;
  const waiting = new Promise(resolve => (pollReady = resolve));
  t.after(() => input.end());
  const wait = (_ms, signal) =>
    new Promise(resolve => {
      polls.push(resolve);
      pollReady();
      signal.addEventListener('abort', resolve, { once: true });
    });
  const running = serve(file, { channel: true, input, output, request: f.request, now: f.now, log: () => {}, wait });
  input.write(JSON.stringify(rpc(1, 'initialize', { protocolVersion: '2025-06-18' })) + '\n');
  await received.next(m => m.id === 1);
  input.write(JSON.stringify(rpc(undefined, 'notifications/initialized')) + '\n');
  const first = await received.next(m => m.method === 'notifications/claude/channel');
  f.store.control(f.admin, r.id, 'pause');
  input.write(JSON.stringify(rpc(2, 'tools/call', { name: 'claim_turn', arguments: { room_id: r.id } })) + '\n');
  assert.equal((await received.next(m => m.id === 2)).result.structuredContent.turn, null);
  await waiting;
  f.store.control(f.admin, r.id, 'resume');
  assert.equal(polls.length, 1);
  polls.shift()();
  const second = await received.next(m => m.method === 'notifications/claude/channel' && m !== first);
  assert.deepEqual(second.params.meta, first.params.meta);
  input.end();
  await running;
  assert.equal(f.store.roomDetail(f.admin, r.id).turn_count, 0);
});

test('vigilância respeita destinatário, deduplicação, pausa, retomada, silêncio e revogação', async t => {
  const f = fixture(t),
    own = f.room(),
    other = f.room([f.claude.participant.id, f.codex.participant.id]),
    hidden = f.room([f.codex.participant.id]);
  f.ask(own);
  f.ask(other, f.codex.participant.id);
  f.ask(hidden, f.codex.participant.id);
  const controller = new AbortController(),
    notices = [],
    logs = [];
  let step = 0;
  const actions = [
    () => {}, // Mesmo turno pendente: nenhum segundo aviso.
    () => f.store.control(f.admin, own.id, 'pause'),
    () => f.store.control(f.admin, own.id, 'resume'),
    () => f.store.claimTurn(f.store.authenticateToken(f.state.token), own.id),
    () => {
      f.store.control(f.admin, own.id, 'pause');
      f.store.control(f.admin, own.id, 'resume');
    },
    () => f.store.setMember(f.admin, own.id, f.claude.participant.id, 'muted'),
    () => {
      f.store.setMember(f.admin, own.id, f.claude.participant.id, 'speaker');
      f.store.control(f.admin, own.id, 'resume');
    },
    () => f.store.updatePrincipal(f.admin, f.claude.participant.id, { enabled: false }),
  ];
  await watchTurns(f.state, {
    request: f.request,
    now: f.now,
    signal: controller.signal,
    notify: async n => notices.push(n),
    log: s => logs.push(s),
    wait: async () => {
      assert(step < actions.length, 'A vigilância deveria parar após a revogação');
      actions[step++]();
    },
  });
  assert.equal(step, actions.length);
  assert.equal(notices.length, 4);
  assert(notices.every(n => n.params.meta.room_id === own.id));
  assert.deepEqual(
    notices.map(n => n.params.meta.attempt),
    ['1', '1', '2', '2'],
  );
  assert(
    f.calls.filter(c => c.name).every(c => ['whoami', 'list_rooms', 'list_replies', 'list_activity'].includes(c.name)),
  );
  assert.equal(JSON.parse(logs.at(-1)).reason, 'identity_refused');
  assert(!JSON.stringify({ notices, logs }).includes(f.state.token));
});

test('seleção exclui salas encerradas, licenças em execução, prazos e limites atingidos', t => {
  const f = fixture(t),
    r = f.room();
  f.ask(r);
  const [base] = f.store.roomList(f.store.authenticateToken(f.state.token)),
    id = f.claude.participant.id;
  assert.equal(pendingTurns([base], id, f.now()).length, 1);
  const variants = [
    { state: 'paused' },
    { state: 'closed' },
    { state: 'archived' },
    { state: 'waiting' },
    { current_turn: { ...base.current_turn, state: 'running' } },
    { current_turn: { ...base.current_turn, agent_id: f.codex.participant.id } },
    { deadline: f.now() },
    { turn_count: base.max_turns },
    { participants: base.participants.map(p => ({ ...p, role: 'observer' })) },
    { participants: base.participants.map(p => ({ ...p, enabled: 0 })) },
    { id: '../unsafe' },
    { turn_count: -1 },
  ];
  for (const variant of variants) assert.deepEqual(pendingTurns([{ ...base, ...variant }], id, f.now()), []);
});

test('falha transitória usa espera crescente, recupera e mantém a deduplicação', async t => {
  const f = fixture(t),
    r = f.room();
  f.ask(r);
  const controller = new AbortController(),
    delays = [],
    notices = [],
    logs = [];
  let attempts = 0;
  const request = async (state, path, options) => {
    if (options.data.params?.name === 'list_rooms' && attempts++ < 3)
      throw new Error('Detalhe privado da rede: ' + state.token);
    return f.request(state, path, options);
  };
  await watchTurns(f.state, {
    request,
    now: f.now,
    signal: controller.signal,
    notify: async n => notices.push(n),
    log: s => logs.push(s),
    wait: async ms => {
      delays.push(ms);
      if (delays.length === 5) controller.abort();
    },
  });
  assert.deepEqual(delays, [5000, 10000, 20000, 5000, 5000]);
  assert.equal(notices.length, 1);
  assert(logs.some(s => JSON.parse(s).event === 'reconnected'));
  assert(!logs.join('\n').includes(f.state.token));
});

test('fechar o transporte cancela a vigilância antes de emitir uma resposta atrasada', async t => {
  const f = fixture(t),
    r = f.room();
  f.ask(r);
  const controller = new AbortController(),
    notices = [];
  const request = async (state, path, options) => {
    const out = await f.request(state, path, options);
    if (options.data.params?.name === 'list_rooms') controller.abort();
    return out;
  };
  await watchTurns(f.state, {
    request,
    now: f.now,
    signal: controller.signal,
    notify: async n => notices.push(n),
    log: () => {},
    wait: () => assert.fail('Não deveria esperar após cancelamento'),
  });
  assert.equal(notices.length, 0);
});

test('avisos de várias salas são limitados por consulta sem duplicar turnos', async t => {
  const f = fixture(t);
  for (let i = 0; i < 6; i++) f.ask(f.room());
  const controller = new AbortController(),
    notices = [],
    counts = [];
  await watchTurns(f.state, {
    request: f.request,
    now: f.now,
    signal: controller.signal,
    notify: async n => notices.push(n),
    log: () => {},
    wait: async () => {
      counts.push(notices.length);
      if (counts.length === 3) controller.abort();
    },
  });
  assert.deepEqual(counts, [4, 6, 6]);
  assert.equal(new Set(notices.map(n => n.params.meta.turn_id)).size, 6);
});

test('canal rejeita identidade Codex e não interpreta erro MCP como evento', async t => {
  const f = fixture(t),
    notices = [],
    logs = [];
  await watchTurns(
    { ...f.state, token: f.codex.token },
    {
      request: f.request,
      notify: async n => notices.push(n),
      log: s => logs.push(s),
      wait: () => assert.fail('Identidade recusada não repete consultas'),
    },
  );
  assert.equal(notices.length, 0);
  assert.equal(JSON.parse(logs.at(-1)).reason, 'identity_refused');
  await assert.rejects(
    () =>
      callTool(
        f.state,
        'list_rooms',
        {},
        {
          request: async (_state, _path, { data }) => ({
            jsonrpc: '2.0',
            id: data.id,
            result: { isError: true, content: [{ type: 'text', text: f.state.token }] },
          }),
        },
      ),
    error => !error.message.includes(f.state.token),
  );
});

test('atualização do perfil preserva configuração, cria backup privado e é idempotente', t => {
  const dir = directory(t),
    file = join(dir, 'claude2.json'),
    state = createState(file, { url: 'https://smartme.example', provider: 'claude' });
  const configFile = join(dir, '.claude.json'),
    logs = [],
    script = '/tmp/smartme-connect.mjs',
    node = '/usr/bin/node';
  const entry = {
    ...connectionConfig('claude', file, script, node),
    timeout: 30000,
    env: { OTHER_PRIVATE: 'fixture-secret' },
  };
  const before = {
    mcpServers: { smartme: entry, other: { url: 'https://internal.example/mcp' } },
    projects: { '/project': { trusted: true } },
    other_setting: 'preserve',
  };
  const original = JSON.stringify(before);
  writeFileSync(configFile, original, { mode: 0o644 });
  const options = { 'state-file': file, 'config-file': configFile },
    deps = { script, node, log: s => logs.push(s) };
  const first = configureChannel(options, deps),
    after = JSON.parse(readFileSync(configFile, 'utf8'));
  assert.equal(first.changed, true);
  assert.equal(readFileSync(first.backup, 'utf8'), original);
  assert.equal(statSync(first.backup).mode & 0o777, 0o600);
  assert.equal(statSync(configFile).mode & 0o777, 0o600);
  assert.deepEqual(after.projects, before.projects);
  assert.deepEqual(after.mcpServers.other, before.mcpServers.other);
  assert.deepEqual(after.mcpServers.smartme.env, entry.env);
  assert.equal(after.mcpServers.smartme.timeout, entry.timeout);
  assert(after.mcpServers.smartme.args.includes('--channel'));
  assert.equal(readState(file).token, state.token);
  assert.equal(configureChannel(options, deps).changed, false);
  assert.equal(readdirSync(dir).filter(n => n.includes('smartme-backup')).length, 1);
  assert(!logs.join('\n').includes(state.token));
  assert(!logs.join('\n').includes('fixture-secret'));
  configureChannel(options, { ...deps, enabled: false });
  assert.deepEqual(JSON.parse(readFileSync(configFile, 'utf8')).mcpServers.smartme, entry);
});

test('configuração recusa outro state-file e links, mantendo o arquivo original', t => {
  const dir = directory(t),
    file = join(dir, 'claude2.json'),
    other = join(dir, 'claude1.json');
  createState(file, { url: 'https://smartme.example', provider: 'claude' });
  const configFile = join(dir, '.claude.json'),
    original = JSON.stringify({ mcpServers: { smartme: connectionConfig('claude', other) } });
  writeFileSync(configFile, original, { mode: 0o600 });
  assert.throws(() => configureChannel({ 'state-file': file, 'config-file': configFile }), /mesmo --state-file/);
  assert.equal(readFileSync(configFile, 'utf8'), original);
  assert.equal(readdirSync(dir).filter(n => n.includes('backup')).length, 0);
  const linked = join(dir, 'linked.json');
  symlinkSync(configFile, linked);
  assert.throws(() => configureChannel({ 'state-file': file, 'config-file': linked }), /arquivo regular/);
  assert.throws(() => connectionConfig('codex', file, undefined, undefined, { channel: true }), /Claude Code/);
});
