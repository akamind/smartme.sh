// Catálogo de códigos de erro da 1.13 (docs/CLIENT-CONTRACT.md §7): código estável → status HTTP. O código sai no
// MCP em structuredContent.error.code e no corpo HTTP em `code`, ao lado da mensagem de sempre;
// recusa sem código de catálogo continua só com a mensagem. Os códigos que já existiam
// (invalid_arguments, context_outdated, atividade) seguem com o tratamento próprio do MCP.
import { AppError } from '../errors.mjs';
import { msg } from '../i18n.mjs';

const entries = [
  // Stub da F0: a integração da 1.13 exige zero (grep not_implemented fora do catálogo).
  ['not_implemented', 501],
  // Diário de entregas (F1) e protocolo 3 do SSE.
  ['consumer_required', 400],
  ['consumer_not_found', 404],
  ['delivery_not_found', 404],
  ['attempt_not_found', 404],
  ['consumer_stopped', 409],
  ['attempt_holder_mismatch', 403],
  ['attempt_already_reported', 409],
  ['delivery_not_resolvable', 409],
  // 1.13.1: a quarta decisão requeue da mesma entrega.
  ['requeue_limit_reached', 409],
  // Licença (F3): license_required preserva a mensagem atual do modo token.
  ['license_required', 400],
  ['license_invalid', 409],
  // Ciclo do pedido e da execução (F2).
  ['request_not_pending', 409],
  ['execution_not_reopenable', 409],
  ['reopen_limit_reached', 409],
  ['execution_running', 409],
  ['uncertain_decision_required', 409],
  ['not_request_author', 403],
  ['request_deadline_unsupported', 400],
  // Limites e encerramento: rate_limited leva retry_after_ms; draining, Retry-After no HTTP.
  ['rate_limited', 429],
  ['draining', 503],
  // Guarda de conteúdo (F3): a recusa nunca ecoa o trecho.
  ['credential_in_content', 400],
  ['secret_in_content', 400],
  // Arquivos (F5).
  ['file_withdrawn', 410],
  ['replaces_file_invalid', 409],
];
// Código repetido impede o carregamento (num objeto literal o último valeria em silêncio).
export const errorCodes = Object.freeze(
  entries.reduce((codes, [code, status]) => {
    // eslint-disable-next-line smartme/no-ui-text -- erro de programação na carga do módulo
    if (Object.hasOwn(codes, code)) throw new Error(`Código de erro repetido no catálogo: ${code}`);
    return { ...codes, [code]: status };
  }, {}),
);

// AppError com o status do catálogo. extra: campos estruturados que o MCP repassa (retry_after_ms).
export function codedError(code, message, extra = {}) {
  // eslint-disable-next-line smartme/no-ui-text -- erro de programação (código fora do catálogo)
  if (!Object.hasOwn(errorCodes, code)) throw new Error(`Código de erro fora do catálogo: ${code}`);
  return Object.assign(new AppError(errorCodes[code], message, code), extra);
}
// Costura sem implementação (F0): recusa explícita e uniforme, depois da autorização.
export const notImplemented = () => codedError('not_implemented', msg('contracts.errors.notImplemented'));
