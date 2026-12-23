import { randomBytes, createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { open, link, unlink, lstat } from 'node:fs/promises';
import { EXCLUSIVE_CREATE, checkOrigin, fail, isFileId, runWithCleanupAsync } from './core.mjs';
import { callTool, requestJson } from './http.mjs';
import { msg } from './i18n.mjs';

const MAX_FILE_BYTES = 10 * 1024 * 1024;
// Mesmo critério do servidor para um upload novo (formats.fileName e formats.fileVersion), no texto
// aparado: sem controle C0, DEL ou C1 (U+0080 a U+009F) e sem controle de direção do texto (U+202A a
// U+202E e U+2066 a U+2069). O nome também não leva separador de caminho. Conferido antes da rede, a
// recusa diz o motivo; a do servidor chega só com o campo e o tipo (QA-1132B-01).
// eslint-disable-next-line no-control-regex
const fileTextControl = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const unsafeDisplayName = value => /[\\/]/.test(value) || fileTextControl.test(value.trim()),
  unsafeVersion = value => fileTextControl.test(value.trim());
function checkedFile(metadata, { id, roomId, sizeBytes, sha256 } = {}) {
  if (
    !metadata ||
    !isFileId(metadata.id) ||
    (id !== undefined && metadata.id !== id) ||
    (roomId !== undefined && metadata.room_id !== roomId) ||
    !Number.isSafeInteger(metadata.size_bytes) ||
    metadata.size_bytes < 0 ||
    metadata.size_bytes > MAX_FILE_BYTES ||
    typeof metadata.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(metadata.sha256) ||
    (sizeBytes !== undefined && metadata.size_bytes !== sizeBytes) ||
    (sha256 !== undefined && metadata.sha256 !== sha256)
  )
    fail(msg('connector.files.metadataInvalid'));
  return metadata;
}
function checkedUpload(value, expected) {
  if (
    !value ||
    !isFileId(value.id) ||
    !isFileId(value.file_id) ||
    !['pending', 'receiving', 'ready', 'published', 'failed', 'expired'].includes(value.state)
  )
    fail(msg('connector.files.uploadStateInvalid'));
  checkedFile({ ...value, id: value.file_id }, expected);
  if (value.upload_url !== '/api/files/uploads/' + value.id + '/content') fail(msg('connector.files.uploadUrlInvalid'));
  return value;
}
function fileReceipt(file) {
  return Object.fromEntries(
    [
      'id',
      'room_id',
      'author_id',
      'message_id',
      'name',
      'size_bytes',
      'sha256',
      'description',
      'version',
      'download_url',
    ]
      .filter(key => Object.hasOwn(file, key))
      .map(key => [key, file[key]]),
  );
}
function uploadReceipt(upload) {
  return Object.fromEntries(
    ['id', 'file_id', 'room_id', 'name', 'size_bytes', 'sha256', 'state', 'expires_at'].map(key => [key, upload[key]]),
  );
}
// Corpo do download: um corte da conexão no meio (retirada do arquivo, rede, prazo de 60 s) chega aqui
// como TypeError ("terminated") ou AbortError. Vira recusa legível; o temporário é apagado pela limpeza
// e nada ganha o nome do destino (QA-1132B-02). O cancelamento pelo chamador continua como veio.
async function* downloadChunks(body, signal) {
  try {
    for await (const chunk of body) yield chunk;
  } catch (error) {
    if (error?.clientSafe === true) throw error;
    signal?.throwIfAborted();
    fail(msg('connector.files.downloadInterrupted'));
  }
}
async function* fileChunks(handle, size, signal) {
  let position = 0;
  while (true) {
    signal?.throwIfAborted();
    const buffer = Buffer.alloc(Math.min(65536, size - position + 1)),
      { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (!bytesRead) break;
    position += bytesRead;
    if (position > size) fail(msg('connector.files.localChanged'));
    yield buffer.subarray(0, bytesRead);
  }
  if (position !== size) fail(msg('connector.files.localChanged'));
}

// Uma chave identifica os mesmos bytes/metadados. Publicar e repetir não cria outra reserva ou mensagem.
// publish:false transmite somente staging; nenhuma mensagem da sala fica visível antes da publicação.
// A entrada usa os nomes do protocolo (room_id, request_key...), como as ferramentas MCP.
export async function uploadFile(state, input, { request, fetchFn = fetch, signal } = {}) {
  const { room_id: roomId, path, request_key: requestKey } = input ?? {};
  if (!isFileId(roomId)) fail(msg('connector.files.roomIdInvalid'));
  if (typeof path !== 'string' || !path) fail(msg('connector.files.pathRequired'));
  if (typeof requestKey !== 'string' || !requestKey.trim() || requestKey.length > 160)
    fail(msg('connector.files.requestKeyInvalid'));
  request ??= (s, p, o) => requestJson(s, p, { ...o, fetchFn });
  const tool = (name, args) => callTool(state, name, args, { request, signal });
  const name = input.name ?? basename(path),
    description = input.description ?? '',
    version = input.version ?? '';
  if (typeof name !== 'string' || !name.trim() || name.length > 160 || unsafeDisplayName(name))
    fail(msg('connector.files.nameInvalid'));
  if (typeof version !== 'string' || version.length > 80 || unsafeVersion(version))
    fail(msg('connector.files.versionInvalid'));
  let source;
  try {
    source = await open(resolve(path), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const info = await source.stat();
    if (!info.isFile() || info.size > MAX_FILE_BYTES) fail(msg('connector.files.sizeInvalid'));
    const hash = createHash('sha256');
    for await (const chunk of fileChunks(source, info.size, signal)) hash.update(chunk);
    const sha256 = hash.digest('hex'),
      expected = { roomId, sizeBytes: info.size, sha256 };
    const begun = await tool('begin_file_upload', {
      room_id: roomId,
      name,
      size_bytes: info.size,
      sha256,
      description,
      version,
      ...(input.media_type !== undefined ? { media_type: input.media_type } : {}),
      ...(input.replaces_file_id !== undefined ? { replaces_file_id: input.replaces_file_id } : {}),
      request_key: requestKey,
    });
    let upload = checkedUpload(begun.upload, expected);
    if (upload.state === 'pending') {
      const reservedId = upload.id,
        reservedFileId = upload.file_id;
      const timeout = AbortSignal.timeout(60000),
        transferSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let response, transferError;
      try {
        response = await fetchFn(checkOrigin(state.url) + '/api/files/uploads/' + upload.id + '/content', {
          method: 'PUT',
          redirect: 'error',
          duplex: 'half',
          signal: transferSignal,
          headers: {
            Authorization: 'Bearer ' + state.token,
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(info.size),
            Accept: 'application/json',
          },
          body: fileChunks(source, info.size, transferSignal),
        });
        if (!response.ok) transferError = response.status;
      } catch {
        transferError = true;
      } finally {
        await response?.body?.cancel?.().catch(() => {});
      }
      signal?.throwIfAborted();
      // ACK perdido não implica retransmissão: o estado autenticado decide se os bytes já chegaram.
      upload = checkedUpload((await tool('get_file_upload', { upload_id: reservedId })).upload, {
        ...expected,
        id: reservedFileId,
      });
      if (upload.id !== reservedId) fail(msg('connector.files.uploadMismatch'));
      if (!['ready', 'published'].includes(upload.state))
        fail(msg('connector.files.uploadNotReady', { state: upload.state }), {
          request_key: requestKey,
          upload_id: upload.id,
          ...(typeof transferError === 'number' ? { status: transferError } : {}),
        });
    }
    if (!['ready', 'published'].includes(upload.state))
      fail(msg('connector.files.uploadNotPublishable', { state: upload.state }), {
        request_key: requestKey,
        upload_id: upload.id,
      });
    const receipt = { request_key: requestKey, upload: uploadReceipt(upload), duplicate: begun.duplicate === true };
    if (input.publish === false) return receipt;
    const publication = {
      upload_id: upload.id,
      request_key: 'file-publish-' + createHash('sha256').update(requestKey).digest('hex'),
    };
    for (const field of [
      'body',
      'notify',
      'requires_response',
      'mentions',
      'reply_to',
      'recipient_id',
      'turn_id',
      'expected_dispatch_seq',
      'turn_token',
      'respond_within_seconds',
    ])
      if (input[field] !== undefined) publication[field] = input[field];
    let published;
    try {
      published = await tool('publish_room_file', publication);
    } catch (error) {
      if (error.status || signal?.aborted) throw error;
      published = await tool('publish_room_file', publication);
    }
    const file = checkedFile(published.file, { ...expected, id: upload.file_id });
    if (
      file.download_url !== '/api/files/' + file.id + '/content' ||
      !Number.isSafeInteger(file.message_id) ||
      file.message_id < 1
    )
      fail(msg('connector.files.publicationInvalid'));
    return {
      ...receipt,
      upload: { ...receipt.upload, state: 'published' },
      file: fileReceipt(file),
      message_id: file.message_id,
      duplicate: published.duplicate === true,
    };
  } catch (error) {
    if (error && typeof error === 'object') error.request_key = requestKey;
    throw error;
  } finally {
    await source?.close();
  }
}

// O destino é explícito. Bytes só ganham o nome final depois do hash; link() é atômico e não sobrescreve.
export async function downloadFile(state, { file_id: fileId, path } = {}, { request, fetchFn = fetch, signal } = {}) {
  if (!isFileId(fileId)) fail(msg('connector.files.fileIdInvalid'));
  if (typeof path !== 'string' || !path) fail(msg('connector.files.destinationRequired'));
  request ??= (s, p, o) => requestJson(s, p, { ...o, fetchFn });
  const file = checkedFile((await callTool(state, 'get_room_file', { file_id: fileId }, { request, signal })).file, {
    id: fileId,
  });
  if (file.download_url !== '/api/files/' + file.id + '/content') fail(msg('connector.files.downloadUrlInvalid'));
  const destination = resolve(path);
  try {
    await lstat(destination);
    fail(msg('connector.files.destinationExists'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const temporary = join(dirname(destination), '.smartme-download-' + randomBytes(16).toString('hex') + '.part');
  let target,
    response,
    created = false;
  const download = async () => {
    target = await open(temporary, EXCLUSIVE_CREATE, 0o600);
    created = true;
    const timeout = AbortSignal.timeout(60000),
      transferSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      response = await fetchFn(checkOrigin(state.url) + '/api/files/' + fileId + '/content', {
        redirect: 'error',
        signal: transferSignal,
        headers: { Authorization: 'Bearer ' + state.token, Accept: 'application/octet-stream' },
      });
    } catch {
      signal?.throwIfAborted();
      fail(msg('connector.files.downloadFailed'));
    }
    if (!response.ok)
      fail(msg('connector.files.downloadRefused', { status: response.status }), { status: response.status });
    const length = response.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) !== file.size_bytes))
      fail(msg('connector.files.sizeMismatch'));
    let size = 0;
    const hash = createHash('sha256');
    for await (const chunk of downloadChunks(response.body, signal)) {
      signal?.throwIfAborted();
      size += chunk.length;
      if (size > file.size_bytes) fail(msg('connector.files.sizeExceeded'));
      const bytes = Buffer.from(chunk);
      hash.update(bytes);
      for (let offset = 0; offset < bytes.length;) {
        const written = await target.write(bytes, offset, bytes.length - offset);
        if (written.bytesWritten < 1) fail(msg('connector.files.writeFailed'));
        offset += written.bytesWritten;
      }
    }
    if (size !== file.size_bytes || hash.digest('hex') !== file.sha256) fail(msg('connector.files.verifyFailed'));
    await target.sync();
    await target.close();
    target = null;
    try {
      await link(temporary, destination);
    } catch (error) {
      if (error.code === 'EEXIST') fail(msg('connector.files.destinationExists'));
      throw error;
    }
    await unlink(temporary);
    return { file: fileReceipt(file), path: destination, size_bytes: size, sha256: file.sha256 };
  };
  return runWithCleanupAsync(download, async () => {
    await target?.close();
    await response?.body?.cancel?.().catch(() => {});
    if (created)
      await unlink(temporary).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
  });
}
