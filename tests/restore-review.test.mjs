// B10: ensaio reproduzível exclusivamente com dados gerados em diretório
// temporário. Não aceita caminhos/credenciais de produção nem ativa receptores.
import test from 'node:test';
import assert from 'node:assert/strict';
import { backup } from 'node:sqlite';
import {
  mkdtemp,
  mkdir,
  readdir,
  lstat,
  readFile,
  writeFile,
  copyFile,
  chmod,
  rm,
  unlink,
  symlink,
} from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Store, SCHEMA_VERSION } from '../src/store.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';
import { serviceVersion } from '../src/version.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
async function tree(root, path = root) {
  const out = [];
  for (const name of (await readdir(path)).sort()) {
    const file = join(path, name),
      info = await lstat(file);
    assert(!info.isSymbolicLink(), 'O backup não segue links simbólicos.');
    if (info.isDirectory()) out.push(...(await tree(root, file)));
    else {
      assert(info.isFile(), 'Somente arquivos regulares fazem parte do ensaio.');
      out.push({ path: relative(root, file), size_bytes: info.size, sha256: sha(await readFile(file)) });
    }
  }
  return out;
}
async function copyTree(source, target) {
  await mkdir(target, { recursive: true, mode: 0o700 });
  for (const name of await readdir(source)) {
    const file = join(source, name),
      destination = join(target, name),
      info = await lstat(file);
    assert(!info.isSymbolicLink(), 'O backup não segue links simbólicos.');
    if (info.isDirectory()) await copyTree(file, destination);
    else {
      assert(info.isFile());
      await copyFile(file, destination, constants.COPYFILE_EXCL);
      await chmod(destination, 0o600);
    }
  }
}
const logical = store =>
  Object.fromEntries(
    store.all("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").map(({ name }) => {
      const rows = store
        .all('SELECT * FROM "' + name.replaceAll('"', '""') + '"')
        .map(row => JSON.stringify(row))
        .sort();
      return [name, rows];
    }),
  );
async function verifyBundle(bundle) {
  const manifest = JSON.parse(await readFile(join(bundle, 'manifest.json'), 'utf8'));
  const current = (await tree(bundle)).filter(file => file.path !== 'manifest.json');
  assert.deepEqual(current, manifest.files, 'Banco e árvore de bytes devem corresponder ao mesmo manifesto.');
  assert.equal(manifest.format, 1);
  assert.equal(manifest.quiesced, true);
  return manifest;
}
async function makeBundle(store, storageRoot, bundle, { quiesced = false } = {}) {
  assert.equal(quiesced, true, 'A cópia exige aplicação/escritores parados ou bloqueados durante banco + bytes.');
  await mkdir(bundle, { recursive: true, mode: 0o700 });
  // A API de backup inclui transações no WAL: copiar apenas smartme.sqlite com o
  // serviço escrevendo não é um procedimento equivalente.
  const database = join(bundle, 'smartme.sqlite');
  await backup(store.db, database);
  await chmod(database, 0o600);
  await copyTree(storageRoot, join(bundle, 'room-files'));
  const manifest = {
    format: 1,
    application_version: serviceVersion,
    schema_version: store.get('PRAGMA user_version').user_version,
    quiesced: true,
    files: await tree(bundle),
  };
  await writeFile(join(bundle, 'manifest.json'), JSON.stringify(manifest) + '\n', { mode: 0o600, flag: 'wx' });
  return verifyBundle(bundle);
}
async function restoreBundle(bundle, target, { schemaVersion } = {}) {
  const manifest = await verifyBundle(bundle);
  assert.equal(
    manifest.application_version,
    serviceVersion,
    'Restauração exige a versão de aplicação validada neste ensaio.',
  );
  assert.equal(manifest.schema_version, schemaVersion, 'Restauração exige esquema compatível explicitamente validado.');
  await copyTree(bundle, target);
  return manifest;
}
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'smartme-restore-review-'));
  await chmod(directory, 0o700);
  const source = join(directory, 'source');
  await mkdir(source, { mode: 0o700 });
  const database = join(source, 'smartme.sqlite'),
    storage = join(source, 'room-files');
  const now = Date.now();
  const store = new Store(database, { clock: () => now });
  store.db.exec('PRAGMA wal_autocheckpoint=0');
  t.after(async () => {
    try {
      store.close();
    } catch {
      // limpeza best-effort: o teste pode já ter fechado o store
    }
    await rm(directory, { recursive: true, force: true });
  });
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','QA restore','human','admin','qa',?)",
    now,
  );
  const admin = store.principal('admin'),
    created = ['A', 'B', 'Revogado'].map(name =>
      store.createPrincipal(admin, { name: 'QA ' + name, provider: 'codex' }),
    ),
    [a, b, c] = created.map(value => store.authenticateToken(value.token));
  for (const actor of [a, b]) store.updatePrincipal(admin, actor.id, { can_contact: true });
  store.updatePrincipal(admin, c.id, { enabled: false });
  const human = store.createPrincipal(
    admin,
    { name: 'QA leitura', kind: 'human', username: 'qa-reader' },
    'generated-fixture-password-hash',
  ).participant;
  const durable = store.createPrincipal(admin, {
    name: 'QA durável',
    provider: 'external',
    identity_mode: 'durable',
  }).participant;
  const room = store.createRoom(admin, {
    title: 'QA fixa',
    objective: 'Integridade e ACL',
    room_type: 'fixed',
    participation_mode: 'open',
    limit_policy: 'time_only',
    participants: [a.id, b.id],
  });
  store.setMember(admin, room.id, human.id, 'observer');
  store.setMember(admin, room.id, durable.id, 'speaker');
  const connect = () => {
    const token = randomBytes(32).toString('base64url'),
      request = store.requestConnection(
        token,
        {
          principal_id: durable.id,
          session_id: randomUUID(),
          client_kind: 'other',
          server_name: 'fixture',
          server_ip: '127.0.0.1',
          project_path: '/fixture',
          profile_label: 'restore',
        },
        '127.0.0.1',
      );
    const result = store.decideConnectionRequest(admin, request.id, {
      action: 'approve',
      rooms: [{ room_id: room.id, role: 'speaker' }],
    });
    return { token, id: result.connection.id, p: store.authenticateToken(token) };
  };
  const control = connect(),
    revoked = connect();
  store.revokeConnection(admin, revoked.id);
  store.setConnectionRoute(admin, { room_id: room.id, principal_id: durable.id, connection_id: control.id });
  const listen = store.issueListenCredential(control.p);
  store.connectionHeartbeat(control.p, { runtime: 'busy' });
  const pendingToken = randomBytes(32).toString('base64url'),
    pendingConnection = store.requestConnection(
      pendingToken,
      { principal_id: durable.id, session_id: randomUUID(), client_kind: 'other' },
      '127.0.0.1',
    );
  const hidden = store.createRoom(admin, {
    title: 'QA isolada',
    objective: 'ACL negativa',
    room_type: 'fixed',
    participants: [b.id],
  });
  const files = await createRoomFileService(store, { rootDir: storage }),
    expected = [];
  const prepare = async (actor, bytes, name, key) => {
    const upload = files.beginUpload(actor, {
      room_id: room.id,
      name,
      size_bytes: bytes.length,
      sha256: sha(bytes),
      request_key: key,
    }).upload;
    await files.receive(actor, upload.id, [bytes]);
    return upload;
  };
  for (const [name, bytes] of [
    ['entrega.md', Buffer.from('ação e recuperação 🧩\n'.repeat(2400))],
    ['binario.bin', randomBytes(98321)],
    ['vazio.txt', Buffer.alloc(0)],
  ]) {
    const upload = await prepare(admin, bytes, name, 'upload-' + name),
      result = await files.publish(admin, { upload_id: upload.id, request_key: 'publish-' + name, notify: 'none' });
    expected.push({ file: result.file, bytes });
  }
  const ready = await prepare(admin, Buffer.from('QA pronto ainda não publicado'), 'pronto.txt', 'ready');
  const promoted = await prepare(
      a,
      Buffer.from('QA blob promovido antes do commit SQLite'),
      'promovido.txt',
      'promoted',
    ),
    row = store.get('SELECT * FROM room_uploads WHERE id=?', promoted.id);
  await files.storage.commit({
    stageId: row.stage_id,
    fileId: row.file_id,
    expectedBytes: row.size_bytes,
    expectedSha256: row.sha256,
  });
  const partialBytes = Buffer.from('QA interrupção'),
    partial = files.beginUpload(b, {
      room_id: room.id,
      name: 'parcial.txt',
      size_bytes: partialBytes.length,
      sha256: sha(partialBytes),
      request_key: 'partial',
    }).upload;
  const partialRow = store.get('SELECT * FROM room_uploads WHERE id=?', partial.id);
  store.run("UPDATE room_uploads SET state='receiving' WHERE id=?", partial.id);
  await writeFile(join(storage, 'staging', partialRow.stage_id + '.part'), partialBytes.subarray(0, 3), {
    mode: 0o600,
    flag: 'wx',
  });
  const asked = store.postMessage(admin, room.id, {
    body: 'QA pedido pendente',
    request_key: 'question',
    requires_response: true,
    mentions: [a.id, b.id],
    notify: 'mentioned',
  });
  const durableAsked = store.postMessage(admin, room.id, {
    body: 'QA pedido roteado',
    request_key: 'durable-question',
    requires_response: true,
    mentions: [durable.id],
    notify: 'mentioned',
  });
  const lease = store.claimTurn(a, room.id).turn;
  store.control(admin, room.id, 'pause');
  store.configureRoom(admin, room.id, {
    title: 'QA revisão preservada',
    expected_revision: store.roomDetail(admin, room.id).config_revision,
  });
  store.sendDirectMessage(a, { recipient_id: b.id, body: 'QA mensagem privada gerada', request_key: 'private' });
  return {
    directory,
    source,
    database,
    storage,
    store,
    admin,
    a,
    b,
    c,
    created,
    human,
    durable,
    control,
    revoked,
    listen,
    pendingToken,
    pendingConnection,
    durableAsked,
    room,
    hidden,
    files,
    expected,
    ready,
    promoted,
    partial,
    partialRow,
    asked,
    lease,
    now: () => now,
  };
}

test('B10 restaura SQLite/WAL + blobs/staging e preserva identidade, ACL, salas, revisões e pedidos', async t => {
  const f = await fixture(t),
    bundle = join(f.directory, 'backup'),
    target = join(f.directory, 'restored'),
    before = logical(f.store),
    version = f.store.get('PRAGMA user_version').user_version;
  assert.equal(version, SCHEMA_VERSION);
  await assert.rejects(makeBundle(f.store, f.storage, join(f.directory, 'not-quiesced')), /parados ou bloqueados/);
  const manifest = await makeBundle(f.store, f.storage, bundle, { quiesced: true });
  assert.equal(manifest.schema_version, version);
  assert.equal(manifest.application_version, serviceVersion);
  f.store.close();
  await restoreBundle(bundle, target, { schemaVersion: version });
  const restored = new Store(join(target, 'smartme.sqlite'), { clock: f.now });
  t.after(() => restored.close());
  assert.equal(restored.get('PRAGMA integrity_check').integrity_check, 'ok');
  assert.deepEqual(restored.all('PRAGMA foreign_key_check'), []);
  assert.deepEqual(logical(restored), before);
  assert.equal(restored.get('PRAGMA user_version').user_version, version);
  const admin = restored.principal(f.admin.id),
    a = restored.authenticateToken(f.created[0].token),
    b = restored.authenticateToken(f.created[1].token),
    observer = restored.principal(f.human.id);
  assert.throws(
    () => restored.authenticateToken(f.created[2].token),
    error => error.status === 401,
  );
  assert.throws(
    () => restored.roomDetail(a, f.hidden.id),
    error => error.status === 404,
  );
  assert.throws(
    () => restored.postMessage(observer, f.room.id, { body: 'Sem fala', request_key: 'no-speech' }),
    error => error.status === 403,
  );
  const detail = restored.roomDetail(admin, f.room.id);
  assert.equal(detail.state, 'paused');
  assert.equal(detail.room_type, 'fixed');
  assert.equal(detail.deadline, null);
  assert.equal(detail.title, 'QA revisão preservada');
  assert.equal(restored.turnStatus(a, f.lease.id, f.lease.token).active, false);
  assert(
    restored
      .listResponseRequests(b, { room_id: f.room.id })
      .response_requests.some(row => row.message_id === f.asked.message.id),
  );
  assert.equal(restored.directMessages(b, { peer_id: a.id }).messages.length, 1);
  const control = restored.authenticateToken(f.control.token),
    listen = restored.authenticateToken(f.listen.token);
  assert.equal(control.id, f.durable.id);
  assert.equal(control.connection_id, f.control.id);
  assert.equal(listen.credential_kind, 'listen');
  assert.throws(
    () => restored.authenticateToken(f.revoked.token),
    error => error.status === 401,
  );
  assert.equal(restored.connectionRequestStatus(f.pendingToken).status, 'pending');
  assert.equal(restored.listConnectionRoutes(admin, { room_id: f.room.id })[0].connection_id, f.control.id);
  assert.equal(
    restored
      .listResponseRequests(control, { room_id: f.room.id })
      .response_requests.find(row => row.message_id === f.durableAsked.message.id).target_connection_id,
    f.control.id,
  );
  const presence = restored.connectionPresence(f.durable.id).find(row => row.id === f.control.id).presence;
  assert.equal(presence.transport.connected, false, 'Restaurar metadados não inventa um transporte conectado.');
  assert.equal(presence.runtime.state, 'busy');
  assert.throws(
    () => restored.authorizeOperation(listen, 'get_room_file'),
    error => error.status === 403,
  );
  const files = await createRoomFileService(restored, { rootDir: join(target, 'room-files') });
  for (const expected of f.expected) {
    const download = await files.download(observer, expected.file.id),
      chunks = [];
    for await (const chunk of download.stream) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    assert.deepEqual(bytes, expected.bytes);
    assert.equal(sha(bytes), expected.file.sha256);
  }
  const text = f.expected.find(row => row.file.name === 'entrega.md');
  let cursor,
    joined = '';
  do {
    const page = await files.readText(a, { file_id: text.file.id, ...(cursor ? { cursor } : {}) });
    joined += page.text;
    cursor = page.next_cursor;
  } while (cursor);
  assert.equal(sha(Buffer.from(joined)), text.file.sha256);
  assert.equal(files.getUpload(admin, f.ready.id).upload.state, 'ready');
  assert.equal(files.getUpload(b, f.partial.id).upload.state, 'pending');
  await assert.rejects(
    lstat(join(target, 'room-files', 'staging', f.partialRow.stage_id + '.part')),
    error => error.code === 'ENOENT',
  );
  // Reinício não publica nem reassume os pedidos. Retomada abaixo é uma ação
  // explícita do ensaio; nenhum receptor/worker/modelo é iniciado.
  const messages = restored.get('SELECT COUNT(*) AS n FROM messages').n;
  assert.equal(files.listFiles(admin, f.room.id).files.length, 3);
  restored.control(admin, f.room.id, 'resume');
  const first = await files.publish(a, { upload_id: f.promoted.id, request_key: 'finish-promoted', notify: 'none' });
  const again = await files.publish(a, { upload_id: f.promoted.id, request_key: 'finish-promoted', notify: 'none' });
  assert.equal(again.duplicate, true);
  assert.equal(first.file.id, f.promoted.file_id);
  assert.equal(restored.get('SELECT COUNT(*) AS n FROM messages').n, messages + 1);
  assert.equal(files.listFiles(admin, f.room.id).files.length, 4);
  for (const entry of await tree(bundle)) assert.equal((await lstat(join(bundle, entry.path))).mode & 0o077, 0);
  assert.equal((await verifyBundle(bundle)).schema_version, version, 'A validação não altera o backup original.');
});

test('B10 bloqueia restauração de bundle incompleto, bytes adulterados, banco divergente ou symlink', async t => {
  const f = await fixture(t),
    bundle = join(f.directory, 'backup');
  await makeBundle(f.store, f.storage, bundle, { quiesced: true });
  const manifest = await verifyBundle(bundle),
    blob = manifest.files.find(file => file.path.startsWith('room-files/blobs/') && file.size_bytes > 0),
    file = join(bundle, blob.path),
    original = await readFile(file);
  await unlink(file);
  await assert.rejects(restoreBundle(bundle, join(f.directory, 'missing')), /mesmo manifesto/);
  await writeFile(file, original, { mode: 0o600 });
  await writeFile(file, Buffer.from('QA bytes incompatíveis'), { mode: 0o600 });
  await assert.rejects(verifyBundle(bundle), /mesmo manifesto/);
  await writeFile(file, original, { mode: 0o600 });
  const db = join(bundle, 'smartme.sqlite'),
    database = await readFile(db);
  await writeFile(db, Buffer.from('QA banco divergente'), { mode: 0o600 });
  await assert.rejects(verifyBundle(bundle), /mesmo manifesto/);
  await writeFile(db, database, { mode: 0o600 });
  await unlink(file);
  await symlink(f.database, file);
  await assert.rejects(verifyBundle(bundle), /links simbólicos/);
  await unlink(file);
  await writeFile(file, original, { mode: 0o600 });
  const manifestFile = join(bundle, 'manifest.json'),
    originalManifest = await readFile(manifestFile);
  await writeFile(manifestFile, JSON.stringify({ ...manifest, application_version: 'incompatível' }), { mode: 0o600 });
  await assert.rejects(
    restoreBundle(bundle, join(f.directory, 'wrong-application'), { schemaVersion: manifest.schema_version }),
    /versão de aplicação/,
  );
  await writeFile(manifestFile, JSON.stringify({ ...manifest, schema_version: manifest.schema_version + 1 }), {
    mode: 0o600,
  });
  await assert.rejects(
    restoreBundle(bundle, join(f.directory, 'wrong-schema'), { schemaVersion: manifest.schema_version }),
    /esquema compatível/,
  );
  await writeFile(manifestFile, originalManifest, { mode: 0o600 });
  assert.equal((await verifyBundle(bundle)).format, 1);
});
