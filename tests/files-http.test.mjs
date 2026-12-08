import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { Store, digest } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';
const hash = value => createHash('sha256').update(value).digest('hex');
class Response extends Writable {
  constructor() {
    super();
    this.headers = {};
    this.statusCode = 200;
    this.headersSent = false;
    this.parts = [];
  }
  setHeader(k, v) {
    this.headers[k.toLowerCase()] = v;
  }
  writeHead(code, headers = {}) {
    this.statusCode = code;
    for (const [k, v] of Object.entries(headers)) this.setHeader(k, v);
    this.headersSent = true;
    return this;
  }
  _write(chunk, encoding, cb) {
    this.parts.push(Buffer.from(chunk));
    cb();
  }
}
function begin(handler, path, { method = 'GET', headers = {}, data, bytes } = {}) {
  const req = new PassThrough();
  Object.assign(req, {
    method,
    url: path,
    headers: {
      ...(data !== undefined
        ? { 'content-type': 'application/json' }
        : bytes !== undefined
          ? { 'content-type': 'application/octet-stream' }
          : {}),
      ...headers,
    },
    socket: { remoteAddress: '127.0.0.1' },
  });
  const res = new Response(),
    handling = handler(req, res);
  return { req, res, handling };
}
async function request(handler, path, options = {}) {
  const r = begin(handler, path, options);
  r.req.end(options.data !== undefined ? JSON.stringify(options.data) : options.bytes);
  await r.handling;
  const bytes = Buffer.concat(r.res.parts);
  return { status: r.res.statusCode, headers: r.res.headers, bytes, json: () => JSON.parse(bytes.toString()) };
}
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'smartme-files-http-')),
    store = new Store(':memory:');
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Chefe','human','admin','admin',?)",
    Date.now(),
  );
  const admin = store.principal('admin'),
    aa = store.createPrincipal(admin, { name: 'Codex arquivo' }),
    bb = store.createPrincipal(admin, { name: 'Leitor' }),
    cc = store.createPrincipal(admin, { name: 'Terceiro' });
  const a = store.authenticateToken(aa.token),
    b = store.authenticateToken(bb.token),
    other = store.authenticateToken(cc.token);
  const auth = p => {
    const session = store.addSession(p);
    return { cookie: '__Host-smartme_session=' + session.token, 'x-csrf-token': session.csrf };
  };
  const session = auth(admin),
    bearer = { authorization: 'Bearer ' + aa.token },
    reader = { authorization: 'Bearer ' + bb.token },
    outsider = { authorization: 'Bearer ' + cc.token };
  const room = store.createRoom(admin, {
    title: 'Entrega',
    objective: 'Arquivo autorizado',
    participants: [a.id, b.id],
    participation_mode: 'open',
    limit_policy: 'time_only',
  });
  const files = await createRoomFileService(store, { rootDir: directory });
  store.fileService = files;
  const handler = createHandler(store, {
    origin: 'https://smartme.example',
    publicDir: fileURLToPath(new URL('../public', import.meta.url)),
    fileService: files,
  });
  const reserve = async (bytes, headers = bearer, extra = {}) => {
    const out = await request(handler, '/api/files/uploads', {
      method: 'POST',
      headers,
      data: {
        room_id: room.id,
        name: 'entrega.md',
        size_bytes: bytes.length,
        sha256: hash(bytes),
        request_key: randomUUID(),
        ...extra,
      },
    });
    assert.equal(out.status, 201);
    return out.json().upload;
  };
  const upload = async (bytes = Buffer.from('Texto do projeto'), headers = bearer, extra = {}) => {
    const pending = await reserve(bytes, headers, extra),
      out = await request(handler, pending.upload_url, { method: 'PUT', headers, bytes });
    assert.equal(out.status, 200);
    return pending;
  };
  const publish = async (pending, headers = bearer) => {
    const out = await request(handler, '/api/files/uploads/' + pending.id + '/publish', {
      method: 'POST',
      headers,
      data: { request_key: 'publish-' + pending.id },
    });
    assert.equal(out.status, 201);
    return out.json();
  };
  return {
    store,
    handler,
    files,
    admin,
    a,
    b,
    other,
    session,
    bearer,
    reader,
    outsider,
    room,
    reserve,
    upload,
    publish,
    auth,
  };
}
test('HTTP reserva, transmite mais de64KiB e publica uma entrega verificável por outro participante', async t => {
  const f = await fixture(t),
    bytes = Buffer.from('ação e revisão\n'.repeat(12000)),
    pending = await f.upload(bytes, f.bearer, { name: 'projeto atualizado.md' }),
    result = await f.publish(pending);
  assert(bytes.length > 65536);
  assert.equal(result.file.sha256, hash(bytes));
  const out = await request(f.handler, result.file.download_url, { headers: f.reader });
  assert.equal(out.status, 200);
  assert.deepEqual(out.bytes, bytes);
  assert.equal(out.headers['content-type'], 'application/octet-stream');
  assert.equal(out.headers['x-content-type-options'], 'nosniff');
  assert(out.headers['content-disposition'].startsWith('attachment;'));
  assert(out.headers['content-disposition'].includes('projeto%20atualizado.md'));
  const list = await request(f.handler, '/api/rooms/' + f.room.id + '/files', { headers: f.reader });
  assert.equal(list.json().files[0].id, result.file.id);
  const detail = await request(f.handler, '/api/rooms/' + f.room.id, { headers: f.session });
  assert.equal(detail.json().messages[0].files[0].id, result.file.id);
  const text = await request(f.handler, '/api/files/' + result.file.id + '/text?max_bytes=100', { headers: f.reader });
  assert.equal(text.status, 200);
  assert(text.json().truncated);
  assert(text.json().bytes_read <= 100);
});
test('HTTP não publica staging; somente membros leem e somente speakers transferem', async t => {
  const f = await fixture(t),
    pending = await f.upload();
  assert.equal((await request(f.handler, '/api/files/' + pending.file_id, { headers: f.reader })).status, 404);
  assert.equal(
    (await request(f.handler, '/api/rooms/' + f.room.id + '/files', { headers: f.reader })).json().files.length,
    0,
  );
  const result = await f.publish(pending);
  for (const headers of [{}, f.outsider])
    assert.equal(
      (await request(f.handler, result.file.download_url, { headers })).status,
      headers === f.outsider ? 404 : 401,
    );
  f.store.setMember(f.admin, f.room.id, f.b.id, 'observer');
  assert.equal((await request(f.handler, result.file.download_url, { headers: f.reader })).status, 200);
  assert.equal(
    (
      await request(f.handler, '/api/files/uploads', {
        method: 'POST',
        headers: f.reader,
        data: { room_id: f.room.id },
      })
    ).status,
    403,
  );
  f.store.setMember(f.admin, f.room.id, f.b.id, 'removed');
  assert.equal((await request(f.handler, result.file.download_url, { headers: f.reader })).status, 404);
});
test('cookies precisam de CSRF, origem correta e sessão ainda vigente após JSON ou bytes', async t => {
  const f = await fixture(t),
    bytes = Buffer.from('novo texto'),
    data = {
      room_id: f.room.id,
      name: 'arquivo.md',
      size_bytes: bytes.length,
      sha256: hash(bytes),
      request_key: 'csrf',
    };
  assert.equal(
    (await request(f.handler, '/api/files/uploads', { method: 'POST', headers: { cookie: f.session.cookie }, data }))
      .status,
    403,
  );
  assert.equal(
    (
      await request(f.handler, '/api/files/uploads', {
        method: 'POST',
        headers: { ...f.session, origin: 'https://outro.example' },
        data,
      })
    ).status,
    403,
  );
  const pending = await f.reserve(bytes, f.session),
    r = begin(f.handler, pending.upload_url, {
      method: 'PUT',
      headers: { ...f.session, 'content-type': 'application/octet-stream' },
    });
  r.req.write(bytes.subarray(0, 2));
  await new Promise(resolve => setImmediate(resolve));
  f.store.run('DELETE FROM sessions WHERE hash=?', digest(f.session.cookie.split('=')[1]));
  r.req.end(bytes.subarray(2));
  await r.handling;
  assert.equal(r.res.statusCode, 401);
  assert.equal(f.store.get('SELECT count(*) AS n FROM messages').n, 0);
});
test('token rotacionado durante JSON não reserva quota e tamanho/hash errado não publica', async t => {
  const f = await fixture(t),
    bytes = Buffer.from('conteúdo'),
    data = {
      room_id: f.room.id,
      name: 'arquivo.md',
      size_bytes: bytes.length,
      sha256: hash(bytes),
      request_key: 'race-token',
    };
  const r = begin(f.handler, '/api/files/uploads', {
      method: 'POST',
      headers: { ...f.bearer, 'content-type': 'application/json' },
    }),
    encoded = JSON.stringify(data);
  r.req.write(encoded.slice(0, 20));
  f.store.rotateToken(f.admin, f.a.id);
  r.req.end(encoded.slice(20));
  await r.handling;
  assert.equal(r.res.statusCode, 401);
  assert.equal(f.store.get('SELECT count(*) AS n FROM room_uploads').n, 0);
  const pending = await f.reserve(bytes, f.session);
  assert.equal(
    (
      await request(f.handler, pending.upload_url, {
        method: 'PUT',
        headers: { ...f.session, 'content-length': '2' },
        bytes,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await request(f.handler, pending.upload_url, {
        method: 'PUT',
        headers: f.session,
        bytes: Buffer.alloc(bytes.length, 120),
      })
    ).status,
    422,
  );
  assert.equal(
    (
      await request(f.handler, '/api/files/uploads/' + pending.id + '/publish', {
        method: 'POST',
        headers: f.session,
        data: { request_key: 'not-ready' },
      })
    ).status,
    409,
  );
  assert.equal(f.store.get('SELECT count(*) AS n FROM messages').n, 0);
});
test('sessão encerrada durante promoção do blob não publica e a mesma entrega retoma com novo login', async t => {
  const f = await fixture(t),
    pending = await f.upload(Buffer.from('entrega recuperável'), f.session),
    commit = f.files.storage.commit;
  f.files.storage.commit = async input => {
    const out = await commit(input);
    f.store.run('DELETE FROM sessions WHERE hash=?', digest(f.session.cookie.split('=')[1]));
    return out;
  };
  const data = { request_key: 'same-publish-after-logout' },
    out = await request(f.handler, '/api/files/uploads/' + pending.id + '/publish', {
      method: 'POST',
      headers: f.session,
      data,
    });
  assert.equal(out.status, 401);
  assert.equal(f.store.get('SELECT count(*) AS n FROM messages').n, 0);
  assert.equal(f.store.get('SELECT state FROM room_uploads WHERE id=?', pending.id).state, 'ready');
  f.files.storage.commit = commit;
  const retried = await request(f.handler, '/api/files/uploads/' + pending.id + '/publish', {
    method: 'POST',
    headers: f.auth(f.admin),
    data,
  });
  assert.equal(retried.status, 201);
  assert.equal(retried.json().file.id, pending.file_id);
  assert.equal(f.store.get('SELECT count(*) AS n FROM messages').n, 1);
});
test('blob apagado do disco: texto e download respondem 404 "Arquivo não encontrado." sem log de falha', async t => {
  const f = await fixture(t),
    result = await f.publish(await f.upload()),
    errors = t.mock.method(console, 'error', () => {});
  await f.files.storage.remove({ fileId: result.file.id });
  for (const path of ['/api/files/' + result.file.id + '/text', result.file.download_url]) {
    const out = await request(f.handler, path, { headers: f.reader });
    assert.deepEqual([out.status, out.json()], [404, { error: 'Arquivo não encontrado.' }], path);
  }
  assert.equal(errors.mock.callCount(), 0);
});
