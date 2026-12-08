import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isIP } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail, requireOrigin } from './core.mjs';
import { installCommand } from './install.mjs';
import { writePrivateText } from './fs-safe.mjs';
import { everyLanguage, msg } from './i18n.mjs';

// install-on-demand --client codex (1.16.3): registra o modo sob demanda no Codex (codex mcp add) e grava a
// skill smartme em <CODEX_HOME>/skills/smartme/SKILL.md, para a sessão do Codex saber se conectar sozinha.
// O servidor MCP roda fora do sandbox dos comandos do Codex, que costuma estar sem rede; a skill manda
// conectar por ele, e não pelo setup no terminal. Só regravamos a skill que nós mesmos geramos.
// As marcas (a desta skill gerada e a da skill pública do servidor, /skills/codex/SKILL.md, 1.16.4) valem nas
// duas línguas: a reinstalação noutra língua continua reconhecendo o arquivo como nosso.
const skillMarkers = () => [
  ...everyLanguage(msg('connector.codexSkill.marker')),
  ...everyLanguage(msg('connector.codexSkill.publicMarker')),
];

export function codexSkill({ origin, mcpName, script }) {
  return String(
    msg('connector.codexSkill.body', { origin, mcpName, script, marker: msg('connector.codexSkill.marker') }),
  );
}

// Skill: arquivo regular nosso (com uma das marcas) ou ausente; link, diretório ou skill alheia são recusados.
function writeSkill(file, text) {
  let current = null;
  try {
    const info = lstatSync(file);
    if (!info.isFile()) fail(msg('connector.codexOnDemand.skillNotRegular', { file }));
    current = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.clientSafe) throw error;
    if (error.code !== 'ENOENT') fail(msg('connector.codexOnDemand.skillUnreadable', { file }));
  }
  if (current !== null && !skillMarkers().some(marker => current.includes(marker)))
    fail(msg('connector.codexOnDemand.skillForeign', { file }));
  if (current === text) return false;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writePrivateText(file, text);
  return true;
}

export function installCodexOnDemand(
  options,
  {
    script = fileURLToPath(import.meta.url),
    node = process.execPath,
    log = console.log,
    register = spawnSync,
    home = homedir(),
    env = process.env,
  } = {},
) {
  if (options.identity || options['state-file']) fail(msg('connector.install.onDemandNoIdentity'));
  if (options.channel) fail(msg('connector.setup.channelClaudeOnly'));
  if (options['config-file']) fail(msg('connector.codexOnDemand.configFileClaudeOnly'));
  const origin = requireOrigin(options),
    mcpName = options['mcp-name'] ?? 'smartme',
    profile = options.name ?? 'codex';
  if (typeof profile !== 'string' || !profile.trim() || profile.length > 80)
    fail(msg('connector.install.profileInvalid'));
  if (options.ip && !isIP(options.ip)) fail(msg('connector.install.ipInvalid'));
  if (options['server-name']?.length > 120) fail(msg('connector.setup.serverNameLength'));
  const args = [script, 'serve', '--on-demand', '--client', 'codex', '--name', profile, '--url', origin];
  if (options.ip) args.push('--ip', options.ip);
  if (options['server-name']) args.push('--server-name', options['server-name']);
  if (options['state-dir']) args.push('--state-dir', resolve(options['state-dir']));
  const registration = installCommand('codex', mcpName, { command: node, args }),
    skillFile = join(
      resolve(options['codex-home'] ?? env.CODEX_HOME ?? join(home, '.codex')),
      'skills',
      'smartme',
      'SKILL.md',
    ),
    skill = codexSkill({ origin, mcpName, script }),
    toml =
      '[mcp_servers.' +
      JSON.stringify(mcpName) +
      ']\ncommand = ' +
      JSON.stringify(node) +
      '\nargs = ' +
      JSON.stringify(args);
  if (options['no-install']) {
    log(String(msg('connector.codexOnDemand.manualToml', { toml })));
    log(String(msg('connector.codexOnDemand.manualSkill', { file: skillFile, skill })));
    return { registered: false, skillFile, skillChanged: false };
  }
  const skillChanged = writeSkill(skillFile, skill);
  const out = register(registration.command, registration.args, { stdio: 'inherit', shell: false, timeout: 30000 });
  if (out.error || out.status !== 0) {
    log(String(msg('connector.codexOnDemand.registerFailed', { file: skillFile, toml })));
    return { registered: false, skillFile, skillChanged };
  }
  log(String(msg('connector.codexOnDemand.registered', { name: mcpName, file: skillFile })));
  return { registered: true, skillFile, skillChanged };
}
