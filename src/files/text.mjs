import { AppError, ensure } from '../errors.mjs';
import { inputs } from '../contracts.mjs';
import { msg } from '../i18n.mjs';
import { number, measureNumber } from './measure.mjs';
import { openBlob, assertNotWithdrawn } from './withdraw.mjs';

const textExtensions = new Set([
  'txt',
  'md',
  'patch',
  'diff',
  'json',
  'jsonl',
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'jsx',
  'py',
  'sh',
  'sql',
  'csv',
  'log',
  'yaml',
  'yml',
  'toml',
  'ini',
  'xml',
  'html',
  'css',
  'svg',
]);

// Texto paginado de um arquivo publicado (RoomFileService.readText). A ACL da sala e a retirada são
// revalidadas a cada bloco lido e de novo antes de responder. Arquivo retirado responde 410 (getFile,
// openBlob e cada bloco); o trecho entregue entra na cobertura de busca (prefixo contíguo; um salto
// não conta).
export async function readFileText(service, p, input) {
  const { file } = service.getFile(p, input.file_id),
    max = measureNumber(inputs.readFileText.fields.max_bytes, input.max_bytes ?? 16384);
  ensure(textExtensions.has(file.name.split('.').at(-1).toLowerCase()), 415, msg('services.files.notText'));
  let offset = 0;
  if (input.cursor !== undefined) {
    // Só a decodificação do cursor vira 'Cursor de texto inválido.'; outro erro propaga intacto.
    ensure(
      typeof input.cursor === 'string' && input.cursor.length <= 512,
      400,
      msg('services.files.invalidTextCursor'),
    );
    let cursor;
    try {
      cursor = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new AppError(400, msg('services.files.invalidTextCursor'));
    }
    ensure(
      cursor &&
        Object.keys(cursor).sort().join(',') === 'file_id,offset,sha256' &&
        cursor.file_id === file.id &&
        cursor.sha256 === file.sha256,
      400,
      msg('services.files.otherFileCursor'),
    );
    offset = number(cursor.offset, 0, file.size_bytes, msg('services.labels.cursorPosition'));
  }
  if (offset === file.size_bytes) {
    service.recordFetch(p, file, offset, 0);
    return { file, text: '', bytes_read: 0, truncated: false, next_cursor: null };
  }
  const chunks = [];
  let length = 0;
  // Como no download: blob ausente ou recusado pelo armazenamento responde AppError.
  const stream = await openBlob(service, file, { start: offset, end: Math.min(file.size_bytes - 1, offset + max + 2) });
  for await (const chunk of stream) {
    service.readable(p, file.room_id);
    assertNotWithdrawn(service.store, file.id);
    chunks.push(chunk);
    length += chunk.length;
  }
  const bytes = Buffer.concat(chunks, length);
  let cut = Math.min(max, bytes.length),
    text;
  for (let attempt = 0; attempt < 4 && cut > 0; attempt++, cut--) {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, cut));
      break;
    } catch {
      // Corte no meio de um caractere multibyte: tenta de novo com um byte a menos.
    }
  }
  ensure(
    // Texto permitido aceita só tab, LF e CR entre os controles C0; o resto é recusado de propósito.
    // eslint-disable-next-line no-control-regex
    text !== undefined && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text),
    415,
    msg('services.files.notUtf8'),
  );
  const next = offset + cut,
    truncated = next < file.size_bytes;
  service.readable(p, file.room_id);
  assertNotWithdrawn(service.store, file.id);
  service.recordFetch(p, file, offset, cut);
  return {
    file,
    text,
    bytes_read: cut,
    truncated,
    next_cursor: truncated
      ? Buffer.from(JSON.stringify({ file_id: file.id, sha256: file.sha256, offset: next })).toString('base64url')
      : null,
  };
}
