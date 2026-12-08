import { randomBytes } from 'node:crypto';
import { checkOrigin, codexSandboxHint, fail, jsonLogger } from './core.mjs';
import { msg } from './i18n.mjs';

// Retry-After em segundos (inteiro) ou data HTTP; ausente ou ilegível, undefined.
function retryAfterMs(value, now = Date.now()) {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const text = value.trim();
  if (/^[0-9]{1,9}$/.test(text)) return Number(text) * 1000;
  const date = Date.parse(text);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}
// Falha de transporte que pode ser repetida (conexão, 429, 502 e 503), com a espera pedida pelo smartme.sh.
// Quem decide repetir é callTool, conforme a ferramenta; requestJson nunca repete sozinho.
const transient = (response, extra = {}) => {
  const wait = retryAfterMs(response?.headers?.get?.('retry-after'));
  return { retryable: true, ...extra, ...(wait === undefined ? {} : { retry_after_ms: wait }) };
};

export async function requestJson(state, path, { method = 'GET', data, fetchFn = fetch, signal } = {}) {
  let response;
  try {
    response = await fetchFn(checkOrigin(state.url) + path, {
      method,
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
      headers: {
        ...(state.token ? { Authorization: 'Bearer ' + state.token } : {}),
        Accept: 'application/json, text/event-stream',
        ...(data ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
  } catch {
    if (signal?.aborted) throw signal.reason;
    fail(msg('connector.http.connectFailed', { hint: codexSandboxHint() }), { retryable: true });
  }
  if (response.status === 202 && path === '/mcp') return null;
  if (!response.ok) {
    if (response.status === 401) fail(msg('connector.http.credentialRefused'), { status: 401 });
    if (response.status === 429) fail(msg('connector.http.rateLimited'), transient(response, { status: 429 }));
    fail(
      msg('connector.http.refusedHttp', { status: response.status }),
      [502, 503].includes(response.status)
        ? transient(response, { status: response.status })
        : { status: response.status },
    );
  }
  // Fora do /mcp, só JSON: um fluxo de eventos aqui é erro de protocolo, recusado sem ler o corpo.
  if (path !== '/mcp' && response.headers?.get?.('content-type')?.startsWith('text/event-stream')) {
    await response.body?.cancel?.().catch(() => {});
    fail(msg('connector.http.invalidResponse'));
  }
  let size = 0,
    tooLarge = false;
  const chunks = [];
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) {
        tooLarge = true;
        break;
      }
      chunks.push(Buffer.from(chunk));
    }
  } catch {
    if (signal?.aborted) throw signal.reason;
    fail(msg('connector.http.readFailed'), { retryable: true });
  }
  if (tooLarge) {
    await response.body?.cancel?.().catch(() => {});
    fail(msg('connector.http.tooLarge'));
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    fail(msg('connector.http.invalidResponse'));
  }
}

// Ferramentas que podem ser repetidas sem efeito duplicado: leitura ou idempotentes pelo contrato
// (as de request_key só quando a chave vai nos argumentos). claim_turn é idempotente só com
// license=credential nos argumentos (o servidor devolve o trabalho já assumido, 1.13.1).
const repeatableTools = new Set([
  'whoami',
  'list_room_activity',
  'list_contacts',
  'list_direct_contacts',
  'list_direct_messages',
  'list_invitations',
  'list_private_activity',
  'list_response_requests',
  'get_file_upload',
  'list_room_files',
  'get_room_file',
  'read_file_text',
  'list_replies',
  'list_activity',
  'list_rooms',
  'get_room',
  'turn_status',
  'dismiss_response_request',
  'open_delivery_consumer',
  'report_delivery_attempt',
  'list_deliveries',
  'resolve_delivery',
  'stop_delivery_consumer',
  'cancel_response_request',
  'set_presence',
]);
const retryLimit = (name, args) =>
  repeatableTools.has(name) || name === 'claim_turn' || typeof args?.request_key === 'string' ? 3 : 0;
// claim_turn sem license=credential (licença por token, que não pode ser reemitida): só as recusas em
// que o servidor garante que não assumiu nada, 429 e 503 (também rate_limited e draining do MCP). Falha
// de conexão ou 502 podem vir depois de assumir: a repetição assumiria outro trabalho.
const refusedOnly = (name, args) => name === 'claim_turn' && args?.license !== 'credential';
// Espera antes da próxima repetição, ou null quando o erro não se repete. A espera pedida pelo smartme.sh
// (Retry-After ou retry_after_ms) vale até 30 s; acima disso, quem chamou decide quando voltar.
function retryDelay(error, attempt, limit, { notProcessed = false } = {}) {
  const refused = [429, 503].includes(error?.status) || ['rate_limited', 'draining'].includes(error?.code);
  const transientError = notProcessed ? refused : refused || error?.retryable === true || error?.status === 502;
  if (!transientError || attempt >= limit) return null;
  const asked = Number.isSafeInteger(error.retry_after_ms) && error.retry_after_ms >= 0 ? error.retry_after_ms : null;
  if (asked !== null && asked > 30000) return null;
  return asked ?? Math.min(4000, 500 * 2 ** attempt);
}
// Tentativa que venceu o prazo próprio: repetível, como a falha de conexão (retryDelay decide).
function timedOut(ms) {
  try {
    fail(msg('connector.http.attemptTimedOut', { seconds: Math.ceil(ms / 1000) }), {
      retryable: true,
      code: 'attempt_timeout',
    });
  } catch (error) {
    return error;
  }
}
function retryPause(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}
// Chamada MCP com repetição limitada: só falha de conexão, 429, 502 e 503 (ou rate_limited e draining
// no MCP), só nas ferramentas repetíveis, até 3 vezes; claim_turn sem license=credential, só em 429 e
// 503. `log` recebe uma linha por repetição com o nome da ferramenta e o motivo, nunca os argumentos.
// retry=false desliga. attemptTimeoutMs (1.29): prazo de cada tentativa, à parte do `signal` de quem
// chamou; a tentativa que vence o prazo conta como falha de transporte repetível (o servidor pode ter
// atendido, então só vale para ferramenta idempotente ou recusável). Sem ele, o `signal` é o único prazo,
// e uma parada do servidor maior que ele derruba também as repetições.
export async function callTool(
  state,
  name,
  args = {},
  { request = requestJson, signal, retry = true, wait = retryPause, log, attemptTimeoutMs } = {},
) {
  const limit = retry ? retryLimit(name, args) : 0,
    notProcessed = refusedOnly(name, args),
    report = log ? jsonLogger('smartme-mcp', log, { safe: true }) : null;
  for (let attempt = 0; ; attempt++) {
    const attemptSignal = attemptTimeoutMs
      ? AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(attemptTimeoutMs)])
      : signal;
    try {
      return await callToolOnce(state, name, args, { request, signal: attemptSignal });
    } catch (caught) {
      const error =
        attemptSignal !== signal && attemptSignal.aborted && !signal?.aborted ? timedOut(attemptTimeoutMs) : caught;
      const delay = signal?.aborted ? null : retryDelay(error, attempt, limit, { notProcessed });
      if (delay === null) throw error;
      report?.('retry', {
        tool: name,
        attempt: attempt + 1,
        wait_ms: delay,
        ...(Number.isSafeInteger(error.status) ? { status: error.status } : {}),
        ...(['rate_limited', 'draining'].includes(error.code) ? { code: error.code } : {}),
      });
      await wait(delay, signal);
      if (signal?.aborted) throw error;
    }
  }
}
// Códigos do catálogo (src/contracts/errors.mjs) que o conector repassa em error.code (fora o das
// costuras da F0, que a integração elimina; o teste de paridade confere a lista); o status só
// acompanha os de limite e encerramento, para não confundir recusa de item com recusa de credencial.
const catalogCodes = new Set([
  'consumer_required',
  'consumer_not_found',
  'delivery_not_found',
  'attempt_not_found',
  'consumer_stopped',
  'attempt_holder_mismatch',
  'attempt_already_reported',
  'delivery_not_resolvable',
  'requeue_limit_reached',
  'license_required',
  'license_invalid',
  'request_not_pending',
  'execution_not_reopenable',
  'reopen_limit_reached',
  'execution_running',
  'uncertain_decision_required',
  'not_request_author',
  'request_deadline_unsupported',
  'rate_limited',
  'draining',
  'credential_in_content',
  'secret_in_content',
  'file_withdrawn',
  'replaces_file_invalid',
]);
// Frase do conector para cada motivo fechado de invalid_arguments (1.35); o texto do servidor não é copiado.
const argumentReasonText = {
  type: fields => msg('connector.http.argumentExpected', fields),
  required: fields => msg('connector.http.argumentRequired', fields),
  unknown_field: fields => msg('connector.http.argumentUnknown', fields),
  length: fields => msg('connector.http.argumentLength', fields),
  choice: fields => msg('connector.http.argumentChoice', fields),
  format: fields => msg('connector.http.argumentFormat', fields),
  range: fields => msg('connector.http.argumentRange', fields),
  items: fields => msg('connector.http.argumentItems', fields),
};
function catalogError(error) {
  const keys = error && typeof error === 'object' && !Array.isArray(error) ? Object.keys(error) : [];
  if (
    !keys.length ||
    keys.some(key => !['code', 'retry_after_ms'].includes(key)) ||
    !catalogCodes.has(error.code) ||
    (Object.hasOwn(error, 'retry_after_ms') &&
      !(Number.isSafeInteger(error.retry_after_ms) && error.retry_after_ms >= 0))
  )
    return;
  fail(msg('connector.http.refusedCode', { code: error.code }), {
    code: error.code,
    ...(error.code === 'rate_limited' ? { status: 429 } : error.code === 'draining' ? { status: 503 } : {}),
    ...(Object.hasOwn(error, 'retry_after_ms') ? { retry_after_ms: error.retry_after_ms } : {}),
  });
}
// Valor que o conector mandou no campo recusado (arguments.a.b[0]); undefined se ausente. Se ele já tem o
// tipo esperado, a recusa foi de tamanho, formato, opção ou campo desconhecido, e "esperado texto"
// enganaria. O texto do servidor não é copiado: a frase é do conector (QA-1132B-01).
function argumentSent(args, field) {
  let value = { arguments: args };
  for (const token of field.match(/[a-zA-Z_][a-zA-Z0-9_]*|\[[0-9]+\]/g)) {
    const key = token.startsWith('[') ? Number(token.slice(1, -1)) : token;
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}
const argumentTypes = {
  object: value => Boolean(value) && typeof value === 'object' && !Array.isArray(value),
  string: value => typeof value === 'string',
  integer: Number.isSafeInteger,
  boolean: value => typeof value === 'boolean',
  array: Array.isArray,
};
async function callToolOnce(state, name, args, { request, signal }) {
  const id = 'smartme-channel-' + randomBytes(8).toString('hex');
  const out = await request(state, '/mcp', {
    method: 'POST',
    signal,
    data: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } },
  });
  const invalid = () => fail(msg('connector.http.mcpInvalid'));
  if (
    out?.jsonrpc !== '2.0' ||
    out.id !== id ||
    Object.hasOwn(out, 'error') ||
    !out.result ||
    typeof out.result !== 'object' ||
    Array.isArray(out.result)
  )
    invalid();
  const result = out.result,
    content = result.structuredContent;
  if (result.isError !== undefined && typeof result.isError !== 'boolean') invalid();
  if (result.isError) {
    const error =
      content && typeof content === 'object' && !Array.isArray(content) && Object.hasOwn(content, 'error')
        ? content.error
        : null;
    const types = {
      object: msg('connector.http.typeObject'),
      string: msg('connector.http.typeString'),
      integer: msg('connector.http.typeInteger'),
      boolean: msg('connector.http.typeBoolean'),
      array: msg('connector.http.typeArray'),
    };
    if (
      result.isError === true &&
      error &&
      typeof error === 'object' &&
      !Array.isArray(error) &&
      Object.keys(error).length === 3 &&
      ['code', 'field', 'expected_type'].every(key => Object.hasOwn(error, key)) &&
      error.code === 'invalid_arguments' &&
      typeof error.field === 'string' &&
      error.field.length <= 240 &&
      /^arguments(?:\.[a-zA-Z_][a-zA-Z0-9_]{0,63}|\[[0-9]{1,6}\]){0,12}$/.test(error.field) &&
      typeof error.expected_type === 'string' &&
      Object.hasOwn(types, error.expected_type)
    ) {
      const fields = { field: error.field, type: types[error.expected_type] },
        // Motivo fechado do servidor 1.35+ (structuredContent.reason); valor fora da lista é ignorado.
        reason = Object.hasOwn(argumentReasonText, content.reason) ? content.reason : null;
      fail(
        reason
          ? argumentReasonText[reason](fields)
          : argumentTypes[error.expected_type](argumentSent(args, error.field))
            ? msg('connector.http.argumentRejected', fields)
            : msg('connector.http.argumentExpected', fields),
        {
          code: error.code,
          field: error.field,
          expected_type: error.expected_type,
          ...(reason ? { reason } : {}),
        },
      );
    }
    if (
      result.isError === true &&
      error &&
      typeof error === 'object' &&
      !Array.isArray(error) &&
      Object.keys(error).length === 2 &&
      ['code', 'latest_message_id'].every(key => Object.hasOwn(error, key)) &&
      error.code === 'context_outdated' &&
      Number.isSafeInteger(error.latest_message_id) &&
      error.latest_message_id > 0
    ) {
      fail(msg('connector.http.contextOutdated', { latest: error.latest_message_id }), {
        code: 'context_outdated',
        latest_message_id: error.latest_message_id,
        status: 409,
      });
    }
    const activityErrors = {
      activity_generation_outdated: 409,
      activity_not_found: 404,
      activity_ended: 409,
      activity_sequence_conflict: 409,
    };
    if (
      error &&
      typeof error === 'object' &&
      !Array.isArray(error) &&
      Object.keys(error).length === 1 &&
      typeof error.code === 'string' &&
      Object.hasOwn(activityErrors, error.code)
    )
      fail(msg('connector.http.activityStale'), { code: error.code, status: activityErrors[error.code] });
    if (result.isError === true) catalogError(error);
    invalid();
  }
  if (!content || typeof content !== 'object' || Array.isArray(content)) invalid();
  return content;
}
