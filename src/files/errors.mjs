import { AppError } from '../errors.mjs';
import { RoomFileError } from '../room-files.mjs';
import { msg } from '../i18n.mjs';

// Falha do armazenamento (RoomFileError) vira AppError com o mesmo status e mensagem; outra falha
// da transferência, 503. AppError passa intacto. Usado pelo serviço e pela leitura de texto. O msg() da
// falha do armazenamento (.i18n) segue para a resposta na língua do pedido.
export const cleanError = error =>
  error instanceof AppError
    ? error
    : error instanceof RoomFileError
      ? new AppError(error.status, error.i18n ?? error.message)
      : new AppError(503, msg('services.files.transferFailed'));
