// Entradas dos anexos de sala (src/mcp/tools/files.mjs e src/files-http.mjs).
import { formats, text, int, bool, choice, sha256, relabel, operation } from './spec.mjs';
import { roomId, checkedRoomId, requestKey, replyTo, mentions, notify, expectedDispatchSeq } from './fields.mjs';
import { respondWithin } from './requests.mjs';
import { msg } from '../i18n.mjs';

// Tipo de conteúdo declarado pelo autor (1.13): informativo, de lista fechada; o download segue
// application/octet-stream e nenhum anexo é executado.
const mediaTypes = Object.freeze([
  'text/plain',
  'text/markdown',
  'application/json',
  'text/csv',
  'application/pdf',
  'image/png',
  'image/jpeg',
  'application/zip',
  'text/x-diff',
  'application/octet-stream',
]);
export const fileContract = Object.freeze({ mediaTypes, withdrawnStatus: 410 });

export const fileInputs = Object.freeze({
  beginFileUpload: operation(
    'begin_file_upload',
    {
      room_id: checkedRoomId,
      name: text(msg('contracts.labels.fileName'), 160, {
        description: msg('contracts.files.name'),
        format: formats.fileName,
      }),
      size_bytes: int(msg('contracts.labels.fileSize'), 0, 10485760),
      sha256: sha256('SHA-256'),
      description: text(msg('contracts.labels.description'), 1000, { min: 0 }),
      version: text(msg('contracts.labels.version'), 80, { min: 0, format: formats.fileVersion }),
      request_key: relabel(requestKey, msg('contracts.labels.uploadKey')),
      replaces_file_id: text(msg('contracts.labels.replacedFile'), 80, {
        description: msg('contracts.files.replacesFileId'),
      }),
      media_type: choice(mediaTypes, {
        message: msg('contracts.refusals.mediaType'),
        description: msg('contracts.files.mediaType'),
      }),
    },
    ['room_id', 'name', 'size_bytes', 'sha256', 'request_key'],
  ),
  getFileUpload: operation(
    'get_file_upload',
    { upload_id: text(msg('contracts.labels.upload'), 80, { description: msg('contracts.files.uploadId') }) },
    ['upload_id'],
  ),
  listRoomFiles: operation(
    'list_room_files',
    {
      room_id: roomId,
      cursor: text(null, 512, {
        description: msg('contracts.fields.pageCursor'),
        format: formats.base64url,
      }),
      limit: int(msg('contracts.labels.catalogLimit'), 1, 200),
      author_id: text(msg('contracts.labels.author'), 80, { description: msg('contracts.files.authorId') }),
      include_superseded: bool({ description: msg('contracts.files.includeSuperseded') }),
      include_withdrawn: bool({ description: msg('contracts.files.includeWithdrawn') }),
    },
    ['room_id'],
  ),
  getRoomFile: operation(
    'get_room_file',
    { file_id: text(msg('contracts.labels.file'), 80, { description: msg('contracts.files.fileId') }) },
    ['file_id'],
  ),
  publishRoomFile: operation(
    'publish_room_file',
    {
      upload_id: text(msg('contracts.labels.upload'), 80, { description: msg('contracts.files.readyUploadId') }),
      request_key: relabel(requestKey, msg('contracts.labels.publishKey')),
      body: text(msg('contracts.labels.fileMessage'), 16000, { description: msg('contracts.files.body') }),
      reply_to: replyTo,
      mentions,
      notify,
      requires_response: bool(),
      recipient_id: text(msg('contracts.labels.recipient'), 80, { description: msg('contracts.files.recipientId') }),
      turn_id: text(null, 80, { description: msg('contracts.files.turnId') }),
      expected_dispatch_seq: expectedDispatchSeq,
      turn_token: text(null, 100, { description: msg('contracts.files.turnToken') }),
      respond_within_seconds: respondWithin,
    },
    ['upload_id', 'request_key'],
  ),
  readFileText: operation(
    'read_file_text',
    {
      file_id: text(msg('contracts.labels.file'), 80, { description: msg('contracts.files.publishedFileId') }),
      max_bytes: int(msg('contracts.labels.readLimit'), 4, 16384),
      cursor: text(null, 512, { description: msg('contracts.files.readCursor') }),
    },
    ['file_id'],
  ),
  // Só-HTTP (administrador humano): POST /api/files/:file_id/withdraw.
  withdrawFile: operation('withdraw_file', { reason: text(msg('contracts.labels.withdrawalReason'), 300) }, ['reason']),
});
