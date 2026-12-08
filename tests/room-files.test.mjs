import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, symlink, writeFile, readFile, chmod, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { Readable, PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { createRoomFileStorage } from '../src/room-files.mjs';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function fixture(t, maxFileBytes = 1024) {
  const rootDir = await mkdtemp(join(tmpdir(), 'smartme-files-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const storage = await createRoomFileStorage({ rootDir, maxFileBytes });
  const publish = async bytes => {
    const staged = await storage.stage({ source: Readable.from([bytes]) });
    const fileId = randomUUID();
    return storage.commit({ ...staged, fileId, expectedBytes: staged.byteLength, expectedSha256: staged.sha256 });
  };
  return { storage, rootDir, publish };
}
const read = async stream => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
};
async function written(path, expected) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const data = await readFile(path).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (data?.length >= expected) return data;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('O writer não produziu o parcial dentro do prazo de teste.');
}

test('bytes binários têm hash/tamanho estáveis e commit repetido não cria outro blob', async t => {
  const { storage, rootDir } = await fixture(t),
    bytes = Buffer.from([0, 255, 1, 128, 13, 10]);
  const staged = await storage.stage({
    source: Readable.from([bytes.subarray(0, 2), bytes.subarray(2)]),
    expectedBytes: bytes.length,
    expectedSha256: hash(bytes),
  });
  assert.equal(staged.sha256, hash(bytes));
  assert.equal(staged.byteLength, bytes.length);
  const input = {
    stageId: staged.stageId,
    fileId: randomUUID(),
    expectedBytes: bytes.length,
    expectedSha256: hash(bytes),
  };
  assert.equal((await storage.commit(input)).duplicate, false);
  assert.equal((await storage.commit(input)).duplicate, true);
  assert.deepEqual(await read(await storage.open(input)), bytes);
  assert.deepEqual(await storage.inspect(input), { byteLength: bytes.length, sha256: hash(bytes) });
  assert.deepEqual(await readdir(join(rootDir, 'staging')), []);
  assert.equal((await readdir(join(rootDir, 'blobs'))).length, 1);
});
test('limite exato passa; byte extra, hash/tamanho divergentes e fonte com erro limpam parcial', async t => {
  const { storage, rootDir } = await fixture(t, 4);
  assert.equal((await storage.stage({ source: [Buffer.alloc(4)] })).byteLength, 4);
  const before = await readdir(join(rootDir, 'staging'));
  for (const options of [
    { source: [Buffer.alloc(5)] },
    { source: [Buffer.alloc(2)], expectedBytes: 3 },
    { source: [Buffer.alloc(2)], expectedSha256: hash(Buffer.alloc(3)) },
    {
      source: (async function* () {
        yield Buffer.from('a');
        throw new Error('saída privada de teste');
      })(),
    },
  ]) {
    await assert.rejects(storage.stage(options), error => error.status >= 400 && !error.message.includes('privada'));
    assert.deepEqual(await readdir(join(rootDir, 'staging')), before);
  }
});
test('abortar uma fonte ocupada termina e remove bytes parciais', { timeout: 3000 }, async t => {
  const { storage, rootDir } = await fixture(t),
    source = new PassThrough(),
    controller = new AbortController();
  const transfer = storage.stage({ source, signal: controller.signal });
  source.write('parcial');
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(transfer, error => error.code === 'aborted');
  assert.deepEqual(await readdir(join(rootDir, 'staging')), []);
});
test('staging exclusivo e blobs imutáveis resistem a concorrência sem apagar dados anteriores', async t => {
  const { storage } = await fixture(t),
    stageId = randomUUID(),
    bytes = Buffer.from('entregaA');
  await storage.stage({ source: [bytes], stageId });
  await assert.rejects(storage.stage({ source: [Buffer.from('outra')], stageId }), error => error.status === 409);
  const fileId = randomUUID(),
    input = { stageId, fileId, expectedBytes: bytes.length, expectedSha256: hash(bytes) };
  const results = await Promise.all([storage.commit(input), storage.commit(input)]);
  assert(results.every(r => r.fileId === fileId));
  assert.deepEqual(await read(await storage.open({ fileId })), bytes);
  const other = await storage.stage({ source: [Buffer.from('entregaB')] });
  await assert.rejects(
    storage.commit({ stageId: other.stageId, fileId, expectedBytes: 8, expectedSha256: hash(Buffer.from('entregaB')) }),
    error => error.status === 409,
  );
  assert.deepEqual(await read(await storage.open({ fileId })), bytes);
});
test('IDs e symlinks não permitem seguir caminhos nem baixar conteúdo fora da raiz', async t => {
  const { storage, rootDir } = await fixture(t),
    outside = join(rootDir, 'private-outside');
  await writeFile(outside, 'segredo local');
  for (const fileId of ['../../private-outside', '/etc/passwd', 'x', 'a'.repeat(100)])
    await assert.rejects(storage.open({ fileId }), error => error.status === 400);
  const fileId = randomUUID();
  await symlink(outside, join(rootDir, 'blobs', fileId));
  await assert.rejects(storage.open({ fileId }));
  await storage.remove({ fileId });
  assert.equal(await readFile(outside, 'utf8'), 'segredo local');
  const unsafe = join(rootDir, 'unsafe');
  await symlink(rootDir, unsafe);
  await assert.rejects(createRoomFileStorage({ rootDir: unsafe }));
  await chmod(rootDir, 0o755);
  await assert.rejects(storage.inspect({ fileId }), error => error.code === 'unsafe_storage_directory');
  await chmod(rootDir, 0o700);
});
test('descartar stage e retirar blob são idempotentes e independentes', async t => {
  const { storage, publish } = await fixture(t),
    published = await publish(Buffer.from('preservar'));
  const staged = await storage.stage({ source: [Buffer.from('temporário')] });
  await storage.discard(staged);
  assert((await storage.discard(staged)).discarded);
  assert.deepEqual(await read(await storage.open(published)), Buffer.from('preservar'));
  const own = await storage.stage({ source: [Buffer.from('blob')] });
  const fileId = randomUUID();
  await storage.commit({ stageId: own.stageId, fileId, expectedBytes: own.byteLength, expectedSha256: own.sha256 });
  await storage.remove({ fileId });
  assert((await storage.remove({ fileId })).removed);
  assert.deepEqual(await read(await storage.open(published)), Buffer.from('preservar'));
});

test(
  'stage em escrita não pode publicar um prefixo nem ser apagado por outra tentativa do mesmo ID',
  { timeout: 5000 },
  async t => {
    const { storage, rootDir } = await fixture(t),
      source = new PassThrough(),
      stageId = randomUUID(),
      fileId = randomUUID();
    const prefix = Buffer.from('prefixo'),
      suffix = Buffer.from('-restante'),
      transfer = storage.stage({ source, stageId });
    source.write(prefix);
    await written(join(rootDir, 'staging', stageId + '.part'), prefix.length);
    assert.deepEqual(await readdir(join(rootDir, 'staging')), [stageId + '.part']);
    await assert.rejects(
      storage.stage({ source: [Buffer.from('outra tentativa')], stageId }),
      error => error.code === 'file_conflict',
    );
    assert.equal((await lstat(join(rootDir, 'staging', stageId + '.part'))).isFile(), true);
    await assert.rejects(
      storage.commit({ stageId, fileId, expectedBytes: prefix.length, expectedSha256: hash(prefix) }),
      error => error.code === 'file_not_found',
    );
    assert.deepEqual(await readdir(join(rootDir, 'blobs')), []);
    source.end(suffix);
    const staged = await transfer,
      bytes = Buffer.concat([prefix, suffix]);
    assert.deepEqual(await readdir(join(rootDir, 'staging')), [stageId]);
    await storage.commit({ stageId, fileId, expectedBytes: staged.byteLength, expectedSha256: staged.sha256 });
    assert.deepEqual(await read(await storage.open({ fileId })), bytes);
  },
);

test(
  'discard limpa apenas ready/parcial do upload indicado e conserva outro writer ativo',
  { timeout: 5000 },
  async t => {
    const { storage, rootDir } = await fixture(t),
      a = randomUUID(),
      b = randomUUID(),
      sourceA = new PassThrough(),
      sourceB = new PassThrough(),
      controller = new AbortController();
    const first = storage.stage({ stageId: a, source: sourceA, signal: controller.signal }),
      second = storage.stage({ stageId: b, source: sourceB });
    sourceA.write('A');
    sourceB.write('B');
    await Promise.all([
      written(join(rootDir, 'staging', a + '.part'), 1),
      written(join(rootDir, 'staging', b + '.part'), 1),
    ]);
    await storage.discard({ stageId: a });
    controller.abort();
    await assert.rejects(first, error => error.code === 'aborted');
    assert.deepEqual(await readdir(join(rootDir, 'staging')), [b + '.part']);
    sourceB.end(' preservado');
    const ready = await second;
    await storage.discard({ stageId: a });
    const fileId = randomUUID();
    await storage.commit({ stageId: b, fileId, expectedBytes: ready.byteLength, expectedSha256: ready.sha256 });
    assert.deepEqual(await read(await storage.open({ fileId })), Buffer.from('B preservado'));
  },
);

test(
  'queda de processo após promover e fsync do blob é reconciliada sem duplicar ou perder bytes',
  { timeout: 10000 },
  async t => {
    const { rootDir } = await fixture(t),
      stageId = randomUUID(),
      fileId = randomUUID();
    const program = `import {createRoomFileStorage} from ${JSON.stringify(new URL('../src/room-files.mjs', import.meta.url).href)};
import {link,open} from 'node:fs/promises';
import {constants} from 'node:fs';
import {join} from 'node:path';
const [rootDir,stageId,fileId]=process.argv.slice(1);
const storage=await createRoomFileStorage({rootDir,maxFileBytes:1024});
const staged=await storage.stage({stageId,source:[Buffer.from('bytes antes da queda')]});
await link(join(rootDir,'staging',stageId),join(rootDir,'blobs',fileId));
const directory=await open(join(rootDir,'blobs'),constants.O_RDONLY|constants.O_DIRECTORY);
await directory.sync();await directory.close();
process.stdout.write(JSON.stringify({stageId,fileId,expectedBytes:staged.byteLength,expectedSha256:staged.sha256})+'\\n',()=>process.exit(23));`;
    const stopped = spawnSync(process.execPath, ['--input-type=module', '-e', program, rootDir, stageId, fileId], {
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(stopped.error, undefined);
    assert.equal(stopped.status, 23, stopped.stderr);
    const input = JSON.parse(stopped.stdout),
      recovered = await createRoomFileStorage({ rootDir, maxFileBytes: 1024 });
    assert.deepEqual(await readdir(join(rootDir, 'staging')), [stageId]);
    assert.deepEqual(await readdir(join(rootDir, 'blobs')), [fileId]);
    assert.equal((await recovered.commit(input)).duplicate, true);
    assert.deepEqual(await readdir(join(rootDir, 'staging')), []);
    assert.deepEqual(await readdir(join(rootDir, 'blobs')), [fileId]);
    const restarted = await createRoomFileStorage({ rootDir, maxFileBytes: 1024 });
    assert.equal((await restarted.commit(input)).duplicate, true);
    assert.deepEqual(await read(await restarted.open({ fileId })), Buffer.from('bytes antes da queda'));
  },
);

test('open transmite intervalo inclusivo e páginas de 16 KiB sem ler o blob inteiro', async t => {
  const { storage, publish } = await fixture(t, 60000),
    bytes = Buffer.from(Array.from({ length: 50000 }, (_, index) => index % 256)),
    published = await publish(bytes);
  assert.deepEqual(
    await read(await storage.open({ ...published, start: 16380, end: 16380 + 16383 })),
    bytes.subarray(16380, 16380 + 16384),
  );
  assert.deepEqual(
    await read(await storage.open({ ...published, start: bytes.length - 2, end: bytes.length + 500 })),
    bytes.subarray(-2),
  );
  assert.equal((await read(await storage.open({ ...published, start: bytes.length + 1 }))).length, 0);
  const chunks = [];
  for await (const chunk of await storage.open(published)) {
    assert(chunk.length <= 16384);
    chunks.push(chunk);
  }
  assert.deepEqual(Buffer.concat(chunks), bytes);
  for (const range of [
    { start: -1 },
    { start: 1.1 },
    { start: '1' },
    { start: null },
    { start: Number.MAX_SAFE_INTEGER + 1 },
    { start: 2, end: 1 },
    { end: -1 },
    { end: '1' },
    { end: null },
  ])
    await assert.rejects(storage.open({ ...published, ...range }), error => error.code === 'invalid_file_range');
  const empty = await publish(Buffer.alloc(0));
  assert.equal((await read(await storage.open({ ...empty, start: 0, end: 0 }))).length, 0);
});

test('parcial symlink não modifica alvo externo e FIFO é recusado sem bloquear', { timeout: 5000 }, async t => {
  const { storage, rootDir } = await fixture(t),
    stageId = randomUUID(),
    outside = join(rootDir, 'outside');
  await writeFile(outside, 'preservar bytes externos');
  await symlink(outside, join(rootDir, 'staging', stageId + '.part'));
  await assert.rejects(
    storage.stage({ stageId, source: [Buffer.from('substituir')] }),
    error => error.code === 'file_conflict',
  );
  await storage.discard({ stageId });
  assert.equal(await readFile(outside, 'utf8'), 'preservar bytes externos');
  const fileId = randomUUID(),
    fifo = join(rootDir, 'blobs', fileId),
    made = spawnSync('mkfifo', ['-m', '600', fifo], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  const program = `import {createRoomFileStorage} from ${JSON.stringify(new URL('../src/room-files.mjs', import.meta.url).href)};
try{const storage=await createRoomFileStorage({rootDir:process.argv[1]});await storage.open({fileId:process.argv[2]});process.exit(2);}
catch(error){process.stdout.write(error.code);process.exit(error.code==='invalid_blob'?0:3);}`;
  const checked = spawnSync(process.execPath, ['--input-type=module', '-e', program, rootDir, fileId], {
    encoding: 'utf8',
    timeout: 1500,
  });
  assert.equal(checked.error, undefined);
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(checked.stdout, 'invalid_blob');
});
