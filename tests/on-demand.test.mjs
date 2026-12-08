import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { Store } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import {
  serveOnDemand,
  installOnDemand,
  installCodexOnDemand,
  codexSandboxHint,
  requestJson,
  waitForPoll,
} from '../public/client.mjs';

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-demand-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.run(
    "INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)",
    Date.now(),
  );
  const admin = store.principal('admin'),
    calls = [],
    states = [];
  const request = async (state, path, { data, signal } = {}) => {
    if (signal?.aborted) throw signal.reason;
    calls.push({ path, method: data?.method, tool: data?.params?.name });
    if (path === '/healthz') return { features: ['session-launch', 'consultations'] };
    if (path === '/api/join') {
      if (!states.some(s => s.token === state.token)) states.push(state);
      return store.requestJoin(state.token, data, '192.0.2.10');
    }
    if (path === '/api/join/status') return store.joinStatus(state.token);
    if (path === '/api/connection/close') return store.closeSession(store.authenticateToken(state.token));
    assert.equal(path, '/mcp');
    return dispatchMcp(store, store.authenticateToken(state.token), data);
  };
  return {
    store,
    admin,
    calls,
    states,
    request,
    approve: () => {
      const pending = store.listJoins(admin)[0];
      assert(pending);
      return store.decideJoin(admin, pending.id, { action: 'approve' }).participant;
    },
  };
}
function harness(t, options, dependencies = {}) {
  const input = new PassThrough(),
    output = new PassThrough(),
    messages = [],
    logs = [],
    waiting = [];
  let buffer = '',
    id = 0;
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
  const next = predicate =>
    messages.find(predicate)
      ? Promise.resolve(messages.find(predicate))
      : new Promise(resolve => waiting.push({ predicate, resolve }));
  const send = (method, params, notify = false) => {
    const request = { jsonrpc: '2.0', ...(!notify ? { id: ++id } : {}), method, ...(params ? { params } : {}) };
    input.write(JSON.stringify(request) + '\n');
    return notify ? undefined : next(m => m.id === request.id);
  };
  const running = serveOnDemand(
    { url: 'https://smartme.example', ...options },
    {
      input,
      output,
      log: s => logs.push(s),
      wait: (_ms, signal) => waitForPoll(5, signal),
      ...dependencies,
    },
  );
  t.after(async () => {
    input.end();
    await running;
  });
  return {
    messages,
    logs,
    next,
    send,
    running,
    stop: async () => {
      input.end();
      await running;
    },
    tool: (name, args = {}) => send('tools/call', { name, arguments: args }),
    init: async () => {
      const result = await send('initialize', { protocolVersion: '2025-06-18' });
      send('notifications/initialized', undefined, true);
      return result;
    },
  };
}

test('modo sob demanda inicia offline, sem rede, arquivos ou cadastro', { timeout: 3000 }, async t => {
  const dir = directory(t),
    f = fixture(t),
    h = harness(t, { channel: true, project: dir, 'state-dir': join(dir, 'clients') }, { request: f.request });
  const hello = await h.init();
  assert.deepEqual(hello.result.capabilities.experimental, { 'claude/channel': {} });
  assert.equal(hello.result.capabilities.tools.listChanged, true);
  assert.equal(hello.result.capabilities.experimental['claude/channel/permission'], undefined);
  const tools = (await h.send('tools/list')).result.tools;
  assert.deepEqual(
    tools.map(tool => tool.name),
    ['connect', 'connection_status', 'disconnect'],
  );
  assert.deepEqual(
    (await h.send('prompts/list')).result.prompts.map(p => p.name),
    ['connect', 'connection_status', 'disconnect'],
  );
  assert.match(
    (await h.send('prompts/get', { name: 'connect' })).result.messages[0].content.text,
    /ferramenta connect/,
  );
  assert.equal((await h.send('prompts/get', { name: 'connect', arguments: { identity: 'outra' } })).error.code, -32602);
  assert.equal((await h.tool('connection_status')).result.structuredContent.status, 'disconnected');
  assert((await h.tool('create_room', { title: 'Não conectar implicitamente' })).result.isError);
  assert.equal((await h.tool('disconnect')).result.structuredContent.status, 'disconnected');
  await h.stop();
  assert.equal(f.calls.length, 0);
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(f.store.listJoins(f.admin).length, 0);
});

test(
  'ativação aguarda aprovação, acrescenta ferramentas, avisa turnos e revoga só a própria sessão',
  { timeout: 5000 },
  async t => {
    const dir = directory(t),
      f = fixture(t),
      h = harness(
        t,
        { channel: true, name: 'claude2', project: dir, ip: '192.0.2.10', 'state-dir': dir },
        { request: f.request },
      );
    await h.init();
    const pending = (await h.tool('connect')).result.structuredContent;
    assert.equal(pending.status, 'pending');
    assert.match(pending.verification_code, /^[0-9A-F]{5}-[0-9A-F]{5}$/);
    const again = (await h.tool('connect')).result.structuredContent;
    assert.equal(again.session_id, pending.session_id);
    assert.equal(f.store.listJoins(f.admin).length, 1);
    assert.equal(f.states.length, 1);
    assert((await h.tool('list_rooms')).result.isError);
    assert(!f.calls.some(c => c.path === '/mcp'));
    const participant = f.approve();
    await h.next(m => m.params?.meta?.event === 'connection_ready');
    // As ferramentas das salas entram; create_room não, sem a concessão can_create_rooms (1.13, B07).
    const listed = (await h.send('tools/list')).result.tools.map(tool => tool.name);
    assert(listed.includes('send_message') && !listed.includes('create_room'));
    const identity = (await h.tool('whoami')).result.structuredContent;
    assert.equal(identity.id, participant.id);
    // Aprovada a conexão, a ponte declara o runtime (1.13, B02).
    assert.equal(identity.presence.runtime.state, 'available');
    assert.equal(identity.project_path, dir);
    assert.equal(identity.profile_label, 'claude2');
    assert.equal(identity.can_create_rooms, false); // Aprovação não concede criação automaticamente.
    const room = f.store.createRoom(f.admin, {
      title: 'Pergunta',
      objective: 'Verificar aviso',
      participants: [participant.id],
    });
    f.store.postMessage(f.admin, room.id, {
      body: 'Uma questão',
      request_key: 'question',
      requires_response: true,
      recipient_id: participant.id,
    });
    await h.next(m => m.params?.meta?.room_id === room.id);
    const claim = (await h.tool('claim_turn', { room_id: room.id })).result.structuredContent;
    assert(claim.turn.id);
    // A ponte pede a licença por credencial (1.13, B07): nenhum token chega ao modelo.
    assert.equal(claim.turn.token, undefined);
    assert.equal(f.store.get('SELECT lease_mode FROM turns WHERE id=?', claim.turn.id).lease_mode, 'credential');
    assert.equal(f.store.roomDetail(f.admin, room.id).current_turn.agent_id, participant.id);
    const other = f.store.createPrincipal(f.admin, { name: 'Outra sessão', provider: 'claude' });
    const closed = (await h.tool('disconnect')).result.structuredContent;
    assert.equal(closed.status, 'disconnected');
    assert.equal(closed.server_closed, true);
    assert.equal(f.store.principal(participant.id).enabled, 0);
    assert.equal(f.store.principal(other.participant.id).enabled, 1);
    assert.equal(f.store.roomDetail(f.admin, room.id).state, 'paused');
    assert.equal(f.store.roomDetail(f.admin, room.id).messages.length, 1);
    const count = f.calls.length;
    await h.send('tools/list');
    await h.tool('connection_status');
    await h.tool('list_rooms');
    await h.stop();
    assert.equal(f.calls.length, count);
    for (const file of readdirSync(dir)) assert.equal(statSync(join(dir, file)).mode & 0o777, 0o600);
    assert(!JSON.stringify({ messages: h.messages, logs: h.logs }).includes(f.states[0].token));
  },
);

test('sessões do mesmo perfil e projeto e reconexões têm identidades independentes', { timeout: 5000 }, async t => {
  const dir = directory(t),
    f = fixture(t),
    options = { name: 'claude2', project: dir, 'state-dir': dir };
  const one = harness(t, options, { request: f.request }),
    two = harness(t, options, { request: f.request });
  await one.init();
  await two.init();
  const a = (await one.tool('connect')).result.structuredContent,
    b = (await two.tool('connect')).result.structuredContent;
  assert.notEqual(a.session_id, b.session_id);
  const p = f.approve();
  await one.next(m => m.method === 'notifications/tools/list_changed');
  assert.equal((await two.tool('connection_status')).result.structuredContent.status, 'pending');
  assert((await two.tool('whoami')).result.isError);
  await one.tool('disconnect');
  assert.equal(f.store.principal(p.id).enabled, 0);
  const c = (await one.tool('connect')).result.structuredContent;
  assert.notEqual(c.session_id, a.session_id);
  assert.notEqual(c.session_id, b.session_id);
  assert.equal(f.states.length, 3);
  assert.equal(new Set(f.states.map(s => s.token)).size, 3);
  await one.stop();
  await two.stop();
});

test('recusa e revogação param avisos e não solicitam acesso automaticamente', { timeout: 5000 }, async t => {
  const dir = directory(t),
    f = fixture(t),
    h = harness(t, { channel: true, project: dir, 'state-dir': dir }, { request: f.request });
  await h.init();
  await h.tool('connect');
  f.store.decideJoin(f.admin, f.store.listJoins(f.admin)[0].id, { action: 'reject' });
  await h.next(m => m.params?.meta?.event === 'connection_refused');
  assert.equal((await h.tool('connection_status')).result.structuredContent.status, 'rejected');
  assert.equal(f.states.length, 1);
  await h.tool('connect');
  const p = f.approve();
  await h.next(m => m.params?.meta?.event === 'connection_ready');
  f.store.updatePrincipal(f.admin, p.id, { enabled: false });
  await h.next(
    m => m.params?.meta?.event === 'connection_refused' && m.params.meta.session_id === f.states[1].session_id,
  );
  assert.equal((await h.tool('connection_status')).result.structuredContent.status, 'revoked');
  assert(!(await h.send('tools/list')).result.tools.some(tool => tool.name === 'send_message'));
  assert.equal(f.states.length, 2);
  await h.stop();
});

test('falha inicial pode repetir o mesmo cadastro sem divulgar credencial', { timeout: 3000 }, async t => {
  const dir = directory(t),
    f = fixture(t);
  let first = true;
  const request = async (state, path, options) => {
    const result = await f.request(state, path, options);
    if (path === '/api/join' && first) {
      first = false;
      throw new Error('Detalhe privado ' + state.token);
    }
    return result;
  };
  const h = harness(t, { project: dir, 'state-dir': dir }, { request });
  await h.init();
  assert((await h.tool('connect')).result.isError);
  const resumed = (await h.tool('connect')).result.structuredContent;
  assert.equal(resumed.status, 'pending');
  assert.equal(f.states.length, 1);
  assert.equal(f.store.listJoins(f.admin).length, 1);
  await h.stop();
  assert(!JSON.stringify({ messages: h.messages, logs: h.logs }).includes(f.states[0].token));
});

test(
  'fechar STDIO aprovado encerra acesso; falha de encerramento é informada sem reconectar',
  { timeout: 5000 },
  async t => {
    const dir = directory(t),
      f = fixture(t),
      h = harness(t, { project: dir, 'state-dir': dir }, { request: f.request });
    await h.init();
    await h.tool('connect');
    const p = f.approve();
    await h.next(m => m.method === 'notifications/tools/list_changed');
    await h.stop();
    assert.equal(f.store.principal(p.id).enabled, 0);
    const request = async (state, path, options) => {
      if (path === '/api/connection/close') throw new Error('Rede indisponível ' + state.token);
      return f.request(state, path, options);
    };
    const two = harness(t, { project: dir, 'state-dir': dir }, { request });
    await two.init();
    await two.tool('connect');
    f.approve();
    await two.next(m => m.method === 'notifications/tools/list_changed');
    const out = (await two.tool('disconnect')).result.structuredContent;
    assert.equal(out.server_closed, false);
    assert.match(out.message, /revogue/);
    const count = f.calls.length;
    await two.tool('connection_status');
    await two.stop();
    assert.equal(count, f.calls.length);
    assert(!JSON.stringify({ messages: two.messages, logs: two.logs }).includes(f.states[1].token));
  },
);

test('sinais de encerramento param a vigilância e tentam fechar a credencial', { timeout: 3000 }, async t => {
  const dir = directory(t),
    f = fixture(t),
    signals = new EventEmitter(),
    h = harness(t, { project: dir, 'state-dir': dir }, { request: f.request, signals });
  await h.init();
  await h.tool('connect');
  const p = f.approve();
  await h.next(m => m.method === 'notifications/tools/list_changed');
  signals.emit('SIGINT');
  await h.running;
  assert.equal(f.store.principal(p.id).enabled, 0);
  assert.equal(signals.listenerCount('SIGINT'), 0);
  assert.equal(signals.listenerCount('SIGTERM'), 0);
});

test(
  'backend antigo, argumentos de outra identidade e reutilização de arquivo são recusados',
  { timeout: 3000 },
  async t => {
    const dir = directory(t),
      h = harness(t, { project: dir, 'state-dir': dir }, { request: async () => ({ ok: true }) });
    await h.init();
    assert((await h.tool('connect')).result.isError);
    assert.deepEqual(readdirSync(dir), []);
    assert((await h.tool('connect', { principal_id: 'outra-sessao' })).result.isError);
    await h.stop();
    await assert.rejects(() => serveOnDemand({ 'state-file': '/tmp/identidade.json' }), /própria identidade/);
    await assert.rejects(() => serveOnDemand({ identity: 'fixa' }), /própria identidade/);
  },
);

test('notificação anterior ao handshake não permite iniciar uma conexão', { timeout: 3000 }, async t => {
  const dir = directory(t),
    f = fixture(t),
    h = harness(t, { project: dir, 'state-dir': dir }, { request: f.request });
  h.send('notifications/initialized', undefined, true);
  assert((await h.tool('connect')).result.isError);
  await h.send('initialize', { protocolVersion: '2025-06-18' });
  assert((await h.tool('connect')).result.isError);
  await h.stop();
  assert.equal(f.calls.length, 0);
  assert.deepEqual(readdirSync(dir), []);
});

test('instalação no perfil preserva outras configurações, credenciais e backup privado', t => {
  const dir = directory(t),
    file = join(dir, '.claude.json'),
    script = '/tmp/smartme-connect.mjs',
    node = '/usr/bin/node',
    original = {
      setting: 'preservar',
      mcpServers: {
        smartme: { command: node, args: [script, 'serve', '--state-file', '/private/fixed.json', '--channel'] },
        other: { url: 'https://example.test/mcp', headers: { Authorization: 'Private value' } },
      },
    };
  writeFileSync(file, JSON.stringify(original), { mode: 0o600 });
  const logs = [],
    options = { 'config-file': file, name: 'claude2', ip: '192.0.2.10', url: 'https://smartme.example' },
    dependencies = { script, node, log: s => logs.push(s) };
  const installed = installOnDemand(options, dependencies),
    config = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(config.setting, original.setting);
  assert.deepEqual(config.mcpServers.other, original.mcpServers.other);
  assert(config.mcpServers.smartme.args.includes('--on-demand'));
  assert.deepEqual(config.mcpServers.smartme.args.slice(-4), [
    '--url',
    'https://smartme.example',
    '--ip',
    '192.0.2.10',
  ]);
  assert(!config.mcpServers.smartme.args.includes('--state-file'));
  assert.equal(readFileSync(installed.backup, 'utf8'), JSON.stringify(original));
  assert.equal(statSync(installed.backup).mode & 0o777, 0o600);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(installOnDemand(options, dependencies).changed, false);
  assert(!logs.join('').includes('Private value'));
});

test('instalação recusa outro MCP, symlinks e dados inválidos sem substituir arquivos', t => {
  const dir = directory(t),
    file = join(dir, '.claude.json'),
    original = JSON.stringify({ mcpServers: { smartme: { command: 'unknown', args: ['unknown', 'serve'] } } });
  writeFileSync(file, original, { mode: 0o600 });
  const options = { 'config-file': file, name: 'claude2', url: 'https://smartme.example' },
    deps = { log: () => {} };
  assert.throws(() => installOnDemand(options, deps), /outro MCP/);
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.throws(() => installOnDemand({ ...options, ip: 'host.invalid' }, deps), /IP/);
  assert.throws(() => installOnDemand({ ...options, 'state-file': '/private/token.json' }, deps), /não reutiliza/);
  const link = join(dir, 'link.json');
  symlinkSync(file, link);
  assert.throws(() => installOnDemand({ ...options, 'config-file': link }, deps), /arquivo regular/);
  assert.equal(readdirSync(dir).filter(name => name.includes('backup')).length, 0);
});

// 1.16.3: modo sob demanda no Codex. O Codex não relê tools/list depois de list_changed (provado no Codex
// CLI 0.172), então a lista é fixa e as ferramentas das salas passam por smartme_tools e smartme_call.
async function connected(h) {
  for (let i = 0; i < 400; i++) {
    const status = (await h.tool('connection_status')).result.structuredContent.status;
    if (status === 'connected') return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('a conexão não ficou connected');
}
test(
  'Codex: lista fixa desde o início, pedido como codex e salas por smartme_tools e smartme_call',
  { timeout: 6000 },
  async t => {
    const dir = directory(t),
      f = fixture(t),
      h = harness(t, { client: 'codex', project: dir, 'state-dir': dir }, { request: f.request });
    const hello = (await h.init()).result;
    assert.equal(hello.capabilities.experimental, undefined, 'sem o canal do Claude');
    assert.match(hello.instructions, /smartme_tools/);
    assert.match(hello.instructions, /smartme_call/);
    assert.doesNotMatch(hello.instructions, /connection_ready/);
    const names = async () => (await h.send('tools/list')).result.tools.map(tool => tool.name);
    const fixed = ['connect', 'connection_status', 'disconnect', 'smartme_tools', 'smartme_call'];
    assert.deepEqual(await names(), fixed);
    assert((await h.tool('smartme_tools')).result.isError, 'desconectado');
    assert((await h.tool('smartme_call', { name: 'whoami' })).result.isError, 'desconectado');
    assert.equal((await h.tool('connect')).result.structuredContent.status, 'pending');
    const join = f.store.listJoins(f.admin)[0];
    assert.equal(join.provider, 'codex');
    assert.equal(join.client_kind, 'codex');
    assert.match(join.name, /^codex · /);
    const participant = f.approve();
    await connected(h);
    assert.deepEqual(await names(), fixed, 'a lista não muda depois da aprovação');
    const listed = (await h.tool('smartme_tools')).result.structuredContent.tools;
    assert(listed.some(tool => tool.name === 'whoami') && listed.some(tool => tool.name === 'send_message'));
    assert(!listed.some(tool => fixed.includes(tool.name)));
    assert.deepEqual(Object.keys(listed[0]).sort(), ['description', 'inputSchema', 'name']);
    const before = f.calls.length;
    const me = (await h.tool('smartme_call', { name: 'whoami' })).result.structuredContent;
    assert.equal(me.id, participant.id);
    assert.deepEqual(
      f.calls.slice(before).map(call => [call.path, call.tool]),
      [['/mcp', 'whoami']],
      'o servidor recebe a ferramenta da sala, não smartme_call',
    );
    const rooms = (await h.tool('smartme_call', { name: 'list_rooms', arguments: {} })).result;
    assert(!rooms.isError);
    for (const bad of [
      { name: 'nao_existe' },
      { name: 'smartme_call', arguments: {} },
      { name: 'whoami', extra: true },
      { name: 'get_room', arguments: [] },
      { arguments: {} },
    ]) {
      const out = (await h.tool('smartme_call', bad)).result;
      assert(out.isError, JSON.stringify(bad));
    }
    assert.match(
      (await h.tool('smartme_call', { name: 'nao_existe' })).result.content[0].text,
      /Consulte smartme_tools/,
    );
  },
);

test(
  'Codex: canal e cliente fora de Claude e Codex são recusados antes de abrir o STDIO',
  { timeout: 2000 },
  async () => {
    // STDIO já fechado: se a recusa sumir, o serve termina em vez de esperar a entrada.
    const closed = () => {
      const input = new PassThrough();
      input.end();
      return { input, output: new PassThrough(), log: () => {} };
    };
    await assert.rejects(
      serveOnDemand({ url: 'https://smartme.example', client: 'codex', channel: true }, closed()),
      /apenas para Claude Code/,
    );
    await assert.rejects(
      serveOnDemand({ url: 'https://smartme.example', client: 'cursor' }, closed()),
      /Claude Code e Codex/,
    );
  },
);

test('instalação no Codex registra o modo sob demanda e grava a skill; reinstalar só troca a nossa', t => {
  const home = directory(t),
    calls = [],
    logs = [],
    deps = {
      script: '/opt/smartme/smartme-connect.mjs',
      node: '/usr/bin/node',
      log: line => logs.push(line),
      register: (command, args) => (calls.push([command, args]), { status: 0 }),
    },
    options = { client: 'codex', url: 'https://smartme.example', 'codex-home': home };
  const out = installCodexOnDemand(options, deps);
  assert.equal(out.registered, true);
  assert.deepEqual(calls, [
    [
      'codex',
      [
        'mcp',
        'add',
        'smartme',
        '--',
        '/usr/bin/node',
        '/opt/smartme/smartme-connect.mjs',
        'serve',
        '--on-demand',
        '--client',
        'codex',
        '--name',
        'codex',
        '--url',
        'https://smartme.example',
      ],
    ],
  ]);
  const file = join(home, 'skills', 'smartme', 'SKILL.md'),
    skill = readFileSync(file, 'utf8');
  assert.equal(out.skillFile, file);
  assert.match(
    skill,
    /^---\nname: smartme\ndescription: Conectar esta sessão do Codex ao smartme\.sh em https:\/\/smartme\.example /,
  );
  for (const text of [
    'ferramenta `connect`',
    'smartme_tools',
    'smartme_call',
    'Operation not permitted',
    'install-on-demand --client codex --url https://smartme.example',
  ])
    assert(skill.includes(text), text);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.match(logs.at(-1), /conecte esta sessão ao smartme\.sh/);
  assert.equal(installCodexOnDemand(options, deps).skillChanged, false, 'a mesma skill não é regravada');
  // Skill alheia, link ou diretório: nada muda e o registro não roda.
  const foreign = directory(t);
  const foreignFile = join(foreign, 'skills', 'smartme', 'SKILL.md');
  mkdirSync(join(foreign, 'skills', 'smartme'), { recursive: true });
  writeFileSync(foreignFile, '---\nname: smartme\ndescription: outra\n---\n');
  const count = calls.length;
  assert.throws(() => installCodexOnDemand({ ...options, 'codex-home': foreign }, deps), /outra skill smartme/);
  assert.equal(readFileSync(foreignFile, 'utf8'), '---\nname: smartme\ndescription: outra\n---\n');
  const linked = directory(t);
  mkdirSync(join(linked, 'skills', 'smartme'), { recursive: true });
  symlinkSync(file, join(linked, 'skills', 'smartme', 'SKILL.md'));
  assert.throws(() => installCodexOnDemand({ ...options, 'codex-home': linked }, deps), /arquivo regular/);
  assert.equal(calls.length, count);
  assert.throws(() => installCodexOnDemand({ ...options, channel: true }, deps), /apenas para Claude Code/);
  assert.throws(() => installCodexOnDemand({ ...options, 'config-file': '/x/.claude.json' }, deps), /codex mcp add/);
});

test('instalação no Codex: --no-install só mostra; falha do codex mcp add mostra o config.toml', t => {
  const home = directory(t),
    logs = [],
    calls = [],
    base = { client: 'codex', url: 'https://smartme.example', 'codex-home': home, name: 'codex-mac' },
    deps = {
      script: '/opt/smartme/smartme-connect.mjs',
      node: '/usr/bin/node',
      log: line => logs.push(line),
      register: (command, args) => (calls.push([command, args]), { status: 1 }),
    };
  installCodexOnDemand({ ...base, 'no-install': true }, deps);
  assert.deepEqual(readdirSync(home), [], 'nada gravado');
  assert.equal(calls.length, 0);
  assert.match(logs.join('\n'), /\[mcp_servers\."smartme"\]\ncommand = "\/usr\/bin\/node"/);
  assert.match(logs.join('\n'), /"--name","codex-mac"/);
  logs.length = 0;
  const out = installCodexOnDemand(base, deps);
  assert.equal(out.registered, false);
  assert.equal(calls.length, 1);
  assert.match(logs.join('\n'), /O registro no Codex não terminou[\s\S]*\[mcp_servers\."smartme"\]/);
});

test('sandbox do Codex: a falha de rede e a local dizem onde rodar, e fora do sandbox nada muda', async t => {
  assert.equal(codexSandboxHint({}), '');
  assert.match(
    codexSandboxHint({ CODEX_SANDBOX_NETWORK_DISABLED: '1' }),
    /sandbox do Codex, sem rede: rode-o no seu terminal/,
  );
  assert.match(codexSandboxHint({ CODEX_SANDBOX: 'seatbelt' }), /sandbox do Codex: rode-o/);
  const previous = process.env.CODEX_SANDBOX_NETWORK_DISABLED;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_SANDBOX_NETWORK_DISABLED;
    else process.env.CODEX_SANDBOX_NETWORK_DISABLED = previous;
  });
  const refused = async () => {
    const error = new Error('connect EPERM');
    error.code = 'EPERM';
    throw error;
  };
  delete process.env.CODEX_SANDBOX_NETWORK_DISABLED;
  await assert.rejects(requestJson({ url: 'https://smartme.example' }, '/healthz', { fetchFn: refused }), error =>
    /Confira a VPN, DNS e HTTPS\.$/.test(error.message),
  );
  process.env.CODEX_SANDBOX_NETWORK_DISABLED = '1';
  await assert.rejects(requestJson({ url: 'https://smartme.example' }, '/healthz', { fetchFn: refused }), error =>
    /sandbox do Codex, sem rede.*install-on-demand --client codex/.test(error.message),
  );
});
