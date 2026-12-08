#!/usr/bin/env node
// Renderiza as unidades systemd e o nginx.conf de deploy/ a partir de deploy/smartme.env
// (modelo comentado em deploy/smartme.env.example). Sem dependências. Valida cada variável
// (origem https sem caminho, caminhos absolutos, usuário/grupo existentes quando roda como
// root), substitui os marcadores @SMARTME_*@ e grava o resultado num diretório. Nenhum marcador
// pode sobrar, e nenhum bind das unidades pode cair sob uma máscara InaccessiblePaths=.
//
// Uso (install.sh):
//   node deploy/render.mjs --env deploy/smartme.env --output DIR [--export]
//   --export imprime as variáveis resolvidas (NOME='valor') para `eval` no shell; as opcionais
//   ausentes (SMARTME_NOTIFY_USER/SMARTME_NOTIFY_HOME) não saem, e sem elas smartme-notify@ não é rendido.
//   --no-host-check pula usuários, grupos e diretórios do host (testes fora do host).
//   --allow-new-accounts tolera SMARTME_USER, SMARTME_GROUP e as contas e a home do worker inexistentes
//   (o install.sh os cria); o grupo do proxy (SMARTME_PROXY_GROUP) tem de existir.
import { accessSync, constants, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { managerHome, passwdHomes, rootHome } from './passwd.mjs';
import { keepPaths, workerPaths } from './sandbox-masks.mjs';
import { startupRetentionMsFromEnv } from '../src/config.mjs';

export const templateDirectory = dirname(fileURLToPath(import.meta.url));
export const templates = [
  'smartme.service',
  'smartme-agent@.service',
  'smartme-notify@.service',
  'smartme-backup.service',
  'smartme-backup.timer',
  'smartme-alert@.service',
  'nginx.conf',
];

export class RenderError extends Error {}

// O receptor smartme-notify@ é opcional: sem SMARTME_NOTIFY_USER e SMARTME_NOTIFY_HOME, não é rendido.
export const notifyConfigured = vars => Boolean(vars.SMARTME_NOTIFY_USER && vars.SMARTME_NOTIFY_HOME);
// Workers são adaptadores opcionais (1.14.1): SMARTME_WORKERS lista os provedores, separados por vírgula.
// Sem ela, nenhum smartme-agent@ é rendido e as variáveis do worker não são exigidas.
export const workerProviders = ['claude', 'codex'];
export const workersOf = vars => (vars.SMARTME_WORKERS ? vars.SMARTME_WORKERS.split(',') : []);
export const workersConfigured = vars => workersOf(vars).length > 0;
export const templatesFor = vars =>
  templates.filter(
    fileName =>
      (fileName !== 'smartme-notify@.service' || notifyConfigured(vars)) &&
      (fileName !== 'smartme-agent@.service' || workersConfigured(vars)),
  );

// Caminho absoluto, sem barra final, só com caracteres que não mudam de sentido numa unidade
// (espaço e ":" separam, "%" é especificador) nem no nginx (espaço, ";", aspas).
// Sem "." nem ".." como componente (posix.normalize não muda o caminho): /var/backups/. é /var/backups.
const safePathForm = /^\/[A-Za-z0-9._@+-]+(\/[A-Za-z0-9._@+-]+)*$/;
const safePath = { test: value => safePathForm.test(value) && posix.normalize(value) === value };
const safeName = /^[a-z_][a-z0-9_-]{0,31}\$?$/;
const safeCommand = /^[A-Za-z0-9._+-]+$/;
const listenAddress = /^(?:(\d{1,3}(?:\.\d{1,3}){3}|\*|\[[0-9A-Fa-f:.]+\]):)?(\d{1,5})$/;

const path = value =>
  safePath.test(value) ? null : 'precisa ser um caminho absoluto, sem espaço, ":", "%", barra final, "." nem ".."';
const name = value => (safeName.test(value) ? null : 'precisa ser um nome de usuário ou grupo do sistema');
const binary = value =>
  safePath.test(value) || safeCommand.test(value)
    ? null
    : 'precisa ser um caminho absoluto ou o nome de um comando do PATH';
const listen = value => {
  const match = value.match(listenAddress);
  const port = match && Number(match[2]);
  return match && port >= 1 && port <= 65535
    ? null
    : 'precisa ser porta ou endereço:porta deste host (ex.: 443, 192.0.2.5:443, 0.0.0.0:443 ou [::]:443); troque o marcador do smartme.env.example';
};
// Caminhos absolutos separados por vírgula (SMARTME_EXTRA_MASKS).
const pathList = value =>
  value.split(',').every(item => safePath.test(item))
    ? null
    : 'precisa ser uma lista de caminhos absolutos separados por vírgula, sem espaço, ":", "%" nem barra final';
const count = value => (/^[1-9]\d{0,3}$/.test(value) ? null : 'precisa ser um inteiro entre 1 e 9999');
const workerList = value => {
  const items = value.split(',');
  return items.every(item => workerProviders.includes(item)) && new Set(items).size === items.length
    ? null
    : 'precisa ser claude, codex ou os dois separados por vírgula, sem repetir';
};
const groupList = value =>
  value.split(',').every(item => safeName.test(item))
    ? null
    : 'precisa ser uma lista de grupos do sistema separados por vírgula';
const withoutWorkers = vars => !workersConfigured(vars);
// Orçamento da poda inicial: a mesma regra com que o server.mjs o lê (src/config.mjs).
const retentionBudget = value => {
  try {
    startupRetentionMsFromEnv({ SMARTME_STARTUP_RETENTION_MS: value });
    return null;
  } catch {
    return 'precisa ser milissegundos, de 0 a 3600000';
  }
};
// Lista de cifras do OpenSSL para ssl_ciphers: só nomes, separadores ":" e os operadores "+", "!",
// "-", "@" e "="; nada que encerre ou mude a diretiva no nginx (espaço, ";", aspas, "{", "#", "$").
const ciphers = value =>
  /^[A-Za-z0-9._+!@=:-]{1,1024}$/.test(value)
    ? null
    : 'precisa ser uma lista de cifras do OpenSSL (letras, dígitos e . _ + ! @ = : -), sem espaço nem ";"';
// Limite por IP do /mcp (limit_req do nginx.conf): só dígitos, sem zero à esquerda, num intervalo.
// Todos os agentes e receptores de um host saem do mesmo IP; os padrões vêm da medição descrita no
// smartme.env.example. Uma taxa de 1/s ou mais mantém certo o Retry-After de 1 s do 429.
export const mcpLimitDefaults = { rate: '100', burst: '400' };
const boundedInteger = (max, unit) => value =>
  /^[1-9]\d*$/.test(value) && Number(value) <= max ? null : `precisa ser um inteiro de 1 a ${max} (${unit})`;
const mcpRate = boundedInteger(10000, 'pedidos por segundo por IP');
const mcpBurst = boundedInteger(100000, 'pedidos acima da taxa aceitos de uma vez');
// Só a forma canônica (o que `new URL(v).origin` devolve): https, host em minúsculas, porta só se
// não for a padrão, sem caminho, barra final, consulta, fragmento ou credencial. É o valor que
// server.mjs compara byte a byte com o cabeçalho Origin.
function origin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return 'precisa ser uma URL https canônica (ex.: https://smartme.exemplo.com)';
  }
  if (url.protocol !== 'https:') return 'precisa começar com https://';
  if (value !== url.origin || !/^[a-z0-9.\-[\]:]+$/.test(url.host))
    return `precisa ser a origem canônica, sem caminho, barra final, porta padrão, consulta ou credencial: use ${url.origin}`;
  return null;
}

function language(value) {
  return ['en', 'pt-BR'].includes(value) ? null : 'use en ou pt-BR';
}

// Ordem importa: os padrões derivam de variáveis anteriores.
export const variables = {
  SMARTME_ROOT: { check: path },
  SMARTME_ORIGIN: { check: origin },
  SMARTME_LISTEN: { check: listen },
  SMARTME_LISTEN_HTTP: {
    check: listen,
    // Mesmo endereço de SMARTME_LISTEN na porta 80; sem SMARTME_LISTEN, o erro é dela.
    fallback: v =>
      v.SMARTME_LISTEN && `${v.SMARTME_LISTEN.replace(/:?\d+$/, '')}${v.SMARTME_LISTEN.includes(':') ? ':' : ''}80`,
  },
  SMARTME_TLS_CERT: { check: path },
  SMARTME_TLS_KEY: { check: path },
  // PROFILE=SYSTEM: as crypto-policies da família RHEL; em Debian/Ubuntu, uma lista explícita.
  SMARTME_SSL_CIPHERS: { check: ciphers, fallback: () => 'PROFILE=SYSTEM' },
  // Limite por IP do /mcp no nginx (limit_req): pedidos por segundo e rajada (smartme.env.example).
  SMARTME_MCP_RATE: { check: mcpRate, fallback: () => mcpLimitDefaults.rate },
  SMARTME_MCP_BURST: { check: mcpBurst, fallback: () => mcpLimitDefaults.burst },
  SMARTME_USER: { check: name },
  SMARTME_GROUP: { check: name },
  // Grupo do proxy (nginx na família RHEL, www-data no Debian/Ubuntu): só ele alcança run/ e o socket.
  SMARTME_PROXY_GROUP: { check: name },
  SMARTME_NODE: { check: path },
  SMARTME_BACKUP_DIR: { check: path },
  SMARTME_BACKUP_KEEP: { check: count, fallback: () => '14' },
  SMARTME_STARTUP_RETENTION_MS: { check: retentionBudget, fallback: () => '10000' },
  // 1.18: língua da instalação; ausente, pt-BR (a das instalações anteriores). O modelo público traz en.
  SMARTME_LANG: { check: language, fallback: () => 'pt-BR' },
  // Workers opcionais: sem SMARTME_WORKERS, as variáveis do worker podem faltar.
  SMARTME_WORKERS: { check: workerList, optional: true },
  SMARTME_AGENT_USER: { check: name, optional: withoutWorkers },
  SMARTME_AGENT_GROUP: { check: name, optional: withoutWorkers },
  SMARTME_AGENT_HOME: { check: path, optional: withoutWorkers },
  SMARTME_CLAUDE_BIN: {
    check: binary,
    fallback: v => workersConfigured(v) && v.SMARTME_AGENT_HOME && `${v.SMARTME_AGENT_HOME}/.local/bin/claude`,
  },
  SMARTME_CODEX_BIN: { check: binary, fallback: v => workersConfigured(v) && 'codex' },
  // Grupos suplementares do smartme-alert@ (usuário dinâmico), como o que lê a configuração do sendmail.
  SMARTME_ALERT_GROUPS: { check: groupList, optional: true },
  // Máscaras do host para o 50-privado.conf (sandbox-masks.mjs --mask): segredos que "outros" leem.
  SMARTME_EXTRA_MASKS: { check: pathList, optional: true },
  // Receptor opcional, em par: as duas ou nenhuma (checkRelations).
  SMARTME_NOTIFY_USER: { check: name, optional: true },
  SMARTME_NOTIFY_HOME: { check: path, optional: true },
};

// NOME=valor por linha; comentário só em linha própria; aspas em volta do valor são opcionais.
export function parseEnvFile(text, source = 'smartme.env') {
  const values = {};
  text.split('\n').forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    // [\s\S] em vez de ".": um CR no meio do valor cai na checagem de espaço em branco, com o nome.
    const match = line.match(/^([A-Z][A-Z0-9_]*)=([\s\S]*)$/);
    if (!match) throw new RenderError(`${source}:${index + 1}: esperado NOME=valor (comentários só em linha própria)`);
    const key = match[1];
    let value = match[2].trim();
    const quoted = value.match(/^"(.*)"$/) ?? value.match(/^'(.*)'$/);
    if (quoted) value = quoted[1];
    // Nenhum valor legítimo tem espaço em branco; TAB e CR passariam pela URL (que os descarta)
    // e chegariam crus a Environment= e ao nginx.conf.
    if (/\s/.test(value))
      throw new RenderError(`${source}:${index + 1}: ${key} contém espaço, TAB ou CR dentro do valor`);
    if (!(key in variables))
      throw new RenderError(
        `${source}:${index + 1}: variável desconhecida ${key}; as aceitas estão em smartme.env.example`,
      );
    if (key in values) throw new RenderError(`${source}:${index + 1}: ${key} repetida`);
    values[key] = value;
  });
  return values;
}

// Aplica padrões e validações de formato; devolve todas as variáveis mais as derivadas.
export function resolveVariables(values, source = 'smartme.env', { homes } = {}) {
  const resolved = {},
    problems = [];
  for (const [key, spec] of Object.entries(variables)) {
    let value = values[key] ?? '';
    if (!value && spec.fallback) {
      value = spec.fallback(resolved);
      if (!value) continue; // depende de uma variável ausente, já acusada
    }
    if (!value) {
      const optional = typeof spec.optional === 'function' ? spec.optional(resolved) : spec.optional;
      if (!optional) problems.push(`${key} não definida em ${source}`);
      continue;
    }
    const problem = spec.check(value);
    if (problem) problems.push(`${key}=${value}: ${problem}`);
    resolved[key] = value;
  }
  problems.push(...checkRelations(resolved, homes ? { homes } : {}));
  // O diretório do App Server do Codex (/tmp/codex-daemon-<uid>) depende do uid do receptor.
  if (notifyConfigured(resolved) && !problems.some(problem => problem.startsWith('SMARTME_NOTIFY_USER='))) {
    const uid = uidOf(resolved.SMARTME_NOTIFY_USER);
    if (uid === null)
      problems.push(
        `SMARTME_NOTIFY_USER=${resolved.SMARTME_NOTIFY_USER}: usuário inexistente neste host (o uid dele dá o diretório /tmp/codex-daemon-<uid> do receptor)`,
      );
    else resolved.SMARTME_NOTIFY_UID = uid;
  }
  if (problems.length) throw new RenderError(`${source} inválido:\n  - ${problems.join('\n  - ')}`);
  resolved.SMARTME_HOST = new URL(resolved.SMARTME_ORIGIN).hostname;
  // Taxa na forma do limit_req_zone. No modelo, um marcador seguido de letra ("@…@r/s") pareceria um
  // e-mail à varredura da exportação pública.
  resolved.SMARTME_MCP_RATE_NGINX = `${resolved.SMARTME_MCP_RATE}r/s`;
  // SupplementaryGroups= do alerta: grupos separados por espaço, ou vazio.
  resolved.SMARTME_ALERT_GROUPS_UNIT = (resolved.SMARTME_ALERT_GROUPS ?? '').split(',').filter(Boolean).join(' ');
  return resolved;
}

// Diretórios compartilhados do sistema e as homes do passwd (a do root inclusive): a varredura do
// backup poupa SMARTME_BACKUP_DIR inteiro (--keep), então um destino nu deixaria o resto do diretório
// sem máscara.
const systemDirectories = ['/var/backups', '/home', '/var', '/etc', '/usr', '/tmp', '/var/tmp'];
const within = (p, root) => p === root || p.startsWith(root + '/');
const realOrSelf = p => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

// Regras entre variáveis, só sobre valores que já passaram no formato.
export function checkRelations(vars, { homes = passwdHomes() } = {}) {
  const problems = [];
  const sharedDirectories = new Set([...systemDirectories, ...homes]);
  // Até a 1.12 SMARTME_NOTIFY_USER tinha o padrão root e só SMARTME_NOTIFY_HOME era escrita.
  if (vars.SMARTME_NOTIFY_HOME && !vars.SMARTME_NOTIFY_USER)
    problems.push(
      'SMARTME_NOTIFY_HOME sem SMARTME_NOTIFY_USER: as duas vêm em par. Para manter o receptor como até a 1.12, ' +
        'acrescente ao smartme.env a linha SMARTME_NOTIFY_USER=root; para não instalá-lo, remova SMARTME_NOTIFY_HOME',
    );
  if (vars.SMARTME_NOTIFY_USER && !vars.SMARTME_NOTIFY_HOME)
    problems.push(
      'SMARTME_NOTIFY_USER sem SMARTME_NOTIFY_HOME: as duas vêm em par; defina ambas para instalar o receptor smartme-notify@, ou nenhuma',
    );
  // Uma máscara do host não pode esconder o que as unidades montam ou executam.
  for (const mask of vars.SMARTME_EXTRA_MASKS?.split(',') ?? [])
    for (const key of [
      'SMARTME_ROOT',
      'SMARTME_BACKUP_DIR',
      'SMARTME_AGENT_HOME',
      'SMARTME_NOTIFY_HOME',
      'SMARTME_NODE',
      'SMARTME_CLAUDE_BIN',
      'SMARTME_CODEX_BIN',
    ])
      if (vars[key]?.startsWith('/') && within(vars[key], mask))
        problems.push(`SMARTME_EXTRA_MASKS: ${mask} esconderia ${key} (${vars[key]})`);
  // Nem o que todas as unidades usam (bibliotecas, DNS, TLS: keepPaths), também por link (/lib64).
  for (const mask of vars.SMARTME_EXTRA_MASKS?.split(',') ?? []) {
    const real = realOrSelf(mask);
    const need = [...keepPaths, ...(vars.SMARTME_AGENT_HOME ? workerPaths(vars.SMARTME_AGENT_HOME) : [])].find(
      keep => within(keep, mask) || within(keep, real),
    );
    if (need) problems.push(`SMARTME_EXTRA_MASKS: ${mask} esconderia ${need}, de que as unidades precisam`);
  }
  if (vars.SMARTME_USER === 'root')
    problems.push(
      'SMARTME_USER=root: o serviço não roda como root; use um usuário dedicado (o install.sh o cria se faltar)',
    );
  const backup = vars.SMARTME_BACKUP_DIR;
  if (backup && sharedDirectories.has(backup))
    problems.push(
      `SMARTME_BACKUP_DIR=${backup}: é um diretório compartilhado do sistema ou a home de uma conta; use um subdiretório dedicado (ex.: ${backup === '/var/backups' ? backup : '/var/backups'}/smartme)`,
    );
  if (backup && vars.SMARTME_ROOT && within(backup, vars.SMARTME_ROOT))
    problems.push(
      `SMARTME_BACKUP_DIR=${backup}: fica dentro de SMARTME_ROOT (${vars.SMARTME_ROOT}); os backups ficam fora da instalação`,
    );
  // Grupo exclusivo do serviço (1.15): data/ é 0750 desse grupo, então nem o proxy nem o worker podem estar nele.
  if (vars.SMARTME_GROUP && vars.SMARTME_GROUP === vars.SMARTME_PROXY_GROUP)
    problems.push(
      'SMARTME_PROXY_GROUP igual a SMARTME_GROUP: o grupo do serviço é exclusivo (o proxy só alcança run/)',
    );
  if (vars.SMARTME_GROUP && vars.SMARTME_GROUP === vars.SMARTME_AGENT_GROUP)
    problems.push('SMARTME_AGENT_GROUP igual a SMARTME_GROUP: o worker não pode ler data/; use um grupo próprio');
  return problems;
}

const exists = (kind, value) => spawnSync('getent', [kind, value], { stdio: 'ignore' }).status === 0;
// uid de uma conta pelo NSS (getent), ou null.
export function uidOf(user) {
  const out = spawnSync('getent', ['passwd', user], { encoding: 'utf8' });
  const uid = out.status === 0 ? out.stdout.split(':')[2] : null;
  return uid && /^\d+$/.test(uid) ? uid : null;
}
const isDirectory = value => {
  try {
    return statSync(value).isDirectory();
  } catch {
    return false;
  }
};
const isFile = value => {
  try {
    return statSync(value).isFile();
  } catch {
    return false;
  }
};
const isExecutable = value => {
  try {
    accessSync(value, constants.X_OK);
    return statSync(value).isFile();
  } catch {
    return false;
  }
};

// PROFILE=SYSTEM só existe no OpenSSL com crypto-policies (família RHEL); sem elas o nginx -t
// recusaria o vhost. Vale qualquer item da lista com esse nome (o OpenSSL não diferencia caixa).
export const cryptoPolicies = '/etc/crypto-policies/back-ends/openssl.config';
export const usesSystemProfile = ciphers =>
  String(ciphers ?? '')
    .split(':')
    .some(item => /^PROFILE=SYSTEM$/i.test(item));
export function cipherProblem(vars, hasCryptoPolicies = isFile(cryptoPolicies)) {
  return usesSystemProfile(vars.SMARTME_SSL_CIPHERS) && !hasCryptoPolicies
    ? `SMARTME_SSL_CIPHERS com PROFILE=SYSTEM (o padrão) exige as crypto-policies do sistema (${cryptoPolicies}, família RHEL); ` +
        'defina no smartme.env uma lista de cifras, como a do smartme.env.example para Debian/Ubuntu'
    : null;
}

// A lista e cada nome dela precisam existir no OpenSSL deste host (o mesmo que o nginx usa): um
// nome com erro de digitação no meio da lista seria ignorado em silêncio pelo nginx. Operadores
// (!x, -x, +x, @SECLEVEL=n, @STRENGTH) não são conferidos sozinhos.
export function cipherSyntaxProblem(value, run = args => spawnSync('openssl', args, { encoding: 'utf8' })) {
  const items = [value, ...value.split(':').filter(item => item && !/^[!+@-]/.test(item))];
  for (const item of new Set(items)) {
    const out = run(['ciphers', '--', item]);
    if (out.error) return 'SMARTME_SSL_CIPHERS: sem o comando openssl para conferir a lista (instale o pacote openssl)';
    if (out.status !== 0)
      return `SMARTME_SSL_CIPHERS: o OpenSSL deste host não reconhece ${item === value ? 'a lista' : item} (openssl ciphers)`;
  }
  return null;
}

// Usuários, grupos e diretórios deste host (só faz sentido no host de destino).
export function checkHost(vars, { allowNewAccounts = false } = {}) {
  const problems = [],
    notify = notifyConfigured(vars),
    workers = workersConfigured(vars);
  for (const key of [
    'SMARTME_USER',
    ...(workers ? ['SMARTME_AGENT_USER'] : []),
    ...(notify ? ['SMARTME_NOTIFY_USER'] : []),
  ])
    if (!(key !== 'SMARTME_NOTIFY_USER' && allowNewAccounts) && !exists('passwd', vars[key]))
      problems.push(`${key}=${vars[key]}: usuário inexistente`);
  for (const key of ['SMARTME_GROUP', ...(workers ? ['SMARTME_AGENT_GROUP'] : [])])
    if (!allowNewAccounts && !exists('group', vars[key])) problems.push(`${key}=${vars[key]}: grupo inexistente`);
  if (!exists('group', vars.SMARTME_PROXY_GROUP))
    problems.push(
      `SMARTME_PROXY_GROUP=${vars.SMARTME_PROXY_GROUP}: grupo inexistente (é o do proxy, que o instalador não cria)`,
    );
  for (const group of vars.SMARTME_ALERT_GROUPS?.split(',') ?? [])
    if (!exists('group', group)) problems.push(`SMARTME_ALERT_GROUPS: grupo ${group} inexistente`);
  for (const key of [
    'SMARTME_ROOT',
    ...(workers && !allowNewAccounts ? ['SMARTME_AGENT_HOME'] : []),
    ...(notify ? ['SMARTME_NOTIFY_HOME'] : []),
  ])
    if (!isDirectory(vars[key])) problems.push(`${key}=${vars[key]}: diretório inexistente`);
  if (!isExecutable(vars.SMARTME_NODE)) problems.push(`SMARTME_NODE=${vars.SMARTME_NODE}: não é um executável`);
  const cipher = cipherProblem(vars) ?? cipherSyntaxProblem(vars.SMARTME_SSL_CIPHERS);
  if (cipher) problems.push(cipher);
  if (problems.length) throw new RenderError(`smartme.env não confere com este host:\n  - ${problems.join('\n  - ')}`);
}

const directives = (text, key) =>
  text
    .split('\n')
    .filter(line => line.startsWith(key + '='))
    .map(line => line.slice(key.length + 1).trim());
const tokens = (text, key) => directives(text, key).flatMap(value => value.split(/\s+/).filter(Boolean));

// Uma unidade rendida não pode montar (bind) nem executar algo que ela mesma esconde: o systemd
// ignora um bind sob InaccessiblePaths=, e um tmpfs (TemporaryFileSystem=) só mostra o que é
// montado por cima dele. %h é a home que o gerenciador do sistema dá ao root, fixa no systemd
// (não vem do passwd) e independente do User= (systemd.unit, "Specifiers"); %% é um "%" literal.
export function checkUnit(unitName, text, { home = rootHome() } = {}) {
  const expand = p => p.replace(/%([%h])/g, (_, specifier) => (specifier === 'h' ? home : '%'));
  const masks = tokens(text, 'InaccessiblePaths').map(p => expand(p.replace(/^-/, '')));
  const tmpfs = tokens(text, 'TemporaryFileSystem').map(p => expand(p.replace(/:.*$/, '')));
  const binds = [...tokens(text, 'BindPaths'), ...tokens(text, 'BindReadOnlyPaths')].map(p =>
    expand(p.replace(/^-/, '').split(':')[0]),
  );
  const executed = ['ExecStart', 'ExecStartPre', 'ExecStartPost']
    .flatMap(key => directives(text, key))
    .flatMap(line => line.split(/\s+/))
    .map(word => expand(word.replace(/^[-+!@:]+/, '')))
    .filter(word => word.startsWith('/'));
  const needed = new Set([...binds, ...directives(text, 'WorkingDirectory').map(expand), ...executed]);
  const problems = new Set();
  for (const p of needed) {
    const mask = masks.find(m => within(p, m));
    if (mask) problems.add(`${unitName}: ${p} ficaria sob a máscara ${mask}`);
  }
  for (const p of new Set([...directives(text, 'WorkingDirectory').map(expand), ...executed])) {
    const root = tmpfs.find(t => within(p, t));
    if (root && !binds.some(b => within(p, b)))
      problems.add(`${unitName}: ${p} fica no tmpfs ${root} sem bind que o traga de volta`);
  }
  return [...problems];
}

// A primeira linha dos modelos ("# Modelo: ...") vira o aviso de arquivo gerado.
export const generatedHeader =
  '# Gerado por deploy/render.mjs a partir de deploy/smartme.env (install.sh); não edite: altere o smartme.env e rode o install.sh de novo.';

export function renderText(text, vars, fileName) {
  const rendered = text.replace(/^# Modelo:.*$/m, generatedHeader).replace(/@(SMARTME_[A-Z0-9_]+)@/g, (marker, key) => {
    if (!(key in vars)) throw new RenderError(`${fileName}: marcador desconhecido ${marker}`);
    return vars[key];
  });
  const left = rendered.match(/@[A-Z][A-Z0-9_]*@/);
  if (left) throw new RenderError(`${fileName}: marcador não substituído ${left[0]}`);
  return rendered;
}

export function render(vars, { directory = templateDirectory, names = templatesFor(vars), home = rootHome() } = {}) {
  const files = {},
    problems = [];
  for (const fileName of names) {
    files[fileName] = renderText(readFileSync(join(directory, fileName), 'utf8'), vars, fileName);
    if (fileName.endsWith('.service')) problems.push(...checkUnit(fileName, files[fileName], { home }));
  }
  if (problems.length) throw new RenderError(`unidades rendidas inconsistentes:\n  - ${problems.join('\n  - ')}`);
  return files;
}

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const option = (flag, fallback) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
  };
  const envFile = option('--env', join(templateDirectory, 'smartme.env')),
    output = option('--output', null);
  const hostCheck = args.includes('--host-check') || (!args.includes('--no-host-check') && process.getuid?.() === 0);
  try {
    let text;
    try {
      text = readFileSync(envFile, 'utf8');
    } catch (error) {
      throw new RenderError(
        `não foi possível ler ${envFile} (${error.code}); copie smartme.env.example para smartme.env e preencha`,
      );
    }
    const values = parseEnvFile(text, envFile);
    // --workers: a lista do ambiente do instalador, que prevalece sobre a do arquivo (vazia = nenhum).
    const workersOverride = option('--workers', null);
    if (workersOverride !== null) {
      delete values.SMARTME_WORKERS;
      if (workersOverride) values.SMARTME_WORKERS = workersOverride;
    }
    // No host (root), o %h é o que o PID 1 responde; fora dele, a home do uid 0 no passwd (só validação).
    const home = hostCheck ? managerHome() : null;
    const vars = resolveVariables(values, envFile, {
      homes: [...passwdHomes(), ...(home ? [home] : [])],
    });
    if (hostCheck) checkHost(vars, { allowNewAccounts: args.includes('--allow-new-accounts') });
    const files = render(vars, home ? { home } : {});
    if (output) {
      mkdirSync(output, { recursive: true });
      for (const [fileName, content] of Object.entries(files))
        writeFileSync(join(output, fileName), content, { mode: 0o644 });
    }
    if (args.includes('--export'))
      process.stdout.write(
        Object.entries(vars)
          .map(([key, value]) => `${key}=${shellQuote(value)}\n`)
          .join(''),
      );
    console.error(
      `render: ${Object.keys(files).length} arquivos${output ? ` em ${output}` : ' conferidos'} a partir de ${envFile}` +
        `${hostCheck ? '' : ' (sem conferir usuários e diretórios do host)'}` +
        `${notifyConfigured(vars) ? '' : '; smartme-notify@ não rendido (sem SMARTME_NOTIFY_USER e SMARTME_NOTIFY_HOME)'}` +
        `${workersConfigured(vars) ? '' : '; smartme-agent@ não rendido (sem SMARTME_WORKERS)'}.`,
    );
  } catch (error) {
    if (!(error instanceof RenderError)) throw error;
    console.error(`render: ${error.message}`);
    process.exit(1);
  }
}
