import { randomBytes, randomUUID } from 'node:crypto';
import { writeFileSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, spawn } from 'node:child_process';
import { isIP } from 'node:net';
import {
  createState,
  fail,
  identityStatePath,
  readState,
  removeIfPresent,
  requireOrigin,
  shellQuote,
} from './core.mjs';
import { requestJson } from './http.mjs';
import { adoptServerLanguage, msg } from './i18n.mjs';
import { RECEIVER_JOURNAL_SUFFIXES } from './cursor.mjs';
import { SUPPORTED_CLIENTS, connectionConfig, installAntigravityMcp, installCommand } from './install.mjs';
import { waitForPoll } from './turns.mjs';

// Cursores que os receptores derivam do arquivo de identidade (SSE, polling legado e atividade).
export const RECEIVER_CURSOR_SUFFIXES = ['.events.json', '.replies.json'].flatMap(suffix => [
  suffix,
  suffix + '.activity.json',
  suffix + '.legacy.json',
  suffix + '.legacy.json.activity.json',
]);
// Remove a credencial de uma sessão já encerrada no servidor, os cursores derivados dela e os diários
// locais de tentativa dos receptores (1.13). Retorna os caminhos que ficaram; o encerramento remoto
// continua válido.
export function removeSessionFiles(stateFile, extra = []) {
  const remaining = [],
    derived = [...RECEIVER_CURSOR_SUFFIXES, ...RECEIVER_JOURNAL_SUFFIXES].map(suffix => stateFile + suffix);
  for (const path of [stateFile, ...derived, ...extra])
    try {
      removeIfPresent(path);
    } catch {
      remaining.push(path);
    }
  return remaining;
}
export function enrollmentTarget(options, { required = false } = {}) {
  if (options.identity && options['state-file']) fail(msg('connector.setup.identityOrFile'));
  if (options['state-file']) {
    const file = resolve(options['state-file']);
    return { identity: basename(file).replace(/\.json$/, ''), file };
  }
  if (required && !options.identity) fail(msg('connector.setup.identityRequired'));
  const identity = options.identity ?? (options.client ?? 'other') + '-' + randomBytes(4).toString('hex');
  return { identity, file: identityStatePath(options, identity) };
}
function publicEnrollment(status, { identity, file }) {
  if (
    !['pending', 'approved', 'rejected', 'expired', 'revoked'].includes(status?.status) ||
    !/^[0-9A-F]{5}-[0-9A-F]{5}$/.test(status.verification_code ?? '')
  )
    fail(msg('connector.setup.approvalInvalid'));
  return {
    status: status.status,
    identity,
    state_file: file,
    verification_code: status.verification_code,
    ...(typeof status.participant_id === 'string' ? { participant_id: status.participant_id } : {}),
    ...(typeof status.connection_id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(status.connection_id)
      ? { connection_id: status.connection_id }
      : {}),
    ...(Number.isSafeInteger(status.generation) && status.generation > 0 ? { generation: status.generation } : {}),
    ...(Number.isSafeInteger(status.expires_at) ? { expires_at: status.expires_at } : {}),
  };
}
const connectionState = state => typeof state.principal_id === 'string';
const enrollmentRoutes = state =>
  connectionState(state)
    ? { request: '/api/connections/request', status: '/api/connections/request/status' }
    : { request: '/api/join', status: '/api/join/status' };
export function requireControlState(state) {
  if (state.credential_kind === 'listen') fail(msg('connector.setup.listenOnly'));
  return state;
}
function reportEnrollment(result, { json = false, log = console.log } = {}) {
  if (json) {
    log(JSON.stringify(result));
    return;
  }
  log(String(msg('connector.setup.statusLine', { status: result.status })));
  log(String(msg('connector.setup.verificationCode', { code: result.verification_code })));
  const cli = shellQuote(process.execPath) + ' ' + shellQuote(fileURLToPath(import.meta.url)),
    file = shellQuote(result.state_file);
  if (result.status === 'pending') log(String(msg('connector.setup.sendCode')));
  if (['pending', 'approved'].includes(result.status)) {
    log(String(msg('connector.setup.statusCommand', { cli, file })));
    log(String(msg('connector.setup.resumeCommand', { cli, file })));
  } else log(String(msg('connector.setup.requestClosed', { status: result.status })));
}
// Estado do pedido de uma identidade já lida, sem imprimir (doctor, 1.16).
export async function enrollmentState(state, target, { request = requestJson } = {}) {
  return publicEnrollment(await request(state, enrollmentRoutes(state).status), target);
}
export async function status(options, { request = requestJson, log = console.log } = {}) {
  const target = enrollmentTarget(options, { required: true }),
    state = requireControlState(readState(target.file));
  const result = publicEnrollment(await request(state, enrollmentRoutes(state).status), target);
  reportEnrollment(result, { json: !!options.json, log });
  return result;
}
// Língua do servidor (1.18) no manifesto, lida no setup de uma identidade nova: adotada pelo conector e
// gravada na identidade, que a devolve a cada leitura (readState). null quando o manifesto não respondeu
// ou é de servidor anterior à 1.18; a identidade fica sem língua e vale SMARTME_LANG ou pt-BR. A CLI
// liga a leitura (main e launch); setup() chamado direto, com `request` próprio, não lê o manifesto.
export async function manifestLanguage(url, { request = requestJson } = {}) {
  let manifest;
  try {
    manifest = await request({ url }, '/.well-known/smartme.json');
  } catch {
    return null;
  }
  return adoptServerLanguage(manifest?.language);
}
// Identidade nova: confere os dados do pedido e grava a credencial antes de solicitar a aprovação.
async function createEnrollmentState(file, options, client, participantId, discover) {
  if (options.channel && client !== 'claude') fail(msg('connector.setup.channelClaudeOnly'));
  if (!options.name?.trim() && !participantId) fail(msg('connector.setup.nameRequired'));
  if (options.name?.length > 80) fail(msg('connector.setup.nameLength'));
  if (options.ip && !isIP(options.ip)) fail(msg('connector.setup.ipInvalid'));
  if (options['server-name']?.length > 120) fail(msg('connector.setup.serverNameLength'));
  if (
    participantId &&
    ((options['project-path'] ?? options.project ?? '').length > 1024 ||
      (options['profile-label'] ?? client).length > 80)
  )
    fail(msg('connector.setup.projectLength'));
  const provider = options.provider ?? (['codex', 'claude'].includes(client) ? client : 'external');
  if (!['codex', 'claude', 'external'].includes(provider)) fail(msg('connector.setup.provider'));
  const url = requireOrigin(options),
    language = discover ? await discover(url) : null;
  return createState(file, {
    url,
    // Nome padrão no painel, na língua do conector (gravado no servidor como o nome da identidade).
    name: options.name ?? String(msg('connector.setup.defaultName', { client })),
    provider,
    client_kind: client,
    server_name: options['server-name'] ?? hostname(),
    server_ip: options.ip ?? '',
    ...(participantId
      ? {
          principal_id: participantId,
          session_id: options['session-id'] ?? randomUUID(),
          project_path: options['project-path'] ?? (options.project ? resolve(options.project) : ''),
          profile_label: options['profile-label'] ?? client,
        }
      : options['session-id']
        ? {
            session_id: options['session-id'],
            project_path: options['project-path'],
            profile_label: options['profile-label'],
          }
        : {}),
    ...(language ? { language } : {}),
  });
}
// Corpo do pedido: conexão de um participante permanente ou identidade nova (com sessão, se houver).
// invite (1.22): código do convite pré-aprovado, só no pedido de identidade nova e nunca gravado no estado.
function enrollmentRequest(state, invite) {
  return connectionState(state)
    ? {
        principal_id: state.principal_id,
        session_id: state.session_id,
        client_kind: state.client_kind,
        server_name: state.server_name,
        server_ip: state.server_ip,
        project_path: state.project_path ?? '',
        profile_label: state.profile_label ?? '',
      }
    : {
        name: state.name,
        provider: state.provider,
        client_kind: state.client_kind,
        server_name: state.server_name,
        server_ip: state.server_ip,
        ...(state.session_id
          ? { session_id: state.session_id, project_path: state.project_path, profile_label: state.profile_label }
          : {}),
        ...(invite ? { invite_code: invite } : {}),
      };
}
export async function setup(
  options,
  {
    request = requestJson,
    register = spawnSync,
    log = console.log,
    wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
    discover = null,
  } = {},
) {
  if (options.json && !options['no-wait']) fail(msg('connector.setup.jsonNeedsNoWait'));
  if (options['no-wait'] && options['enroll-only']) fail(msg('connector.setup.noWaitOrEnrollOnly'));
  if (options.install && options['no-install']) fail(msg('connector.setup.installOrNoInstall'));
  let client = options.client;
  if (client !== undefined && !SUPPORTED_CLIENTS.includes(client)) fail(msg('connector.setup.clients'));
  if (client === 'antigravity' && options.provider !== undefined && options.provider !== 'external')
    fail(msg('connector.setup.antigravityProvider'));
  const participantId = options['participant-id'];
  if (
    participantId !== undefined &&
    (typeof participantId !== 'string' ||
      !/^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$/.test(participantId))
  )
    fail(msg('connector.setup.participantIdRequired'));
  const target = enrollmentTarget(options),
    { identity, file } = target;
  let state;
  try {
    state = requireControlState(readState(file));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    client ??= 'other';
    state = await createEnrollmentState(file, options, client, participantId, discover);
  }
  if (participantId !== undefined && state.principal_id !== participantId) fail(msg('connector.setup.otherFlow'));
  client ??= state.client_kind ?? 'other';
  if (!SUPPORTED_CLIENTS.includes(client)) fail(msg('connector.setup.clients'));
  if (client === 'antigravity' && (state.client_kind !== 'antigravity' || state.provider !== 'external'))
    fail(msg('connector.setup.antigravityIdentity'));
  if (options.channel && client !== 'claude') fail(msg('connector.setup.channelClaudeOnly'));
  const report = options.json ? () => {} : log;
  report(
    String(
      connectionState(state)
        ? msg('connector.setup.ownConnection', { participant: state.principal_id })
        : state.session_id
          ? msg('connector.setup.sessionIdentity', { identity })
          : msg('connector.setup.localIdentity', { identity }),
    ),
  );
  report(String(msg('connector.setup.credentialSaved', { file })));
  const routes = enrollmentRoutes(state);
  if (options.invite !== undefined && connectionState(state)) fail(msg('connector.setup.inviteNewIdentityOnly'));
  let approval = await request(state, routes.request, {
    method: 'POST',
    data: enrollmentRequest(state, options.invite),
  });
  if (options['no-wait']) {
    const result = publicEnrollment(approval, target);
    reportEnrollment(result, { json: !!options.json, log });
    return result;
  }
  log(String(msg('connector.setup.verificationCode', { code: approval.verification_code })));
  if (approval.status === 'pending') log(String(msg('connector.setup.waitingAdmin', { url: state.url })));
  const until = Date.now() + 15 * 60000;
  while (approval.status === 'pending' && Date.now() < until) {
    await wait(2500);
    approval = await request(state, routes.status);
  }
  if (approval.status !== 'approved')
    fail(
      approval.status === 'pending'
        ? connectionState(state)
          ? msg('connector.setup.connectionStillPending')
          : state.session_id
            ? msg('connector.setup.sessionTimedOut')
            : msg('connector.setup.stillPending', { identity })
        : msg('connector.setup.connectionClosed', { status: approval.status }),
    );
  log(String(connectionState(state) ? msg('connector.setup.approvedExisting') : msg('connector.setup.approved')));
  if (options['enroll-only']) return { identity, file, state, participant_id: approval.participant_id };
  registerSetupMcp(client, identity, file, options, { register, log });
}
// Após a aprovação: registra o MCP no cliente quando possível; senão mostra a configuração manual.
function registerSetupMcp(client, identity, file, options, { register, log }) {
  const config = connectionConfig(client, file, undefined, undefined, { channel: !!options.channel }),
    name = options['mcp-name'] ?? 'smartme-' + identity;
  if (client === 'antigravity' && options.install) {
    try {
      installAntigravityMcp(name, config, { configFile: options['config-file'], log });
      return;
    } catch (error) {
      const reason = error.clientSafe ? error.message : msg('connector.setup.mcpUpdateFailed');
      log(String(msg('connector.setup.manualFallback', { reason })));
    }
  }
  const registration = installCommand(client, name, config);
  if (registration && !options['no-install']) {
    const out = register(registration.command, registration.args, { stdio: 'inherit', shell: false, timeout: 30000 });
    if (out.error || out.status !== 0) {
      log(String(msg('connector.setup.registerFailed')));
    } else {
      log(String(msg('connector.setup.registered', { name, client })));
      if (options.channel) log(String(msg('connector.setup.openClaudeChannel', { name })));
      return;
    }
  }
  if (client === 'codex') {
    log(String(msg('connector.setup.codexManual')));
    log(
      '[mcp_servers.' +
        JSON.stringify(name) +
        ']\ncommand = ' +
        JSON.stringify(config.command) +
        '\nargs = ' +
        JSON.stringify(config.args),
    );
    return;
  }
  const root = client === 'vscode' ? 'servers' : 'mcpServers';
  log(String(msg('connector.setup.manualEntry')));
  log(JSON.stringify({ [root]: { [name]: config } }, null, 2));
  if (options.channel) log(String(msg('connector.setup.openLauncherChannel', { name })));
  if (client === 'vscode') log(String(msg('connector.setup.vscodeFile')));
  if (client === 'cursor') log(String(msg('connector.setup.cursorFile')));
  if (client === 'antigravity') log(String(msg('connector.setup.antigravityFile')));
}
export async function closeConnection(options, { request = requestJson, log = console.log } = {}) {
  const target = enrollmentTarget(options, { required: true }),
    state = requireControlState(readState(target.file));
  if (!connectionState(state)) fail(msg('connector.setup.closeNeedsConnection'));
  await request(state, '/api/connection/close', { method: 'POST', data: {} });
  const result = { closed: true, participant_id: state.principal_id, identity: target.identity };
  log(options.json ? JSON.stringify(result) : String(msg('connector.setup.connectionClosedOnly')));
  return result;
}
export function runInteractiveCli(command, args, { cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit', shell: false });
    const interrupt = () => {},
      terminate = () => child.kill('SIGTERM');
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    const cleanup = () => {
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', terminate);
    };
    child.once('error', error => {
      cleanup();
      reject(error);
    });
    child.once('exit', (code, signal) => {
      cleanup();
      resolve(code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1));
    });
  });
}
export async function launch(
  options,
  nativeArgs = [],
  {
    request = requestJson,
    runCli = runInteractiveCli,
    log = console.log,
    wait = waitForPoll,
    script = fileURLToPath(import.meta.url),
    node = process.execPath,
    discover = null,
  } = {},
) {
  if (options.identity || options['state-file']) fail(msg('connector.launch.newIdentity'));
  if (options.client && options.client !== 'claude') fail(msg('connector.launch.claudeOnly'));
  if (nativeArgs.some(a => ['-p', '--print', '--bare', '--strict-mcp-config'].includes(a)))
    fail(msg('connector.launch.interactive'));
  const cli = options.cli ?? 'claude',
    project = resolve(options.project ?? process.cwd());
  if (typeof cli !== 'string' || !cli.trim() || cli.includes('\0') || !statSync(project).isDirectory())
    fail(msg('connector.launch.cliInvalid'));
  const url = requireOrigin(options);
  const health = await request({ url }, '/healthz');
  if (!health?.features?.includes('session-launch')) fail(msg('connector.launch.backendOutdated'));
  const sessionId = randomUUID(),
    identity = 'session-' + sessionId,
    profileLabel = basename(cli),
    label = options.name ?? profileLabel;
  if (
    typeof label !== 'string' ||
    !label.trim() ||
    label.length > 80 ||
    profileLabel.length > 80 ||
    project.length > 1024
  )
    fail(msg('connector.launch.labelInvalid'));
  const name = label.slice(0, 32) + ' · ' + basename(project).slice(0, 32) + ' · ' + sessionId.slice(0, 8);
  const enrolled = await setup(
    {
      ...options,
      url,
      client: 'claude',
      provider: 'claude',
      identity,
      name,
      'session-id': sessionId,
      'project-path': project,
      'profile-label': profileLabel,
      'no-install': true,
      'enroll-only': true,
    },
    { request, log, wait, discover },
  );
  const configFile = join(dirname(enrolled.file), identity + '.mcp.json');
  let configWritten = false;
  try {
    writeFileSync(
      configFile,
      JSON.stringify({
        mcpServers: { smartme: connectionConfig('claude', enrolled.file, script, node, { channel: true }) },
      }) + '\n',
      { flag: 'wx', mode: 0o600 },
    );
    configWritten = true;
    log(String(msg('connector.launch.session', { session: sessionId, project })));
    log(String(msg('connector.launch.channelConfirm')));
    return await runCli(
      cli,
      [...nativeArgs, '--mcp-config', configFile, '--dangerously-load-development-channels', 'server:smartme'],
      { cwd: project },
    );
  } finally {
    let closed = false;
    try {
      await request(enrolled.state, '/api/connection/close', { method: 'POST', data: {} });
      closed = true;
      log(String(msg('connector.launch.closed')));
    } catch {
      log(String(msg('connector.launch.closeFailed')));
    }
    if (closed) {
      const remaining = removeSessionFiles(enrolled.file, configWritten ? [configFile] : []);
      if (remaining.length) log(String(msg('connector.launch.removeFiles', { files: remaining.join(', ') })));
    }
  }
}
