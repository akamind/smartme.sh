import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, statSync, accessSync, chmodSync, constants as fsConstants } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { isIP } from 'node:net';
import {
  fail,
  isSafeId,
  isWindows,
  ownedByCurrentUser,
  readState,
  requireOrigin,
  shellQuote,
  identityStatePath,
  statePath,
} from './core.mjs';
import { checkedLocalDirectory, guardedReplace, readNoFollow, withFileLock, writePrivateText } from './fs-safe.mjs';
import { msg } from './i18n.mjs';

export const SUPPORTED_CLIENTS = ['codex', 'claude', 'vscode', 'cursor', 'antigravity', 'other'];
export function connectionConfig(
  client,
  file,
  script = fileURLToPath(import.meta.url),
  node = process.execPath,
  { channel = false } = {},
) {
  if (channel && client !== 'claude') fail(msg('connector.setup.channelClaudeOnly'));
  const config = {
    command: node,
    args: [script, 'serve', '--state-file', resolve(file), ...(channel ? ['--channel'] : [])],
  };
  return ['vscode', 'cursor'].includes(client) ? { type: 'stdio', ...config } : config;
}
export function installCommand(client, name, config) {
  if (!isSafeId(name)) fail(msg('connector.install.mcpNameInvalid'));
  if (client === 'codex') return { command: 'codex', args: ['mcp', 'add', name, '--', config.command, ...config.args] };
  if (client === 'claude')
    return {
      command: 'claude',
      args: ['mcp', 'add', '--transport', 'stdio', '--scope', 'local', name, '--', config.command, ...config.args],
    };
  if (client === 'vscode') return { command: 'code', args: ['--add-mcp', JSON.stringify({ name, ...config })] };
  return null;
}

// Caminho e formato documentados pelo Antigravity; nenhuma instalação de hooks.
// O lock coordena nossos instaladores; a releitura recusa alterações externas detectadas.
export function installAntigravityMcp(
  name,
  transport,
  { configFile = join(homedir(), '.gemini', 'config', 'mcp_config.json'), log = console.log, beforeCommit } = {},
) {
  if (
    !isSafeId(name) ||
    !transport ||
    typeof transport.command !== 'string' ||
    !Array.isArray(transport.args) ||
    !transport.args.every(value => typeof value === 'string')
  )
    fail(msg('connector.install.antigravityInvalid'));
  const target = resolve(configFile),
    directory = dirname(target),
    lockPath = target + '.smartme-install.lock';
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  checkedLocalDirectory(directory);
  return withFileLock(lockPath, () => {
    const inspect = () => {
      try {
        return readNoFollow(
          target,
          info =>
            info.isFile() &&
            info.nlink === 1 &&
            ownedByCurrentUser(info) &&
            !(!isWindows && info.mode & 0o022) &&
            info.size <= 1048576,
          () => fail(msg('connector.install.mcpFileUnsafe')),
        );
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    };
    const original = inspect();
    let config;
    try {
      config = original ? JSON.parse(original.text) : { mcpServers: {} };
    } catch {
      fail(msg('connector.install.mcpConfigInvalidUnchanged'));
    }
    if (
      !config ||
      typeof config !== 'object' ||
      Array.isArray(config) ||
      (config.mcpServers !== undefined &&
        (!config.mcpServers || typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers)))
    )
      fail(msg('connector.install.mcpServersRequired'));
    if (Object.hasOwn(config.mcpServers ?? {}, name)) {
      if (!isDeepStrictEqual(config.mcpServers[name], transport)) fail(msg('connector.install.mcpNameTaken'));
      return { changed: false, config_file: target };
    }
    const next = { ...config, mcpServers: { ...config.mcpServers, [name]: transport } },
      backup = original ? target + '.smartme-backup-' + randomBytes(8).toString('hex') : undefined;
    guardedReplace(target, JSON.stringify(next, null, 2) + '\n', {
      original,
      inspect,
      beforeCommit,
      backupFile: backup,
      changedMessage: msg('connector.install.mcpConfigChanged'),
    });
    log(String(msg('connector.install.antigravityDone', { name })));
    return { changed: true, config_file: target, ...(backup ? { backup_file: backup } : {}) };
  });
}
// Valor público (fixado no ouro client-exports.json): texto na língua do conector ao carregar o módulo.
export const channelInstructions = String(msg('connector.channel.instructions'));
// O que o canal entrega ao modelo: as mesmas instruções mais a orientação sobre os avisos de estado da
// conexão, na língua do conector quando a ponte responde (msg(), depois de adotar a do servidor).
export const channelModelInstructions = msg('connector.channel.modelInstructions', {
  instructions: msg('connector.channel.instructions'),
});

// Configuração de um perfil Claude: arquivo regular do usuário, sem escrita de grupo/outros.
// Toda leitura repete a checagem no próprio descritor, sem seguir symlink.
function readClaudeConfigText(configFile) {
  return readNoFollow(
    configFile,
    info => info.isFile() && ownedByCurrentUser(info) && !(!isWindows && info.mode & 0o022),
    () => fail(msg('connector.install.configUnsafe')),
  ).text;
}
function checkedClaudeConfigFile(path) {
  const configFile = resolve(path);
  readClaudeConfigText(configFile);
  return configFile;
}
function readClaudeConfig(configFile) {
  const original = readClaudeConfigText(configFile);
  try {
    return { original, config: JSON.parse(original) };
  } catch {
    fail(msg('connector.install.claudeConfigInvalid'));
  }
}
// Grava a configuração com backup privado do original. A releitura antes do rename recusa
// sobrescrever uma alteração paralela (por exemplo, do próprio Claude aberto).
function replaceClaudeConfig(configFile, original, config, changedMessage) {
  const backup = configFile + '.smartme-backup-' + Date.now() + '-' + randomBytes(3).toString('hex');
  writeFileSync(backup, original, { flag: 'wx', mode: 0o600 });
  writePrivateText(configFile, JSON.stringify(config, null, 2) + '\n', {
    temporary: configFile + '.smartme-' + randomBytes(6).toString('hex') + '.tmp',
    beforeRename: () => {
      if (readClaudeConfigText(configFile) !== original) fail(changedMessage);
    },
  });
  return backup;
}
export function installOnDemand(
  options,
  { script = fileURLToPath(import.meta.url), node = process.execPath, log = console.log } = {},
) {
  if (!options['config-file']) fail(msg('connector.install.configFileRequired'));
  if (options.identity || options['state-file']) fail(msg('connector.install.onDemandNoIdentity'));
  const configFile = checkedClaudeConfigFile(options['config-file']),
    name = options['mcp-name'] ?? 'smartme',
    profile = options.name ?? 'claude';
  installCommand('claude', name, { command: node, args: [] });
  if (typeof profile !== 'string' || !profile.trim() || profile.length > 80)
    fail(msg('connector.install.profileInvalid'));
  if (options.ip && !isIP(options.ip)) fail(msg('connector.install.ipInvalid'));
  if (options['server-name']?.length > 120) fail(msg('connector.setup.serverNameLength'));
  const args = [script, 'serve', '--on-demand', '--channel', '--name', profile, '--url', requireOrigin(options)];
  if (options.ip) args.push('--ip', options.ip);
  if (options['server-name']) args.push('--server-name', options['server-name']);
  if (options['state-dir']) args.push('--state-dir', resolve(options['state-dir']));
  const { original, config } = readClaudeConfig(configFile);
  if (
    !config ||
    typeof config !== 'object' ||
    Array.isArray(config) ||
    (config.mcpServers && (typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers)))
  )
    fail(msg('connector.install.mcpConfigInvalid'));
  const previous = config.mcpServers?.[name],
    next = { command: node, args };
  if (
    previous &&
    (previous.url || !Array.isArray(previous.args) || previous.args[0] !== script || previous.args[1] !== 'serve')
  )
    fail(msg('connector.install.mcpNameTakenUnchanged'));
  if (JSON.stringify(previous) === JSON.stringify(next)) {
    log(String(msg('connector.install.onDemandUnchanged')));
    return { changed: false };
  }
  config.mcpServers = { ...config.mcpServers, [name]: next };
  const backup = replaceClaudeConfig(configFile, original, config, msg('connector.install.configChanged'));
  log(String(msg('connector.install.onDemandDone', { backup })));
  log(String(msg('connector.install.onDemandReopen', { name })));
  return { changed: true, backup };
}

export function configureChannel(
  options,
  { enabled = true, script = fileURLToPath(import.meta.url), node = process.execPath, log = console.log } = {},
) {
  if (!options['config-file']) fail(msg('connector.install.configFileRequired'));
  const file = resolve(options['state-file'] ?? identityStatePath(options, options.identity));
  const state = readState(file);
  if (state.provider && state.provider !== 'claude') fail(msg('connector.install.claudeIdentityRequired'));
  const configFile = checkedClaudeConfigFile(options['config-file']),
    { original, config } = readClaudeConfig(configFile);
  const name = options['mcp-name'] ?? 'smartme',
    entry = config?.mcpServers?.[name];
  const transport = connectionConfig('claude', file, script, node, { channel: enabled });
  installCommand('claude', name, transport); // Valida o nome, sem executar comandos.
  const index = entry?.args?.indexOf?.('--state-file');
  if (
    !entry ||
    entry.url ||
    !Array.isArray(entry.args) ||
    !entry.args.includes('serve') ||
    index < 0 ||
    typeof entry.args[index + 1] !== 'string' ||
    resolve(entry.args[index + 1]) !== file
  )
    fail(msg('connector.install.channelEntryMismatch', { name }));
  const next = { ...entry, ...transport };
  if (JSON.stringify(entry) === JSON.stringify(next)) {
    log(String(enabled ? msg('connector.install.channelAlreadyOn') : msg('connector.install.channelAlreadyOff')));
    return { changed: false };
  }
  config.mcpServers[name] = next;
  const backup = replaceClaudeConfig(configFile, original, config, msg('connector.install.configChangedDuring'));
  log(
    String(enabled ? msg('connector.install.channelOn', { backup }) : msg('connector.install.channelOff', { backup })),
  );
  log(String(enabled ? msg('connector.install.channelOnNext', { name }) : msg('connector.install.channelOffNext')));
  return { changed: true, backup };
}
export function installLauncher(
  options,
  { script = fileURLToPath(import.meta.url), node = process.execPath, log = console.log } = {},
) {
  const cli = options.cli;
  if (!cli || !isAbsolute(cli) || !statSync(cli).isFile()) fail(msg('connector.install.cliRequired'));
  accessSync(cli, fsConstants.X_OK);
  const name = options['wrapper-name'] ?? 'smartme-' + basename(cli),
    label = options.name ?? basename(cli);
  if (typeof label !== 'string' || !label.trim() || label.length > 80)
    fail(msg('connector.install.sessionNameInvalid'));
  const directory = resolve(options['bin-dir'] ?? join(homedir(), '.local', 'bin'));
  const file = statePath(directory, name).slice(0, -5),
    args = [node, script, 'launch', '--cli', cli, '--name', label];
  if (options.ip) {
    if (!isIP(options.ip)) fail(msg('connector.install.launcherIpInvalid'));
    args.push('--ip', options.ip);
  }
  args.push('--url', requireOrigin(options));
  if (options['server-name']) args.push('--server-name', options['server-name']);
  const content = '#!/bin/sh\nexec ' + args.map(shellQuote).join(' ') + ' -- "$@"\n';
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(file, content, { flag: 'wx', mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const other = () => fail(msg('connector.install.wrapperTaken'));
    if (readNoFollow(file, info => info.isFile() && ownedByCurrentUser(info), other).text !== content) other();
    chmodSync(file, 0o700);
  }
  log(String(msg('connector.install.launcherDone', { file })));
  log(String(msg('connector.install.launcherNext')));
  return { file };
}
