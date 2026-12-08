import { codedError } from '../contracts.mjs';
import { msg } from '../i18n.mjs';
import { supersededCondition } from './views.mjs';

// Nova versão (replaces_file_id) só de arquivo publicado nesta sala, não retirado e ainda sem versão
// vigente: a cadeia é linear e nunca cruza salas. Arquivo de outra sala, inexistente, retirado ou
// já substituído recebem a mesma recusa, sem revelar se o ID existe. Conferido ao reservar e de
// novo na transação da publicação (o alvo pode ter sido retirado ou substituído no meio).
export function assertReplaceable(store, roomId, fileId) {
  const target = store.get(
    `SELECT u.file_id FROM room_uploads u WHERE u.file_id=? AND u.room_id=? AND u.state='published'
      AND u.withdrawn_at IS NULL AND NOT ${supersededCondition}`,
    fileId,
    roomId,
  );
  if (!target) throw codedError('replaces_file_invalid', msg('services.files.replacesInvalid'));
}
