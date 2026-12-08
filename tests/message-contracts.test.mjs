import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import { Store, publicMessage, digest } from '../src/store.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { createHandler } from '../src/http.mjs';

function fixture(t, { disk = false } = {}) {
  let now = 1000000;
  const directory = mkdtempSync(join(tmpdir(), 'smartme-message-contracts-')),
    file = disk ? join(directory, 'test.sqlite') : ':memory:',
    store = new Store(file, { clock: () => now });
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
  const admin = store.principal('admin'),
    agents = ['Coordenador', 'Outro agente', 'Fora da sala'].map(name => {
      const created = store.createPrincipal(admin, { name, session_id: randomUUID() });
      return store.authenticateToken(created.token);
    });
  const [p, q, outside] = agents,
    reader = store.createPrincipal(
      admin,
      { name: 'Observador', kind: 'human', username: 'reader' },
      'fixture-password-hash',
    ),
    observer = store.principal(reader.participant.id);
  const room = (extra = {}, who = admin) =>
    store.createRoom(who, {
      title: 'Contrato da mensagem',
      objective: 'Síntese e pareceres rastreáveis',
      room_type: who.kind === 'agent' ? 'temporary' : 'fixed',
      participation_mode: 'open',
      limit_policy: 'time_only',
      participants: [p.id, q.id],
      max_turns: 50,
      max_chars: 200000,
      max_seconds: 3600,
      ...extra,
    });
  const post = (who, r, extra = {}) =>
    store.postMessage(who, r.id, { body: 'Publicação ' + randomUUID(), request_key: randomUUID(), ...extra });
  const claim = (who, r) => {
    post(admin, r, {
      body: 'Pergunta ' + randomUUID(),
      kind: 'question',
      requires_response: true,
      recipient_id: who.id,
    });
    return store.claimTurn(who, r.id).turn;
  };
  const call = (who, name, args = {}) =>
    dispatchMcp(store, who, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }).result;
  let service;
  const files = async () => {
    service ??= await createRoomFileService(store, { rootDir: join(directory, 'files') });
    store.fileService = service;
    return service;
  };
  const upload = async (r, { publish = true, text = 'Conteúdo revisado ' + randomUUID() } = {}) => {
    const service = await files(),
      bytes = Buffer.from(text),
      sha256 = createHash('sha256').update(bytes).digest('hex');
    const { upload } = service.beginUpload(admin, {
      room_id: r.id,
      name: 'entrega.txt',
      size_bytes: bytes.length,
      sha256,
      request_key: randomUUID(),
    });
    await service.receive(admin, upload.id, [bytes]);
    if (!publish) return { ...upload, state: 'ready' };
    return (await service.publish(admin, { upload_id: upload.id, request_key: randomUUID() })).file;
  };
  return {
    store,
    directory,
    file,
    admin,
    p,
    q,
    outside,
    observer,
    room,
    post,
    claim,
    call,
    files,
    upload,
    now: () => now,
    advance: ms => (now += ms),
  };
}
const denied = (fn, status) => assert.throws(fn, error => error.status === status);
const reviewFor = (file, extra = {}) => ({
  file_id: file.id,
  sha256: file.sha256,
  verdict: 'approved',
  read_complete: true,
  ...extra,
});

test('migração aditiva do banco8 preserva resumo, membros, credenciais, arquivos e mensagens', async t => {
  const f = fixture(t, { disk: true }),
    room = f.room();
  f.post(f.q, room, { kind: 'conclusion', body: 'Resumo anterior' });
  const file = await f.upload(room);
  const rooms = f.store.all('SELECT * FROM rooms'),
    messages = f.store.all('SELECT * FROM messages ORDER BY id'),
    members = f.store.all('SELECT * FROM members ORDER BY principal_id'),
    principals = f.store.all('SELECT * FROM principals ORDER BY id'),
    uploads = f.store.all('SELECT * FROM room_uploads');
  f.store.close();
  const legacy = new DatabaseSync(f.file);
  legacy.exec(
    'ALTER TABLE rooms DROP COLUMN coordinator_id; ALTER TABLE messages DROP COLUMN artifact_review; PRAGMA user_version=8;',
  );
  legacy.close();
  const upgraded = new Store(f.file, { clock: f.now });
  t.after(() => upgraded.close());
  assert(
    upgraded.get('PRAGMA user_version').user_version >= 8,
    'a migração não regride o marcador; a versão9 pertence à integração coordenada',
  );
  assert.deepEqual(upgraded.all('SELECT * FROM rooms'), rooms);
  assert.deepEqual(upgraded.all('SELECT * FROM messages ORDER BY id'), messages);
  assert.deepEqual(upgraded.all('SELECT * FROM members ORDER BY principal_id'), members);
  assert.deepEqual(upgraded.all('SELECT * FROM principals ORDER BY id'), principals);
  assert.deepEqual(upgraded.all('SELECT * FROM room_uploads'), uploads);
  const service = await createRoomFileService(upgraded, { rootDir: join(f.directory, 'files') });
  upgraded.fileService = service;
  assert.equal(service.getFile(upgraded.principal(f.p.id), file.id).file.sha256, file.sha256);
  assert.equal(upgraded.roomDetail(upgraded.principal(f.p.id), room.id).summary, 'Resumo anterior');
  assert.equal(upgraded.roomDetail(upgraded.principal(f.p.id), room.id).messages[0].artifact_review, null);
});

test('somente admin humano configura coordenador habilitado speaker; não concede ACL nem criação', t => {
  const f = fixture(t),
    room = f.room({ coordinator_id: f.p.id });
  assert.equal(room.coordinator_id, f.p.id);
  assert.equal(f.store.principal(f.p.id).can_create_rooms, 0);
  denied(() => f.store.configureRoom(f.p, room.id, { coordinator_id: null }), 403);
  denied(() => f.store.setMember(f.p, room.id, f.q.id, 'removed'), 403);
  f.store.setMember(f.admin, room.id, f.observer.id, 'observer');
  for (const id of [f.observer.id, f.outside.id, randomUUID()])
    denied(() => f.store.configureRoom(f.admin, room.id, { coordinator_id: id }), 400);
  f.store.setMember(f.admin, room.id, f.q.id, 'observer');
  denied(() => f.store.configureRoom(f.admin, room.id, { coordinator_id: f.q.id }), 400);
  denied(() => f.post(f.q, room, { kind: 'conclusion' }), 403);
  f.store.updatePrincipal(f.admin, f.p.id, { can_create_rooms: true, allowed_invites: [f.q.id] });
  const own = f.room({ room_type: 'temporary' }, f.p);
  denied(() => f.store.configureRoom(f.p, own.id, { coordinator_id: f.p.id }), 403);
  denied(() => f.room({ room_type: 'temporary', coordinator_id: null }, f.p), 403);
  const changed = f.store.configureRoom(f.admin, room.id, {
    coordinator_id: null,
    expected_revision: room.config_revision,
  });
  assert.equal(changed.coordinator_id, null);
  denied(
    () => f.store.configureRoom(f.admin, room.id, { coordinator_id: f.p.id, expected_revision: room.config_revision }),
    409,
  );
  assert.equal(
    f.store.get('SELECT role FROM members WHERE room_id=? AND principal_id=?', room.id, f.q.id).role,
    'observer',
  );
});

test('coordenador inválido na criação faz rollback completo sem alterar salas nem participantes', t => {
  const f = fixture(t),
    before = f.store.get('SELECT COUNT(*) AS n FROM rooms').n;
  for (const id of [f.outside.id, f.admin.id, randomUUID()]) denied(() => f.room({ coordinator_id: id }), 400);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM rooms').n, before);
  assert.equal(f.store.principal(f.outside.id).enabled, 1);
});

test('conclusão livre de outro speaker é publicada e resolve pedido sem substituir resumo coordenado', t => {
  const f = fixture(t),
    room = f.room({ coordinator_id: f.p.id });
  f.post(f.admin, room, { kind: 'conclusion', body: 'Síntese oficial' });
  const asked = f.post(f.admin, room, { requires_response: true, mentions: [f.q.id], body: 'Analise uma parte' }),
    reply = f.post(f.q, room, { kind: 'conclusion', body: 'Conclusão do subtópico', reply_to: asked.message.id });
  assert.equal(reply.message.kind, 'conclusion');
  assert.equal(
    f.store.get('SELECT state FROM response_requests WHERE id=?', asked.response_requests[0].id).state,
    'resolved',
  );
  assert.equal(f.store.roomDetail(f.q, room.id).summary, 'Síntese oficial');
  f.post(f.p, room, { kind: 'conclusion', body: 'Síntese do coordenador' });
  assert.equal(f.store.roomDetail(f.q, room.id).summary, 'Síntese do coordenador');
  f.post(f.admin, room, { kind: 'conclusion', body: 'Síntese administrativa' });
  assert.equal(f.store.roomDetail(f.q, room.id).summary, 'Síntese administrativa');
  const unassigned = f.room();
  f.post(f.q, unassigned, { kind: 'conclusion', body: 'Comportamento legado sem coordenador' });
  assert.equal(f.store.roomDetail(f.p, unassigned.id).summary, 'Comportamento legado sem coordenador');
});

test('proteção do resumo também funciona no legado sem bloquear conclusão/resolução do turno', t => {
  const f = fixture(t),
    room = f.room({ participation_mode: 'directed', limit_policy: 'bounded', coordinator_id: f.p.id });
  f.post(f.admin, room, { kind: 'conclusion', body: 'Oficial' });
  const q = f.claim(f.q, room);
  f.post(f.q, room, { kind: 'conclusion', body: 'Fechei só uma parte', turn_id: q.id, turn_token: q.token });
  assert.equal(f.store.get('SELECT state FROM turns WHERE id=?', q.id).state, 'completed');
  assert.equal(f.store.roomDetail(f.p, room.id).summary, 'Oficial');
  const p = f.claim(f.p, room);
  f.post(f.p, room, { kind: 'conclusion', body: 'Consolidação coordenada', turn_id: p.id, turn_token: p.token });
  assert.equal(f.store.roomDetail(f.q, room.id).summary, 'Consolidação coordenada');
  f.post(f.admin, room, { kind: 'conclusion', body: 'Consolidação manual do Chefe' });
  assert.equal(f.store.roomDetail(f.q, room.id).summary, 'Consolidação manual do Chefe');
});

test('perda de speaker limpa coordenador só na sala afetada, preserva resumo e invalida formulário antigo', async t => {
  for (const role of ['muted', 'observer', 'removed'])
    await t.test(role, t => {
      const f = fixture(t),
        a = f.room({ coordinator_id: f.p.id }),
        b = f.room({ coordinator_id: f.p.id });
      f.post(f.admin, a, { kind: 'conclusion', body: 'Preservar' });
      const revision = f.store.roomDetail(f.admin, a.id).config_revision;
      f.store.setMember(f.admin, a.id, f.p.id, role);
      const current = f.store.roomDetail(f.admin, a.id);
      assert.equal(current.coordinator_id, null);
      assert.equal(current.summary, 'Preservar');
      assert.equal(current.config_revision, revision + 1);
      assert.equal(f.store.roomDetail(f.admin, b.id).coordinator_id, f.p.id);
      denied(() => f.store.configureRoom(f.admin, a.id, { title: 'Aba antiga', expected_revision: revision }), 409);
      f.post(f.q, a, { kind: 'conclusion', body: 'Resumo disponível novamente' });
      assert.equal(f.store.roomDetail(f.q, a.id).summary, 'Resumo disponível novamente');
    });
});

test('desabilitar ou encerrar sessão legada limpa coordenação em todas as salas sem apagar resumo', async t => {
  for (const action of ['disable', 'close-session'])
    await t.test(action, t => {
      const f = fixture(t),
        a = f.room({ coordinator_id: f.p.id }),
        b = f.room({ coordinator_id: f.p.id });
      f.post(f.admin, a, { kind: 'conclusion', body: 'Síntese preservada' });
      if (action === 'disable') f.store.updatePrincipal(f.admin, f.p.id, { enabled: false });
      else f.store.closeSession(f.p);
      for (const room of [a, b]) assert.equal(f.store.roomDetail(f.admin, room.id).coordinator_id, null);
      assert.equal(f.store.roomDetail(f.admin, a.id).summary, 'Síntese preservada');
      assert.equal(f.store.roomDetail(f.admin, a.id).state, 'active');
      f.store.setMember(f.admin, a.id, f.p.id, 'removed');
      assert.equal(f.store.principal(f.p.id).enabled, 0);
      assert(f.store.get('SELECT 1 FROM members WHERE room_id=? AND principal_id=?', b.id, f.p.id));
    });
});

test('coordenador que deixou de estar ativo não trava resumo mesmo com referência antiga no banco', t => {
  const f = fixture(t),
    room = f.room({ coordinator_id: f.p.id });
  f.store.run('UPDATE principals SET enabled=0 WHERE id=?', f.p.id);
  f.post(f.q, room, { kind: 'conclusion', body: 'Não manter bloqueio por coordenador inativo' });
  assert.equal(f.store.roomDetail(f.q, room.id).summary, 'Não manter bloqueio por coordenador inativo');
});

test('parecer livre vincula arquivo/hash publicados, normaliza SHA e preserva declaração parcial', async t => {
  const f = fixture(t),
    room = f.room(),
    file = await f.upload(room),
    review = reviewFor(file, { sha256: file.sha256.toUpperCase(), read_complete: false }),
    input = { body: 'Parecer parcial', request_key: 'review-free', artifact_review: review };
  const first = f.post(f.q, room, input),
    retry = f.post(f.q, room, input);
  assert.equal(retry.duplicate, true);
  assert.deepEqual(retry.message, first.message);
  assert.deepEqual(first.message.artifact_review, reviewFor(file, { read_complete: false }));
  assert.equal(Object.hasOwn(first.message, 'fingerprint'), false);
  assert.deepEqual(
    JSON.parse(f.store.get('SELECT artifact_review FROM messages WHERE id=?', first.message.id).artifact_review),
    first.message.artifact_review,
  );
  for (const change of [
    { verdict: 'changes_requested' },
    { read_complete: true },
    { sha256: '0'.repeat(64) },
    { file_id: randomUUID() },
  ])
    denied(() => f.post(f.q, room, { ...input, artifact_review: { ...review, ...change } }), 409);
  const comment = f.post(f.p, room, { artifact_review: reviewFor(file, { verdict: 'comment' }) });
  assert.equal(comment.message.artifact_review.verdict, 'comment');
  assert.equal(
    f.store.roomDetail(f.p, room.id).messages.find(message => message.id === first.message.id).artifact_review
      .read_complete,
    false,
  );
});

test('parecer legado é idempotente após consumir lease e recusa trocar metadados com a mesma chave', async t => {
  const f = fixture(t),
    room = f.room({ participation_mode: 'directed', limit_policy: 'bounded' }),
    file = await f.upload(room),
    lease = f.claim(f.q, room);
  const input = {
    body: 'Parecer vinculado',
    request_key: 'legacy-review',
    turn_id: lease.id,
    turn_token: lease.token,
    artifact_review: reviewFor(file),
  };
  const first = f.post(f.q, room, input),
    retry = f.post(f.q, room, input);
  assert.deepEqual(first.message, retry.message);
  assert.equal(retry.duplicate, true);
  assert.equal(first.message.artifact_review.file_id, file.id);
  assert.equal(f.store.get('SELECT state FROM turns WHERE id=?', lease.id).state, 'completed');
  for (const change of [
    { verdict: 'comment' },
    { read_complete: false },
    { sha256: 'f'.repeat(64) },
    { file_id: randomUUID() },
  ])
    denied(() => f.post(f.q, room, { ...input, artifact_review: { ...input.artifact_review, ...change } }), 409);
  f.store.configureRoom(f.admin, room.id, { participation_mode: 'open', limit_policy: 'time_only' });
  assert.deepEqual(
    f.post(f.q, room, input).message,
    first.message,
    'retry legado após conversão continua a mesma operação',
  );
});

test('fingerprint livre anterior e retry sem fingerprint legado continuam válidos; adicionar parecer não altera mensagem antiga', async t => {
  const f = fixture(t),
    free = f.room(),
    legacy = f.room({ participation_mode: 'directed', limit_policy: 'bounded' }),
    file = await f.upload(legacy);
  const input = { body: 'Compatível', request_key: 'old-free', notify: 'none' },
    freeMessage = f.post(f.p, free, input).message;
  assert.equal(
    f.store.get('SELECT fingerprint FROM messages WHERE id=?', freeMessage.id).fingerprint,
    digest(JSON.stringify([free.id, input.body, 'message', false, 'none', [], null, null, null])),
  );
  f.store.configureRoom(f.admin, free.id, { participation_mode: 'directed', limit_policy: 'bounded' });
  assert.equal(f.post(f.p, free, input).message.id, freeMessage.id);
  const lease = f.claim(f.q, legacy),
    oldInput = { body: 'Mensagem antiga', request_key: 'old-legacy', turn_id: lease.id, turn_token: lease.token },
    old = f.post(f.q, legacy, oldInput).message;
  f.store.run('UPDATE messages SET fingerprint=NULL WHERE id=?', old.id);
  assert.equal(f.post(f.q, legacy, oldInput).duplicate, true);
  denied(() => f.post(f.q, legacy, { ...oldInput, artifact_review: reviewFor(file) }), 409);
  denied(() => f.post(f.q, legacy, { ...oldInput, body: 'Alteração tardia' }), 409);
});

test('arquivo de outra sala, ready ou desconhecido é404; hash incorreto409 não consome turno nem altera resumo', async t => {
  const f = fixture(t),
    room = f.room({ participation_mode: 'directed', limit_policy: 'bounded', coordinator_id: f.p.id }),
    other = f.room(),
    file = await f.upload(room),
    foreign = await f.upload(other),
    ready = await f.upload(room, { publish: false }),
    lease = f.claim(f.q, room);
  const before = f.store.get('SELECT COUNT(*) AS n FROM messages').n,
    input = { turn_id: lease.id, turn_token: lease.token, artifact_review: reviewFor(file) };
  for (const bad of [
    reviewFor(foreign),
    reviewFor({ ...ready, id: ready.file_id }),
    reviewFor({ ...file, id: randomUUID() }),
  ])
    denied(() => f.post(f.q, room, { ...input, artifact_review: bad }), 404);
  denied(() => f.post(f.q, room, { ...input, artifact_review: reviewFor(file, { sha256: 'a'.repeat(64) }) }), 409);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM messages').n, before);
  assert.equal(f.store.get('SELECT state FROM turns WHERE id=?', lease.id).state, 'running');
  assert.equal(f.store.roomDetail(f.p, room.id).summary, '');
  const service = f.store.fileService;
  f.store.fileService = null;
  denied(() => f.post(f.q, room, input), 503);
  f.store.fileService = service;
});

test('parser de entrada exige objeto estrito, hash válido e booleano explícito', async t => {
  const f = fixture(t),
    room = f.room(),
    file = await f.upload(room),
    valid = reviewFor(file);
  const bad = [
    null,
    [],
    {},
    JSON.stringify(valid),
    { ...valid, unknown: 'não expor' },
    { ...valid, sha256: 'xyz' },
    { ...valid, read_complete: 'true' },
    { ...valid, read_complete: 0 },
    { ...valid, verdict: 'accepted' },
    Object.fromEntries(Object.entries(valid).filter(([key]) => key !== 'read_complete')),
  ];
  const before = f.store.get('SELECT COUNT(*) AS n FROM messages').n;
  for (const review of bad) denied(() => f.post(f.q, room, { artifact_review: review }), 400);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM messages').n, before);
  const object = Object.create(valid);
  denied(() => f.post(f.q, room, { artifact_review: object }), 400);
});

test('metadado persistido corrompido vira null sem esconder erro de parser no restante da mensagem', async t => {
  const f = fixture(t),
    room = f.room(),
    file = await f.upload(room),
    message = f.post(f.q, room, { artifact_review: reviewFor(file) }).message;
  for (const invalid of [
    '{',
    '[]',
    'null',
    '{"file_id":"x"}',
    JSON.stringify({ ...reviewFor(file), read_complete: 'false' }),
    JSON.stringify({ ...reviewFor(file), extra: 'não expor' }),
  ]) {
    f.store.run('UPDATE messages SET artifact_review=? WHERE id=?', invalid, message.id);
    const returned = f.store.roomDetail(f.p, room.id).messages.find(m => m.id === message.id);
    assert.equal(returned.artifact_review, null);
    assert.equal(returned.body, message.body);
  }
  assert.throws(
    () => publicMessage({ id: 1, body: 'Mensagem', mentions: 'JSON inválido', artifact_review: '{' }),
    SyntaxError,
  );
});

class Response extends Writable {
  constructor() {
    super();
    this.statusCode = 200;
    this.headers = {};
    this.parts = [];
  }
  setHeader(key, value) {
    this.headers[key.toLowerCase()] = value;
  }
  writeHead(status, headers = {}) {
    this.statusCode = status;
    for (const [key, value] of Object.entries(headers)) this.setHeader(key, value);
    return this;
  }
  _write(chunk, encoding, callback) {
    this.parts.push(Buffer.from(chunk));
    callback();
  }
}
async function http(handler, path, { method = 'GET', auth, data } = {}) {
  const req = new PassThrough();
  Object.assign(req, {
    method,
    url: path,
    headers: { ...auth, ...(data === undefined ? {} : { 'content-type': 'application/json' }) },
    socket: { remoteAddress: '127.0.0.1' },
  });
  const res = new Response(),
    finished = new Promise(resolve => res.once('finish', resolve));
  req.end(data === undefined ? undefined : JSON.stringify(data));
  await handler(req, res);
  await finished;
  return { status: res.statusCode, body: JSON.parse(Buffer.concat(res.parts).toString()) };
}

test('contratos HTTP/MCP expõem parecer estruturado e coordenador anulável sem elevar agentes ou observadores', async t => {
  const f = fixture(t),
    room = f.room({ coordinator_id: f.p.id }),
    file = await f.upload(room),
    handler = createHandler(f.store, {
      origin: 'https://smartme.example',
      publicDir: fileURLToPath(new URL('../public', import.meta.url)),
    });
  f.store.setMember(f.admin, room.id, f.observer.id, 'observer');
  const auth = who => {
      const s = f.store.addSession(who);
      return { cookie: '__Host-smartme_session=' + s.token, 'x-csrf-token': s.csrf };
    },
    admin = auth(f.admin),
    observer = auth(f.observer);
  const posted = await http(handler, '/api/rooms/' + room.id + '/messages', {
    method: 'POST',
    auth: admin,
    data: { body: 'Parecer HTTP', request_key: 'http-review', artifact_review: reviewFor(file) },
  });
  assert.equal(posted.status, 201);
  assert.deepEqual(posted.body.message.artifact_review, reviewFor(file));
  const deniedPost = await http(handler, '/api/rooms/' + room.id + '/messages', {
    method: 'POST',
    auth: observer,
    data: { body: 'Sem autoridade', request_key: 'observer-review', artifact_review: reviewFor(file) },
  });
  assert.equal(deniedPost.status, 403);
  const cleared = await http(handler, '/api/rooms/' + room.id, {
    method: 'PATCH',
    auth: admin,
    data: { coordinator_id: null },
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.coordinator_id, null);
  const tools = dispatchMcp(f.store, f.q, { jsonrpc: '2.0', id: 1, method: 'tools/list' }).result.tools;
  assert.deepEqual(tools.find(t => t.name === 'configure_room').inputSchema.properties.coordinator_id.type, [
    'string',
    'null',
  ]);
  const reviewSchema = tools.find(t => t.name === 'send_message').inputSchema.properties.artifact_review;
  assert(reviewSchema.required.includes('read_complete'));
  assert(reviewSchema.properties.verdict.enum.includes('comment'));
  assert.equal(f.call(f.q, 'configure_room', { room_id: room.id, coordinator_id: f.q.id }).isError, true);
  assert.equal(f.call(f.admin, 'configure_room', { room_id: room.id, coordinator_id: f.p.id }).isError, undefined);
  assert.equal(
    f.call(f.admin, 'configure_room', { room_id: room.id, coordinator_id: null }).structuredContent.coordinator_id,
    null,
  );
  assert.equal(
    f.call(f.admin, 'configure_room', { room_id: room.id, coordinator_id: 42 }).structuredContent.error.expected_type,
    'string',
  );
  const mcp = f.call(f.q, 'send_message', {
    room_id: room.id,
    body: 'Parecer MCP',
    request_key: 'mcp-review',
    artifact_review: reviewFor(file, { verdict: 'comment', read_complete: false }),
  });
  assert.equal(mcp.structuredContent.message.artifact_review.read_complete, false);
  const bad = f.call(f.q, 'send_message', {
    room_id: room.id,
    body: 'Inválido',
    request_key: 'bad-review',
    artifact_review: reviewFor(file, { read_complete: 'true' }),
  });
  assert.equal(bad.structuredContent.error.field, 'arguments.artifact_review.read_complete');
});
