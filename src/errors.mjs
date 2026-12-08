import { randomBytes, createHash } from 'node:crypto';

// Fundação sem dependências do projeto: erro com status HTTP e utilitários de hash/segredo.
// code: código estável do catálogo (src/contracts/errors.mjs), quando a recusa tem um.
// message: texto ou msg() de src/i18n.mjs (reconhecido pela forma, sem importar o projeto): a mensagem
// fica na língua do servidor e .i18n guarda chave e campos para o HTTP responder na língua do pedido.
export class AppError extends Error {
  constructor(status, message, code) {
    super(String(message));
    this.status = status;
    if (code !== undefined) this.code = code;
    if (message !== null && typeof message === 'object' && typeof message.key === 'string') this.i18n = message;
  }
}
export const digest = value => createHash('sha256').update(String(value)).digest('hex');
export const secret = () => randomBytes(32).toString('base64url');
export function ensure(value, status, message, code) {
  if (!value) throw new AppError(status, message, code);
}
