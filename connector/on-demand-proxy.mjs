import { fail } from './core.mjs';
import { msg } from './i18n.mjs';

// Modo sob demanda no Codex (1.16.3). O Codex não relê tools/list depois de notifications/tools/list_changed
// (provado no Codex CLI 0.172): as ferramentas das salas, que o conector só conhece depois da aprovação, não
// apareceriam na sessão. A lista fica fixa: connect, connection_status, disconnect, smartme_tools (as
// ferramentas das salas, com os parâmetros) e smartme_call (chama uma delas pelo nome). O conector só troca
// o envelope; o servidor autoriza cada chamada como sempre. O servidor MCP roda fora do sandbox dos comandos
// do Codex, que costuma estar sem rede: por isso o Codex conecta por aqui, e não pelo setup no terminal.
// Descrições e instruções são msg(): saem na língua do conector quando a resposta é serializada.

export const proxyTools = [
  {
    name: 'smartme_tools',
    description: msg('connector.proxy.toolsDescription'),
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'smartme_call',
    description: msg('connector.proxy.callDescription'),
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: msg('connector.proxy.callName') },
        arguments: { type: 'object', description: msg('connector.proxy.callArguments') },
      },
      required: ['name'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
];

export const proxyInstructions = msg('connector.proxy.instructions');

// smartme_tools: as ferramentas das salas que o servidor listou para a conexão aprovada, sem anotações.
export function proxyToolsResult(tools) {
  const listed = tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  return { content: [{ type: 'text', text: JSON.stringify({ tools: listed }) }], structuredContent: { tools: listed } };
}

// smartme_call({name, arguments}) vira a chamada da ferramenta da sala, com o mesmo id. Outro nome passa
// como veio (o servidor recusa o que não conhece).
export function proxiedCall(message, tools) {
  if (message.params?.name !== 'smartme_call') return message;
  const args = message.params.arguments ?? {};
  if (
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args) ||
    Object.keys(args).some(k => !['name', 'arguments'].includes(k))
  )
    fail(msg('connector.proxy.callFields'));
  if (typeof args.name !== 'string' || !tools.some(tool => tool.name === args.name))
    fail(msg('connector.proxy.unknownTool'));
  const inner = args.arguments ?? {};
  if (!inner || typeof inner !== 'object' || Array.isArray(inner)) fail(msg('connector.proxy.argumentsObject'));
  return { ...message, params: { ...message.params, name: args.name, arguments: inner } };
}
