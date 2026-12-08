#!/usr/bin/env node
// Backup do smartme.sh, executado como root (smartme-backup.service).
//
// 1. Snapshot consistente do SQLite pela API de backup do node:sqlite, numa
//    única etapa, a partir de uma conexão somente leitura na origem.
// 2. Cópia dos blobs publicados de data/files/blobs. Um blob é gravado antes de
//    a linha de room_uploads virar 'published' e nunca muda depois, então copiar
//    depois do snapshot cobre todos os blobs que o snapshot referencia. A exceção
//    é a retirada pelo administrador (1.13): o blob de um arquivo retirado não é
//    exigido nem copiado, e uma retirada entre o snapshot e a cópia faz o backup
//    repetir o snapshot (até 3 vezes).
// 3. Verificação na cópia (integrity_check, foreign_key_check, cada upload
//    publicado com blob de tamanho e SHA-256 corretos) e manifesto com versão
//    da aplicação, user_version, contagens, tamanhos e SHA-256 de cada arquivo.
// 4. Publicação atômica (rename de um diretório temporário) e retenção dos N
//    backups mais recentes.
//
// Nada do conteúdo da base ou dos arquivos é impresso; só contagens e caminhos.
import { DatabaseSync, backup } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import { chmod, lchown, lstat, mkdir, mkdtemp, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serviceVersion } from '../src/version.mjs';
import { ConfigError, EX_CONFIG, originFromEnv } from '../src/config.mjs';
import { databaseFile, databasePath, previousDatabaseFile, startmeDatabaseFile } from '../src/env.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const defaults = {
  database: join(root, 'data', databaseFile),
  filesDirectory: join(root, 'data/files'),
  destination: '/var/backups/smartme/auto',
  keep: 14,
  socket: join(root, 'run/smartme.sock'),
  // Host das chamadas pelo socket (o servidor só valida Origin); o CLI usa o de SMARTME_ORIGIN.
  serviceHost: 'localhost',
};
export const manifestFormat = 'smartme-backup/1';
// Nome da base dentro do backup, por formato de manifesto. Exceção mantida por segurança de dados, que
// NÃO é legado a retirar: os backups feitos antes da 1.14 (dots-backup/1, com dots.sqlite) e os da 1.14
// à 1.37 (startme-backup/1, com startme.sqlite) continuam restauráveis e conferíveis para sempre.
export const backupDatabaseFiles = {
  [manifestFormat]: databaseFile,
  'startme-backup/1': startmeDatabaseFile,
  'dots-backup/1': previousDatabaseFile,
};
// Mesmo formato de identificador aceito pelo armazenamento de arquivos.
export const blobName = /^[A-Za-z0-9][A-Za-z0-9_-]{15,79}$/;
export const backupName = /^\d{8}T\d{6}Z(?:-\d+)?$/;
// Rótulo começa com letra: nunca se confunde com o sufixo numérico e fica fora
// da retenção (ex.: pre-schema-10, antes de uma migração).
export const labelPattern = /^[a-z][a-z0-9.-]{0,39}$/;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const chunkSize = 1 << 20;

export class BackupError extends Error {}
const fail = message => {
  throw new BackupError(message);
};
const sample = list => list.slice(0, 5).join(', ') + (list.length > 5 ? ', …' : '');

// Lê (e opcionalmente copia) um arquivo regular calculando tamanho e SHA-256.
export async function digestFile(source, destination = null) {
  const input = await open(source, readFlags);
  let output = null;
  try {
    if (!(await input.stat()).isFile()) fail(`${source} não é um arquivo regular.`);
    if (destination) output = await open(destination, 'wx', 0o600);
    const hash = createHash('sha256'),
      buffer = Buffer.allocUnsafe(chunkSize);
    let bytes = 0;
    for (;;) {
      const { bytesRead } = await input.read(buffer, 0, chunkSize, null);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      if (output) {
        let written = 0;
        while (written < bytesRead) written += (await output.write(buffer, written, bytesRead - written)).bytesWritten;
      }
      bytes += bytesRead;
    }
    if (output) await output.sync();
    return { bytes, sha256: hash.digest('hex') };
  } finally {
    await output?.close();
    await input.close();
  }
}

async function syncPath(path) {
  const handle = await open(path, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const quote = name => '"' + name.replaceAll('"', '""') + '"';
export function tableCounts(db) {
  const tables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all();
  const counts = {};
  for (const { name } of tables) counts[name] = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${quote(name)}`).get().n);
  return counts;
}

export function checkDatabase(db) {
  const integrity = db.prepare('PRAGMA integrity_check').all();
  const integrityOk = integrity.length === 1 && Object.values(integrity[0])[0] === 'ok';
  return {
    integrityCheck: integrityOk ? 'ok' : `${integrity.length} problema(s)`,
    integrityOk,
    foreignKeyViolations: db.prepare('PRAGMA foreign_key_check').all().length,
    userVersion: Number(db.prepare('PRAGMA user_version').get().user_version),
  };
}

const uploadColumns = db => {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='room_uploads'").get();
  return exists
    ? new Set(
        db
          .prepare("SELECT name FROM pragma_table_info('room_uploads')")
          .all()
          .map(c => c.name),
      )
    : null;
};
// Uploads publicados cujo blob o backup exige. Retirado (esquema 11) fica fora: o blob de uma
// retirada concluída já foi removido, e o de uma pendente o serviço remove a qualquer momento. Base
// sem as colunas da retirada (esquema ≤ 10) não tem arquivo retirado.
export function publishedUploads(db) {
  const columns = uploadColumns(db);
  if (!columns) return [];
  const live = columns.has('withdrawn_at') ? ' AND withdrawn_at IS NULL' : '';
  return db
    .prepare(`SELECT file_id AS fileId, size_bytes AS bytes, sha256 FROM room_uploads WHERE state='published'${live}`)
    .all()
    .map(row => ({ fileId: row.fileId, bytes: Number(row.bytes), sha256: row.sha256 }));
}
// file_id dos arquivos retirados, com a remoção concluída ou não: o blob deles não entra no backup.
export function withdrawnUploads(db, fileIds = null) {
  if (!uploadColumns(db)?.has('withdrawn_at')) return [];
  const rows = db.prepare('SELECT file_id AS fileId FROM room_uploads WHERE withdrawn_at IS NOT NULL').all();
  return rows.map(row => row.fileId).filter(fileId => fileIds === null || fileIds.includes(fileId));
}

// lookup(fileId) devolve { bytes, sha256 } do blob disponível, ou null.
export async function verifyUploads(uploads, lookup) {
  const missing = [],
    mismatched = [];
  for (const upload of uploads) {
    const blob = typeof upload.fileId === 'string' && blobName.test(upload.fileId) ? await lookup(upload.fileId) : null;
    if (!blob) missing.push(String(upload.fileId));
    else if (blob.bytes !== upload.bytes || blob.sha256 !== upload.sha256) mismatched.push(upload.fileId);
  }
  return {
    published: uploads.length,
    verified: uploads.length - missing.length - mismatched.length,
    missing,
    mismatched,
  };
}

export function uploadProblems(result) {
  const problems = [];
  if (result.missing.length)
    problems.push(`${result.missing.length} upload(s) publicado(s) sem blob (${sample(result.missing)})`);
  if (result.mismatched.length)
    problems.push(`${result.mismatched.length} blob(s) com tamanho/SHA-256 divergente (${sample(result.mismatched)})`);
  return problems;
}

// Mais recente primeiro; nomes do mesmo segundo levam sufixo -2, -3, ….
const backupOrder = name => {
  const [base, suffix = '1'] = name.split('-');
  return [base, Number(suffix)];
};
export async function listBackups(destination) {
  let entries;
  try {
    entries = await readdir(destination, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter(entry => entry.isDirectory() && backupName.test(entry.name))
    .map(entry => entry.name)
    .sort((a, b) => {
      const [baseA, nA] = backupOrder(a),
        [baseB, nB] = backupOrder(b);
      return baseA === baseB ? nB - nA : baseA < baseB ? 1 : -1;
    });
}

async function privateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory()) fail(`${path} não é um diretório.`);
  if (info.uid !== process.getuid()) fail(`${path} pertence a outro usuário.`);
  if (info.mode & 0o077) await chmod(path, 0o700);
}

const stampOf = date =>
  date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
// Sufixo maior que qualquer um já usado no mesmo segundo: a retenção apaga os
// mais antigos, e reaproveitar o nome-base faria o backup novo parecer o mais velho.
async function freeName(destination, base) {
  let highest = 0;
  for (const name of await readdir(destination)) {
    if (name === base) highest = Math.max(highest, 1);
    else if (name.startsWith(base + '-') && /^\d+$/.test(name.slice(base.length + 1)))
      highest = Math.max(highest, Number(name.slice(base.length + 1)));
  }
  return highest ? `${base}-${highest + 1}` : base;
}

async function sidecars(database) {
  const state = {};
  for (const suffix of ['-wal', '-shm']) {
    try {
      const info = await lstat(database + suffix);
      state[suffix] = { uid: info.uid, gid: info.gid };
    } catch {
      state[suffix] = null;
    }
  }
  return state;
}

// Versão do serviço em execução, pelo /healthz do socket Unix (sem rede). Null se
// o serviço estiver parado ou não responder em 2 s; o backup não depende disso.
// Host das chamadas pelo socket: o de SMARTME_ORIGIN quando definida (validada como nos demais pontos de
// entrada, com a mesma mensagem e saída 78), senão localhost. O servidor só valida Origin.
export function serviceHostFromEnv(env = process.env) {
  return env.SMARTME_ORIGIN ? new URL(originFromEnv(env)).host : defaults.serviceHost;
}

export function serviceStatus(socket, { host = defaults.serviceHost, timeoutMs = 2000 } = {}) {
  return new Promise(resolve => {
    if (!socket) return resolve(null);
    const req = request({ socketPath: socket, path: '/healthz', host, timeout: timeoutMs }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        if (data.length < 65536) data += chunk;
      });
      res.on('end', () => {
        try {
          const body = res.statusCode === 200 ? JSON.parse(data) : null;
          resolve(
            body && typeof body.version === 'string'
              ? {
                  version: body.version.slice(0, 40),
                  schema_version: Number.isSafeInteger(body.schema_version) ? body.schema_version : null,
                }
              : null,
          );
        } catch {
          resolve(null);
        }
      });
      res.on('error', () => resolve(null));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    req.end();
  });
}

// Esquema da base (lido sem migrar) e o esquema que o código em disco espera.
export async function schemaStatus(database) {
  const { SCHEMA_VERSION } = await import('../src/store.mjs');
  const info = await lstat(database).catch(() => null);
  if (!info?.isFile()) return { current: null, target: SCHEMA_VERSION };
  const db = new DatabaseSync(database, { readOnly: true, timeout: 15000 });
  try {
    return { current: Number(db.prepare('PRAGMA user_version').get().user_version), target: SCHEMA_VERSION };
  } finally {
    db.close();
  }
}

async function snapshot(database, target, { attempts = 3 } = {}) {
  for (let attempt = 1; ; attempt++) {
    // timeout = busy timeout: espera um bloqueio passageiro do serviço em vez de falhar.
    const source = new DatabaseSync(database, { readOnly: true, timeout: 15000 });
    try {
      // Todas as páginas numa única etapa: uma transação de leitura, sem reinícios.
      await backup(source, target, { rate: 0x7fffffff });
      return attempt;
    } catch (error) {
      await rm(target, { force: true });
      if (attempt >= attempts) throw error;
    } finally {
      source.close();
    }
    await new Promise(resolve => setTimeout(resolve, 2000 * attempt));
  }
}

async function copyBlobs(sourceDirectory, targetDirectory, withdrawn = new Set()) {
  const blobs = new Map();
  let skipped = 0,
    withdrawnSkipped = 0;
  let entries = [];
  try {
    entries = await readdir(sourceDirectory, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await mkdir(targetDirectory, { recursive: true, mode: 0o700 });
  for (const entry of entries) {
    if (!entry.isFile() || !blobName.test(entry.name)) {
      skipped++;
      continue;
    }
    if (withdrawn.has(entry.name)) {
      withdrawnSkipped++;
      continue;
    }
    try {
      blobs.set(entry.name, await digestFile(join(sourceDirectory, entry.name), join(targetDirectory, entry.name)));
    } catch (error) {
      // Removido entre a listagem e a cópia (limpeza do serviço): a verificação
      // abaixo acusa se o snapshot ainda o referencia.
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return { blobs, skipped, withdrawnSkipped };
}

// Uma tentativa: snapshot, conferência da cópia, blobs e verificação dos uploads exigidos.
async function capture({ database, databaseCopy, sourceInfo, filesDirectory, blobsTarget, afterSnapshot }) {
  const before = await sidecars(database);
  await snapshot(database, databaseCopy);
  // Se o SQLite precisou criar -wal/-shm como root, devolve o dono da base.
  const after = await sidecars(database);
  for (const suffix of ['-wal', '-shm'])
    if (
      !before[suffix] &&
      after[suffix] &&
      (after[suffix].uid !== sourceInfo.uid || after[suffix].gid !== sourceInfo.gid)
    )
      await lchown(database + suffix, sourceInfo.uid, sourceInfo.gid);

  const copy = new DatabaseSync(databaseCopy);
  let checks, counts, uploads, withdrawn, sqliteVersion;
  try {
    copy.exec('PRAGMA journal_mode=DELETE');
    checks = checkDatabase(copy);
    counts = tableCounts(copy);
    uploads = publishedUploads(copy);
    withdrawn = withdrawnUploads(copy);
    sqliteVersion = copy.prepare('SELECT sqlite_version() AS v').get().v;
  } finally {
    copy.close();
  }
  await chmod(databaseCopy, 0o600);
  await syncPath(databaseCopy);
  if (!checks.integrityOk) fail(`integrity_check da cópia: ${checks.integrityCheck}.`);
  if (checks.foreignKeyViolations) fail(`foreign_key_check da cópia: ${checks.foreignKeyViolations} violação(ões).`);

  await afterSnapshot?.();
  const { blobs, skipped, withdrawnSkipped } = await copyBlobs(
    join(filesDirectory, 'blobs'),
    blobsTarget,
    new Set(withdrawn),
  );
  const verification = await verifyUploads(uploads, async fileId => blobs.get(fileId) ?? null);
  return { checks, counts, uploads, sqliteVersion, blobs, skipped, withdrawnSkipped, verification };
}

// Todos os blobs ausentes são de arquivos que a base viva já marca como retirados.
async function withdrawnSince(database, missing) {
  const live = new DatabaseSync(database, { readOnly: true, timeout: 15000 });
  try {
    return withdrawnUploads(live, missing).length === missing.length;
  } finally {
    live.close();
  }
}

async function applyRetention(destination, keep) {
  const removed = [];
  for (const name of (await listBackups(destination)).slice(keep)) {
    await rm(join(destination, name), { recursive: true, force: true });
    removed.push(name);
  }
  // Diretórios temporários de execuções interrompidas há mais de um dia.
  for (const entry of await readdir(destination, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('.tmp-')) continue;
    const path = join(destination, entry.name);
    if (Date.now() - (await stat(path)).mtimeMs > 86400000) await rm(path, { recursive: true, force: true });
  }
  return removed;
}

export async function runBackup({
  database = defaults.database,
  filesDirectory = defaults.filesDirectory,
  destination = defaults.destination,
  keep = defaults.keep,
  label = null,
  socket = defaults.socket,
  serviceHost = defaults.serviceHost,
  now = new Date(),
  // Só para testes: chamado depois de cada snapshot, antes da cópia dos blobs.
  afterSnapshot = null,
} = {}) {
  const started = Date.now();
  if (!Number.isSafeInteger(keep) || keep < 1) fail('A retenção precisa ser um inteiro maior que zero.');
  if (label !== null && !labelPattern.test(label))
    fail('Rótulo inválido: use letras minúsculas, dígitos, ponto ou hífen, começando por letra.');
  const sourceInfo = await lstat(database).catch(() => null);
  if (!sourceInfo?.isFile()) fail(`Base não encontrada: ${database}`);
  await privateDirectory(destination);
  const work = await mkdtemp(join(destination, '.tmp-'));
  try {
    const service = await serviceStatus(socket, { host: serviceHost });
    const databaseCopy = join(work, databaseFile),
      blobsTarget = join(work, 'files', 'blobs');
    let captured;
    for (let attempt = 1; ; attempt++) {
      captured = await capture({ database, databaseCopy, sourceInfo, filesDirectory, blobsTarget, afterSnapshot });
      // Retirada entre o snapshot e a cópia: o snapshot ainda exige o blob que o serviço já removeu.
      const { missing } = captured.verification;
      if (!missing.length || attempt >= 3 || !(await withdrawnSince(database, missing))) break;
      await rm(databaseCopy, { force: true });
      await rm(join(work, 'files'), { recursive: true, force: true });
    }
    const { checks, counts, uploads, sqliteVersion, blobs, skipped, withdrawnSkipped, verification } = captured;
    const problems = uploadProblems(verification);
    if (problems.length) fail(problems.join('; ') + '.');
    const referenced = new Set(uploads.map(upload => upload.fileId));

    const databaseDigest = await digestFile(databaseCopy);
    const files = [{ path: databaseFile, ...databaseDigest }];
    for (const [name, digest] of [...blobs].sort(([a], [b]) => (a < b ? -1 : 1)))
      files.push({ path: `files/blobs/${name}`, ...digest });
    let packageVersion = null;
    try {
      packageVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version ?? null;
    } catch {
      // Opcional: o manifesto registra null.
    }
    const manifest = {
      format: manifestFormat,
      created_at: now.toISOString(),
      host: hostname(),
      label,
      // Versão do código em disco (src/version.mjs) no momento do backup.
      code_version: serviceVersion,
      package_version: packageVersion,
      // Serviço em execução (GET /healthz no socket); null se parado.
      service,
      node_version: process.version,
      sqlite_version: sqliteVersion,
      source: { database, files_directory: filesDirectory },
      database: {
        file: databaseFile,
        bytes: databaseDigest.bytes,
        sha256: databaseDigest.sha256,
        user_version: checks.userVersion,
        integrity_check: checks.integrityCheck,
        foreign_key_violations: checks.foreignKeyViolations,
        tables: counts,
      },
      uploads: { published: verification.published, verified: verification.verified },
      blobs: {
        count: blobs.size,
        bytes: [...blobs.values()].reduce((sum, blob) => sum + blob.bytes, 0),
        unreferenced: [...blobs.keys()].filter(name => !referenced.has(name)).length,
        skipped_entries: skipped,
        // Blobs de arquivos retirados que ainda estavam no disco (retirada pendente): não copiados.
        withdrawn_skipped: withdrawnSkipped,
      },
      files,
    };
    for (const [name, text] of [
      ['manifest.json', JSON.stringify(manifest, null, 2) + '\n'],
      ['SHA256SUMS', files.map(file => `${file.sha256}  ${file.path}\n`).join('')],
    ]) {
      const handle = await open(join(work, name), 'wx', 0o600);
      try {
        await handle.writeFile(text);
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
    for (const path of [blobsTarget, join(work, 'files'), work]) await syncPath(path);

    const name = await freeName(destination, label ? `${stampOf(now)}-${label}` : stampOf(now));
    const final = join(destination, name);
    await rename(work, final);
    await syncPath(destination);
    // Backup rotulado é extra: não poda a rotação diária.
    const removed = label ? [] : await applyRetention(destination, keep);
    return { directory: final, manifest, removed, durationMs: Date.now() - started };
  } catch (error) {
    await rm(work, { recursive: true, force: true });
    throw error;
  }
}

// Mensagens do SQLite e do sistema de arquivos citam caminhos e códigos, nunca linhas.
export const describeError = error =>
  error instanceof BackupError
    ? error.message
    : `${error?.code ?? error?.name ?? 'erro'}: ${String(error?.message ?? '').slice(0, 300)}`;

function parseArguments(argv) {
  const options = {};
  const names = {
    '--database': 'database',
    '--files': 'filesDirectory',
    '--destination': 'destination',
    '--keep': 'keep',
    '--label': 'label',
    '--socket': 'socket',
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--schema-status' || argv[i] === '--database-path') {
      options[argv[i] === '--schema-status' ? 'schemaStatus' : 'databasePath'] = true;
      continue;
    }
    const key = names[argv[i]];
    if (!key || argv[i + 1] === undefined) fail(`Argumento inválido: ${argv[i]}`);
    options[key] = argv[++i];
  }
  return options;
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    const options = {
      database: databasePath(process.env, root),
      filesDirectory: process.env.SMARTME_FILES_DIRECTORY ?? defaults.filesDirectory,
      destination: process.env.SMARTME_BACKUP_DIR ?? defaults.destination,
      keep: process.env.SMARTME_BACKUP_KEEP ?? defaults.keep,
      socket: process.env.SMARTME_SOCKET ?? defaults.socket,
      serviceHost: serviceHostFromEnv(process.env),
      ...parseArguments(process.argv.slice(2)),
    };
    options.keep = Number(options.keep);
    if (options.databasePath) {
      // Para o install.sh (dono da base): a mesma resolução do servidor (src/env.mjs).
      console.log(options.database);
    } else if (options.schemaStatus) {
      // Saída para scripts: "<esquema da base|none> <esquema do código>".
      const { current, target } = await schemaStatus(options.database);
      console.log(`${current ?? 'none'} ${target}`);
    } else {
      const { directory, manifest, removed, durationMs } = await runBackup(options);
      const rows = Object.values(manifest.database.tables).reduce((sum, n) => sum + n, 0);
      const running = manifest.service
        ? `serviço ${manifest.service.version}/esquema ${manifest.service.schema_version}`
        : 'serviço sem resposta';
      console.log(
        `Backup concluído: ${directory} (código ${manifest.code_version}, ${running}, ` +
          `user_version ${manifest.database.user_version}, ` +
          `${Object.keys(manifest.database.tables).length} tabelas/${rows} linhas, integrity_check ok, FK 0, ` +
          `uploads publicados ${manifest.uploads.verified}/${manifest.uploads.published} verificados, ` +
          `blobs ${manifest.blobs.count} (${manifest.blobs.bytes} bytes), base ${manifest.database.bytes} bytes, ${durationMs} ms).`,
      );
      console.log(
        options.label
          ? `Rótulo ${options.label}: fora da retenção.`
          : `Retenção (${options.keep}): ${removed.length ? 'removidos ' + removed.join(', ') : 'nada a remover'}.`,
      );
    }
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exitCode = EX_CONFIG;
    } else {
      const what = process.argv.includes('--schema-status') ? 'Leitura do esquema falhou' : 'Backup falhou';
      console.error(`${what}: ${describeError(error)}`);
      process.exitCode = 1;
    }
  }
}
