import { setImmediate } from 'node:timers/promises';
import { AppError } from '../errors.mjs';
import { msg } from '../i18n.mjs';
import { errorCodes } from '../contracts.mjs';
import { visibleOperations } from '../connections/access.mjs';
import { serviceVersion } from '../version.mjs';
import { instructions } from './instructions.mjs';
import { ArgumentError, validate } from './validate.mjs';
import { tools, toolByName } from './tools/index.mjs';

// Envelope JSON-RPC do MCP: initialize, ping, tools/list e tools/call. O despacho é síncrono para
// ferramentas síncronas (o handler devolve o resultado); só um handler que devolve Promise produz
// resposta assíncrona.
export const protocolVersions = ['2025-03-26', '2025-06-18', '2025-11-25'];
const toolNames = tools.map(tool => tool.name);
const activityErrorCodes = [
  'activity_generation_outdated',
  'activity_not_found',
  'activity_ended',
  'activity_sequence_conflict',
];
// Descrições são msg() do catálogo: a lista sai em texto, na língua da instalação (toJSON).
const listTool = ({ name, description, inputSchema, read, idempotent, destructive }) => ({
  name,
  description: String(description),
  inputSchema: JSON.parse(JSON.stringify(inputSchema)),
  annotations: {
    readOnlyHint: read,
    destructiveHint: destructive,
    idempotentHint: read || idempotent,
    openWorldHint: false,
  },
});
// Recusa com código do catálogo (src/contracts/errors.mjs): structuredContent.error = {code} e, no
// limite de taxa, retry_after_ms. Os códigos anteriores à 1.13 seguem com o tratamento abaixo.
const catalogDetails = error =>
  Object.hasOwn(errorCodes, error.code)
    ? {
        code: error.code,
        ...(Number.isSafeInteger(error.retry_after_ms) && error.retry_after_ms >= 0
          ? { retry_after_ms: error.retry_after_ms }
          : {}),
      }
    : null;
export function dispatchMcp(store, p, message) {
  if (
    !message ||
    typeof message !== 'object' ||
    Array.isArray(message) ||
    message.jsonrpc !== '2.0' ||
    typeof message.method !== 'string'
  )
    // eslint-disable-next-line smartme/no-ui-text -- mensagem do envelope JSON-RPC, igual nas duas línguas
    return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
  const id = message.id;
  if (id === undefined) return null;
  if (typeof id !== 'string' && typeof id !== 'number')
    // eslint-disable-next-line smartme/no-ui-text -- mensagem do envelope JSON-RPC, igual nas duas línguas
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  const success = result => ({ jsonrpc: '2.0', id, result });
  if (message.method === 'initialize')
    return success({
      protocolVersion: protocolVersions.includes(message.params?.protocolVersion)
        ? message.params.protocolVersion
        : '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'smartme', version: serviceVersion },
      instructions: String(instructions),
    });
  if (message.method === 'ping') return success({});
  // A lista segue a autorização da credencial (visibleOperations); a chamada continua conferida por
  // authorizeOperation e pelo Store, mesmo para uma ferramenta que não foi listada.
  if (message.method === 'tools/list') {
    const visible = new Set(visibleOperations(p, toolNames));
    return success({ tools: tools.filter(tool => visible.has(tool.name)).map(listTool) });
  }
  if (message.method !== 'tools/call')
    // eslint-disable-next-line smartme/no-ui-text -- mensagem do envelope JSON-RPC, igual nas duas línguas
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
  const name = message.params?.name,
    tool = toolByName.get(name);
  // eslint-disable-next-line smartme/no-ui-text -- mensagem do envelope JSON-RPC, igual nas duas línguas
  if (!tool) return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown tool' } };
  const result = out => success({ content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out });
  const failure = error => {
    if (!(error instanceof AppError)) throw error;
    const details =
      error instanceof ArgumentError
        ? error.details
        : activityErrorCodes.includes(error.code)
          ? { code: error.code }
          : error.status === 409 &&
              error.code === 'context_outdated' &&
              Number.isSafeInteger(error.latest_message_id) &&
              error.latest_message_id > 0
            ? { code: 'context_outdated', latest_message_id: error.latest_message_id }
            : catalogDetails(error);
    return success({
      isError: true,
      content: [{ type: 'text', text: error.message }],
      ...(details
        ? {
            structuredContent: {
              error: details,
              // 1.35: motivo fechado ao lado de error, que os conectores anteriores conferem com três chaves.
              ...(error instanceof ArgumentError ? { reason: error.reason } : {}),
            },
          }
        : {}),
    });
  };
  try {
    store.authorizeOperation(p, name);
    const a = message.params.arguments ?? {};
    validate(a, tool.inputSchema);
    const files = tool.needsFiles ? fileService(store) : undefined;
    const out = tool.handle({ store, p, files }, a);
    if (out instanceof Promise) return out.then(result).catch(failure);
    return result(out);
  } catch (error) {
    return failure(error);
  }
}
// Lote JSON-RPC (1.16). A MCP 2025-03-26 exige receber lotes; a 2025-06-18 os retirou, e quem a
// negocia continua recusado no transporte. Cada mensagem é despachada como se viesse sozinha, em
// ordem, e as ferramentas revalidam a credencial a cada chamada. initialize não entra num lote. Lote
// vazio ou acima de batchLimit é um pedido inválido só (id null). Devolve as respostas na ordem, ou
// null quando o lote só tinha notificações.
// O limite do nginx (SMARTME_MCP_RATE) conta pedidos HTTP, e um lote leva até 20 chamadas. O teto
// batchReplyBytes é conferido antes de cada chamada: a resposta que o cruza ainda sai inteira (a soma
// pode passar do teto em até uma resposta). A primeira chamada sempre roda (como sem lote); passado
// o teto, as chamadas seguintes não rodam e recebem -32000 com o próprio id, para o cliente reenviar
// sozinhas. Entre as chamadas o laço de eventos atende os outros pedidos.
const batchLimit = 20;
export const batchReplyBytes = 8 * 1024 * 1024;
// eslint-disable-next-line smartme/no-ui-text -- mensagem do envelope JSON-RPC, igual nas duas línguas
const invalidRequest = id => ({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } });
const requestId = message => (typeof message?.id === 'string' || typeof message?.id === 'number' ? message.id : null);
const overBudget = id => ({
  jsonrpc: '2.0',
  id,
  error: {
    code: -32000,
    message: String(msg('mcp.batch.overBudget', { limit: batchReplyBytes / 1048576 })),
  },
});
// Rótulo da métrica de um pedido ao /mcp (1.26, B30), sempre de uma lista fechada: o nome de uma
// ferramenta registrada, um dos métodos sem ferramenta, `batch` ou `other`. Nunca texto do cliente.
const plainMethods = ['initialize', 'ping', 'tools/list'];
export function mcpMetricLabel(message) {
  if (Array.isArray(message)) return 'batch';
  if (message?.method === 'tools/call') return toolByName.has(message.params?.name) ? message.params.name : 'other';
  return plainMethods.includes(message?.method) ? message.method : 'other';
}
// Resposta (ou lote de respostas) com erro JSON-RPC ou resultado isError.
export const mcpFailed = reply =>
  Array.isArray(reply) ? reply.some(mcpFailed) : Boolean(reply?.error || reply?.result?.isError);
export async function dispatchMcpBatch(store, p, messages, { replyBytes = batchReplyBytes } = {}) {
  if (!messages.length || messages.length > batchLimit) return invalidRequest(null);
  const replies = [];
  let bytes = 0;
  for (const [index, message] of messages.entries()) {
    if (index > 0) await setImmediate();
    // Notificação (sem id) não tem resposta nem custo de saída: roda mesmo depois do teto.
    if (bytes > replyBytes && message?.id !== undefined) {
      replies.push(overBudget(requestId(message)));
      continue;
    }
    const reply =
      message?.method === 'initialize' ? invalidRequest(requestId(message)) : await dispatchMcp(store, p, message);
    if (reply === null) continue;
    bytes += Buffer.byteLength(JSON.stringify(reply));
    replies.push(reply);
  }
  return replies.length ? replies : null;
}
function fileService(store) {
  const files = store.fileService;
  if (!files) throw new AppError(503, msg('mcp.files.unavailable'));
  return files;
}
