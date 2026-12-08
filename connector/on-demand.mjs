import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { isIP } from 'node:net';
import { createState, fail, isAuthRefused, jsonLogger, requireOrigin, statePath } from './core.mjs';
import { msg } from './i18n.mjs';
import { requestJson } from './http.mjs';
import { channelModelInstructions } from './install.mjs';
import { forgetRoomNotices, waitForPoll, watchTurns } from './turns.mjs';
import { removeSessionFiles } from './enrollment.mjs';
import { acquireReceiverLock, releaseReceiverLock } from './fs-safe.mjs';
import { sessionLockPath, sweepOrphanSessions } from './on-demand-sweep.mjs';
import { watchAgentEvents } from './sse.mjs';
import { channelWatch, consumerStoppedNotice } from './channel.mjs';
import { proxiedCall, proxyInstructions, proxyTools, proxyToolsResult } from './on-demand-proxy.mjs';
import {
  credentialLicenseOffered,
  declarePresence,
  PRESENCE_EXIT_MS,
  PRESENCE_OPEN_MS,
  RPC_TEXT,
  withCredentialLicense,
} from './mcp-bridge.mjs';

// Modo sob demanda da ponte MCP STDIO (serve --on-demand): o processo fica disponível sem credencial,
// cadastro nem tráfego até o connect pedido pelo usuário. Aprovada a conexão, aplica a licença por
// credencial e a presença da ponte com identidade (mcp-bridge.mjs) e recebe os avisos do canal como a
// ponte (channelWatch): pelo diário de entregas quando o servidor o anuncia, senão pelo protocolo 2.
// Descrições, instruções e prompts são msg(): saem na língua do conector quando a resposta é serializada.

const connectionTools = [
  {
    name: 'connect',
    description: msg('connector.onDemand.connectDescription'),
  },
  {
    name: 'connection_status',
    description: msg('connector.onDemand.statusDescription'),
  },
  {
    name: 'disconnect',
    description: msg('connector.onDemand.disconnectDescription'),
  },
].map(tool => ({
  ...tool,
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: {
    readOnlyHint: tool.name === 'connection_status',
    destructiveHint: tool.name === 'disconnect',
    idempotentHint: true,
    openWorldHint: false,
  },
}));
const demandInstructions = msg('connector.onDemand.instructions', { channel: channelModelInstructions });
const connectionPrompts = {
  connect: msg('connector.onDemand.connectPrompt'),
  disconnect: msg('connector.onDemand.disconnectPrompt'),
  connection_status: msg('connector.onDemand.statusPrompt'),
};

// Opções do modo sob demanda, conferidas antes de abrir o STDIO.
function onDemandSettings(options) {
  if (options.identity || options['state-file']) fail(msg('connector.onDemand.noIdentity'));
  const client = options.client ?? 'claude';
  if (!['claude', 'codex'].includes(client)) fail(msg('connector.onDemand.clients'));
  if (options.channel && client !== 'claude') fail(msg('connector.setup.channelClaudeOnly'));
  const interval = options['poll-ms'] === undefined ? 5000 : Number(options['poll-ms']);
  if (!Number.isSafeInteger(interval) || interval < 2000 || interval > 60000)
    fail(msg('connector.bridge.intervalRange'));
  const url = requireOrigin(options),
    channel = !!options.channel;
  const project = resolve(
      options.project ?? (client === 'claude' ? process.env.CLAUDE_PROJECT_DIR : undefined) ?? process.cwd(),
    ),
    profile = options.name ?? client;
  if (
    typeof profile !== 'string' ||
    !profile.trim() ||
    profile.length > 80 ||
    project.length > 1024 ||
    !statSync(project).isDirectory()
  )
    fail(msg('connector.onDemand.profileInvalid'));
  if (options.ip && !isIP(options.ip)) fail(msg('connector.setup.ipInvalid'));
  if (options['server-name']?.length > 120) fail(msg('connector.setup.serverNameLength'));
  // Codex: lista de ferramentas fixa (on-demand-proxy.mjs), porque ele não relê a lista depois do connect.
  return {
    interval,
    url,
    channel,
    client,
    proxy: client === 'codex',
    project,
    profile,
    visibleLicense: !!options['visible-license'],
  };
}
// Contexto de uma execução sob demanda (`demand`), recebido pelas funções demand*: opções, STDIO,
// dependências e o estado que o laço do STDIO divide com a tarefa de aprovação — a conexão atual
// (`current`), o handshake MCP local (`handshaken`, `initialized`) e o protocolo negociado.
function onDemandContext(options, { input, output, request, fetchFn, log, wait, now }) {
  const write = out =>
      new Promise((resolve, reject) =>
        output.write(JSON.stringify(out) + '\n', error => (error ? reject(error) : resolve())),
      ),
    // Sem fetchFn próprio, um `request` injetado (testes) usa a consulta periódica em vez do SSE.
    sse = Boolean(fetchFn) || request === requestJson;
  return {
    options,
    ...onDemandSettings(options),
    request,
    fetchFn,
    log,
    wait,
    now,
    lines: createInterface({ input, crlfDelay: Infinity }),
    controller: new AbortController(),
    write,
    report: jsonLogger('smartme-on-demand', log),
    // O receptor do canal da ponte: consumidor claude-channel, lote num aviso só e channel_write.
    watch: channelWatch({ sse, watch: sse ? watchAgentEvents : watchTurns, write }),
    current: null,
    initialized: false,
    handshaken: false,
    protocol: '2025-06-18',
  };
}
function demandSnapshot({ current, url }) {
  return {
    status: current?.status ?? 'disconnected',
    url,
    ...(current
      ? {
          session_id: current.state.session_id,
          ...(current.join?.verification_code ? { verification_code: current.join.verification_code } : {}),
          ...(current.join?.participant_id ? { participant_id: current.join.participant_id } : {}),
        }
      : {}),
    message: String(
      !current
        ? msg('connector.onDemand.snapshotOff')
        : current.status === 'connected'
          ? msg('connector.onDemand.snapshotConnected')
          : current.status === 'pending'
            ? msg('connector.onDemand.snapshotPending')
            : msg('connector.onDemand.snapshotOther', { status: current.status }),
    ),
  };
}
function demandToolResult(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}
function demandToolsChanged({ write }) {
  return write({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
}
// Aviso do canal sobre a conexão `record`, só enquanto ela é a atual e o handshake local terminou.
// `extra` acrescenta campos ao meta (o motivo da recusa, quando conhecido).
async function demandNotice({ channel, initialized, current, write }, record, event, content, extra = {}) {
  if (channel && initialized && current === record && !record.controller.signal.aborted)
    await write({
      jsonrpc: '2.0',
      method: 'notifications/claude/channel',
      params: { content, meta: { event, session_id: record.state.session_id, ...extra } },
    });
}
// Avisos do canal da conexão aprovada `record`, até a desconexão, o fim do STDIO (o receptor para antes
// da presença e do encerramento, para nada ser assumido depois que o cliente saiu), a recusa da
// identidade ou a parada do consumidor do diário. Consumidor parado só encerra os avisos automáticos:
// a conexão e as ferramentas continuam.
async function demandChannel(demand, record) {
  const { request, report, wait, write, watch, fetchFn, interval, log, now } = demand,
    signal = AbortSignal.any([record.controller.signal, demand.controller.signal]);
  // Motivo do último quadro `closed` do SSE, esquecido a cada fluxo aberto.
  let closed = null;
  const outcome = await watch(record.state, {
    notify: write,
    signal,
    request,
    ...(fetchFn ? { fetchFn } : {}),
    interval,
    wait,
    log,
    now,
    seen: record.seen,
    cursorFile: record.file + '.replies.json',
    onStreamClosed: info => {
      closed = info;
    },
    onConnected: () => {
      closed = null;
    },
  });
  if (signal.aborted) return;
  if (outcome === 'consumer_stopped') {
    report('channel_stopped', { reason: 'consumer_stopped', final: true });
    await demandNotice(demand, record, 'consumer_stopped', String(consumerStoppedNotice));
    return;
  }
  record.status = 'revoked';
  record.tools = [];
  await demandToolsChanged(demand);
  await demandNotice(
    demand,
    record,
    'connection_refused',
    String(msg('connector.onDemand.identityRevoked')),
    closed ? { reason: closed.reason } : {},
  );
}
// Tarefa de aprovação da conexão `record`: consulta o pedido até a decisão, com espera crescente nas
// falhas transitórias. Aprovada, inicia o MCP da conexão, acrescenta as ferramentas das salas e, com
// canal, repassa os avisos (demandChannel).
async function demandBackground(demand, record) {
  const { request, report, wait, channel } = demand,
    signal = record.controller.signal;
  let failures = 0;
  while (!signal.aborted) {
    try {
      record.join = await request(record.state, '/api/join/status', { signal });
      if (signal.aborted) break;
      if (record.join.status === 'approved') {
        const id = 'smartme-demand-' + randomBytes(8).toString('hex');
        const hello = await request(record.state, '/mcp', {
          method: 'POST',
          signal,
          data: {
            jsonrpc: '2.0',
            id,
            method: 'initialize',
            params: {
              protocolVersion: demand.protocol,
              capabilities: {},
              clientInfo: { name: 'smartme-on-demand', version: '1.0.0' },
            },
          },
        });
        if (hello?.id !== id || !hello.result?.protocolVersion) fail(msg('connector.onDemand.initializeInvalid'));
        await request(record.state, '/mcp', {
          method: 'POST',
          signal,
          data: { jsonrpc: '2.0', method: 'notifications/initialized' },
        });
        const listed = await request(record.state, '/mcp', {
          method: 'POST',
          signal,
          data: { jsonrpc: '2.0', id, method: 'tools/list' },
        });
        if (listed?.id !== id || !Array.isArray(listed.result?.tools)) fail(msg('connector.mcp.discoveryInvalid'));
        if (signal.aborted) break;
        record.tools = listed.result.tools.filter(tool => !connectionTools.some(local => local.name === tool.name));
        // Licença por credencial e presença (1.13), como na ponte com identidade (mcp-bridge.mjs).
        record.credentialLicense = credentialLicenseOffered(record.tools);
        if (record.tools.some(tool => tool.name === 'set_presence'))
          record.presence = declarePresence(
            request,
            record.state,
            { runtime: 'available' },
            AbortSignal.timeout(PRESENCE_OPEN_MS),
          );
        record.status = 'connected';
        await demandToolsChanged(demand);
        await demandNotice(demand, record, 'connection_ready', String(msg('connector.onDemand.readyNotice')));
        if (channel && !signal.aborted) await demandChannel(demand, record);
        return;
      }
      if (record.join.status !== 'pending') {
        record.status = record.join.status;
        report('connection_refused');
        await demandNotice(demand, record, 'connection_refused', String(msg('connector.onDemand.refusedNotice')));
        return;
      }
      failures = 0;
    } catch (error) {
      if (signal.aborted) break;
      if (isAuthRefused(error?.status)) {
        record.status = 'revoked';
        report('identity_refused');
        await demandNotice(
          demand,
          record,
          'connection_refused',
          String(msg('connector.onDemand.credentialRefusedNotice')),
        );
        return;
      }
      if (!failures) report('retry');
      failures++;
    }
    if (!signal.aborted) await wait(Math.min(60000, 2500 * 2 ** Math.min(failures, 4)), signal);
  }
}
const demandStateDirectory = options => options['state-dir'] ?? join(homedir(), '.smartme', 'clients');
// connect: cria a identidade desta sessão, ou retoma a pendente, e envia o pedido de aprovação.
async function demandConnect(demand) {
  const { options, request, url, controller, project, profile, client } = demand;
  if (demand.current && ['pending', 'connected'].includes(demand.current.status) && demand.current.job)
    return demandSnapshot(demand);
  if (!demand.current || demand.current.status !== 'pending') {
    const health = await request({ url }, '/healthz', { signal: controller.signal });
    if (!health?.features?.includes('session-launch')) fail(msg('connector.onDemand.backendOutdated'));
    const sessionId = randomUUID(),
      identity = 'session-' + sessionId,
      file = statePath(demandStateDirectory(options), identity);
    // A trava vem antes do arquivo: identidade sem trava viva de dono morto é órfã (on-demand-sweep.mjs).
    // O diretório de estado pode não existir ainda (primeira sessão); createState o cria com o mesmo modo.
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const lock = await acquireReceiverLock(sessionLockPath(file));
    const state = createState(file, {
      url,
      name: profile.slice(0, 32) + ' · ' + basename(project).slice(0, 32) + ' · ' + sessionId.slice(0, 8),
      provider: client,
      client_kind: client,
      server_name: options['server-name'] ?? hostname(),
      server_ip: options.ip ?? '',
      session_id: sessionId,
      project_path: project,
      profile_label: profile,
    });
    demand.current = {
      state,
      file,
      lock,
      status: 'pending',
      controller: new AbortController(),
      seen: new Map(),
      tools: [],
    };
  }
  const record = demand.current,
    { token: _token, url: _origin, ...metadata } = record.state;
  record.join = await request(record.state, '/api/join', {
    method: 'POST',
    signal: controller.signal,
    data: metadata,
  });
  // Inicia depois da resposta de connect; chamadas repetidas reutilizam o cadastro.
  record.start = true;
  return demandSnapshot(demand);
}
// disconnect: para a tarefa de aprovação e encerra a credencial desta sessão no servidor.
async function demandDisconnect(demand, { shuttingDown = false } = {}) {
  const { request, report, controller } = demand,
    record = demand.current;
  if (!record) return { status: 'disconnected', server_closed: true };
  record.controller.abort();
  await record.job;
  demand.current = null;
  let closed = false;
  try {
    await request(record.state, '/api/connection/close', {
      method: 'POST',
      data: {},
      ...(shuttingDown ? { signal: AbortSignal.timeout(350) } : {}),
    });
    closed = true;
  } catch {
    report('close_unconfirmed');
  }
  // Encerrada no servidor, a credencial local desta sessão não tem mais uso. Sem o encerramento
  // confirmado, a trava fica com este processo: depois que ele sair, a abertura seguinte refaz a limpeza.
  if (closed) {
    if (removeSessionFiles(record.file).length) report('session_cleanup_failed');
    else await releaseReceiverLock(record.lock);
  }
  if (demand.initialized && !controller.signal.aborted) await demandToolsChanged(demand);
  return {
    status: 'disconnected',
    server_closed: closed,
    message: String(closed ? msg('connector.onDemand.closed') : msg('connector.onDemand.closeUnconfirmed')),
  };
}
function demandInitialize(demand, message) {
  demand.protocol = ['2025-03-26', '2025-06-18', '2025-11-25'].includes(message.params?.protocolVersion)
    ? message.params.protocolVersion
    : '2025-06-18';
  const result = {
    protocolVersion: demand.protocol,
    capabilities: {
      tools: { listChanged: true },
      prompts: {},
      ...(demand.channel ? { experimental: { 'claude/channel': {} } } : {}),
    },
    serverInfo: { name: 'smartme-on-demand', version: '1.0.0' },
    instructions: demand.proxy ? proxyInstructions : demandInstructions,
  };
  demand.handshaken = true;
  return result;
}
function demandPrompt(message) {
  const prompt = Object.hasOwn(connectionPrompts, message.params?.name ?? '') && connectionPrompts[message.params.name],
    args = message.params?.arguments ?? {};
  if (!prompt || !args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length)
    fail(msg('connector.onDemand.promptInvalid'));
  return { messages: [{ role: 'user', content: { type: 'text', text: prompt } }] };
}

// Lote JSON-RPC (1.16): só na MCP 2025-03-26, que exige recebê-lo; nas versões seguintes o lote
// continua recusado como pedido inválido. Até 20 mensagens, cada uma tratada como se viesse sozinha,
// em ordem; initialize não entra num lote. A resposta é a lista, ou nada se só havia notificações.
const demandBatchLimit = 20,
  invalidDemand = { jsonrpc: '2.0', id: null, error: { code: -32600, message: RPC_TEXT.invalid } },
  aborted = Symbol('aborted');
async function demandBatch(demand, messages) {
  if (!messages.length || messages.length > demandBatchLimit) return invalidDemand;
  const replies = [];
  for (const message of messages) {
    const reply = await demandReply(demand, message, true);
    if (reply === aborted) return aborted;
    if (reply !== null) replies.push(reply);
  }
  return replies.length ? replies : null;
}
// Uma mensagem JSON-RPC já lida: a resposta, null para notificação, ou aborted quando a saída fechou.
async function demandReply(demand, message, inBatch = false) {
  const { controller, request } = demand;
  const id = message?.id;
  if (
    !message ||
    Array.isArray(message) ||
    message.jsonrpc !== '2.0' ||
    typeof message.method !== 'string' ||
    (id !== undefined && typeof id !== 'string' && typeof id !== 'number')
  ) {
    return invalidDemand;
  }
  if (id === undefined) {
    if (demand.handshaken && message.method === 'notifications/initialized') demand.initialized = true;
    return null;
  }
  if (inBatch && message.method === 'initialize')
    return { jsonrpc: '2.0', id, error: { code: -32600, message: RPC_TEXT.invalid } };
  try {
    let result;
    if (message.method === 'initialize') result = demandInitialize(demand, message);
    else if (message.method === 'ping') result = {};
    else if (message.method === 'tools/list')
      result = {
        tools: demand.proxy
          ? [...connectionTools, ...proxyTools]
          : [...connectionTools, ...(demand.current?.status === 'connected' ? demand.current.tools : [])],
      };
    else if (message.method === 'prompts/list')
      result = {
        prompts: connectionTools.map(tool => ({ name: tool.name, description: tool.description, arguments: [] })),
      };
    else if (message.method === 'prompts/get') result = demandPrompt(message);
    else if (message.method === 'tools/call') {
      const name = message.params?.name,
        args = message.params?.arguments ?? {};
      if (connectionTools.some(tool => tool.name === name)) {
        if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length)
          fail(msg('connector.onDemand.noArguments'));
        if (name === 'connect' && !demand.initialized) fail(msg('connector.onDemand.initializeFirst'));
        result = demandToolResult(
          name === 'connect'
            ? await demandConnect(demand)
            : name === 'disconnect'
              ? await demandDisconnect(demand)
              : demandSnapshot(demand),
        );
      } else {
        if (demand.current?.status !== 'connected') fail(msg('connector.onDemand.disconnected'));
        if (demand.proxy && name === 'smartme_tools')
          return { jsonrpc: '2.0', id, result: proxyToolsResult(demand.current.tools) };
        // Codex: smartme_call({name, arguments}) vira a chamada da ferramenta da sala.
        const call = demand.proxy ? proxiedCall(message, demand.current.tools) : message,
          tool = call.params.name,
          toolArgs = call.params.arguments ?? {};
        const credential = tool === 'claim_turn' && demand.current.credentialLicense && !demand.visibleLicense;
        const out = await request(demand.current.state, '/mcp', {
          method: 'POST',
          data: credential ? withCredentialLicense(call) : call,
          signal: controller.signal,
        });
        if (!out || out.id !== id) fail(msg('connector.onDemand.responseInvalid'));
        if (tool === 'claim_turn' && out.result?.structuredContent?.turn === null)
          forgetRoomNotices(demand.current.seen, toolArgs.room_id);
        return out;
      }
    } else {
      return { jsonrpc: '2.0', id, error: { code: -32601, message: RPC_TEXT.unknown } };
    }
    return { jsonrpc: '2.0', id, result };
  } catch (error) {
    if (controller.signal.aborted) return aborted;
    // Mensagens do conector (clientSafe) já são seguras e mais úteis que o código HTTP.
    const safe = error.clientSafe
      ? error.message
      : String(
          error.status
            ? msg('connector.onDemand.refusedHttp', { status: error.status })
            : error.code
              ? msg('connector.onDemand.localFailure')
              : msg('connector.onDemand.operationFailed'),
        );
    return message.method === 'tools/call'
      ? { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: safe }] } }
      : { jsonrpc: '2.0', id, error: { code: -32602, message: safe } };
  }
}
// O processo MCP fica disponível localmente, sem credencial, cadastro ou tráfego
// até a chamada explícita de connect. A autorização de channels pertence ao CLI.
export async function serveOnDemand(
  options = {},
  {
    input = process.stdin,
    output = process.stdout,
    request = requestJson,
    fetchFn,
    log = console.error,
    wait = waitForPoll,
    now = Date.now,
    signals = input === process.stdin ? process : null,
  } = {},
) {
  const demand = onDemandContext(options, { input, output, request, fetchFn, log, wait, now }),
    { lines, controller, write, report } = demand;
  // Sessões deixadas por um processo derrubado (1.35): em segundo plano, sem atrasar o handshake.
  const sweep = sweepOrphanSessions({
    directory: demandStateDirectory(options),
    url: demand.url,
    request,
    report,
  }).catch(() => report('session_cleanup_failed'));
  const onOutputError = () => {
    controller.abort();
    demand.current?.controller.abort();
    lines.close();
  };
  output.on('error', onOutputError);
  signals?.on('SIGINT', onOutputError);
  signals?.on('SIGTERM', onOutputError);
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let message;
      try {
        if (line.length > 65536) throw new Error();
        message = JSON.parse(line);
      } catch {
        await write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: RPC_TEXT.parse } });
        continue;
      }
      const reply =
        Array.isArray(message) && demand.protocol === '2025-03-26'
          ? await demandBatch(demand, message)
          : await demandReply(demand, message);
      if (reply === aborted) break;
      if (reply !== null) await write(reply);
      if (demand.current?.start && !demand.current.job) {
        demand.current.start = false;
        const record = demand.current;
        record.job = demandBackground(demand, record).catch(() => report('background_stopped'));
      }
    }
  } finally {
    controller.abort();
    lines.close();
    // O cliente fechou o STDIO: declara a saída antes de encerrar a conexão desta sessão.
    const record = demand.current;
    if (record?.presence && (await record.presence))
      await declarePresence(
        request,
        record.state,
        { runtime: 'unavailable', reason: 'client_exited' },
        AbortSignal.timeout(PRESENCE_EXIT_MS),
      );
    await demandDisconnect(demand, { shuttingDown: true });
    await sweep;
    output.removeListener('error', onOutputError);
    signals?.removeListener('SIGINT', onOutputError);
    signals?.removeListener('SIGTERM', onOutputError);
  }
}
