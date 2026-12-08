// Backup e ensaio de restauração com arquivos retirados (1.13, B09): o blob de um retirado não é
// exigido nem copiado, com a remoção concluída ou pendente; uma retirada entre o snapshot e a cópia
// dos blobs faz o backup repetir o snapshot. A base restaurada conclui as pendentes no recover().
import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';
import { createRoomFileStorage } from '../src/room-files.mjs';
import { runBackup, publishedUploads, withdrawnUploads } from '../scripts/backup.mjs';
import { restoreCheck } from '../scripts/restore-check.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const exists = path =>
  access(path).then(
    () => true,
    () => false,
  );

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'smartme-files-113-backup-')),
    data = join(directory, 'data'),
    filesDirectory = join(data, 'files'),
    database = join(data, 'smartme.sqlite'),
    destination = join(directory, 'backups');
  await mkdir(data, { recursive: true, mode: 0o700 });
  const store = new Store(database, { log: null });
  const gate = { failRemove: false };
  const real = await createRoomFileStorage({ rootDir: filesDirectory });
  const storage = {
    ...real,
    async remove(args) {
      if (gate.failRemove) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return real.remove(args);
    },
  };
  const files = await createRoomFileService(store, { storage });
  store.fileService = files;
  const stores = [store];
  t.after(async () => {
    for (const open of stores) if (open.db.isOpen) open.close();
    await rm(directory, { recursive: true, force: true });
  });
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Chefe','human','admin','chefe',?)",
    Date.now(),
  );
  const admin = store.principal('admin'),
    agent = store.authenticateToken(store.createPrincipal(admin, { name: 'Autora' }).token);
  const room = store.createRoom(admin, {
    title: 'Backup',
    objective: 'Retiradas no backup',
    participants: [agent.id],
    participation_mode: 'open',
    limit_policy: 'time_only',
  });
  const publish = async () => {
    const bytes = Buffer.from('conteúdo ' + randomUUID()),
      { upload } = files.beginUpload(agent, {
        room_id: room.id,
        name: 'entrega.txt',
        size_bytes: bytes.length,
        sha256: hash(bytes),
        request_key: randomUUID(),
      });
    await files.receive(agent, upload.id, [bytes]);
    return (await files.publish(agent, { upload_id: upload.id, request_key: randomUUID() })).file;
  };
  const withdraw = id => files.withdraw(admin, id, { reason: 'Retirado no teste' });
  const backup = extra =>
    runBackup({ database, filesDirectory, destination, socket: join(directory, 'sem-servico.sock'), ...extra });
  return { store, files, gate, publish, withdraw, backup, filesDirectory, stores, directory };
}

test('backup e restore-check com retiradas pendentes e concluídas; a base restaurada conclui no recover()', async t => {
  const f = await fixture(t);
  const live = await f.publish(),
    concluded = await f.publish(),
    pendingWithBlob = await f.publish(),
    pendingWithoutBlob = await f.publish();
  await f.withdraw(concluded.id);
  f.gate.failRemove = true;
  assert.equal((await f.withdraw(pendingWithBlob.id)).blob_removed, false);
  assert.equal((await f.withdraw(pendingWithoutBlob.id)).blob_removed, false);
  f.gate.failRemove = false;
  // Queda depois de apagar o blob e antes de gravar blob_removed_at.
  await rm(join(f.filesDirectory, 'blobs', pendingWithoutBlob.id));
  assert(await exists(join(f.filesDirectory, 'blobs', pendingWithBlob.id)));

  const { directory, manifest } = await f.backup();
  assert.deepEqual(manifest.uploads, { published: 1, verified: 1 });
  assert.equal(manifest.blobs.withdrawn_skipped, 1, 'o blob da retirada pendente não é copiado');
  assert.deepEqual(manifest.files.map(file => file.path).sort(), ['smartme.sqlite', 'files/blobs/' + live.id].sort());
  assert.deepEqual(await readdir(join(directory, 'files', 'blobs')), [live.id]);

  const check = await restoreCheck(directory, { scratch: f.directory });
  assert.deepEqual(check.problems, []);
  assert.deepEqual([check.summary.published, check.summary.verified], [1, 1]);

  // A base restaurada sobe: o recover() conclui as duas retiradas pendentes sem blob no disco.
  const restored = new Store(join(directory, 'smartme.sqlite'), { log: null });
  f.stores.push(restored);
  const db = restored.db;
  assert.deepEqual(
    publishedUploads(db).map(upload => upload.fileId),
    [live.id],
  );
  assert.deepEqual(withdrawnUploads(db).sort(), [concluded.id, pendingWithBlob.id, pendingWithoutBlob.id].sort());
  await createRoomFileService(restored, { rootDir: join(directory, 'files') });
  for (const id of [pendingWithBlob.id, pendingWithoutBlob.id]) {
    const row = restored.get('SELECT reserved,blob_removed_at FROM room_uploads WHERE file_id=?', id);
    assert.equal(row.reserved, 0, id);
    assert.equal(typeof row.blob_removed_at, 'number', id);
  }
});

test('retirada entre o snapshot e a cópia dos blobs: o backup repete o snapshot e o restore-check passa', async t => {
  const f = await fixture(t);
  const keep = await f.publish(),
    raced = await f.publish();
  let snapshots = 0;
  const { directory, manifest } = await f.backup({
    afterSnapshot: async () => {
      if (++snapshots === 1) assert.equal((await f.withdraw(raced.id)).blob_removed, true);
    },
  });
  assert.equal(snapshots, 2);
  assert.deepEqual(manifest.uploads, { published: 1, verified: 1 });
  assert.deepEqual(manifest.files.map(file => file.path).sort(), ['smartme.sqlite', 'files/blobs/' + keep.id].sort());
  assert.deepEqual((await restoreCheck(directory, { scratch: f.directory })).problems, []);
});

test('blob ausente sem retirada continua falhando o backup (sem repetir o snapshot)', async t => {
  const f = await fixture(t);
  const lost = await f.publish();
  await rm(join(f.filesDirectory, 'blobs', lost.id));
  let snapshots = 0;
  await assert.rejects(f.backup({ afterSnapshot: async () => snapshots++ }), {
    message: `1 upload(s) publicado(s) sem blob (${lost.id}).`,
  });
  assert.equal(snapshots, 1);
});
