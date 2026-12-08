// Fixture comum dos testes de arquivos da 1.13 (tests/files-1-13-*.test.mjs): Store em memória com
// relógio do teste, armazenamento real num diretório temporário (com remove/open injetáveis), o
// handler HTTP e atalhos para publicar pelo serviço.
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';
import { createRoomFileStorage } from '../src/room-files.mjs';

export const hash = value => createHash('sha256').update(value).digest('hex');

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
  getHeader(k) {
    return this.headers[k.toLowerCase()];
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
export async function request(handler, path, { method = 'GET', headers = {}, data } = {}) {
  const req = new PassThrough();
  Object.assign(req, {
    method,
    url: path,
    headers: { ...(data !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    socket: { remoteAddress: '127.0.0.1' },
  });
  const res = new Response(),
    handling = handler(req, res);
  req.end(data !== undefined ? JSON.stringify(data) : undefined);
  await handling;
  const bytes = Buffer.concat(res.parts);
  return {
    status: res.statusCode,
    headers: res.headers,
    bytes,
    json: () => (bytes.length ? JSON.parse(bytes.toString()) : null),
  };
}

// Bytes no disco do armazenamento (blobs e staging): a quota reservada nunca fica abaixo disso.
export async function diskBytes(root) {
  let total = 0;
  for (const directory of ['blobs', 'staging'])
    for (const name of await readdir(join(root, directory))) total += (await stat(join(root, directory, name))).size;
  return total;
}

export async function fixture(t, { storage: wrap = real => real } = {}) {
  let now = 1_800_000_000_000;
  const directory = await mkdtemp(join(tmpdir(), 'smartme-files-113-')),
    root = join(directory, 'files'),
    store = new Store(':memory:', { clock: () => now, log: null });
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Chefe','human','admin','chefe',?)",
    now,
  );
  const admin = store.principal('admin'),
    made = name => store.createPrincipal(admin, { name, provider: 'codex' }),
    aa = made('Autora'),
    bb = made('Leitor'),
    cc = made('Terceiro');
  const a = store.authenticateToken(aa.token),
    b = store.authenticateToken(bb.token),
    outsider = store.authenticateToken(cc.token),
    observer = store.principal(
      store.createPrincipal(admin, { name: 'Observadora', kind: 'human', username: 'observadora' }, 'hash').participant
        .id,
    );
  const roomOf = (title, participants) =>
    store.createRoom(admin, {
      title,
      objective: 'Arquivos da 1.13',
      participants,
      participation_mode: 'open',
      limit_policy: 'time_only',
    });
  const room = roomOf('Entregas', [a.id, b.id]),
    other = roomOf('Outra sala', [a.id]);
  store.setMember(admin, room.id, observer.id, 'observer');
  const storage = wrap(await createRoomFileStorage({ rootDir: root, maxFileBytes: 10 * 1024 * 1024 }));
  const files = await createRoomFileService(store, { storage });
  store.fileService = files;
  const handler = createHandler(store, {
    origin: 'https://smartme.example',
    publicDir: fileURLToPath(new URL('../public', import.meta.url)),
    fileService: files,
  });
  const session = (p, csrf = true) => {
    const made = store.addSession(p);
    return { cookie: '__Host-smartme_session=' + made.token, ...(csrf ? { 'x-csrf-token': made.csrf } : {}) };
  };
  const begin = (who, bytes, extra = {}, roomId = room.id) =>
    files.beginUpload(who, {
      room_id: roomId,
      name: 'entrega.md',
      size_bytes: bytes.length,
      sha256: hash(bytes),
      request_key: randomUUID(),
      ...extra,
    }).upload;
  const ready = async (who, bytes, extra, roomId) => {
    const upload = begin(who, bytes, extra, roomId);
    await files.receive(who, upload.id, [bytes]);
    return upload;
  };
  const publishUpload = async (who, upload) =>
    (await files.publish(who, { upload_id: upload.id, request_key: randomUUID() })).file;
  const publish = async (who = a, bytes = Buffer.from('Conteúdo ' + randomUUID()), extra = {}, roomId = room.id) =>
    publishUpload(who, await ready(who, bytes, extra, roomId));
  const mcp = (p, name, args) => {
    const out = dispatchMcp(store, p, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    return Promise.resolve(out).then(response => response.result);
  };
  const upload = id => store.get('SELECT * FROM room_uploads WHERE file_id=?', id);
  const reservedBytes = () => store.get('SELECT COALESCE(SUM(size_bytes),0) AS n FROM room_uploads WHERE reserved=1').n;
  const consume = async stream => {
    const parts = [];
    for await (const chunk of stream) parts.push(chunk);
    return Buffer.concat(parts);
  };
  return {
    store,
    files,
    storage,
    root,
    handler,
    admin,
    a,
    b,
    outsider,
    observer,
    room,
    other,
    tokens: { a: aa.token, b: bb.token, outsider: cc.token },
    session,
    begin,
    ready,
    publishUpload,
    publish,
    mcp,
    upload,
    reservedBytes,
    consume,
    advance: ms => (now += ms),
  };
}

// Recusa de erro de catálogo esperada (AppError com status, código e mensagem).
export const refusal = (status, code, message) => error => {
  assert.equal(error.status, status);
  assert.equal(error.code, code);
  if (message) assert.equal(error.message, message);
  return true;
};
