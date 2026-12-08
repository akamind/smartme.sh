#!/usr/bin/env node
// Ensaio de restauração de um backup do smartme.sh (scripts/backup.mjs).
//
// Copia o backup para um diretório temporário privado, conferindo tamanho e
// SHA-256 de cada arquivo contra o manifesto; abre a base restaurada e exige
// integrity_check ok, foreign_key_check vazio, o mesmo user_version e as mesmas
// contagens por tabela; e confere se cada room_uploads 'published' tem blob
// restaurado com tamanho e SHA-256 corretos. Sai ≠0 em qualquer divergência.
// Nunca imprime conteúdo: só contagens, caminhos e identificadores de arquivo.
//
// Uso: restore-check.mjs [DIRETÓRIO_DO_BACKUP]
// Sem argumento, usa o backup mais recente de SMARTME_BACKUP_DIR.
import { DatabaseSync } from 'node:sqlite';
import { lstat, mkdtemp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  BackupError,
  blobName,
  checkDatabase,
  defaults,
  describeError,
  digestFile,
  listBackups,
  backupDatabaseFiles,
  publishedUploads,
  tableCounts,
  uploadProblems,
  verifyUploads,
} from './backup.mjs';

const blobPath = /^files\/blobs\/[A-Za-z0-9][A-Za-z0-9_-]{15,79}$/;

async function openPermissions(directory) {
  const open = [];
  const walk = async path => {
    const info = await lstat(path);
    if (info.isSymbolicLink()) open.push(path + ' (link simbólico)');
    else if (info.mode & 0o077) open.push(path);
    if (info.isDirectory()) for (const name of await readdir(path)) await walk(join(path, name));
  };
  await walk(directory);
  return open;
}

export async function restoreCheck(backupDirectory, { scratch = tmpdir() } = {}) {
  const directory = resolve(backupDirectory);
  const problems = [];
  const loose = await openPermissions(directory);
  if (loose.length) problems.push(`${loose.length} caminho(s) com permissão aberta (${loose.slice(0, 3).join(', ')})`);
  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
  } catch {
    throw new BackupError(`manifest.json ausente ou inválido em ${directory}.`);
  }
  const databaseFile = Object.hasOwn(backupDatabaseFiles, manifest?.format)
    ? backupDatabaseFiles[manifest.format]
    : null;
  if (!databaseFile || !Array.isArray(manifest.files))
    throw new BackupError(`Formato de manifesto desconhecido em ${directory}.`);
  const allowedPath = { test: path => path === databaseFile || blobPath.test(path) };

  const rehearsal = await mkdtemp(join(scratch, 'smartme-restore-'));
  try {
    await mkdir(join(rehearsal, 'files', 'blobs'), { recursive: true, mode: 0o700 });
    const restored = new Map();
    const damaged = [];
    for (const file of manifest.files) {
      if (typeof file?.path !== 'string' || !allowedPath.test(file.path)) {
        damaged.push(String(file?.path).slice(0, 100));
        continue;
      }
      try {
        const digest = await digestFile(join(directory, file.path), join(rehearsal, file.path));
        if (digest.bytes !== file.bytes || digest.sha256 !== file.sha256) damaged.push(file.path);
        else restored.set(file.path, digest);
      } catch {
        damaged.push(file.path);
      }
    }
    if (damaged.length)
      problems.push(
        `${damaged.length} arquivo(s) ausente(s) ou divergente(s) do manifesto (${damaged.slice(0, 5).join(', ')})`,
      );
    if (!restored.has(databaseFile)) {
      problems.push(`${databaseFile} não pôde ser restaurado`);
      return { directory, manifest, problems };
    }
    // Arquivos no backup que o manifesto não lista indicam cópia adulterada.
    const listed = new Set(manifest.files.map(file => file.path));
    const extra = (await readdir(join(directory, 'files', 'blobs')).catch(() => [])).filter(
      name => !listed.has(`files/blobs/${name}`),
    );
    if (extra.length) problems.push(`${extra.length} blob(s) fora do manifesto`);

    const db = new DatabaseSync(join(rehearsal, databaseFile), { readOnly: true });
    let checks, counts, uploads;
    try {
      checks = checkDatabase(db);
      counts = tableCounts(db);
      uploads = publishedUploads(db);
    } finally {
      db.close();
    }
    if (!checks.integrityOk) problems.push(`integrity_check: ${checks.integrityCheck}`);
    if (checks.foreignKeyViolations) problems.push(`foreign_key_check: ${checks.foreignKeyViolations} violação(ões)`);
    if (checks.userVersion !== manifest.database?.user_version)
      problems.push(`user_version ${checks.userVersion} ≠ manifesto ${manifest.database?.user_version}`);
    const expected = manifest.database?.tables ?? {};
    const tables = new Set([...Object.keys(expected), ...Object.keys(counts)]);
    const differing = [...tables].filter(table => expected[table] !== counts[table]);
    if (differing.length)
      problems.push(`contagem divergente em ${differing.length} tabela(s) (${differing.slice(0, 5).join(', ')})`);

    const verification = await verifyUploads(uploads, async fileId =>
      blobName.test(fileId) ? (restored.get(`files/blobs/${fileId}`) ?? null) : null,
    );
    problems.push(...uploadProblems(verification));
    return {
      directory,
      manifest,
      problems,
      summary: {
        userVersion: checks.userVersion,
        tables: Object.keys(counts).length,
        rows: Object.values(counts).reduce((sum, n) => sum + n, 0),
        published: verification.published,
        verified: verification.verified,
        files: restored.size,
        bytes: [...restored.values()].reduce((sum, digest) => sum + digest.bytes, 0),
      },
    };
  } finally {
    await rm(rehearsal, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  process.umask(0o077);
  let target = process.argv[2];
  try {
    if (process.argv.length > 3) throw new BackupError('Uso: restore-check.mjs [DIRETÓRIO_DO_BACKUP]');
    if (!target) {
      const base = process.env.SMARTME_BACKUP_DIR ?? defaults.destination;
      const [newest] = await listBackups(base);
      if (!newest) throw new BackupError(`Nenhum backup em ${base}.`);
      target = join(base, newest);
    }
    const { directory, problems, summary } = await restoreCheck(target);
    if (problems.length) {
      console.error(`Ensaio de restauração FALHOU: ${directory}: ${problems.join('; ')}.`);
      process.exitCode = 1;
    } else
      console.log(
        `Ensaio de restauração OK: ${directory} (user_version ${summary.userVersion}, ${summary.tables} tabelas/` +
          `${summary.rows} linhas, uploads publicados ${summary.verified}/${summary.published} com blob íntegro, ` +
          `${summary.files} arquivos/${summary.bytes} bytes conferidos com o manifesto).`,
      );
  } catch (error) {
    console.error(`Ensaio de restauração FALHOU: ${target ?? ''}: ${describeError(error)}`);
    process.exitCode = 1;
  }
}
