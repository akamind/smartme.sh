import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, stat, rm, chmod, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Store, SCHEMA_VERSION } from '../src/store.mjs';
import { serviceVersion } from '../src/version.mjs';
import { defaults, runBackup, serviceHostFromEnv } from '../scripts/backup.mjs';
import { ConfigError } from '../src/config.mjs';

const backupScript = new URL('../scripts/backup.mjs', import.meta.url).pathname;
const restoreScript = new URL('../scripts/restore-check.mjs', import.meta.url).pathname;
const secret = 'CONTEUDO-PRIVADO-QUE-NAO-PODE-SAIR';
const sha256 = data => createHash('sha256').update(data).digest('hex');

function run(script, args = [], extraEnv = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SMARTME_')));
  const child = spawn(process.execPath, [script, ...args], { env: { ...env, ...extraEnv } });
  let stdout = '',
    stderr = '';
  child.stdout.on('data', chunk => (stdout += chunk));
  child.stderr.on('data', chunk => (stderr += chunk));
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
}
const assertQuiet = result => {
  assert(!result.stdout.includes(secret), 'stdout não pode trazer conteúdo');
  assert(!result.stderr.includes(secret), 'stderr não pode trazer conteúdo');
};

// Base sintética com o mesmo contrato de room_uploads usado pelo backup e um
// escritor aberto em WAL (como o smartme.service no ar).
async function fixture(t, { blobs = 2, userVersion = SCHEMA_VERSION } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'smartme-ops-backup-'));
  const data = join(directory, 'data'),
    files = join(data, 'files'),
    blobsDirectory = join(files, 'blobs'),
    database = join(data, 'smartme.sqlite'),
    destination = join(directory, 'backups');
  await mkdir(blobsDirectory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(database);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
    CREATE TABLE principals(id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE rooms(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES principals(id));
    CREATE TABLE messages(id INTEGER PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), body TEXT NOT NULL);
    CREATE TABLE room_uploads(id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id),
      file_id TEXT NOT NULL UNIQUE, size_bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, state TEXT NOT NULL,
      message_id INTEGER REFERENCES messages(id));
    PRAGMA user_version=${userVersion};
    INSERT INTO principals VALUES ('admin','Admin');
    INSERT INTO rooms VALUES ('sala','admin');`);
  db.prepare('INSERT INTO messages(room_id, body) VALUES (?, ?)').run('sala', secret);
  const fileIds = [];
  for (let i = 0; i < blobs; i++) {
    const fileId = `arquivo${String(i).padStart(12, '0')}`,
      content = Buffer.from(`${secret}-${i}-`.repeat(50 + i));
    await writeFile(join(blobsDirectory, fileId), content, { mode: 0o600 });
    db.prepare('INSERT INTO room_uploads VALUES (?, ?, ?, ?, ?, ?, 1)').run(
      `up${i}`,
      'sala',
      fileId,
      content.length,
      sha256(content),
      'published',
    );
    fileIds.push(fileId);
  }
  // Pendente: o blob ainda não existe e não é exigido.
  db.prepare('INSERT INTO room_uploads VALUES (?, ?, ?, ?, ?, ?, NULL)').run(
    'pendente',
    'sala',
    'pendente000000000000',
    10,
    '0'.repeat(64),
    'pending',
  );
  const f = { directory, data, files, blobsDirectory, database, destination, db, fileIds };
  // Socket inexistente: o teste nunca consulta o serviço real em /home/smartme/run.
  f.socket = join(directory, 'sem-servico.sock');
  f.backup = (extra = []) =>
    run(backupScript, [
      '--database',
      database,
      '--files',
      files,
      '--destination',
      destination,
      '--socket',
      f.socket,
      ...extra,
    ]);
  t.after(async () => {
    if (db.isOpen) db.close();
    await rm(directory, { recursive: true, force: true });
  });
  return f;
}
const backupsOf = async destination => (await readdir(destination)).filter(name => /^\d{8}T\d{6}Z/.test(name)).sort();

test('backup: snapshot consistente do WAL, manifesto completo, 0700/0600 e origem intacta', async t => {
  const f = await fixture(t);
  // Linha confirmada no WAL e ainda não transferida para o arquivo principal.
  f.db.prepare('INSERT INTO messages(room_id, body) VALUES (?, ?)').run('sala', secret + '-wal');
  const before = {
    main: sha256(await readFile(f.database)),
    wal: sha256(await readFile(f.database + '-wal')),
    listing: (await readdir(f.data)).sort(),
  };
  const result = await f.backup(['--keep', '3']);
  assert.equal(result.code, 0, result.stderr);
  assertQuiet(result);
  assert.match(result.stdout, /Backup concluído: .*uploads publicados 2\/2 verificados/);
  assert.equal(sha256(await readFile(f.database)), before.main);
  assert.equal(sha256(await readFile(f.database + '-wal')), before.wal);
  assert.deepEqual((await readdir(f.data)).sort(), before.listing);

  const [name] = await backupsOf(f.destination);
  const directory = join(f.destination, name);
  assert.equal((await stat(f.destination)).mode & 0o777, 0o700);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
  assert.equal(manifest.format, 'smartme-backup/1');
  assert.equal(manifest.code_version, serviceVersion);
  assert.equal(manifest.service, null);
  assert.equal(manifest.label, null);
  assert.equal(manifest.database.user_version, SCHEMA_VERSION);
  assert.equal(manifest.database.integrity_check, 'ok');
  assert.equal(manifest.database.foreign_key_violations, 0);
  assert.deepEqual(manifest.database.tables, { messages: 2, principals: 1, room_uploads: 3, rooms: 1 });
  assert.deepEqual(manifest.uploads, { published: 2, verified: 2 });
  assert.equal(manifest.blobs.count, 2);
  assert.equal(manifest.files.length, 3);
  const sums = await readFile(join(directory, 'SHA256SUMS'), 'utf8');
  for (const file of manifest.files) {
    const content = await readFile(join(directory, file.path));
    assert.equal(file.bytes, content.length);
    assert.equal(file.sha256, sha256(content));
    assert(sums.includes(`${file.sha256}  ${file.path}\n`));
    assert.equal((await stat(join(directory, file.path))).mode & 0o777, 0o600);
  }
  for (const extra of ['manifest.json', 'SHA256SUMS'])
    assert.equal((await stat(join(directory, extra))).mode & 0o777, 0o600);
  const copy = new DatabaseSync(join(directory, 'smartme.sqlite'), { readOnly: true });
  try {
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 2);
    assert.equal(copy.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  } finally {
    copy.close();
  }
  assert.deepEqual(
    (await readdir(directory)).sort(),
    ['SHA256SUMS', 'smartme.sqlite', 'files', 'manifest.json'].sort(),
    'a cópia é autossuficiente, sem -wal/-shm',
  );
});

test('restore-check: aprova o backup e acusa blob corrompido, ausente, extra ou permissão aberta', async t => {
  const f = await fixture(t);
  assert.equal((await f.backup()).code, 0);
  const [name] = await backupsOf(f.destination);
  const directory = join(f.destination, name);
  const ok = await run(restoreScript, [directory]);
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /Ensaio de restauração OK: .*uploads publicados 2\/2 com blob íntegro/);
  assertQuiet(ok);
  // Sem argumento: o mais recente de SMARTME_BACKUP_DIR.
  const newest = await run(restoreScript, [], { SMARTME_BACKUP_DIR: f.destination });
  assert.equal(newest.code, 0, newest.stderr);
  assert(newest.stdout.includes(directory));

  const blob = join(directory, 'files', 'blobs', f.fileIds[0]);
  const original = await readFile(blob);
  const corrupted = Buffer.from(original);
  corrupted[0] ^= 0xff;
  await writeFile(blob, corrupted, { mode: 0o600 });
  const damaged = await run(restoreScript, [directory]);
  assert.equal(damaged.code, 1);
  assert.match(damaged.stderr, /divergente/);
  assert(damaged.stderr.includes(f.fileIds[0]));
  assertQuiet(damaged);

  await unlink(blob);
  const missing = await run(restoreScript, [directory]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /sem blob/);
  assertQuiet(missing);

  await writeFile(blob, original, { mode: 0o600 });
  await writeFile(join(directory, 'files', 'blobs', 'intruso00000000000000'), 'x', { mode: 0o600 });
  const extra = await run(restoreScript, [directory]);
  assert.equal(extra.code, 1);
  assert.match(extra.stderr, /fora do manifesto/);
  await unlink(join(directory, 'files', 'blobs', 'intruso00000000000000'));

  await chmod(join(directory, 'smartme.sqlite'), 0o644);
  const loose = await run(restoreScript, [directory]);
  assert.equal(loose.code, 1);
  assert.match(loose.stderr, /permissão aberta/);
  await chmod(join(directory, 'smartme.sqlite'), 0o600);
  assert.equal((await run(restoreScript, [directory])).code, 0);

  // Manifesto que não bate com a base (contagem adulterada).
  const manifestPath = join(directory, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.database.tables.messages = 99;
  await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
  const counts = await run(restoreScript, [directory]);
  assert.equal(counts.code, 1);
  assert.match(counts.stderr, /contagem divergente em 1 tabela\(s\) \(messages\)/);
});

test('backup: upload publicado sem blob falha e não deixa diretório parcial', async t => {
  const f = await fixture(t);
  await unlink(join(f.blobsDirectory, f.fileIds[1]));
  const result = await f.backup();
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Backup falhou: 1 upload\(s\) publicado\(s\) sem blob/);
  assertQuiet(result);
  assert.deepEqual(await readdir(f.destination), []);
});

test('backup: retenção mantém só os N mais recentes', async t => {
  const f = await fixture(t, { blobs: 1 });
  const names = [];
  for (let i = 0; i < 4; i++) {
    const result = await f.backup(['--keep', '2']);
    assert.equal(result.code, 0, result.stderr);
    names.push(
      result.stdout
        .match(/Backup concluído: (\S+) /)[1]
        .split('/')
        .pop(),
    );
  }
  assert.equal(new Set(names).size, 4, names.join(' '));
  const kept = await backupsOf(f.destination);
  assert.deepEqual(kept, names.slice(2).sort(), `criados ${names.join(' ')}; mantidos ${kept.join(' ')}`);
  assert.match((await f.backup(['--keep', '0'])).stderr, /retenção precisa ser um inteiro/);
});

test('backup: vários no mesmo segundo nunca reaproveitam nome apagado pela retenção', async t => {
  const f = await fixture(t, { blobs: 1 });
  const now = new Date('2026-11-03T03:30:00.500Z'),
    names = [];
  for (let i = 0; i < 5; i++) {
    const result = await runBackup({
      database: f.database,
      filesDirectory: f.files,
      destination: f.destination,
      keep: 2,
      socket: null,
      now,
    });
    names.push(result.directory.split('/').pop());
  }
  const base = '20261103T033000Z';
  assert.deepEqual(names, [base, `${base}-2`, `${base}-3`, `${base}-4`, `${base}-5`]);
  assert.deepEqual(await backupsOf(f.destination), [`${base}-4`, `${base}-5`]);
});

test('backup e ensaio aceitam a base real criada pelo Store', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'smartme-ops-store-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = join(directory, 'smartme.sqlite');
  const store = new Store(database);
  store.run(
    "INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)",
    Date.now(),
  );
  store.close();
  const destination = join(directory, 'backups');
  const result = await run(backupScript, [
    '--database',
    database,
    '--files',
    join(directory, 'files'),
    '--destination',
    destination,
    '--socket',
    join(directory, 'sem-servico.sock'),
  ]);
  assert.equal(result.code, 0, result.stderr);
  const [name] = await backupsOf(destination);
  const check = await run(restoreScript, [join(destination, name)]);
  assert.equal(check.code, 0, check.stderr);
  const manifest = JSON.parse(await readFile(join(destination, name, 'manifest.json'), 'utf8'));
  assert.equal(manifest.database.user_version, SCHEMA_VERSION);
  assert.equal(manifest.database.tables.principals, 1);
});

test('backup: --schema-status lê o esquema sem migrar e o rótulo fica fora da retenção', async t => {
  const f = await fixture(t, { blobs: 1, userVersion: SCHEMA_VERSION - 1 });
  const status = await run(backupScript, ['--schema-status', '--database', f.database]);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(status.stdout.trim(), `${SCHEMA_VERSION - 1} ${SCHEMA_VERSION}`);
  assert.equal(f.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION - 1);
  const missing = await run(backupScript, ['--schema-status', '--database', join(f.directory, 'nao-existe.sqlite')]);
  assert.equal(missing.stdout.trim(), `none ${SCHEMA_VERSION}`);

  const label = `pre-schema-${SCHEMA_VERSION}`;
  const labelled = await f.backup(['--label', label]);
  assert.equal(labelled.code, 0, labelled.stderr);
  assert.match(labelled.stdout, new RegExp(`Rótulo ${label}: fora da retenção`));
  const [name] = (await readdir(f.destination)).filter(entry => entry.endsWith(label));
  assert.match(name, new RegExp(`^\\d{8}T\\d{6}Z-${label}$`));
  const manifest = JSON.parse(await readFile(join(f.destination, name, 'manifest.json'), 'utf8'));
  assert.equal(manifest.label, label);
  assert.equal(manifest.database.user_version, SCHEMA_VERSION - 1);
  assert.equal((await run(restoreScript, [join(f.destination, name)])).code, 0);
  for (let i = 0; i < 2; i++) assert.equal((await f.backup(['--keep', '1'])).code, 0);
  assert((await readdir(f.destination)).includes(name), 'a retenção não apaga o backup rotulado (pré-migração)');
  assert.equal((await backupsOf(f.destination)).filter(entry => !entry.endsWith(label)).length, 1);
  assert.match((await f.backup(['--label', '10-numerico'])).stderr, /Rótulo inválido/);
  // O ensaio sem argumento continua no mais recente da rotação, não no rotulado.
  const newest = await run(restoreScript, [], { SMARTME_BACKUP_DIR: f.destination });
  assert.equal(newest.code, 0, newest.stderr);
  assert(!newest.stdout.includes(label));
});

test('backup: registra a versão do serviço em execução pelo /healthz do socket', async t => {
  const f = await fixture(t, { blobs: 0 });
  const server = createServer((req, res) => {
    res.writeHead(req.url === '/healthz' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'smartme', version: '9.8.7', schema_version: SCHEMA_VERSION - 1 }));
  });
  await new Promise(resolve => server.listen(f.socket, resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const result = await f.backup();
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`serviço 9\\.8\\.7/esquema ${SCHEMA_VERSION - 1}`));
  const [name] = await backupsOf(f.destination);
  const manifest = JSON.parse(await readFile(join(f.destination, name, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.service, { version: '9.8.7', schema_version: SCHEMA_VERSION - 1 });
});

test('backup: destino padrão fora da home do root; SMARTME_BACKUP_DIR e o Host de SMARTME_ORIGIN valem', async t => {
  assert.equal(defaults.destination, '/var/backups/smartme/auto');
  assert.equal(defaults.serviceHost, 'localhost');
  const f = await fixture(t, { blobs: 0 });
  const hosts = [];
  const server = createServer((req, res) => {
    hosts.push(req.headers.host);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'smartme', version: '9.8.7', schema_version: SCHEMA_VERSION }));
  });
  await new Promise(resolve => server.listen(f.socket, resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const args = ['--database', f.database, '--files', f.files, '--socket', f.socket];
  const byEnv = await run(backupScript, args, { SMARTME_BACKUP_DIR: f.destination });
  assert.equal(byEnv.code, 0, byEnv.stderr);
  assert(byEnv.stdout.includes(`Backup concluído: ${f.destination}/`), byEnv.stdout);
  const withOrigin = await run(backupScript, args, {
    SMARTME_BACKUP_DIR: f.destination,
    SMARTME_ORIGIN: 'https://smartme.example:8443',
  });
  assert.equal(withOrigin.code, 0, withOrigin.stderr);
  assert.deepEqual(hosts, ['localhost', 'smartme.example:8443']);
  assert.equal((await backupsOf(f.destination)).length, 2);
});

test('backup: SMARTME_ORIGIN inválida sai 78 com a mesma mensagem dos outros pontos de entrada', async t => {
  assert.equal(serviceHostFromEnv({}), 'localhost');
  assert.equal(serviceHostFromEnv({ SMARTME_ORIGIN: 'https://Smartme.Example:8443/x' }), 'smartme.example:8443');
  assert.throws(() => serviceHostFromEnv({ SMARTME_ORIGIN: 'smartme.example' }), ConfigError);
  const dir = await mkdtemp(join(tmpdir(), 'smartme-backup-origin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const database = join(dir, 'nao-existe.sqlite');
  const bad = await run(backupScript, ['--schema-status', '--database', database], {
    SMARTME_ORIGIN: 'smartme.example',
  });
  assert.equal(bad.code, 78, bad.stderr);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /^SMARTME_ORIGIN inválida: /);
  await assert.rejects(stat(database));
});
