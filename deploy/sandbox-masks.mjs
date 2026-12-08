#!/usr/bin/env node
// Gera o drop-in de máscaras das unidades que ainda rodam como uid 0
// (smartme-agent@, smartme-notify@, smartme-backup). Varre os sistemas de arquivos de
// disco a partir de / e lista o caminho MAIS ALTO que o processo da unidade lê
// e "outros" não lêem: dono root (ou grupo da unidade) sem leitura para outros.
// Diretório fechado entra inteiro (e a varredura não desce); arquivo entra
// sozinho. Diretórios com muitos filhos mascarados viram uma entrada só.
//
// Não imprime conteúdo: só caminhos. Uso (install.sh):
//   node deploy/sandbox-masks.mjs --groups 0,991 --agent-home /home/x [--notify-home /home/y] \
//     [--prune /var/backups] [--keep /caminho/dos/backups] [--any-owner] --output 50-privado.conf
// --agent-home e --notify-home (ou SMARTME_AGENT_HOME/SMARTME_NOTIFY_HOME no ambiente) são as homes
// que as unidades já escondem (tmpfs); da home do worker entram só as pastas de CLI montadas.
// --notify-home é opcional (o receptor smartme-notify@ só existe com SMARTME_NOTIFY_USER e
// SMARTME_NOTIFY_HOME no smartme.env). --prune: máscaras fixas a mais da unidade (não varridas).
// --mask: caminhos deste host que entram no drop-in mesmo legíveis por "outros" (SMARTME_EXTRA_MASKS),
// nunca o que a unidade usa (--keep, a home do receptor e os caminhos de keepPaths).
// --keep: caminhos que a unidade usa de propósito (nunca mascarados, nem seus ancestrais; não
// varridos por dentro).
import { lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { managerHome } from './passwd.mjs';

// /home, o %h das unidades, /run e /tmp já são tmpfs/privados nas unidades (ProtectHome=tmpfs e
// TemporaryFileSystem=/home:ro %h:ro /run:ro); pseudo-sistemas não têm segredo em disco. %h é o
// que o systemd resolve (managerHome), não a home do passwd: se as duas diferem, a do passwd não
// está escondida e é varrida. Sem como perguntar ao systemd (fora do root), nenhuma home do root
// é podada: na dúvida, varre. As máscaras fixas são as que TODAS as unidades uid 0 (smartme-agent@,
// smartme-notify@, smartme-backup) escondem inteiras; /var/backups só nos workers e no notify (o
// backup pode gravar ali: --prune no install.sh).
export const systemPrunedRoots = ['/proc', '/sys', '/dev', '/run', '/tmp', '/var/tmp', '/home'];
export const prunedRootsFor = home => [...systemPrunedRoots, ...(home ? [home] : [])];
export const staticMasks = [
  '/var/lib',
  '/var/log',
  '/var/spool',
  '/var/cache/private',
  '/var/cache/nginx',
  '/var/cache/httpd',
  '/boot',
  '/opt',
  '/srv',
  '/usr/local/sbin',
];
// Pastas da home do usuário do worker que a unidade monta somente leitura (binário
// do CLI): também varridas, porque trazem junto arquivos que o worker não usa.
export const boundRootsFor = home => [
  `${home}/.local/bin`,
  `${home}/.local/share/claude`,
  `${home}/.local/share/codex`,
];
// O que smartme-agent@ monta da home do worker (binds): uma máscara do host não pode escondê-lo.
export const workerPaths = home => [
  home,
  ...boundRootsFor(home),
  ...['claude', 'codex'].flatMap(cli => [`${home}/.${cli}`, `${home}/.${cli}.json`]),
];
// O que os CLIs, o Node e o TLS/DNS usam: nunca mascarado, nem por agrupamento.
export const keepPaths = [
  '/etc/resolv.conf',
  '/etc/hosts',
  '/etc/host.conf',
  '/etc/gai.conf',
  '/etc/nsswitch.conf',
  '/etc/passwd',
  '/etc/group',
  '/etc/localtime',
  '/etc/services',
  '/etc/protocols',
  '/etc/os-release',
  '/etc/machine-id',
  '/etc/ld.so.cache',
  '/etc/ld.so.conf',
  '/etc/ld.so.conf.d',
  '/etc/alternatives',
  '/etc/pki/ca-trust',
  '/etc/pki/tls/certs',
  '/etc/pki/tls/openssl.cnf',
  '/etc/pki/tls/cert.pem',
  '/etc/ssl',
  '/etc/crypto-policies',
  '/usr/bin',
  '/usr/sbin',
  '/usr/lib',
  '/usr/lib64',
  '/usr/libexec/git-core',
  '/usr/share/zoneinfo',
  '/usr/share/pki',
  '/usr/share/crypto-policies',
];
// Diretórios de sistema nunca viram uma máscara por agrupamento.
const protectedDirectories = new Set(['/', '/etc', '/usr', '/var', '/usr/local', '/usr/share', '/usr/include']);
const diskFilesystems = new Set(['xfs', 'ext2', 'ext3', 'ext4', 'btrfs', 'vfat', 'f2fs', 'zfs']);
// Espaço, aspas e % mudam de sentido numa unidade (separador, citação,
// especificador): esses caminhos não entram e são avisados para máscara à mão.
const safePath = /^\/[A-Za-z0-9._@+,:=~/-]*$/;

const within = (path, root) => path === root || path.startsWith(root === '/' ? '/' : root + '/');
const isAncestorOrSelf = (path, of) => within(of, path);

// Pontos de montagem que não são disco (tmpfs, fuse, proc...) ficam de fora.
export function pseudoMountpoints(mountinfo = readFileSync('/proc/self/mountinfo', 'utf8')) {
  const pseudo = [];
  for (const line of mountinfo.split('\n')) {
    const [left, right] = line.split(' - ');
    if (!right) continue;
    const mountpoint = left.split(' ')[4].replace(/\\040/g, ' ');
    if (!diskFilesystems.has(right.split(' ')[0])) pseudo.push(mountpoint);
  }
  return pseudo;
}

// Classifica um caminho pelo que um processo uid 0 SEM capabilities, com os
// grupos dados, consegue fazer nele, comparado com "outros".
// anyOwner: para unidade com CAP_DAC_OVERRIDE (backup), qualquer dono conta.
export function classify(info, groups, { anyOwner = false } = {}) {
  const mode = info.mode;
  const owner = anyOwner || info.uid === 0,
    group = groups.has(info.gid);
  const can = bits => (owner && mode & (bits << 6)) || (group && mode & (bits << 3));
  if (info.isSymbolicLink()) return 'skip';
  if (info.isDirectory()) {
    if (mode & 0o001) return 'descend'; // outros atravessam: confere item a item
    return can(0o1) ? 'mask' : 'skip'; // fechado: mascara se nós entramos; senão ninguém entra
  }
  if (info.isSocket()) return !(mode & 0o002) && can(0o2) ? 'mask' : 'skip';
  if (mode & 0o004) return 'skip'; // legível por outros: não é segredo
  if (info.isFile() && mode & 0o001) return 'skip'; // executável público sem leitura (ex.: sudo)
  return can(0o4) ? 'mask' : 'skip';
}

export function scan({
  root = '/',
  extraRoots = [],
  groups = new Set([0]),
  anyOwner = false,
  pruned = [...systemPrunedRoots, ...staticMasks],
  keep = keepPaths,
  pseudo = pseudoMountpoints(),
  lstat = lstatSync,
  readdir = readdirSync,
} = {}) {
  const skipRoots = [...pruned, ...pseudo.filter(path => path !== '/')];
  const masks = [],
    unsafe = [],
    kept = [];
  const stack = [root];
  for (const extra of extraRoots) {
    const info = (() => {
      try {
        return lstat(extra);
      } catch {
        return null;
      }
    })();
    if (info?.isDirectory()) stack.push(extra);
  }
  const inExtra = path => extraRoots.some(extra => within(path, extra));
  while (stack.length) {
    const directory = stack.pop();
    let names;
    try {
      names = readdir(directory);
    } catch {
      continue;
    }
    for (const name of names) {
      const path = directory === '/' ? '/' + name : join(directory, name);
      if (skipRoots.some(skip => within(path, skip)) && !inExtra(path)) continue;
      let info;
      try {
        info = lstat(path);
      } catch {
        continue;
      }
      const verdict = classify(info, groups, { anyOwner });
      if (verdict === 'mask' && keep.some(need => isAncestorOrSelf(path, need))) {
        kept.push(path);
        if (info.isDirectory()) stack.push(path);
      } else if (verdict === 'mask') {
        if (safePath.test(path)) masks.push(path);
        else unsafe.push(path);
      } else if (verdict === 'descend') stack.push(path);
    }
  }
  return { masks: masks.sort(), unsafe, kept };
}

// Diretório com `threshold` ou mais filhos mascarados vira uma máscara só, desde
// que não seja diretório de sistema nem ancestral do que os CLIs precisam.
export function groupMasks(masks, { threshold = 16, keep = keepPaths } = {}) {
  let current = [...new Set(masks)];
  for (;;) {
    const children = new Map();
    for (const path of current) {
      const parent = path.slice(0, path.lastIndexOf('/')) || '/';
      children.set(parent, (children.get(parent) ?? 0) + 1);
    }
    const parents = [...children]
      .filter(([parent, count]) => count >= threshold && !protectedDirectories.has(parent))
      .filter(([parent]) => !keep.some(need => isAncestorOrSelf(parent, need)) && safePath.test(parent))
      .map(([parent]) => parent);
    if (!parents.length) break;
    current = [...current.filter(path => !parents.some(parent => within(path, parent))), ...parents];
  }
  // Remove o que já está dentro de outra máscara.
  current.sort();
  return current.filter((path, i) => !current.slice(0, i).some(other => within(path, other) && other !== path));
}

export function renderDropIn(masks, { note = '' } = {}) {
  return (
    [
      '# Gerado por deploy/sandbox-masks.mjs (via install.sh); não edite, rode o install.sh de novo.',
      '# Caminho mais alto que um processo uid 0 lê e "outros" não lêem, fora de /home, da home do root,',
      '# /run e /tmp (das homes, só as pastas de CLI montadas para o worker).',
      ...(note ? [`# ${note}`] : []),
      '[Service]',
      ...masks.filter(path => safePath.test(path)).map(path => `InaccessiblePaths=-${path}`),
    ].join('\n') + '\n'
  );
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const option = (name, fallback) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
  };
  const list = name => (option(name, '') ? option(name, '').split(',').filter(Boolean) : []);
  const groups = new Set(
    option('--groups', '0')
      .split(',')
      .map(value => Number(value)),
  );
  const anyOwner = args.includes('--any-owner');
  const threshold = Number(option('--threshold', '16')),
    maxEntries = Number(option('--max-entries', '300')),
    output = option('--output', null);
  const agentHome = option('--agent-home', process.env.SMARTME_AGENT_HOME),
    notifyHomes = [option('--notify-home', process.env.SMARTME_NOTIFY_HOME)].filter(Boolean);
  // Absoluto, sem "." nem ".." como componente e sem barra final.
  const absolute = path =>
    /^\/[^\s]*$/.test(path) && path !== '/' && posix.normalize(path) === path && !path.endsWith('/');
  const extraPrune = list('--prune'),
    extraKeep = list('--keep'),
    fixed = list('--mask');
  if (
    [...groups].some(gid => !Number.isSafeInteger(gid) || gid < 0) ||
    !(threshold >= 2) ||
    !(maxEntries >= 1) ||
    ![...(agentHome ? [agentHome] : []), ...notifyHomes, ...extraPrune, ...extraKeep, ...fixed].every(
      path => path && absolute(path),
    )
  ) {
    console.error(
      'Uso: sandbox-masks.mjs [--agent-home DIR] [--notify-home DIR] [--groups 0,991] [--any-owner] [--prune a,b] [--keep a,b] [--mask a,b] ' +
        '[--allow-unsafe] [--threshold 16] [--max-entries 300] [--output arquivo] (homes também por SMARTME_AGENT_HOME/SMARTME_NOTIFY_HOME)',
    );
    process.exit(2);
  }
  const started = Date.now();
  // A home do receptor é usada de propósito (binds do smartme-notify@): nem ela nem seus ancestrais
  // viram máscara, inclusive quando a home do root do passwd é varrida.
  const keep = [...keepPaths, ...notifyHomes, ...extraKeep];
  // Uma máscara nunca esconde o que as unidades usam (keepPaths, --keep, as homes do worker e do
  // receptor), nem pelo caminho real (/lib64 é um link para /usr/lib64 em muitas distribuições).
  const real = path => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  // Sem workers (1.14.1), não há home de worker a poupar.
  const needed = [...keep, ...(agentHome ? workerPaths(agentHome) : [])];
  const blocked = fixed.filter(
    mask =>
      !safePath.test(mask) || needed.some(need => isAncestorOrSelf(mask, need) || isAncestorOrSelf(real(mask), need)),
  );
  if (blocked.length) {
    console.error(
      `--mask esconderia o que as unidades usam ou não cabe no drop-in: ${blocked.join(', ')} (keepPaths, --keep, homes do worker e do receptor)`,
    );
    process.exit(2);
  }
  const home = managerHome();
  if (!home) console.error('Sem o %h do systemd (só como root): a home do root também é varrida.');
  const { masks, unsafe, kept } = scan({
    extraRoots: agentHome ? boundRootsFor(agentHome) : [],
    groups,
    anyOwner,
    pruned: [
      ...prunedRootsFor(home),
      ...staticMasks,
      ...(agentHome ? [agentHome] : []),
      ...notifyHomes,
      ...extraPrune,
      ...extraKeep,
      ...fixed,
    ],
    keep,
  });
  const grouped = groupMasks([...masks, ...fixed], { threshold, keep });
  const summary =
    `${masks.length} caminho(s) privados → ${grouped.length} máscara(s) (agrupamento ≥${threshold}); ` +
    (anyOwner ? 'qualquer dono (CAP_DAC_OVERRIDE)' : `dono root ou grupos ${[...groups].join(',')}`);
  if (unsafe.length) {
    console.error(
      `${unsafe.length} caminho(s) privado(s) com espaço, aspas ou % não cabem no drop-in (${unsafe.slice(0, 3).join(', ')}). ` +
        'Renomeie-os ou mascare-os à mão num drop-in e rode com --allow-unsafe.',
    );
    if (!args.includes('--allow-unsafe')) process.exit(1);
  }
  if (kept.length) console.error(`Mantidos por serem necessários aos CLIs ou à unidade: ${kept.join(', ')}.`);
  if (grouped.length > maxEntries) {
    console.error(`Máscaras demais (${grouped.length} > ${maxEntries}): revise antes de instalar. ${summary}`);
    process.exit(1);
  }
  const text = renderDropIn(grouped, { note: summary });
  if (output) writeFileSync(output, text, { mode: 0o644 });
  else process.stdout.write(text);
  console.error(`${summary}; ${Date.now() - started} ms`);
}
