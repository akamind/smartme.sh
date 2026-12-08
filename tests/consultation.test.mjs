import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store, secret } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { launch, installLauncher, watchTurns, readReplyCursor } from '../public/client.mjs';

function fixture(t) {
  let now = 1000000;
  const store = new Store(':memory:', { clock: () => now });
  t.after(() => store.close());
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", now);
  const admin = store.principal('admin'),
    a = store.createPrincipal(admin, { name: 'Desenvolvimento', provider: 'claude' }),
    b = store.createPrincipal(admin, { name: 'Especialista', provider: 'claude' });
  const dev = store.authenticateToken(a.token),
    expert = store.authenticateToken(b.token);
  const grant = () => store.updatePrincipal(admin, dev.id, { can_create_rooms: true, allowed_invites: [expert.id] });
  const input = (extra = {}) => ({
    title: 'Consulta de arquitetura',
    objective: 'Validar uma decisão',
    participants: [expert.id],
    request_key: randomUUID(),
    initial_question: { body: 'Qual alternativa resolve esta tarefa?', recipient_id: expert.id },
    ...extra,
  });
  const answer = (r, extra = {}) => {
    const c = store.claimTurn(expert, r.id);
    return store.postMessage(expert, r.id, {
      body: 'Use a alternativa A.',
      kind: 'conclusion',
      requires_response: false,
      request_key: randomUUID(),
      turn_id: c.turn.id,
      turn_token: c.turn.token,
      ...extra,
    });
  };
  const request = async (state, path, { data, signal } = {}) => {
    if (signal?.aborted) throw signal.reason;
    assert.equal(path, '/mcp');
    return dispatchMcp(store, store.authenticateToken(state.token), data);
  };
  return { store, admin, a, b, dev, expert, grant, input, answer, request, now: () => now, advance: ms => (now += ms) };
}
const denied = (fn, status) => assert.throws(fn, error => error.status === status);
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-session-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('consulta cria sala, pergunta e turno de forma atômica e idempotente', t => {
  const f = fixture(t),
    input = f.input();
  denied(() => f.store.createRoom(f.dev, input), 403);
  f.grant();
  const r = f.store.createRoom(f.dev, input);
  assert.equal(r.messages.length, 1);
  assert.equal(r.messages[0].author_id, f.dev.id);
  assert.equal(r.messages[0].requires_response, 1);
  assert.equal(r.current_turn.agent_id, f.expert.id);
  assert.equal(r.turn_count, 0);
  assert.equal(r.owner_id, f.admin.id);
  assert.equal(r.created_by, f.dev.id);
  // Onda 3: reenvio com a mesma chave exige o mesmo conteúdo, inclusive a pergunta inicial.
  denied(
    () =>
      f.store.createRoom(f.dev, {
        ...input,
        initial_question: { ...input.initial_question, body: 'Outro texto na repetição' },
      }),
    409,
  );
  const repeated = f.store.createRoom(f.dev, input);
  assert.equal(repeated.id, r.id);
  assert.equal(repeated.messages.length, 1);
  assert.equal(f.store.all('SELECT * FROM turns').length, 1);
  const response = f.answer(r);
  assert.equal(response.message.reply_to, r.messages[0].id);
  const inbox = f.store.replies(f.dev);
  assert.equal(inbox.replies.length, 1);
  assert.equal(inbox.replies[0].id, response.message.id);
  assert.equal(f.store.roomDetail(f.dev, r.id).current_turn, null);
  assert.equal(f.store.roomDetail(f.dev, r.id).state, 'waiting');
  assert.deepEqual(f.store.replies(f.dev, response.message.id).replies, []);
  const q = {
    body: 'Como adaptar a alternativa para o nosso caso?',
    recipient_id: f.expert.id,
    request_key: 'follow-up',
  };
  const follow = f.store.askQuestion(f.dev, r.id, q);
  assert.equal(f.store.askQuestion(f.dev, r.id, q).message.id, follow.message.id);
  assert.equal(f.store.roomDetail(f.dev, r.id).messages.length, 3);
  assert.equal(f.store.roomDetail(f.dev, r.id).current_turn.agent_id, f.expert.id);
});

test('pergunta inicial inválida não deixa sala, membros, mensagem ou turno parcial', t => {
  const f = fixture(t);
  f.grant();
  const before = f.store.get('SELECT COUNT(*) AS n FROM events').n;
  for (const extra of [
    { participants: [] },
    { initial_question: { body: '', recipient_id: f.expert.id } },
    { initial_question: { body: 'a'.repeat(16001), recipient_id: f.expert.id } },
    { initial_question: { body: 'Pergunta para mim', recipient_id: f.dev.id } },
  ])
    assert.throws(() => f.store.createRoom(f.dev, f.input(extra)));
  for (const table of ['rooms', 'members', 'messages', 'turns'])
    assert.equal(f.store.get('SELECT COUNT(*) AS n FROM ' + table).n, 0);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM events').n, before);
});

test('consultas não permitem convites novos nem perguntas de outros membros ou sem concessão', t => {
  const f = fixture(t);
  f.grant();
  const r = f.store.createRoom(f.dev, f.input());
  const q = { body: 'Outra pergunta', recipient_id: f.expert.id, request_key: 'follow-up' };
  denied(() => f.store.askQuestion(f.dev, r.id, q), 409);
  f.answer(r);
  f.store.updatePrincipal(f.admin, f.expert.id, { can_create_rooms: true, allowed_invites: [f.dev.id] });
  denied(() => f.store.askQuestion(f.expert, r.id, { ...q, recipient_id: f.dev.id }), 403);
  f.store.updatePrincipal(f.admin, f.dev.id, { allowed_invites: [] });
  denied(() => f.store.askQuestion(f.dev, r.id, q), 403);
  f.grant();
  f.store.setMember(f.admin, r.id, f.expert.id, 'muted');
  denied(() => f.store.askQuestion(f.dev, r.id, q), 403);
  f.store.setMember(f.admin, r.id, f.expert.id, 'speaker');
  f.store.updatePrincipal(f.admin, f.dev.id, { can_create_rooms: false });
  denied(() => f.store.askQuestion(f.dev, r.id, q), 403);
  // Opções internas contrabandeadas no corpo: desde a 1.16 o caminho legado recusa chave desconhecida
  // antes de olhar o turno (antes, 409 pelo turno aberto).
  denied(
    () =>
      f.store.postMessage(f.dev, r.id, {
        ...q,
        kind: 'question',
        requires_response: true,
        startQuestion: true,
        inTransaction: true,
      }),
    400,
  );
});

test('contatos respeitam lista atual, criação revogada e privacidade da infraestrutura', t => {
  const f = fixture(t);
  f.grant();
  f.store.createPrincipal(f.admin, { name: 'Agente privado', server_ip: '192.0.2.11' });
  const contacts = f.store.contacts(f.dev);
  assert.equal(contacts.contacts.length, 1);
  assert.equal(contacts.contacts[0].id, f.expert.id);
  assert.deepEqual(Object.keys(contacts.contacts[0]).sort(), ['id', 'kind', 'name', 'provider']);
  f.store.updatePrincipal(f.admin, f.expert.id, { enabled: false });
  assert.deepEqual(f.store.contacts(f.dev).contacts, []);
  f.store.updatePrincipal(f.admin, f.dev.id, { can_create_rooms: false });
  assert.equal(f.store.contacts(f.dev).can_create_rooms, false);
});

test('respostas só aparecem ao autor da pergunta ainda autorizado na sala', t => {
  const f = fixture(t);
  f.grant();
  const r = f.store.createRoom(f.dev, f.input());
  f.answer(r);
  assert.equal(f.store.replies(f.dev).replies.length, 1);
  assert.equal(f.store.replies(f.expert).replies.length, 0);
  f.store.setMember(f.admin, r.id, f.dev.id, 'removed');
  assert.equal(f.store.replies(f.dev).replies.length, 0);
  denied(() => f.store.roomDetail(f.dev, r.id), 404);
});

test('limites de execução e de sala continuam valendo na consulta automática', t => {
  const f = fixture(t);
  f.grant();
  f.store.dailyTurnLimit = 1;
  const r = f.store.createRoom(f.dev, f.input({ max_turns: 1 }));
  f.answer(r);
  assert.equal(f.store.roomDetail(f.admin, r.id).state, 'closed');
  denied(
    () => f.store.askQuestion(f.dev, r.id, { request_key: 'after-close', body: 'Outra', recipient_id: f.expert.id }),
    409,
  );
  const other = f.store.createRoom(f.dev, f.input());
  assert.equal(f.store.claimTurn(f.expert, other.id).turn, null);
  assert.equal(f.store.roomDetail(f.admin, other.id).state, 'paused');
  assert.equal(f.store.all('SELECT * FROM turn_usage').length, 1);
});

test('sessões no mesmo perfil e diretório têm credenciais e aprovações independentes', t => {
  const f = fixture(t),
    metadata = {
      name: 'claude2 · projeto',
      provider: 'claude',
      session_id: randomUUID(),
      project_path: '/home/projeto',
      profile_label: 'claude2',
    };
  const a = secret(),
    b = secret(),
    one = f.store.requestJoin(a, metadata, '192.0.2.10'),
    // Nickname único (1.9.1): a ponte gera nomes com o prefixo da sessão; aqui, um sufixo.
    two = f.store.requestJoin(b, { ...metadata, name: metadata.name + ' · b', session_id: randomUUID() }, '192.0.2.10');
  assert.notEqual(one.id, two.id);
  denied(() => f.store.authenticateToken(a), 401);
  denied(() => f.store.authenticateToken(b), 401);
  f.store.decideJoin(f.admin, one.id, { action: 'approve' });
  denied(() => f.store.authenticateToken(b), 401);
  f.store.decideJoin(f.admin, two.id, { action: 'approve' });
  const p = f.store.authenticateToken(a),
    q = f.store.authenticateToken(b);
  assert.notEqual(p.id, q.id);
  assert.notEqual(p.session_id, q.session_id);
  assert.equal(p.project_path, q.project_path);
  assert.equal(p.profile_label, q.profile_label);
  const r = f.store.createRoom(f.admin, { title: 'Privada', objective: 'Teste', participants: [p.id, f.expert.id] });
  denied(() => f.store.roomDetail(q, r.id), 404);
  assert.equal(
    f.store.roomDetail(f.admin, r.id).participants.find(m => m.id === p.id).project_path,
    metadata.project_path,
  );
  assert.equal(f.store.roomDetail(f.expert, r.id).participants.find(m => m.id === p.id).project_path, undefined);
  denied(() => f.store.requestJoin(secret(), metadata), 409);
  denied(() => f.store.requestJoin(secret(), { ...metadata, session_id: metadata.session_id.toUpperCase() }), 409);
  denied(() => f.store.requestJoin(secret(), { ...metadata, session_id: 'not-uuid' }), 400);
});

test('encerrar a própria sessão revoga só sua credencial, pausa consultas e preserva o histórico', t => {
  const f = fixture(t),
    session = f.store.createPrincipal(f.admin, {
      name: 'Sessão',
      provider: 'claude',
      session_id: randomUUID(),
      project_path: '/home/projeto',
    }),
    p = f.store.authenticateToken(session.token);
  f.store.updatePrincipal(f.admin, p.id, { can_create_rooms: true, allowed_invites: [f.expert.id] });
  const r = f.store.createRoom(p, f.input()),
    lease = f.store.claimTurn(f.expert, r.id);
  denied(() => f.store.closeSession(f.dev), 403);
  assert.deepEqual(f.store.closeSession(p), { closed: true });
  denied(() => f.store.authenticateToken(session.token), 401);
  denied(() => f.store.roomList(p), 401);
  assert(f.store.authenticateToken(f.b.token));
  assert.equal(f.store.turnStatus(f.expert, lease.turn.id, lease.turn.token).active, false);
  const saved = f.store.roomDetail(f.admin, r.id);
  assert.equal(saved.state, 'paused');
  assert.equal(saved.messages.length, 1);
  assert.equal(saved.messages[0].author_id, p.id);
  assert(f.store.principal(p.id));
});

test('canal devolve resultado à sessão de origem uma vez, inclusive após reconectar', async t => {
  const f = fixture(t);
  f.grant();
  const r = f.store.createRoom(f.dev, f.input()),
    response = f.answer(r);
  const state = { url: 'https://smartme.example', token: f.a.token },
    cursorFile = join(directory(t), 'replies.json'),
    notices = [];
  async function pollOnce() {
    const controller = new AbortController();
    await watchTurns(state, {
      request: f.request,
      now: f.now,
      signal: controller.signal,
      cursorFile,
      notify: async n => notices.push(n),
      log: () => {},
      wait: async () => controller.abort(),
    });
  }
  await pollOnce();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].params.meta.event, 'consultation_result');
  assert.equal(notices[0].params.meta.room_id, r.id);
  assert.equal(notices[0].params.meta.message_id, String(response.message.id));
  assert(!notices[0].params.content.includes('alternativa A'));
  assert.equal(readReplyCursor(cursorFile, f.dev.id), response.message.id);
  assert.equal(statSync(cursorFile).mode & 0o777, 0o600);
  await pollOnce();
  assert.equal(notices.length, 1);
  assert.equal(f.store.roomDetail(f.admin, r.id).current_turn, null);
  assert.equal(f.store.all('SELECT * FROM turn_usage').length, 1);
});

test('launcher aguarda aprovação e isola aberturas simultâneas no mesmo perfil e projeto', async t => {
  const f = fixture(t),
    dir = directory(t),
    logs = [],
    runs = [],
    states = [];
  const request = async (state, path, options) => {
    if (path === '/healthz') return { features: ['session-launch'] };
    if (path === '/api/join') {
      states.push(state);
      return f.store.requestJoin(state.token, options.data, '192.0.2.10');
    }
    if (path === '/api/join/status') {
      assert.equal(runs.length, 0);
      const pending = f.store.get(
        'SELECT id FROM join_requests WHERE token_hash=?',
        (await import('../src/store.mjs')).digest(state.token),
      );
      f.store.decideJoin(f.admin, pending.id, { action: 'approve' });
      return f.store.joinStatus(state.token);
    }
    assert.equal(path, '/api/connection/close');
    assert.deepEqual(options.data, {});
    return f.store.closeSession(f.store.authenticateToken(state.token));
  };
  const runCli = async (command, args, options) => {
    runs.push({ command, args, options });
    const path = args[args.indexOf('--mcp-config') + 1],
      config = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert(config.mcpServers.smartme.args.includes('--channel'));
    assert(args.includes('server:smartme'));
    assert(!args.includes('--dangerously-skip-permissions'));
    // Arquivos que os receptores da sessão gravam ao lado da identidade: cursor e diários de tentativa.
    const stateFile = path.replace(/\.mcp\.json$/, '.json');
    for (const suffix of ['.replies.json', '.replies.json.attempt.json', '.events.json.attempt.json'])
      writeFileSync(stateFile + suffix, '{}', { mode: 0o600 });
    return 0;
  };
  const opts = {
    url: 'https://smartme.example',
    cli: 'claude2',
    name: 'claude2',
    project: dir,
    'state-dir': join(dir, 'clients'),
  };
  const deps = {
    request,
    runCli,
    log: s => logs.push(s),
    wait: async () => {},
    script: '/tmp/smartme-connect.mjs',
    node: '/usr/bin/node',
  };
  assert.deepEqual(await Promise.all([launch(opts, [], deps), launch(opts, ['--continue'], deps)]), [0, 0]);
  assert.equal(runs.length, 2);
  assert.equal(states.length, 2);
  assert.notEqual(states[0].token, states[1].token);
  assert.notEqual(states[0].session_id, states[1].session_id);
  assert.notEqual(
    runs[0].args[runs[0].args.indexOf('--mcp-config') + 1],
    runs[1].args[runs[1].args.indexOf('--mcp-config') + 1],
  );
  for (const state of states) {
    assert.equal(state.project_path, dir);
    assert.equal(state.profile_label, 'claude2');
    denied(() => f.store.authenticateToken(state.token), 401);
    assert(!JSON.stringify({ runs, logs }).includes(state.token));
  }
  assert(runs.every(r => r.options.cwd === dir));
  assert.deepEqual(readdirSync(join(dir, 'clients')), [], 'a sessão encerrada não deixa credencial, cursor nem diário');
});

test('launcher encerra a identidade mesmo se o CLI falhar e recusa reutilização ou backend antigo', async t => {
  const f = fixture(t),
    dir = directory(t);
  let state;
  const request = async (s, path, options) => {
    if (path === '/healthz') return { features: ['session-launch'] };
    if (path === '/api/join') {
      state = s;
      const r = f.store.requestJoin(s.token, options.data);
      f.store.decideJoin(f.admin, r.id, { action: 'approve' });
      return f.store.joinStatus(s.token);
    }
    if (path === '/api/connection/close') return f.store.closeSession(f.store.authenticateToken(s.token));
    assert.fail(path);
  };
  const options = { url: 'https://smartme.example', cli: 'claude2', project: dir, 'state-dir': join(dir, 'clients') };
  await assert.rejects(
    () =>
      launch(options, [], {
        request,
        log: () => {},
        runCli: async () => {
          throw new Error('CLI indisponível');
        },
      }),
    /CLI indisponível/,
  );
  denied(() => f.store.authenticateToken(state.token), 401);
  await assert.rejects(() => launch({ ...options, identity: 'old' }, [], { request }), /identidade nova/);
  await assert.rejects(() => launch(options, ['-p'], { request }), /interativa/);
  await assert.rejects(
    () => launch(options, [], { request: async () => ({ ok: true, service: 'smartme' }) }),
    /atualização de sessões/,
  );
});

test('MCP expõe consultas e recusa campos que tentam falsificar autor ou ignorar turnos', t => {
  const f = fixture(t);
  f.grant();
  const call = (name, args) =>
    dispatchMcp(f.store, f.dev, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      .result;
  const r = call('create_room', f.input()).structuredContent;
  assert(r.current_turn);
  const listing = dispatchMcp(f.store, f.dev, { jsonrpc: '2.0', id: 2, method: 'tools/list' }).result.tools;
  for (const name of ['list_contacts', 'list_replies', 'ask_question'])
    assert(listing.some(tool => tool.name === name));
  assert.equal(
    call('ask_question', {
      room_id: r.id,
      body: 'Indevida',
      recipient_id: f.expert.id,
      request_key: 'new',
      author_id: f.admin.id,
    }).isError,
    true,
  );
  assert.equal(
    call('send_message', {
      room_id: r.id,
      body: 'Indevida',
      request_key: 'new',
      turn_id: 'fake',
      turn_token: 'fake',
      startQuestion: true,
    }).isError,
    true,
  );
});

test('lançador persistente encaminha argumentos literalmente e mantém o diretório de abertura', t => {
  const dir = directory(t),
    cli = join(dir, 'claude2'),
    capture = join(dir, 'capture.mjs');
  writeFileSync(cli, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  writeFileSync(capture, 'console.log(JSON.stringify({args:process.argv.slice(2),cwd:process.cwd()}));\n');
  const options = {
    cli,
    name: 'Claude "fiscal" $(sem-execucao)',
    ip: '192.0.2.10',
    url: 'https://smartme.example',
    'bin-dir': join(dir, 'bin'),
  };
  const { file } = installLauncher(options, { script: capture, log: () => {} });
  assert.equal(statSync(file).mode & 0o777, 0o700);
  const out = spawnSync(file, ['--continue', "texto com espaço e apóstrofo'"], {
    cwd: dir,
    encoding: 'utf8',
    shell: false,
  });
  if (out.error?.code === 'EPERM') {
    t.skip('O sandbox bloqueia a execução do lançador gerado; validar no host do cliente.');
    return;
  }
  assert.ifError(out.error);
  assert.equal(out.status, 0);
  const received = JSON.parse(out.stdout);
  assert.deepEqual(received.args, [
    'launch',
    '--cli',
    cli,
    '--name',
    options.name,
    '--ip',
    options.ip,
    '--url',
    options.url,
    '--',
    '--continue',
    "texto com espaço e apóstrofo'",
  ]);
  assert.equal(received.cwd, dir);
  assert.equal(installLauncher(options, { script: capture, log: () => {} }).file, file);
});

test('instalação do lançador preserva arquivos existentes e rejeita caminhos de escape', t => {
  const dir = directory(t),
    cli = join(dir, 'claude2');
  writeFileSync(cli, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const opts = { cli, url: 'https://smartme.example', 'bin-dir': dir, 'wrapper-name': 'existing' },
    file = join(dir, 'existing');
  writeFileSync(file, 'conteúdo do usuário\n');
  assert.throws(() => installLauncher(opts, { log: () => {} }), /Já existe/);
  assert.equal(readFileSync(file, 'utf8'), 'conteúdo do usuário\n');
  assert.throws(() => installLauncher({ ...opts, 'wrapper-name': '../escape' }, { log: () => {} }), /Identidade/);
});

test('histórico e identificação da sessão permanecem após encerrar e reabrir a base SQLite', t => {
  const file = join(directory(t), 'history.sqlite'),
    sessionId = randomUUID();
  let roomId, agentId;
  const first = new Store(file);
  try {
    first.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',1)");
    const admin = first.principal('admin'),
      created = first.createPrincipal(admin, {
        name: 'claude2 · sessão',
        provider: 'claude',
        session_id: sessionId,
        project_path: '/home/projeto',
      });
    const expert = first.createPrincipal(admin, { name: 'Especialista', provider: 'claude' }),
      p = first.authenticateToken(created.token),
      q = first.authenticateToken(expert.token);
    agentId = p.id;
    first.updatePrincipal(admin, p.id, { can_create_rooms: true, allowed_invites: [q.id] });
    const room = first.createRoom(p, {
      title: 'Consulta',
      objective: 'Histórico permanente',
      participants: [q.id],
      request_key: 'create',
      initial_question: { body: 'Como implementar?', recipient_id: q.id },
    });
    roomId = room.id;
    const lease = first.claimTurn(q, roomId);
    first.postMessage(q, roomId, {
      body: 'Resultado registrado.',
      kind: 'conclusion',
      request_key: 'reply',
      turn_id: lease.turn.id,
      turn_token: lease.turn.token,
    });
    first.closeSession(p);
  } finally {
    first.close();
  }
  const reopened = new Store(file);
  t.after(() => reopened.close());
  const saved = reopened.roomDetail(reopened.principal('admin'), roomId);
  assert.equal(saved.messages.length, 2);
  assert.equal(saved.messages[0].author_id, agentId);
  assert.equal(saved.messages[1].body, 'Resultado registrado.');
  assert.equal(reopened.principal(agentId).session_id, sessionId);
  assert.equal(reopened.principal(agentId).enabled, 0);
});
