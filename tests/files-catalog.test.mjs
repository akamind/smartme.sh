import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { createHandler } from '../src/http.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
async function fixture(t, options = {}) {
  let now = 1000000;
  const directory = await mkdtemp(join(tmpdir(), 'smartme-files-catalog-')),
    store = new Store(':memory:', { clock: () => now });
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", now);
  const admin = store.principal('admin'),
    aa = store.createPrincipal(admin, { name: 'Autor' }),
    bb = store.createPrincipal(admin, { name: 'Leitor' }),
    p = store.authenticateToken(aa.token),
    q = store.authenticateToken(bb.token);
  const room = store.createRoom(admin, {
    title: 'Catálogo',
    objective: 'Encontrar entregas antigas',
    participants: [p.id, q.id],
    participation_mode: 'open',
    limit_policy: 'time_only',
  });
  const files = await createRoomFileService(store, { rootDir: directory, ...options });
  store.fileService = files;
  // Fixture de metadados já publicados: o catálogo não abre os blobs, cobertos pelos testes de transferência.
  const seed = (count, roomId = room.id) =>
    store.tx(() =>
      Array.from({ length: count }, () => {
        const id = randomUUID(),
          fileId = randomUUID(),
          messageId = Number(
            store.run(
              "INSERT INTO messages(room_id,author_id,body,kind,request_key,created_at) VALUES(?,?,?,'message',?,?)",
              roomId,
              p.id,
              'Entrega ' + id,
              randomUUID(),
              now,
            ).lastInsertRowid,
          );
        store.run(
          `INSERT INTO room_uploads(id,room_id,author_id,request_key,fingerprint,stage_id,file_id,name,size_bytes,sha256,description,version,state,created_at,updated_at,expires_at,message_id,published_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          id,
          roomId,
          p.id,
          randomUUID(),
          'fixture',
          randomUUID(),
          fileId,
          'entrega-' + messageId + '.txt',
          1,
          hash('x'),
          'Descrição ' + messageId,
          'v' + messageId,
          'published',
          now,
          now,
          now + 900000,
          messageId,
          now,
        );
        return { id: fileId, message_id: messageId };
      }),
    );
  const begin = (who, bytes, extra = {}) =>
    files.beginUpload(who, {
      room_id: room.id,
      name: 'entrega.txt',
      size_bytes: bytes.length,
      sha256: hash(bytes),
      request_key: randomUUID(),
      ...extra,
    }).upload;
  return { store, files, admin, p, q, token: bb.token, room, seed, begin, advance: ms => (now += ms) };
}

test('201 metadados são paginados por mensagem sem perder antigas nem incluir entregas posteriores ao snapshot', async t => {
  const f = await fixture(t),
    seeded = f.seed(201),
    expected = seeded.map(file => file.id).reverse();
  const first = f.files.listFiles(f.q, f.room.id);
  assert.equal(first.files.length, 200);
  assert(first.next_cursor);
  assert.deepEqual(
    first.files.map(file => file.id),
    expected.slice(0, 200),
  );
  assert.equal(first.files[0].description, 'Descrição ' + seeded.at(-1).message_id);
  assert.equal(first.files[0].version, 'v' + seeded.at(-1).message_id);
  assert.equal(first.files[0].sha256, hash('x'));
  assert.equal(first.files[0].author_name, f.p.name);
  const later = f.seed(1)[0],
    last = f.files.listFiles(f.q, f.room.id, { cursor: first.next_cursor });
  assert.deepEqual(
    last.files.map(file => file.id),
    expected.slice(200),
  );
  assert.equal(last.next_cursor, null);
  assert.equal(last.quota.published_bytes, 202);
  const seen = [];
  let cursor;
  do {
    const page = f.files.listFiles(f.q, f.room.id, { limit: 37, ...(cursor ? { cursor } : {}) });
    seen.push(...page.files.map(file => file.id));
    cursor = page.next_cursor;
  } while (cursor);
  assert.deepEqual(seen, [later.id, ...expected]);
  assert.equal(new Set(seen).size, 202);
  const oldContext = f.store.roomDetail(f.q, f.room.id, 0, seeded[1].message_id);
  assert.equal(f.files.decorateRoom(f.q, oldContext).messages[0].files[0].id, seeded[0].id);
});

test('cada página revalida membership/token, aceita observador e recusa cursor de outra sala', async t => {
  const f = await fixture(t);
  f.seed(3);
  const first = f.files.listFiles(f.q, f.room.id, { limit: 1 }),
    other = f.store.createRoom(f.admin, {
      title: 'Outra',
      objective: 'Outro catálogo',
      participants: [f.q.id],
      participation_mode: 'open',
    });
  assert.throws(
    () => f.files.listFiles(f.q, other.id, { cursor: first.next_cursor }),
    error => error.status === 400,
  );
  for (const cursor of [
    '',
    '%%%',
    'e30',
    Buffer.from(JSON.stringify({ v: 1, room_id: f.room.id, high_watermark: 3, last_message_id: 4 })).toString(
      'base64url',
    ),
  ])
    assert.throws(
      () => f.files.listFiles(f.q, f.room.id, { cursor }),
      error => error.status === 400,
    );
  f.store.setMember(f.admin, f.room.id, f.q.id, 'observer');
  assert.equal(f.files.listFiles(f.q, f.room.id, { cursor: first.next_cursor, limit: 1 }).files.length, 1);
  f.store.setMember(f.admin, f.room.id, f.q.id, 'removed');
  assert.throws(
    () => f.files.listFiles(f.q, f.room.id, { cursor: first.next_cursor }),
    error => error.status === 404,
  );
  f.store.rotateToken(f.admin, f.p.id);
  assert.throws(
    () => f.files.listFiles(f.p, f.room.id),
    error => error.status === 401,
  );
});

test('quota visível inclui pendentes/falhos até limpeza e não revela reservas ou uso de outras salas', async t => {
  const f = await fixture(t, { roomQuotaBytes: 10, uploadTtlMs: 100 }),
    published = f.begin(f.admin, Buffer.from('abc'));
  await f.files.receive(f.admin, published.id, [Buffer.from('abc')]);
  await f.files.publish(f.admin, { upload_id: published.id, request_key: 'published' });
  const pending = f.begin(f.p, Buffer.from('1234'), { name: 'nome-privado-pendente.txt' }),
    failed = f.begin(f.p, Buffer.from('xx'), { name: 'nome-privado-falho.txt' });
  const discard = f.files.storage.discard;
  f.files.storage.discard = async () => {
    throw new Error('cleanup temporarily unavailable');
  };
  await assert.rejects(f.files.receive(f.p, failed.id, [Buffer.from('yy')]), error => error.status === 422);
  f.files.storage.discard = discard;
  const other = f.store.createRoom(f.admin, { title: 'Privada', objective: 'Fora da ACL', participation_mode: 'open' });
  f.begin(f.admin, Buffer.from('z'), { room_id: other.id, name: 'outra-sala-privada.txt' });
  const page = f.files.listFiles(f.q, f.room.id);
  assert.deepEqual(page.quota, { published_bytes: 3, reserved_bytes: 6, total_reserved_bytes: 9, limit_bytes: 10 });
  assert.equal(page.files.length, 1);
  assert(!JSON.stringify(page).includes('privad'));
  assert.equal(page.next_cursor, null);
  assert.throws(
    () => f.begin(f.p, Buffer.from('zz')),
    error => error.status === 413,
  );
  f.advance(101);
  assert.equal(f.files.getUpload(f.p, pending.id).upload.state, 'expired');
  assert.equal(f.files.listFiles(f.q, f.room.id).quota.reserved_bytes, 6);
  await f.files.cleanup();
  assert.deepEqual(f.files.listFiles(f.q, f.room.id).quota, {
    published_bytes: 3,
    reserved_bytes: 0,
    total_reserved_bytes: 3,
    limit_bytes: 10,
  });
});

test('HTTP e MCP expõem cursor/limit e quota com a mesma autorização do catálogo', async t => {
  const f = await fixture(t);
  f.seed(3);
  const call = args =>
    dispatchMcp(f.store, f.q, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_room_files', arguments: { room_id: f.room.id, ...args } },
    }).result;
  const first = call({ limit: 2 }).structuredContent;
  assert.equal(first.files.length, 2);
  assert(first.next_cursor);
  const last = call({ cursor: first.next_cursor, limit: 2 }).structuredContent;
  assert.equal(last.files.length, 1);
  assert.equal(last.next_cursor, null);
  assert.deepEqual(call({ limit: '2' }).structuredContent.error, {
    code: 'invalid_arguments',
    field: 'arguments.limit',
    expected_type: 'integer',
  });
  const server = createServer(
    createHandler(f.store, {
      origin: 'https://smartme.example',
      publicDir: fileURLToPath(new URL('../public', import.meta.url)),
    }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = 'http://127.0.0.1:' + server.address().port + '/api/rooms/' + f.room.id + '/files',
    headers = { authorization: 'Bearer ' + f.token };
  const response = await fetch(url + '?limit=2', { headers }),
    httpFirst = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(httpFirst, first);
  const response2 = await fetch(url + '?limit=2&cursor=' + encodeURIComponent(httpFirst.next_cursor), { headers });
  assert.deepEqual(await response2.json(), last);
  assert.equal((await fetch(url + '?limit=201', { headers })).status, 400);
  f.store.setMember(f.admin, f.room.id, f.q.id, 'removed');
  assert.equal((await fetch(url + '?cursor=' + encodeURIComponent(first.next_cursor), { headers })).status, 404);
});
