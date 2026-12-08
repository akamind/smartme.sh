import { AppError, ensure } from '../errors.mjs';
import { flag } from '../validation.mjs';
import { inputs, allowedKeys } from '../contracts.mjs';
import { msg } from '../i18n.mjs';
import { number, measureText, measureNumber } from './measure.mjs';
import { fileSelect, publicFile, supersededCondition } from './views.mjs';

const catalogFields = inputs.listRoomFiles.fields,
  catalogKeys = allowedKeys(inputs.listRoomFiles, { omit: ['room_id'] });

// Filtros do catálogo (1.13). Com os padrões, o catálogo e o cursor são os de antes; com outro
// filtro, o cursor leva os filtros e só vale com eles.
function catalogFilters(input) {
  const filters = {
    author_id: input.author_id === undefined ? null : measureText(catalogFields.author_id, input.author_id),
    include_superseded: flag(input.include_superseded, true),
    include_withdrawn: flag(input.include_withdrawn, false),
  };
  const standard = filters.author_id === null && filters.include_superseded && !filters.include_withdrawn;
  return {
    ...filters,
    key: standard ? null : [filters.author_id, filters.include_superseded, filters.include_withdrawn],
  };
}

// Cursor opaco: só a decodificação vira 'Cursor de catálogo inválido.'; sala, versão ou filtros
// diferentes, 'Cursor pertence a outro catálogo ou versão.'.
function readCursor(text, roomId, filters) {
  ensure(
    typeof text === 'string' && text.length > 0 && text.length <= 512 && /^[A-Za-z0-9_-]+$/.test(text),
    400,
    msg('services.files.invalidCatalogCursor'),
  );
  let cursor;
  try {
    cursor = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new AppError(400, msg('services.files.invalidCatalogCursor'));
  }
  const keys = filters.key
    ? 'filters,high_watermark,last_message_id,room_id,v'
    : 'high_watermark,last_message_id,room_id,v';
  ensure(
    cursor &&
      typeof cursor === 'object' &&
      !Array.isArray(cursor) &&
      Object.keys(cursor).sort().join(',') === keys &&
      cursor.v === 1 &&
      cursor.room_id === roomId &&
      (filters.key === null || JSON.stringify(cursor.filters) === JSON.stringify(filters.key)),
    400,
    msg('services.files.otherCatalogCursor'),
  );
  const highWatermark = number(
    cursor.high_watermark,
    1,
    Number.MAX_SAFE_INTEGER,
    msg('services.labels.catalogReference'),
  );
  return {
    highWatermark,
    lastMessage: number(cursor.last_message_id, 1, highWatermark, msg('services.labels.catalogPosition')),
  };
}

// list_room_files: publicados em ordem de message_id decrescente, com snapshot pela marca d'água.
// Lápides só com include_withdrawn; versões substituídas saem com include_superseded=false.
export function listFiles(service, p, roomId, input = {}) {
  const { store } = service;
  service.permission(p, roomId);
  ensure(
    input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      Object.keys(input).every(key => catalogKeys.includes(key)),
    400,
    msg('services.files.invalidCatalogOptions'),
  );
  const limit = measureNumber(catalogFields.limit, input.limit ?? 200),
    filters = catalogFilters(input);
  const { highWatermark, lastMessage } =
    input.cursor !== undefined
      ? readCursor(input.cursor, roomId, filters)
      : {
          highWatermark: store.get(
            "SELECT COALESCE(MAX(message_id),0) AS n FROM room_uploads WHERE room_id=? AND state='published'",
            roomId,
          ).n,
          lastMessage: null,
        };
  const rows = store.all(
    `${fileSelect}
    WHERE u.room_id=? AND u.state='published' AND u.message_id<=? AND (? IS NULL OR u.message_id<?)
      AND (? IS NULL OR u.author_id=?) AND (? OR u.withdrawn_at IS NULL) AND (? OR NOT ${supersededCondition})
    ORDER BY u.message_id DESC LIMIT ?`,
    p.id,
    roomId,
    highWatermark,
    lastMessage,
    lastMessage,
    filters.author_id,
    filters.author_id,
    filters.include_withdrawn ? 1 : 0,
    filters.include_superseded ? 1 : 0,
    limit + 1,
  );
  const page = rows.slice(0, limit),
    usage = store.get(
      `SELECT
      COALESCE(SUM(CASE WHEN state='published' THEN size_bytes ELSE 0 END),0) AS published_bytes,
      COALESCE(SUM(CASE WHEN state<>'published' THEN size_bytes ELSE 0 END),0) AS reserved_bytes
      FROM room_uploads WHERE room_id=? AND reserved=1`,
      roomId,
    );
  const next = {
    v: 1,
    room_id: roomId,
    high_watermark: highWatermark,
    last_message_id: page.at(-1)?.message_id,
    ...(filters.key ? { filters: filters.key } : {}),
  };
  return {
    files: page.map(publicFile),
    next_cursor: rows.length > limit ? Buffer.from(JSON.stringify(next)).toString('base64url') : null,
    // Arquivo retirado conta na quota até a remoção do blob ser confirmada (reserved=1).
    quota: {
      ...usage,
      total_reserved_bytes: usage.published_bytes + usage.reserved_bytes,
      limit_bytes: service.roomQuotaBytes,
    },
  };
}

// Anexos das mensagens de get_room; arquivo retirado aparece como lápide.
export function decorateRoom(service, p, room) {
  service.permission(p, room.id);
  const ids = room.messages.map(message => message.id);
  const files = ids.length
    ? service.store
        .all(
          `${fileSelect} WHERE u.room_id=? AND u.state='published' AND u.message_id IN (${ids.map(() => '?').join(',')})`,
          p.id,
          room.id,
          ...ids,
        )
        .map(publicFile)
    : [];
  return {
    ...room,
    messages: room.messages.map(message => ({
      ...message,
      files: files.filter(file => file.message_id === message.id),
    })),
  };
}
