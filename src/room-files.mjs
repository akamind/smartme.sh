import { mkdir, lstat, open, link, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isMessage, msg } from './i18n.mjs';

// Armazenamento de bytes apenas. ACL, quota e idempotência pertencem ao Store.
// message: texto ou msg() de src/i18n.mjs; como no AppError, .i18n guarda o msg() para a resposta.
export class RoomFileError extends Error {
  constructor(code, status, message) {
    super(String(message));
    this.code = code;
    this.status = status;
    if (isMessage(message)) this.i18n = message;
  }
}
const fileError = (code, status, message) => new RoomFileError(code, status, message);
const reject = (code, status, message) => {
  throw fileError(code, status, message);
};
const identifier = value => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{15,79}$/.test(value))
    reject('invalid_file_id', 400, msg('services.storage.invalidFileId'));
  return value;
};
const fingerprint = (bytes, hash) => {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash))
    reject('invalid_fingerprint', 400, msg('services.storage.fingerprintRequired'));
};
const normalize = error => {
  if (error instanceof RoomFileError) return error;
  if (error?.name === 'AbortError') return fileError('aborted', 499, msg('services.storage.aborted'));
  if (error?.code === 'ENOENT') return fileError('file_not_found', 404, msg('services.files.notFound'));
  if (error?.code === 'EEXIST') return fileError('file_conflict', 409, msg('services.storage.idInUse'));
  return fileError('storage_unavailable', 503, msg('services.storage.unavailable'));
};

export async function createRoomFileStorage({ rootDir, maxFileBytes = 10 * 1024 * 1024 } = {}) {
  if (typeof rootDir !== 'string' || !rootDir || !Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1)
    reject('invalid_storage_configuration', 500, msg('services.storage.invalidConfiguration'));
  const root = resolve(rootDir),
    staging = join(root, 'staging'),
    blobs = join(root, 'blobs');
  const privateDirectory = async path => {
    const info = await lstat(path);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      info.mode & 0o077 ||
      (typeof process.getuid === 'function' && info.uid !== process.getuid())
    )
      reject('unsafe_storage_directory', 500, msg('services.storage.unsafeDirectory'));
  };
  const directories = async () => {
    for (const path of [root, staging, blobs]) await privateDirectory(path);
  };
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await privateDirectory(root);
    for (const path of [staging, blobs]) {
      await mkdir(path, { mode: 0o700 }).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
      await privateDirectory(path);
    }
  } catch (error) {
    throw normalize(error);
  }
  const pathFor = (directory, id) => join(directory, identifier(id));
  const partialPath = stageId => join(staging, identifier(stageId) + '.part');
  const safeOpen = async (path, flags = constants.O_RDONLY) => {
    const handle = await open(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const info = await handle.stat();
      if (
        !info.isFile() ||
        info.mode & 0o177 ||
        (typeof process.getuid === 'function' && info.uid !== process.getuid())
      )
        reject('invalid_blob', 409, msg('services.storage.invalidBlob'));
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  };
  const syncDirectory = async path => {
    const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  };
  const inspectPath = async path => {
    const handle = await safeOpen(path),
      hash = createHash('sha256');
    let byteLength = 0;
    try {
      for await (const chunk of handle.createReadStream({ autoClose: false })) {
        byteLength += chunk.length;
        if (byteLength > maxFileBytes) reject('file_too_large', 413, msg('services.storage.tooLarge'));
        hash.update(chunk);
      }
      return { byteLength, sha256: hash.digest('hex'), info: await handle.stat() };
    } finally {
      await handle.close();
    }
  };
  const matches = (actual, bytes, hash) => actual.byteLength === bytes && actual.sha256 === hash;
  const context = {
    maxFileBytes,
    staging,
    blobs,
    directories,
    pathFor,
    partialPath,
    safeOpen,
    syncDirectory,
    inspectPath,
    matches,
  };
  // Ordem das propriedades: maxFileBytes, stage, commit, open, inspect, inspectStage, discard e remove.
  return { maxFileBytes, ...writeOperations(context), ...accessOperations(context) };
}

// Gravação: os bytes entram no staging privado e são promovidos para blobs por link.
function writeOperations({
  maxFileBytes,
  staging,
  blobs,
  directories,
  pathFor,
  partialPath,
  safeOpen,
  syncDirectory,
  inspectPath,
  matches,
}) {
  return {
    async stage({ source, stageId = randomUUID(), signal, expectedBytes, expectedSha256 } = {}) {
      const ready = pathFor(staging, stageId),
        path = partialPath(stageId);
      let created = false,
        prepared = false,
        handle;
      try {
        await directories();
        signal?.throwIfAborted();
        if (
          expectedBytes !== undefined &&
          (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0 || expectedBytes > maxFileBytes)
        )
          reject('file_too_large', 413, msg('services.storage.invalidSize'));
        if (
          expectedSha256 !== undefined &&
          (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(expectedSha256))
        )
          reject('invalid_fingerprint', 400, msg('services.storage.invalidSha'));
        // Um nome pronto nunca aponta para o inode que ainda está sendo escrito.
        try {
          await lstat(ready);
          reject('file_conflict', 409, msg('services.storage.idInUse'));
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        handle = await safeOpen(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
        created = true;
        const hash = createHash('sha256');
        let byteLength = 0;
        const meter = new Transform({
          transform(chunk, encoding, done) {
            byteLength += chunk.length;
            if (byteLength > maxFileBytes || (expectedBytes !== undefined && byteLength > expectedBytes))
              return done(fileError('file_too_large', 413, msg('services.storage.tooLarge')));
            hash.update(chunk);
            done(null, chunk);
          },
        });
        await pipeline(source instanceof Readable ? source : Readable.from(source), meter, handle.createWriteStream(), {
          signal,
        });
        const sha256 = hash.digest('hex');
        if (expectedBytes !== undefined && expectedBytes !== byteLength)
          reject('size_mismatch', 422, msg('services.storage.sizeMismatch'));
        if (expectedSha256 !== undefined && expectedSha256 !== sha256)
          reject('hash_mismatch', 422, msg('services.storage.hashMismatch'));
        const durable = await safeOpen(path);
        try {
          await durable.sync();
        } finally {
          await durable.close();
        }
        await link(path, ready);
        prepared = true;
        await syncDirectory(staging);
        await unlink(path);
        await syncDirectory(staging);
        return { stageId, byteLength, sha256 };
      } catch (error) {
        await handle?.close().catch(() => {});
        if (created) await unlink(path).catch(() => {});
        if (prepared) await unlink(ready).catch(() => {});
        throw normalize(error);
      }
    },
    async commit({ stageId, fileId, expectedBytes, expectedSha256 } = {}) {
      fingerprint(expectedBytes, expectedSha256);
      const source = pathFor(staging, stageId),
        destination = pathFor(blobs, fileId);
      try {
        await directories();
        let staged;
        try {
          staged = await inspectPath(source);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        if (staged && !matches(staged, expectedBytes, expectedSha256))
          reject('fingerprint_mismatch', 409, msg('services.storage.fingerprintMismatch'));
        if (!staged) {
          const existing = await inspectPath(destination);
          if (!matches(existing, expectedBytes, expectedSha256))
            reject('file_conflict', 409, msg('services.storage.otherBytes'));
          return { fileId, byteLength: existing.byteLength, sha256: existing.sha256, duplicate: true };
        }
        let duplicate = false;
        try {
          await link(source, destination);
          const linked = await lstat(destination);
          if (!linked.isFile() || linked.ino !== staged.info.ino || linked.dev !== staged.info.dev) {
            await unlink(destination);
            reject('file_conflict', 409, msg('services.storage.changedDuringPublish'));
          }
        } catch (error) {
          if (!['EEXIST', 'ENOENT'].includes(error.code)) throw error;
          const existing = await inspectPath(destination);
          if (!matches(existing, expectedBytes, expectedSha256))
            reject('file_conflict', 409, msg('services.storage.otherBytes'));
          duplicate = true;
        }
        await syncDirectory(blobs);
        await unlink(source).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        await syncDirectory(staging);
        return { fileId, byteLength: expectedBytes, sha256: expectedSha256, duplicate };
      } catch (error) {
        throw normalize(error);
      }
    },
  };
}

// Leitura, conferência e descarte do que já está no staging ou em blobs.
function accessOperations({ staging, blobs, directories, pathFor, partialPath, safeOpen, syncDirectory, inspectPath }) {
  return {
    // Intervalos em bytes são inclusivos, como createReadStream. end ausente lê
    // até EOF; start após EOF produz stream vazio. Para texto paginado de 16 KiB,
    // o serviço usa start=offset/end=offset+16383. O chamador consome ou destrói o
    // stream para fechar o descritor. Esta camada não interpreta MIME ou ACL.
    async open({ fileId, start = 0, end } = {}) {
      let handle;
      try {
        if (
          !Number.isSafeInteger(start) ||
          start < 0 ||
          (end !== undefined && (!Number.isSafeInteger(end) || end < start))
        )
          reject('invalid_file_range', 400, msg('services.storage.invalidRange'));
        await directories();
        handle = await safeOpen(pathFor(blobs, fileId));
        return handle.createReadStream({ start, ...(end !== undefined ? { end } : {}), highWaterMark: 16384 });
      } catch (error) {
        await handle?.close().catch(() => {});
        throw normalize(error);
      }
    },
    async inspect({ fileId } = {}) {
      try {
        await directories();
        const { byteLength, sha256 } = await inspectPath(pathFor(blobs, fileId));
        return { byteLength, sha256 };
      } catch (error) {
        throw normalize(error);
      }
    },
    async inspectStage({ stageId } = {}) {
      try {
        await directories();
        const { byteLength, sha256 } = await inspectPath(pathFor(staging, stageId));
        return { byteLength, sha256 };
      } catch (error) {
        throw normalize(error);
      }
    },
    async discard({ stageId } = {}) {
      try {
        await directories();
        for (const path of [pathFor(staging, stageId), partialPath(stageId)])
          await unlink(path).catch(error => {
            if (error.code !== 'ENOENT') throw error;
          });
        await syncDirectory(staging);
        return { discarded: true };
      } catch (error) {
        throw normalize(error);
      }
    },
    async remove({ fileId } = {}) {
      try {
        await directories();
        await unlink(pathFor(blobs, fileId)).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        await syncDirectory(blobs);
        return { removed: true };
      } catch (error) {
        throw normalize(error);
      }
    },
  };
}
