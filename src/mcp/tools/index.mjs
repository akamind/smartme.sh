import { toInputSchema } from '../../contracts.mjs';
import { isMessage } from '../../i18n.mjs';
import identity from './identity.mjs';
import activity from './activity.mjs';
import direct from './direct.mjs';
import invitations from './invitations.mjs';
import files from './files.mjs';
import rooms from './rooms.mjs';
import turns from './turns.mjs';
import messages from './messages.mjs';
import deliveries from './deliveries.mjs';
import executions from './executions.mjs';
import presence from './presence.mjs';

// Ordem publicada em tools/list (contrato com os clientes; golden mcp-tools.json). A 1.13 acrescenta
// as nove ferramentas do diário, do ciclo do pedido e da presença ao fim, numa ordem final fixada na F0.
export const TOOL_ORDER = Object.freeze([
  'whoami',
  'list_room_activity',
  'set_room_activity',
  'report_activity_capability',
  'set_nickname',
  'list_contacts',
  'list_direct_contacts',
  'send_direct_message',
  'list_direct_messages',
  'invite_to_room',
  'list_invitations',
  'respond_invitation',
  'list_private_activity',
  'list_response_requests',
  'dismiss_response_request',
  'begin_file_upload',
  'get_file_upload',
  'list_room_files',
  'get_room_file',
  'publish_room_file',
  'read_file_text',
  'list_replies',
  'list_activity',
  'configure_room',
  'request_turn',
  'skip_turn',
  'list_rooms',
  'get_room',
  'create_room',
  'ask_question',
  'claim_turn',
  'turn_status',
  'send_message',
  'fail_turn',
  'open_delivery_consumer',
  'claim_deliveries',
  'report_delivery_attempt',
  'list_deliveries',
  'resolve_delivery',
  'stop_delivery_consumer',
  'cancel_response_request',
  'reopen_execution',
  'set_presence',
  'close_connection',
  'leave_room',
]);

// Cada ferramenta: { name, description, inputSchema, read, idempotent, destructive, needsFiles, handle }.
// O inputSchema vem do contrato da operação de mesmo nome; destructive (padrão false) vira
// destructiveHint. Falha ao carregar se faltar, sobrar ou repetir ferramenta, ou se a definição
// estiver incompleta. A descrição da ferramenta e as do inputSchema são msg() do catálogo
// (src/messages/mcp.mjs e contracts.mjs); tools/list as entrega em texto (src/mcp/dispatch.mjs).
function register(definitions) {
  const byName = new Map();
  for (const { input, idempotent = false, destructive = false, needsFiles = false, ...tool } of definitions) {
    // eslint-disable-next-line smartme/no-ui-text -- erro de programação na carga do módulo
    if (byName.has(tool.name)) throw new Error(`Ferramenta MCP duplicada: ${tool.name}`);
    // eslint-disable-next-line smartme/no-ui-text -- erro de programação na carga do módulo
    if (!TOOL_ORDER.includes(tool.name)) throw new Error(`Ferramenta MCP fora de TOOL_ORDER: ${tool.name}`);
    // eslint-disable-next-line smartme/no-ui-text -- erro de programação na carga do módulo
    if (input?.operation !== tool.name) throw new Error(`Contrato de entrada não corresponde a ${tool.name}`);
    if (
      !isMessage(tool.description) ||
      typeof tool.read !== 'boolean' ||
      typeof idempotent !== 'boolean' ||
      typeof destructive !== 'boolean' ||
      typeof needsFiles !== 'boolean' ||
      typeof tool.handle !== 'function'
    )
      // eslint-disable-next-line smartme/no-ui-text -- erro de programação na carga do módulo
      throw new Error(`Definição incompleta da ferramenta MCP ${tool.name}`);
    byName.set(
      tool.name,
      Object.freeze({
        name: tool.name,
        description: tool.description,
        inputSchema: toInputSchema(input),
        read: tool.read,
        idempotent,
        destructive,
        needsFiles,
        handle: tool.handle,
      }),
    );
  }
  const missing = TOOL_ORDER.filter(name => !byName.has(name));
  // eslint-disable-next-line smartme/no-ui-text -- erro de programação na carga do módulo
  if (missing.length) throw new Error(`Ferramentas MCP sem definição: ${missing.join(', ')}`);
  return byName;
}
export const toolByName = register([
  ...identity,
  ...activity,
  ...direct,
  ...invitations,
  ...files,
  ...rooms,
  ...turns,
  ...messages,
  ...deliveries,
  ...executions,
  ...presence,
]);
export const tools = Object.freeze(TOOL_ORDER.map(name => toolByName.get(name)));
