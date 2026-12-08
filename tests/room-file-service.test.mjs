import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { AppError, Store } from '../src/store.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function fixture(t, options = {}) {
  let now = 1000000;
  const directory = await mkdtemp(join(tmpdir(), 'smartme-file-service-')),
    store = new Store(':memory:', { clock: () => now });
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Chefe','human','admin',?)", now);
  const admin = store.principal('admin'),
    a = store.createPrincipal(admin, { name: 'Agente A', provider: 'codex' }),
    b = store.createPrincipal(admin, { name: 'Agente B', provider: 'codex' }),
    c = store.createPrincipal(admin, { name: 'Agente C', provider: 'codex' });
  const p = store.authenticateToken(a.token),
    q = store.authenticateToken(b.token),
    outsider = store.authenticateToken(c.token);
  const room = store.createRoom(admin, {
    title: 'Arquivos',
    objective: 'Transferir entregas',
    participants: [p.id, q.id],
    participation_mode: 'open',
    limit_policy: 'time_only',
    max_seconds: 1800,
  });
  const files = await createRoomFileService(store, { rootDir: directory, ...options });
  const begin = (who = admin, bytes = Buffer.from('entrega de teste'), extra = {}) =>
    files.beginUpload(who, {
      room_id: room.id,
      name: 'entrega.txt',
      size_bytes: bytes.length,
      sha256: hash(bytes),
      request_key: randomUUID(),
      ...extra,
    });
  const prepare = async (who = admin, bytes = Buffer.from('entrega de teste'), extra = {}) => {
    const upload = begin(who, bytes, extra).upload;
    await files.receive(who, upload.id, [bytes]);
    return upload;
  };
  const publish = async (bytes = Buffer.from('entrega de teste'), extra = {}) => {
    const upload = await prepare(admin, bytes, extra);
    return files.publish(admin, { upload_id: upload.id, request_key: randomUUID() });
  };
  return { store, files, admin, p, q, outsider, room, begin, prepare, publish, advance: ms => (now += ms) };
}
test('begin é idempotente antes dos bytes e reserva quota uma única vez', async t => {
  const f = await fixture(t, { roomQuotaBytes: 8 }),
    bytes = Buffer.from('12345678'),
    key = randomUUID();
  const first = f.begin(f.admin, bytes, { request_key: key }),
    again = f.begin(f.admin, bytes, { request_key: key });
  assert.equal(again.duplicate, true);
  assert.equal(again.upload.id, first.upload.id);
  assert.equal(f.store.get('SELECT SUM(size_bytes) AS n FROM room_uploads WHERE reserved=1').n, 8);
  assert.throws(
    () => f.begin(f.admin, Buffer.from('outro'), { request_key: key }),
    e => e.status === 409,
  );
  assert.throws(
    () => f.begin(f.admin, Buffer.from('x')),
    e => e.status === 413,
  );
});
test('publicação é mensagem única com bytes verificados; retry preserva arquivo e quota', async t => {
  const f = await fixture(t),
    bytes = Buffer.from([0, 255, 1, 128]),
    upload = await f.prepare(f.admin, bytes, { name: 'entrega.bin' }),
    key = randomUUID();
  const published = await f.files.publish(f.admin, { upload_id: upload.id, request_key: key });
  const again = await f.files.publish(f.admin, { upload_id: upload.id, request_key: key });
  assert.equal(again.duplicate, true);
  assert.equal(again.file.id, published.file.id);
  assert.equal(f.store.get('SELECT count(*) AS n FROM messages').n, 1);
  const download = await f.files.download(f.q, published.file.id),
    chunks = [];
  for await (const chunk of download.stream) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), bytes);
  assert.equal(published.file.sha256, hash(bytes));
  assert.equal(
    f.files.decorateRoom(f.q, f.store.roomDetail(f.q, f.room.id)).messages[0].files[0].id,
    published.file.id,
  );
});
test('observador/terceiro não publica; leitura exige membership atual e token vigente', async t => {
  const f = await fixture(t),
    published = await f.publish();
  f.store.setMember(f.admin, f.room.id, f.q.id, 'observer');
  assert.equal(f.files.listFiles(f.q, f.room.id).files.length, 1);
  assert.throws(
    () => f.begin(f.q),
    e => e.status === 403,
  );
  assert.throws(
    () => f.files.getFile(f.outsider, published.file.id),
    e => e.status === 404,
  );
  f.store.setMember(f.admin, f.room.id, f.q.id, 'removed');
  await assert.rejects(f.files.download(f.q, published.file.id), e => e.status === 404);
  f.store.rotateToken(f.admin, f.p.id);
  assert.throws(
    () => f.files.getFile(f.p, published.file.id),
    e => e.status === 401,
  );
});
test('revogação durante upload impede publicação e libera somente a reserva que limpou', async t => {
  const f = await fixture(t),
    bytes = Buffer.from('abc'),
    upload = f.begin(f.p, bytes).upload,
    source = new PassThrough();
  const receiving = f.files.receive(f.p, upload.id, source);
  source.write(bytes.subarray(0, 1));
  f.store.setMember(f.admin, f.room.id, f.p.id, 'observer');
  source.end(bytes.subarray(1));
  await assert.rejects(receiving, e => e.status === 403);
  assert.equal(f.store.get('SELECT state FROM room_uploads WHERE id=?', upload.id).state, 'failed');
  assert.equal(f.store.get('SELECT reserved FROM room_uploads WHERE id=?', upload.id).reserved, 0);
  assert.equal(f.store.get('SELECT count(*) AS n FROM messages').n, 0);
});
test('queda após commit de blob permite concluir uma publicação sem duplicar reserva', async t => {
  const f = await fixture(t),
    upload = await f.prepare(),
    row = f.store.get('SELECT * FROM room_uploads WHERE id=?', upload.id);
  await f.files.storage.commit({
    stageId: row.stage_id,
    fileId: row.file_id,
    expectedBytes: row.size_bytes,
    expectedSha256: row.sha256,
  });
  const restarted = await createRoomFileService(f.store, { storage: f.files.storage });
  const result = await restarted.publish(f.admin, { upload_id: upload.id, request_key: 'same-publication' });
  assert.equal(result.file.id, upload.file_id);
  assert.equal(f.store.get('SELECT count(*) AS n FROM messages').n, 1);
  await restarted.cleanup();
  assert.equal(f.store.get('SELECT SUM(size_bytes) AS n FROM room_uploads WHERE reserved=1').n, row.size_bytes);
  assert.equal((await restarted.storage.inspect({ fileId: row.file_id })).sha256, row.sha256);
});
test('texto é paginado por bytes UTF-8, cursor preso à versão e limite16KiB', async t => {
  const f = await fixture(t),
    text = 'ação 🧩 '.repeat(4000),
    bytes = Buffer.from(text),
    published = await f.publish(bytes, { name: 'entrega.md' });
  let cursor,
    joined = '',
    calls = 0;
  do {
    const part = await f.files.readText(f.q, {
      file_id: published.file.id,
      max_bytes: 4096,
      ...(cursor ? { cursor } : {}),
    });
    assert(part.bytes_read <= 4096);
    joined += part.text;
    cursor = part.next_cursor;
    calls++;
  } while (cursor);
  assert.equal(joined, text);
  assert(calls > 1);
  await assert.rejects(f.files.readText(f.q, { file_id: published.file.id, max_bytes: 16385 }), e => e.status === 400);
  const other = await f.publish(Buffer.from('outro'), { name: 'outra.txt' }),
    first = await f.files.readText(f.q, { file_id: published.file.id, max_bytes: 4 });
  await assert.rejects(
    f.files.readText(f.q, { file_id: other.file.id, cursor: first.next_cursor }),
    e => e.status === 400,
  );
  const binary = await f.publish(Buffer.from([0, 1, 2]), { name: 'fake.txt' });
  await assert.rejects(f.files.readText(f.q, { file_id: binary.file.id }), e => e.status === 415);
});
test('blob apagado do disco: readText responde como download, AppError 404 "Arquivo não encontrado."', async t => {
  const f = await fixture(t),
    published = await f.publish(Buffer.from('texto publicado'), { name: 'entrega.md' }),
    missing = e => e instanceof AppError && e.status === 404 && e.message === 'Arquivo não encontrado.';
  await f.files.storage.remove({ fileId: published.file.id });
  await assert.rejects(f.files.download(f.q, published.file.id), missing);
  await assert.rejects(f.files.readText(f.q, { file_id: published.file.id }), missing);
  // O cursor é conferido antes do armazenamento e mantém a própria recusa.
  await assert.rejects(
    f.files.readText(f.q, { file_id: published.file.id, cursor: '%%%' }),
    e => e instanceof AppError && e.status === 400 && e.message === 'Cursor de texto inválido.',
  );
});
test('TTL limpa apenas staging expirado, preserva arquivo publicado e mantém reserva até limpar', async t => {
  const f = await fixture(t, { uploadTtlMs: 100 }),
    published = await f.publish(),
    pending = f.begin().upload;
  f.advance(101);
  assert.equal(f.files.getUpload(f.admin, pending.id).upload.state, 'expired');
  assert.equal(f.store.get('SELECT reserved FROM room_uploads WHERE id=?', pending.id).reserved, 1);
  await f.files.cleanup();
  assert.equal(f.store.get('SELECT reserved FROM room_uploads WHERE id=?', pending.id).reserved, 0);
  assert.equal(f.files.getFile(f.q, published.file.id).file.id, published.file.id);
});
