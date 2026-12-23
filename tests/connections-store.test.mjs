import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, secret } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const denied = (fn, status) => assert.throws(fn, error => error.status === status);
const rejects = (fn, status) => assert.rejects(fn, error => error.status === status);

function fixture(t, { disk = false } = {}) {
  let now = 1700000000000;
  const directory = mkdtempSync(join(tmpdir(), 'smartme-connections-store-'));
  const database = disk ? join(directory, 'test.sqlite') : ':memory:';
  const store = new Store(database, { clock: () => now });
  t.after(() => {
    try {
      store.close();
    } catch {
      // limpeza best-effort: o teste pode já ter fechado o store
    }
    rmSync(directory, { recursive: true, force: true });
  });
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Chefe','human','admin','admin',?)",
    now,
  );
  const admin = store.principal('admin');
  const durable = store.createPrincipal(admin, {
    name: 'Participante permanente',
    provider: 'codex',
    identity_mode: 'durable',
  }).participant;
  const created = store.createPrincipal(admin, { name: 'Agente legado', session_id: randomUUID() });
  const legacy = store.authenticateToken(created.token);
  const reader = store.createPrincipal(
    admin,
    { kind: 'human', name: 'Leitor', username: 'reader' },
    'fixture-password-hash',
  ).participant;
  const room = (extra = {}) =>
    store.createRoom(admin, {
      title: 'Escopo ' + randomUUID(),
      objective: 'Verificação independente de conexões',
      room_type: 'fixed',
      participation_mode: 'open',
      limit_policy: 'time_only',
      participants: [durable.id, legacy.id],
      ...extra,
    });
  const a = room(),
    b = room(),
    outside = room({ participants: [legacy.id] });
  const request = (extra = {}) => {
    const token = secret(),
      input = {
        principal_id: durable.id,
        session_id: randomUUID(),
        client_kind: 'codex',
        server_name: 'fixture',
        project_path: '/fixture/project',
        profile_label: 'isolado',
        ...extra,
      };
    return { token, input, request: store.requestConnection(token, input, '127.0.0.1') };
  };
  const approve = (
    enrolled,
    rooms = [
      { room_id: a.id, role: 'speaker' },
      { room_id: b.id, role: 'observer' },
    ],
  ) => {
    const decision = store.decideConnectionRequest(admin, enrolled.request.id, { action: 'approve', rooms });
    return { ...enrolled, connection: decision.connection, p: store.authenticateToken(enrolled.token) };
  };
  const connect = rooms => approve(request(), rooms);
  const post = (who, r, input = {}) =>
    store.postMessage(who, r.id, {
      body: 'Publicação ' + randomUUID(),
      request_key: randomUUID(),
      notify: 'none',
      ...input,
    });
  const question = (r = a, recipient = durable.id, who = admin) =>
    post(who, r, {
      body: 'Pergunta ' + randomUUID(),
      mentions: [recipient],
      notify: 'mentioned',
      requires_response: true,
    });
  const route = (connection, r = a) =>
    store.setConnectionRoute(admin, { room_id: r.id, principal_id: durable.id, connection_id: connection?.id ?? null });
  const call = async (p, name, args = {}) =>
    (await dispatchMcp(store, p, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))
      .result;
  let service;
  const files = async () => {
    service ??= await createRoomFileService(store, { rootDir: join(directory, 'files') });
    store.fileService = service;
    return service;
  };
  const stage = async (
    p,
    r = a,
    { bytes = Buffer.from('Conteúdo ' + randomUUID()), request_key: requestKey = randomUUID() } = {},
  ) => {
    const filesService = await files(),
      input = {
        room_id: r.id,
        name: 'entrega.txt',
        size_bytes: bytes.length,
        sha256: hash(bytes),
        request_key: requestKey,
      };
    const { upload } = filesService.beginUpload(p, input);
    await filesService.receive(p, upload.id, [bytes]);
    return { upload, input, bytes };
  };
  const publish = async (p, r = a) => {
    const { upload, bytes } = await stage(p, r),
      published = await service.publish(p, { upload_id: upload.id, request_key: randomUUID() });
    return { ...published, bytes };
  };
  return {
    store,
    admin,
    durable,
    legacy,
    legacyToken: created.token,
    reader,
    a,
    b,
    outside,
    directory,
    database,
    room,
    request,
    approve,
    connect,
    post,
    question,
    route,
    call,
    files,
    stage,
    publish,
    now: () => now,
    advance: ms => (now += ms),
  };
}

test('conversão é explícita, recusa trabalho pendente e invalida token/cache legados sem perder autoria ou vínculo', t => {
  const f = fixture(t),
    historical = f.post(f.legacy, f.a, { body: 'Autoria anterior' });
  const pending = f.question(f.a, f.legacy.id);
  denied(() => f.store.updatePrincipal(f.admin, f.legacy.id, { identity_mode: 'durable' }), 409);
  assert.equal(f.store.whoami(f.legacy).identity_mode, 'session');
  f.store.dismissResponseRequest(f.legacy, { response_request_id: pending.response_requests[0].id });
  const beforeMembers = f.store.all('SELECT * FROM members WHERE principal_id=? ORDER BY room_id', f.legacy.id);
  const converted = f.store.updatePrincipal(f.admin, f.legacy.id, { identity_mode: 'durable' });
  assert.equal(converted.id, f.legacy.id);
  assert.equal(converted.identity_mode, 'durable');
  assert.equal(f.store.principal(f.legacy.id).token_hash, null);
  denied(() => f.store.authenticateToken(f.legacyToken), 401);
  denied(() => f.store.whoami(f.legacy), 401);
  denied(() => f.store.whoami(f.store.principal(f.legacy.id)), 401);
  assert.deepEqual(
    f.store.all('SELECT * FROM members WHERE principal_id=? ORDER BY room_id', f.legacy.id),
    beforeMembers,
  );
  assert.equal(
    f.store.roomDetail(f.admin, f.a.id).messages.find(m => m.id === historical.message.id).author_id,
    f.legacy.id,
  );
  denied(() => f.store.updatePrincipal(f.admin, f.legacy.id, { identity_mode: 'session' }), 409);
  denied(() => f.store.rotateToken(f.admin, f.legacy.id), 409);
  const enrolled = f.request({ principal_id: f.legacy.id });
  const c = f.approve(enrolled, [{ room_id: f.a.id, role: 'speaker' }]);
  assert.equal(c.p.id, f.legacy.id);
  assert.equal(f.store.whoami(c.p).connection.id, c.connection.id);
});

test('conversão não abandona bytes em preparação: pending/receiving/ready bloqueiam; publicado preserva leitura na nova conexão', async t => {
  const f = fixture(t),
    files = await f.files(),
    bytes = Buffer.from('Arquivo em preparação'),
    sha256 = hash(bytes);
  const { upload } = files.beginUpload(f.legacy, {
    room_id: f.a.id,
    name: 'conversao.txt',
    size_bytes: bytes.length,
    sha256,
    request_key: 'conversion-draft',
  });
  const convert = () => f.store.updatePrincipal(f.admin, f.legacy.id, { identity_mode: 'durable' });
  assert.equal(files.getUpload(f.legacy, upload.id).upload.state, 'pending');
  denied(convert, 409);
  let notifyStarted, release;
  const started = new Promise(resolve => (notifyStarted = resolve)),
    gate = new Promise(resolve => (release = resolve));
  const source = (async function* () {
    notifyStarted();
    await gate;
    yield bytes;
  })();
  const receiving = files.receive(f.legacy, upload.id, source);
  try {
    await started;
    assert.equal(files.getUpload(f.legacy, upload.id).upload.state, 'receiving');
    denied(convert, 409);
  } finally {
    release();
  }
  await receiving;
  assert.equal(files.getUpload(f.legacy, upload.id).upload.state, 'ready');
  denied(convert, 409);
  const published = await files.publish(f.legacy, {
    upload_id: upload.id,
    request_key: 'conversion-published',
    notify: 'none',
  });
  assert.equal(convert().identity_mode, 'durable');
  denied(() => f.store.whoami(f.legacy), 401);
  const c = f.approve(f.request({ principal_id: f.legacy.id }), [{ room_id: f.a.id, role: 'speaker' }]);
  assert.equal((await files.readText(c.p, { file_id: published.file.id })).text, bytes.toString());
  assert.equal(files.getFile(c.p, published.file.id).file.author_id, f.legacy.id);
});

test('rascunho já expirado não bloqueia conversão nem é herdado pela nova conexão', async t => {
  const f = fixture(t),
    staged = await f.stage(f.legacy);
  f.advance(15 * 60000 + 1);
  assert.equal(f.store.updatePrincipal(f.admin, f.legacy.id, { identity_mode: 'durable' }).identity_mode, 'durable');
  const c = f.approve(f.request({ principal_id: f.legacy.id }), [{ room_id: f.a.id, role: 'speaker' }]),
    files = await f.files();
  denied(() => files.getUpload(c.p, staged.upload.id), 404);
  assert.equal(
    f.store.get('SELECT author_connection_id FROM room_uploads WHERE id=?', staged.upload.id).author_connection_id,
    null,
  );
});

test('participante permanente não tem credencial global e associação não concede novos membros nem amplia papel', t => {
  const f = fixture(t),
    count = f.store.get('SELECT COUNT(*) n FROM principals').n;
  assert.equal(f.store.principal(f.durable.id).token_hash, null);
  denied(() => f.store.whoami(f.store.principal(f.durable.id)), 401);
  denied(() => f.store.requestConnection(secret(), { principal_id: f.reader.id, session_id: randomUUID() }), 404);
  const e = f.request();
  denied(() => f.store.authenticateToken(e.token), 401);
  denied(() => f.store.decideConnectionRequest(f.legacy, e.request.id, { action: 'approve', rooms: [] }), 403);
  denied(
    () =>
      f.store.decideConnectionRequest(f.admin, e.request.id, {
        action: 'approve',
        rooms: [{ room_id: f.outside.id, role: 'speaker' }],
      }),
    409,
  );
  assert.equal(f.store.get('SELECT COUNT(*) n FROM principal_connections').n, 0);
  f.store.setMember(f.admin, f.b.id, f.durable.id, 'observer');
  denied(
    () =>
      f.store.decideConnectionRequest(f.admin, e.request.id, {
        action: 'approve',
        rooms: [{ room_id: f.b.id, role: 'speaker' }],
      }),
    403,
  );
  const c = f.approve(e, [
    { room_id: f.a.id, role: 'speaker' },
    { room_id: f.b.id, role: 'observer' },
  ]);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM principals').n, count);
  assert.deepEqual(f.store.requestConnection(e.token, e.input), f.store.connectionRequestStatus(e.token));
  assert.equal(
    f.store.decideConnectionRequest(f.admin, e.request.id, {
      action: 'approve',
      rooms: [...c.connection.rooms].reverse(),
    }).duplicate,
    true,
  );
  denied(() => f.store.decideConnectionRequest(f.admin, e.request.id, { action: 'approve', rooms: [] }), 409);
  denied(() => f.store.requestConnection(e.token, { ...e.input, profile_label: 'outra conversa' }), 409);
  denied(() => f.store.requestConnection(secret(), e.input), 409);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM members WHERE principal_id=?', f.durable.id).n, 2);
  assert.equal(c.p.credential_kind, 'control');
});

test('escopo é interseção atual, observer não vira speaker por promoção do participante e remoção alcança contextos já autenticados', async t => {
  const f = fixture(t),
    c = f.connect();
  f.store.setMember(f.admin, f.outside.id, f.durable.id, 'speaker');
  f.post(f.admin, f.outside, { body: 'Contexto fora do escopo', notify: 'room' });
  assert.deepEqual(new Set(f.store.roomList(c.p).map(r => r.id)), new Set([f.a.id, f.b.id]));
  denied(() => f.store.roomDetail(c.p, f.outside.id), 404);
  assert.equal(f.store.roomDetail(c.p, f.b.id).permissions.can_send_message, false);
  denied(() => f.post(c.p, f.b), 403);
  assert(!f.store.events(c.p, 0).some(e => e.room_id === f.outside.id));
  assert(!f.store.inbox(c.p, 0).notifications.some(e => e.room_id === f.outside.id));
  f.store.updatePrincipal(f.admin, f.durable.id, {
    can_contact: true,
    can_create_rooms: true,
    allowed_invites: [f.legacy.id],
  });
  for (const [name, args] of [
    ['list_direct_contacts', {}],
    ['list_contacts', {}],
    ['list_invitations', {}],
    ['set_nickname', { name: 'Outro nome' }],
    ['configure_room', { room_id: f.a.id, title: 'Proibido' }],
  ])
    assert.equal((await f.call(c.p, name, args)).isError, true, name);
  f.store.setMember(f.admin, f.a.id, f.durable.id, 'observer');
  denied(() => f.post(c.p, f.a), 403);
  assert.equal(f.store.roomDetail(c.p, f.a.id).permissions.can_send_message, false);
  f.store.setMember(f.admin, f.a.id, f.durable.id, 'removed');
  denied(() => f.store.roomDetail(c.p, f.a.id), 404);
  assert(!f.store.roomList(c.p).some(r => r.id === f.a.id));
  assert.equal(f.store.whoami(c.p).connection.id, c.connection.id);
});

test('listen possui identidade mínima, não lê corpo/Files nem executa e rotação/TTL invalida também o contexto em memória', async t => {
  const f = fixture(t),
    c = f.connect();
  f.post(f.admin, f.a, { body: 'Texto privado de sala' });
  const issued = f.store.issueListenCredential(c.p),
    listen = f.store.authenticateToken(issued.token),
    who = f.store.whoami(listen);
  assert.equal(issued.expires_at - f.now(), 300000);
  assert.equal(who.connection.credential_kind, 'listen');
  assert(!Object.hasOwn(who, 'allowed_invites'));
  assert(!Object.hasOwn(who.connection, 'rooms'));
  assert(!Object.hasOwn(who.connection, 'project_path'));
  const tools = dispatchMcp(f.store, listen, { jsonrpc: '2.0', id: 1, method: 'tools/list' }).result.tools;
  assert.deepEqual(
    tools.map(tool => tool.name),
    ['whoami'],
  );
  for (const [name, args] of [
    ['get_room', { room_id: f.a.id }],
    ['list_rooms', {}],
    ['list_response_requests', {}],
    ['claim_turn', {}],
    [
      'set_room_activity',
      {
        room_id: f.a.id,
        generation: randomUUID(),
        activity_id: randomUUID(),
        seq: 1,
        action: 'start',
        phase: 'working',
      },
    ],
  ])
    assert.equal((await f.call(listen, name, args)).isError, true, name);
  const files = await f.files();
  denied(() => files.listFiles(listen, f.a.id), 403);
  denied(() => f.store.issueListenCredential(listen), 403);
  denied(() => f.store.closeSession(listen), 403);
  const rotated = f.store.issueListenCredential(c.p);
  denied(() => f.store.whoami(listen), 401);
  denied(() => f.store.authenticateToken(issued.token), 401);
  const fresh = f.store.authenticateToken(rotated.token);
  assert.equal(f.store.whoami(fresh).id, f.durable.id);
  f.advance(300000);
  denied(() => f.store.authenticateToken(rotated.token), 401);
  denied(() => f.store.whoami(fresh), 401);
  assert.equal(f.store.whoami(c.p).id, f.durable.id);
});

test('rota afeta só futuros pedidos, não há escolha implícita e irmã não reivindica/publica/dispensa execução alheia', t => {
  const f = fixture(t),
    a = f.connect(),
    b = f.connect([{ room_id: f.a.id, role: 'speaker' }]);
  const unassigned = f.question().response_requests[0];
  assert.equal(unassigned.target_connection_id, null);
  assert.equal(f.store.claimTurn(a.p, f.a.id).turn, null);
  assert.equal(f.store.claimTurn(b.p, f.a.id).turn, null);
  denied(() => f.store.dismissResponseRequest(a.p, { response_request_id: unassigned.id }), 409);
  f.route(a.connection);
  const qa = f.question(),
    ra = qa.response_requests[0];
  f.route(b.connection);
  const qb = f.question(),
    rb = qb.response_requests[0];
  assert.equal(ra.target_connection_id, a.connection.id);
  assert.equal(rb.target_connection_id, b.connection.id);
  assert.equal(
    f.store.get('SELECT target_connection_id FROM response_requests WHERE id=?', unassigned.id).target_connection_id,
    null,
  );
  assert.equal(f.store.claimTurn(b.p, f.a.id, { responseRequestId: ra.id }).turn, null);
  const job = f.store.claimTurn(a.p, f.a.id, { responseRequestId: ra.id, includeContext: false }).turn;
  assert(job.token);
  assert.equal(job.target_connection_id, a.connection.id);
  assert.equal(job.target_generation, a.connection.generation);
  denied(() => f.store.turnStatus(b.p, job.id, job.token), 409);
  denied(() => f.store.dismissResponseRequest(b.p, { response_request_id: ra.id, turn_token: job.token }), 409);
  denied(() => f.post(b.p, f.a, { turn_id: job.id, turn_token: job.token }), 409);
  denied(() => f.post(b.p, f.a, { reply_to: qa.message.id }), 409);
  f.store.assignExecutionConnection(f.admin, { response_request_id: unassigned.id, connection_id: b.connection.id });
  denied(
    () => f.store.assignExecutionConnection(f.admin, { response_request_id: ra.id, connection_id: b.connection.id }),
    409,
  );
  const answer = f.post(a.p, f.a, {
    body: 'Resposta da conexão que começou',
    turn_id: job.id,
    turn_token: job.token,
    request_key: 'original-response',
  });
  assert.equal(answer.message.reply_to, qa.message.id);
  assert.equal(f.store.get('SELECT state FROM response_requests WHERE id=?', ra.id).state, 'resolved');
  assert.equal(f.store.get('SELECT state FROM response_requests WHERE id=?', rb.id).state, 'pending');
  assert.deepEqual(
    f.store
      .inbox(b.p, 999999)
      .notifications.filter(n => n.event === 'response_requested')
      .map(n => n.response_request_id)
      .sort(),
    [unassigned.id, rb.id].sort(),
  );
});

test('licença e publicação legadas também são exclusivas da conexão vinculada', t => {
  const f = fixture(t),
    room = f.room({ participation_mode: 'directed', limit_policy: 'bounded' });
  const a = f.connect([{ room_id: room.id, role: 'speaker' }]),
    b = f.connect([{ room_id: room.id, role: 'speaker' }]);
  f.route(a.connection, room);
  const q = f.post(f.admin, room, { requires_response: true, recipient_id: f.durable.id, body: 'Pergunta dirigida' });
  const pending = f.store.get('SELECT * FROM turns WHERE request_message_id=?', q.message.id);
  assert.equal(pending.target_connection_id, a.connection.id);
  f.route(b.connection, room);
  assert.equal(f.store.claimTurn(b.p, room.id).turn, null);
  const job = f.store.claimTurn(a.p, room.id).turn;
  assert(job.token);
  assert.equal(f.store.roomDetail(a.p, room.id).permissions.can_send_message, true);
  assert.equal(
    f.store.roomDetail(b.p, room.id).permissions.can_send_message,
    false,
    'licença da irmã não torna B elegível para publicar no legado',
  );
  denied(() => f.post(b.p, room, { turn_id: job.id, turn_token: job.token }), 409);
  denied(() => f.store.failTurn(b.p, job.id, job.token, 'Não é meu trabalho'), 409);
  const input = {
    body: 'Conclusão vinculada',
    kind: 'conclusion',
    request_key: 'legacy-response',
    turn_id: job.id,
    turn_token: job.token,
  };
  const first = f.post(a.p, room, input);
  assert.equal(first.message.reply_to, q.message.id);
  assert.equal(f.post(a.p, room, input).duplicate, true);
  denied(() => f.post(b.p, room, input), 409);
  assert.equal(f.store.get('SELECT state FROM turns WHERE id=?', job.id).state, 'completed');
});

test('idempotência de envio preserva ACK perdido só na conexão e geração originais', t => {
  const f = fixture(t),
    a = f.connect(),
    b = f.connect([{ room_id: f.a.id, role: 'speaker' }]);
  const input = { body: 'Operação da conversa A', request_key: 'same-local-key', notify: 'none' },
    first = f.post(a.p, f.a, input);
  assert.deepEqual(f.post(a.p, f.a, input).message, first.message);
  denied(() => f.post(b.p, f.a, input), 409);
  denied(() => f.post(a.p, f.a, { ...input, body: 'Conteúdo alterado' }), 409);
  const row = f.store.get(
    'SELECT author_connection_id,author_connection_generation FROM messages WHERE id=?',
    first.message.id,
  );
  assert.equal(row.author_connection_id, a.connection.id);
  assert.equal(row.author_connection_generation, a.connection.generation);
  assert.equal(
    f.store.get('SELECT COUNT(*) n FROM messages WHERE author_id=? AND request_key=?', f.durable.id, input.request_key)
      .n,
    1,
  );
  f.store.run('UPDATE principal_connections SET generation=generation+1 WHERE id=?', a.connection.id);
  denied(() => f.post(a.p, f.a, input), 401);
  const newContext = f.store.authenticateToken(a.token);
  denied(() => f.post(newContext, f.a, input), 409);
});

for (const mode of ['livre', 'legado convertido em livre'])
  test('resposta tardia preserva conexão e geração do pedido já resolvido: ' + mode, t => {
    const f = fixture(t),
      legacy = mode !== 'livre',
      room = legacy ? f.room({ participation_mode: 'directed', limit_policy: 'bounded' }) : f.a;
    const a = f.connect([{ room_id: room.id, role: 'speaker' }]),
      b = f.connect([{ room_id: room.id, role: 'speaker' }]);
    f.route(a.connection, room);
    const question = legacy
      ? f.post(f.admin, room, { body: 'Pedido dirigido', requires_response: true, recipient_id: f.durable.id })
      : f.question(room);
    const job = f.store.claimTurn(a.p, room.id).turn;
    assert(job.token);
    const first = f.post(a.p, room, {
      body: 'Resposta original da conexão A',
      request_key: 'completed-bound-response',
      turn_id: job.id,
      turn_token: job.token,
    });
    const request = legacy
      ? f.store.get('SELECT * FROM turns WHERE id=?', job.id)
      : f.store.get('SELECT * FROM response_requests WHERE id=?', job.id);
    assert.equal(request.state, legacy ? 'completed' : 'resolved');
    if (legacy) f.store.configureRoom(f.admin, room.id, { participation_mode: 'open', limit_policy: 'time_only' });
    f.route(b.connection, room);
    const before = f.store.get('SELECT COUNT(*) n FROM messages WHERE room_id=?', room.id).n;
    denied(() => f.post(b.p, room, { body: 'Tentativa tardia da irmã B', reply_to: question.message.id }), 409);
    assert.equal(f.store.get('SELECT COUNT(*) n FROM messages WHERE room_id=?', room.id).n, before);
    const followup = f.post(a.p, room, { body: 'Complemento da execução original', reply_to: question.message.id });
    assert.equal(followup.message.reply_to, question.message.id);
    if (!legacy)
      assert.equal(
        f.store.get('SELECT reply_message_id FROM response_requests WHERE id=?', job.id).reply_message_id,
        first.message.id,
        'complemento não substitui a resolução original',
      );
    const ordinary = f.post(f.admin, room, { body: 'Discussão sem pedido de execução' });
    assert.equal(
      f.post(b.p, room, { body: 'Contribuição livre da outra conexão', reply_to: ordinary.message.id }).message
        .reply_to,
      ordinary.message.id,
    );
    f.store.run('UPDATE principal_connections SET generation=generation+1 WHERE id=?', a.connection.id);
    const newer = f.store.authenticateToken(a.token);
    denied(
      () => f.post(newer, room, { body: 'Geração nova não herda resposta concluída', reply_to: question.message.id }),
      409,
    );
  });

test('fechar conexão interrompe apenas seus jobs/sinais e conserva irmã, coordenador, histórico e membros', t => {
  const f = fixture(t),
    a = f.connect(),
    b = f.connect([{ room_id: f.a.id, role: 'speaker' }]);
  f.store.configureRoom(f.admin, f.a.id, { coordinator_id: f.durable.id });
  f.route(a.connection);
  const qa = f.question(),
    ja = f.store.claimTurn(a.p, f.a.id, { responseRequestId: qa.response_requests[0].id }).turn;
  f.route(b.connection);
  const qb = f.question(),
    jb = f.store.claimTurn(b.p, f.a.id, { responseRequestId: qb.response_requests[0].id }).turn;
  const generation = f.store.activitySignals.snapshot(a.p, f.a.id).generation;
  const signal = () => ({
    room_id: f.a.id,
    generation,
    activity_id: randomUUID(),
    seq: 1,
    action: 'start',
    phase: 'working',
  });
  const sa = signal(a.p),
    sb = signal(b.p);
  f.store.activitySignals.update(a.p, sa);
  f.store.activitySignals.update(b.p, sb);
  f.store.activitySignals.reportCapability(a.p, { support: 'adapter' });
  f.store.activitySignals.reportCapability(b.p, { support: 'none' });
  const before = f.store.all('SELECT * FROM members WHERE principal_id=? ORDER BY room_id', f.durable.id);
  f.store.closeSession(a.p);
  denied(() => f.store.whoami(a.p), 401);
  denied(() => f.post(a.p, f.a, { turn_id: ja.id, turn_token: ja.token }), 401);
  assert.equal(f.store.principal(f.durable.id).enabled, 1);
  assert.deepEqual(f.store.all('SELECT * FROM members WHERE principal_id=? ORDER BY room_id', f.durable.id), before);
  assert.equal(f.store.roomDetail(f.admin, f.a.id).coordinator_id, f.durable.id);
  assert.equal(f.store.roomDetail(f.admin, f.a.id).state, 'active');
  const request = f.store.get('SELECT * FROM response_requests WHERE id=?', ja.id);
  assert.equal(request.state, 'pending');
  assert.equal(request.execution_state, 'interrupted');
  assert.equal(request.lease_hash, null);
  assert.equal(f.store.turnStatus(b.p, jb.id, jb.token).active, true);
  const snapshot = f.store.activitySignals.snapshot(f.admin, f.a.id);
  assert.deepEqual(
    snapshot.activities.map(s => s.activity_id),
    [sb.activity_id],
  );
  assert(snapshot.capabilities.some(c => c.connection_id === b.connection.id && c.support === 'none'));
  assert(!snapshot.capabilities.some(c => c.connection_id === a.connection.id));
  assert.equal(f.store.claimTurn(b.p, f.a.id, { responseRequestId: ja.id }).turn, null);
  const answer = f.post(b.p, f.a, {
    body: 'Coordenador na irmã preservada',
    kind: 'conclusion',
    turn_id: jb.id,
    turn_token: jb.token,
  });
  assert.equal(f.store.roomDetail(f.admin, f.a.id).summary, answer.message.body);
});

test('desabilitar e reabilitar participante não ressuscita credenciais, pedidos ou rotas de conexões antigas', t => {
  const f = fixture(t),
    a = f.connect(),
    b = f.connect();
  f.route(a.connection);
  const asked = f.question(),
    job = f.store.claimTurn(a.p, f.a.id, { responseRequestId: asked.response_requests[0].id }).turn;
  const listen = f.store.issueListenCredential(b.p),
    cachedListen = f.store.authenticateToken(listen.token);
  f.store.updatePrincipal(f.admin, f.durable.id, { enabled: false });
  for (const p of [a.p, b.p, cachedListen]) denied(() => f.store.whoami(p), 401);
  f.store.updatePrincipal(f.admin, f.durable.id, { enabled: true });
  for (const token of [a.token, b.token, listen.token]) denied(() => f.store.authenticateToken(token), 401);
  for (const p of [a.p, b.p, cachedListen]) denied(() => f.store.whoami(p), 401);
  assert.equal(f.store.get('SELECT state FROM response_requests WHERE id=?', job.id).state, 'dismissed');
  const fresh = f.connect();
  assert.equal(f.store.whoami(fresh.p).enabled, true);
  assert.equal(f.store.connections.target(f.a.id, f.durable.id), null);
  assert.equal(f.store.get('SELECT COUNT(*) n FROM members WHERE principal_id=?', f.durable.id).n, 2);
});

test('presença distingue duas conexões/transportes, TTL de declaração e metadados visíveis só na sala pertinente', t => {
  const f = fixture(t),
    a = f.connect(),
    b = f.connect([{ room_id: f.b.id, role: 'speaker' }]);
  f.store.observeConnectionTransport(a.p, 'open');
  f.store.observeConnectionTransport(a.p, 'open');
  f.store.observeConnectionTransport(b.p, 'open');
  f.store.connectionHeartbeat(a.p, { runtime: 'busy' });
  f.store.observeConnectionTransport(a.p, 'close');
  const views = f.store.connectionPresence(f.durable.id, f.a.id);
  assert.deepEqual(
    views.map(v => v.id),
    [a.connection.id],
  );
  assert(views.every(v => v.rooms.every(r => r.room_id === f.a.id)));
  assert(!JSON.stringify(views).includes('/fixture/project'));
  assert.equal(views[0].presence.transport.connections, 1);
  assert.equal(views[0].presence.runtime.state, 'busy');
  f.advance(150000);
  assert.equal(f.store.connectionPresence(f.durable.id, f.a.id)[0].presence.runtime.state, 'unknown');
  assert.equal(f.store.connectionPresence(f.durable.id, f.a.id)[0].presence.transport.connected, true);
  f.store.revokeConnection(f.admin, a.connection.id);
  assert.equal(f.store.connectionPresence(f.durable.id, f.a.id)[0].presence.transport.connected, false);
  assert.equal(f.store.whoami(b.p).connection.state, 'active');
});

test('capability/sinal pertencem à conexão e irmã sem suporte não apaga adaptador nem sua execução', t => {
  const f = fixture(t),
    a = f.connect(),
    b = f.connect([{ room_id: f.a.id, role: 'speaker' }]);
  const signals = f.store.activitySignals,
    generation = signals.snapshot(a.p, f.a.id).generation;
  signals.reportCapability(a.p, { support: 'adapter' });
  signals.reportCapability(b.p, { support: 'none' });
  assert.equal(f.store.whoami(a.p).activity.support, 'adapter');
  assert.equal(f.store.whoami(b.p).activity.support, 'none');
  const input = () => ({
      room_id: f.a.id,
      generation,
      activity_id: randomUUID(),
      seq: 1,
      action: 'start',
      phase: 'working',
    }),
    sa = input(),
    sb = input();
  signals.update(a.p, sa);
  signals.update(b.p, sb);
  let snapshot = signals.snapshot(f.admin, f.a.id);
  assert.deepEqual(
    new Set(snapshot.activities.map(signal => signal.connection_id)),
    new Set([a.connection.id, b.connection.id]),
  );
  denied(() => signals.update(b.p, { ...sa, seq: 2, action: 'end' }), 409);
  denied(() => signals.snapshot(a.p, f.outside.id), 404);
  denied(() => signals.update(b.p, { ...input(), room_id: f.b.id }), 404);
  assert.deepEqual(signals.rooms(b.p), [f.a.id]);
  f.store.closeSession(b.p);
  snapshot = signals.snapshot(a.p, f.a.id);
  assert.deepEqual(
    snapshot.activities.map(signal => signal.activity_id),
    [sa.activity_id],
  );
  assert.equal(snapshot.capabilities.find(c => c.connection_id === a.connection.id).support, 'adapter');
  assert(!snapshot.capabilities.some(c => c.connection_id === b.connection.id));
  signals.update(a.p, { ...sa, seq: 2, action: 'renew' });
  assert.equal(signals.snapshot(f.admin, f.a.id).activities[0].seq, 2);
});

test('Files isola rascunhos da irmã, preserva retry próprio e libera só arquivos já publicados conforme ACL atual', async t => {
  const f = fixture(t),
    a = f.connect(),
    b = f.connect([{ room_id: f.a.id, role: 'speaker' }]),
    files = await f.files();
  const staged = await f.stage(a.p),
    input = {
      upload_id: staged.upload.id,
      request_key: 'file-operation',
      body: 'Entrega da conexão A',
      notify: 'none',
    };
  assert.equal(files.beginUpload(a.p, staged.input).duplicate, true);
  denied(() => files.beginUpload(b.p, staged.input), 409);
  denied(() => files.getUpload(b.p, staged.upload.id), 404);
  await rejects(() => files.publish(b.p, input), 404);
  const first = await files.publish(a.p, input),
    again = await files.publish(a.p, input);
  assert.equal(again.duplicate, true);
  assert.deepEqual(again.message, first.message);
  assert.equal(files.getFile(b.p, first.file.id).file.sha256, hash(staged.bytes));
  const read = await files.readText(b.p, { file_id: first.file.id });
  assert.equal(read.text, staged.bytes.toString());
  const foreign = await f.publish(f.admin, f.outside);
  denied(() => files.getFile(a.p, foreign.file.id), 404);
  f.store.setMember(f.admin, f.a.id, f.durable.id, 'removed');
  denied(() => files.getFile(a.p, first.file.id), 404);
  denied(() => files.listFiles(b.p, f.a.id), 404);
});

test('Files revalida revogação depois de commit sem admitir publicação tardia ou transferir staging à irmã', async t => {
  const f = fixture(t),
    a = f.connect(),
    b = f.connect([{ room_id: f.a.id, role: 'speaker' }]),
    files = await f.files();
  const staged = await f.stage(a.p),
    commit = files.storage.commit.bind(files.storage),
    before = f.store.get('SELECT COUNT(*) n FROM messages').n;
  files.storage.commit = async input => {
    const out = await commit(input);
    f.store.revokeConnection(f.admin, a.connection.id);
    return out;
  };
  await rejects(() => files.publish(a.p, { upload_id: staged.upload.id, request_key: 'late-file' }), 401);
  assert.equal(f.store.get('SELECT state FROM room_uploads WHERE id=?', staged.upload.id).state, 'ready');
  assert.equal(f.store.get('SELECT COUNT(*) n FROM messages').n, before);
  denied(() => files.getUpload(b.p, staged.upload.id), 404);
  assert.equal(f.store.whoami(b.p).connection.state, 'active');
});

test('parecer sob conexão segue sala/arquivo/hash e conclusão só atualiza resumo do coordenador sem ampliar ACL', async t => {
  const f = fixture(t),
    a = f.connect(),
    b = f.connect([{ room_id: f.b.id, role: 'speaker' }]),
    published = await f.publish(f.admin, f.a);
  f.store.configureRoom(f.admin, f.a.id, { coordinator_id: f.durable.id });
  const review = {
    file_id: published.file.id,
    sha256: published.file.sha256,
    verdict: 'comment',
    read_complete: false,
  };
  const input = {
    room_id: f.a.id,
    body: 'Leitura parcial declarada',
    kind: 'conclusion',
    request_key: 'connection-review',
    artifact_review: review,
    notify: 'none',
  };
  const out = await f.call(a.p, 'send_message', input);
  assert.equal(out.isError, undefined);
  assert.deepEqual(out.structuredContent.message.artifact_review, review);
  assert.equal(f.store.roomDetail(a.p, f.a.id).summary, input.body);
  const deniedReview = await f.call(b.p, 'send_message', { ...input, request_key: 'outside-review' });
  assert.equal(deniedReview.isError, true);
  f.post(f.legacy, f.a, { kind: 'conclusion', body: 'Conclusão de outro autor' });
  assert.equal(f.store.roomDetail(a.p, f.a.id).summary, input.body);
  f.store.closeSession(a.p);
  assert.equal(f.store.roomDetail(f.admin, f.a.id).coordinator_id, f.durable.id);
});

test('parecer legado da conexão exige a própria licença e hash válido antes de consumir trabalho', async t => {
  const f = fixture(t),
    room = f.room({ participation_mode: 'directed', limit_policy: 'bounded', coordinator_id: f.durable.id });
  const a = f.connect([{ room_id: room.id, role: 'speaker' }]),
    b = f.connect([{ room_id: room.id, role: 'speaker' }]),
    published = await f.publish(f.admin, room);
  f.route(a.connection, room);
  f.post(f.admin, room, {
    body: 'Revisar entrega',
    kind: 'question',
    requires_response: true,
    recipient_id: f.durable.id,
  });
  const job = f.store.claimTurn(a.p, room.id).turn,
    review = {
      file_id: published.file.id,
      sha256: published.file.sha256,
      verdict: 'changes_requested',
      read_complete: true,
    };
  const input = {
    room_id: room.id,
    body: 'Parecer da execução',
    kind: 'conclusion',
    request_key: 'legacy-connection-review',
    turn_id: job.id,
    turn_token: job.token,
    artifact_review: review,
  };
  assert.equal((await f.call(b.p, 'send_message', input)).isError, true);
  assert.equal(
    (await f.call(a.p, 'send_message', { ...input, artifact_review: { ...review, sha256: '0'.repeat(64) } })).isError,
    true,
  );
  assert.equal(f.store.turnStatus(a.p, job.id, job.token).active, true);
  const first = await f.call(a.p, 'send_message', input);
  assert.equal(first.isError, undefined);
  assert.deepEqual(first.structuredContent.message.artifact_review, review);
  assert.deepEqual(
    (await f.call(a.p, 'send_message', input)).structuredContent.message,
    first.structuredContent.message,
  );
  assert.equal(f.store.roomDetail(f.admin, room.id).summary, input.body);
  assert.equal(f.store.get('SELECT state FROM turns WHERE id=?', job.id).state, 'completed');
});

test('resultado de consulta retorna à conexão autora mesmo após trocar a rota dos pedidos futuros', t => {
  const f = fixture(t),
    a = f.connect(),
    b = f.connect([{ room_id: f.a.id, role: 'speaker' }]);
  f.route(a.connection);
  const original = f.question(f.a, f.legacy.id, a.p);
  f.route(b.connection);
  const reply = f.post(f.legacy, f.a, {
    body: 'Resultado da consulta iniciada por A',
    reply_to: original.message.id,
    notify: 'room',
  });
  assert.deepEqual(
    f.store.replies(a.p, 0).replies.map(message => message.id),
    [reply.message.id],
  );
  assert.deepEqual(f.store.replies(b.p, 0).replies, []);
  const result = f.store.inbox(a.p, 0).notifications.filter(n => n.event === 'consultation_result');
  assert.deepEqual(
    result.map(n => n.message_id),
    [reply.message.id],
  );
  assert(
    !f.store.inbox(b.p, 0).notifications.some(n => n.message_id === reply.message.id),
    'resultado para A não deve virar despertar informativo na irmã B',
  );
  const explicitlyMentioned = f.post(f.legacy, f.a, {
    body: 'Nova chamada ao participante',
    reply_to: original.message.id,
    mentions: [f.durable.id],
    notify: 'mentioned',
  });
  assert(
    f.store
      .inbox(b.p, 0)
      .notifications.some(n => n.message_id === explicitlyMentioned.message.id && n.event === 'mention'),
  );
  const followup = f.post(f.legacy, f.a, {
    body: 'Pedido novo apesar do reply_to antigo',
    reply_to: original.message.id,
    mentions: [f.durable.id],
    notify: 'mentioned',
    requires_response: true,
  });
  assert.equal(followup.response_requests[0].target_connection_id, b.connection.id);
  assert(
    f.store
      .inbox(b.p, 0)
      .notifications.some(n => n.message_id === followup.message.id && n.event === 'response_requested'),
  );
  assert(
    !f.store
      .inbox(a.p, 0)
      .notifications.some(n => n.message_id === followup.message.id && n.event === 'response_requested'),
  );
});

test('nova geração da conexão não herda resultados de consultas da geração anterior', t => {
  const f = fixture(t),
    a = f.connect();
  f.route(a.connection);
  const original = f.question(f.a, f.legacy.id, a.p);
  f.store.run('UPDATE principal_connections SET generation=generation+1 WHERE id=?', a.connection.id);
  const current = f.store.authenticateToken(a.token);
  const late = f.post(f.legacy, f.a, {
    body: 'Resposta tardia para a geração anterior',
    reply_to: original.message.id,
    notify: 'room',
  });
  denied(() => f.store.replies(a.p, 0), 401);
  assert.deepEqual(f.store.replies(current, 0).replies, []);
  assert(!f.store.inbox(current, 0).notifications.some(notice => notice.event === 'consultation_result'));
  // A geração que perguntou não recebe mais: com rota na geração nova, a resposta chega como menção.
  f.route(a.connection);
  assert.deepEqual(
    f.store.inbox(current, 0).notifications.map(notice => [notice.event, notice.message_id]),
    [['mention', late.message.id]],
  );
});

test('banco reiniciado conserva associação, escopo e binding sem fabricar presença ou credencial global', t => {
  const f = fixture(t, { disk: true }),
    a = f.connect();
  f.route(a.connection);
  const request = f.question().response_requests[0];
  f.store.observeConnectionTransport(a.p, 'open');
  f.store.connectionHeartbeat(a.p, { runtime: 'busy' });
  f.store.close();
  const restored = new Store(f.database, { clock: f.now });
  t.after(() => restored.close());
  const p = restored.authenticateToken(a.token),
    who = restored.whoami(p);
  assert.equal(who.connection.id, a.connection.id);
  assert.equal(who.connection.presence.transport.connected, false);
  assert.equal(restored.principal(f.durable.id).token_hash, null);
  assert.deepEqual(
    restored
      .roomList(p)
      .map(r => r.id)
      .sort(),
    [f.a.id, f.b.id].sort(),
  );
  assert.equal(
    restored.get('SELECT target_connection_id FROM response_requests WHERE id=?', request.id).target_connection_id,
    a.connection.id,
  );
  const job = restored.claimTurn(p, f.a.id, { responseRequestId: request.id }).turn;
  assert.equal(job.target_connection_id, a.connection.id);
  assert(job.expires_at > f.now());
});

test('1.28 (B30): o último acesso da conexão vai à base no máximo uma vez por minuto, e na hora quando o IP muda', t => {
  const f = fixture(t),
    a = f.connect(),
    seen = () => ({
      ...f.store.get('SELECT connected_ip,last_seen_at FROM principal_connections WHERE id=?', a.connection.id),
    });
  const start = f.now();
  f.store.recordConnection(a.p, '203.0.113.1');
  assert.deepEqual(seen(), { connected_ip: '203.0.113.1', last_seen_at: start });
  // Chamadas MCP e sinais do canal dentro do mesmo minuto não gravam.
  f.advance(30000);
  f.store.recordConnection(a.p, '203.0.113.1');
  f.store.observeConnectionTransport(a.p, 'open');
  for (let index = 0; index < 5; index++) f.store.observeConnectionTransport(a.p, 'signal');
  assert.deepEqual(seen(), { connected_ip: '203.0.113.1', last_seen_at: start });
  // Troca de IP grava na hora; o sinal sem IP não apaga o IP gravado.
  f.store.recordConnection(a.p, '203.0.113.2');
  assert.deepEqual(seen(), { connected_ip: '203.0.113.2', last_seen_at: start + 30000 });
  // Passado o minuto, o sinal do canal volta a gravar o acesso (sem tocar no IP), e a chamada seguinte não.
  f.advance(60000);
  f.store.observeConnectionTransport(a.p, 'signal');
  assert.deepEqual(seen(), { connected_ip: '203.0.113.2', last_seen_at: start + 90000 });
  f.advance(1000);
  f.store.recordConnection(a.p, '203.0.113.2');
  assert.deepEqual(seen(), { connected_ip: '203.0.113.2', last_seen_at: start + 90000 });
});
