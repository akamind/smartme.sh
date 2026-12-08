import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, chmod, symlink, readFile, rm } from 'node:fs/promises';
import { existsSync, lstatSync, readdirSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classify,
  scan,
  groupMasks,
  renderDropIn,
  staticMasks,
  boundRootsFor,
  pseudoMountpoints,
  prunedRootsFor,
  systemPrunedRoots,
} from '../deploy/sandbox-masks.mjs';
import { askPid1, managerHome, pruneProbes, rootHome } from '../deploy/passwd.mjs';

// Stats falso: só o necessário para classify().
const stat = (kind, mode, { uid = 0, gid = 0 } = {}) => ({
  mode,
  uid,
  gid,
  isSymbolicLink: () => kind === 'link',
  isDirectory: () => kind === 'dir',
  isSocket: () => kind === 'socket',
  isFile: () => kind === 'file',
});
const nginx = new Set([0, 991]);

// A sonda do %h com um systemctl falso que só responde quando o teste deixa: o sinal chega com a
// unidade de sonda no diretório. SIGTERM e SIGHUP vão só ao processo; SIGINT, ao grupo (Ctrl-C), e
// derruba o systemctl também. Em nenhum caso a unidade fica para trás.
test('sandbox-masks: SIGTERM, SIGHUP ou SIGINT no meio da sonda do %h não deixam a unidade', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'smartme-probe-')),
    units = join(directory, 'units'),
    systemctl = join(directory, 'systemctl');
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(units);
  await writeFile(
    systemctl,
    '#!/bin/sh\n: > "$0.started"\nwhile [ ! -e "$0.go" ]; do sleep 0.05; done\necho SMARTME_HOME_PROBE=/raiz\n',
    { mode: 0o700 },
  );
  const script = `import { askPid1 } from ${JSON.stringify(new URL('../deploy/passwd.mjs', import.meta.url).href)};
console.log(askPid1({ directory: ${JSON.stringify(units)}, systemctl: ${JSON.stringify(systemctl)} }));`;
  for (const [signal, group] of [
    ['SIGTERM', false],
    ['SIGHUP', false],
    ['SIGINT', true],
  ]) {
    await rm(systemctl + '.started', { force: true });
    await rm(systemctl + '.go', { force: true });
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      detached: group,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => child.exitCode === null && child.signalCode === null && child.kill('SIGKILL'));
    const closed = new Promise(resolve => child.once('close', (code, by) => resolve({ code, by })));
    const deadline = Date.now() + 15000;
    while (!existsSync(systemctl + '.started') && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    assert.equal(readdirSync(units).filter(name => name.startsWith('smartme-home-')).length, 1, signal);
    process.kill(group ? -child.pid : child.pid, signal);
    writeFileSync(systemctl + '.go', '');
    let stderr = '';
    child.stderr.on('data', chunk => (stderr += chunk));
    const { code, by } = await closed;
    assert.deepEqual(readdirSync(units), [], signal + ': a unidade de sonda foi apagada');
    // No Ctrl-C ao grupo o systemctl morre junto: o processo termina pelo mesmo sinal, sem a pilha do erro.
    assert.deepEqual([code, by], [null, signal], signal + ': o processo termina pelo mesmo sinal, sem engoli-lo');
    assert.doesNotMatch(stderr, /systemctl show não respondeu/, signal);
  }
});

test('sandbox-masks: classifica pelo que uid 0 sem capabilities lê e "outros" não', () => {
  assert.equal(classify(stat('file', 0o600), nginx), 'mask');
  assert.equal(classify(stat('file', 0o644), nginx), 'skip');
  assert.equal(classify(stat('file', 0o640, { uid: 27, gid: 991 }), nginx), 'mask', 'grupo da unidade lê');
  assert.equal(classify(stat('file', 0o600, { uid: 27, gid: 27 }), nginx), 'skip', 'sem capabilities não lê');
  assert.equal(classify(stat('file', 0o600, { uid: 27, gid: 27 }), nginx, { anyOwner: true }), 'mask');
  assert.equal(classify(stat('file', 0o4111), nginx), 'skip', 'executável público (sudo) não é segredo');
  assert.equal(classify(stat('dir', 0o700), nginx), 'mask');
  assert.equal(classify(stat('dir', 0o711), nginx), 'descend');
  assert.equal(classify(stat('dir', 0o755), nginx), 'descend');
  assert.equal(classify(stat('dir', 0o700, { uid: 27, gid: 27 }), nginx), 'skip', 'ninguém do sandbox entra');
  assert.equal(classify(stat('socket', 0o600), nginx), 'mask');
  assert.equal(classify(stat('socket', 0o666), nginx), 'skip');
  assert.equal(classify(stat('link', 0o777), nginx), 'skip');
});

test('sandbox-masks: varredura lista o caminho mais alto, respeita o necessário e as podas', async t => {
  const root = await mkdtemp(join(tmpdir(), 'smartme-ops-masks-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = (...parts) => join(root, ...parts);
  await mkdir(path('etc/fechado/sub'), { recursive: true });
  await mkdir(path('etc/pki/tls'), { recursive: true });
  await mkdir(path('podado'), { recursive: true });
  await mkdir(path('montado'), { recursive: true });
  await writeFile(path('etc/fechado/sub/chave'), 'x');
  await writeFile(path('etc/segredo.env'), 'x');
  await writeFile(path('etc/publico.conf'), 'x');
  await writeFile(path('etc/pki/tls/privado.key'), 'x');
  await writeFile(path('podado/segredo'), 'x');
  await writeFile(path('montado/wrapper'), 'x');
  await symlink(path('etc/segredo.env'), path('etc/atalho'));
  // Modos explícitos: o install.sh roda a suíte com umask 077.
  for (const dir of ['etc', 'etc/fechado/sub', 'etc/pki/tls', 'podado', 'montado']) await chmod(path(dir), 0o755);
  await chmod(path('etc/fechado'), 0o700);
  await chmod(path('etc/segredo.env'), 0o600);
  await chmod(path('etc/publico.conf'), 0o644);
  await chmod(path('etc/pki'), 0o700); // fechado, mas é ancestral do que o TLS usa
  await chmod(path('etc/pki/tls/privado.key'), 0o600);
  await chmod(path('podado/segredo'), 0o600);
  await chmod(path('montado/wrapper'), 0o700);
  // Como se tudo pertencesse a root, rode o teste como root ou não.
  const lstat = p => Object.assign(Object.create(Object.getPrototypeOf(lstatSync(p))), lstatSync(p), { uid: 0 });
  const { masks, kept } = scan({
    root: path('etc'),
    extraRoots: [path('montado')],
    groups: new Set([0]),
    pruned: [path('podado'), path('montado')],
    keep: [path('etc/pki/tls/certs')],
    pseudo: [],
    lstat,
  });
  assert.deepEqual(masks, [
    path('etc/fechado'),
    path('etc/pki/tls/privado.key'),
    path('etc/segredo.env'),
    path('montado/wrapper'),
  ]);
  assert.deepEqual(kept, [path('etc/pki')]);
});

test('sandbox-masks: agrupa diretórios cheios, nunca os de sistema nem ancestrais do necessário', () => {
  const many = (dir, n) => Array.from({ length: n }, (_, i) => `${dir}/f${i}`);
  const grouped = groupMasks([...many('/etc/app/conf.d', 20), ...many('/etc', 30), ...many('/usr/lib/x', 3)], {
    threshold: 16,
    keep: ['/etc/resolv.conf'],
  });
  assert(grouped.includes('/etc/app/conf.d'));
  assert(!grouped.some(path => path.startsWith('/etc/app/conf.d/')));
  assert(!grouped.includes('/etc'), '/etc é de sistema');
  assert.equal(grouped.filter(path => /^\/etc\/f\d+$/.test(path)).length, 30);
  assert.equal(grouped.filter(path => path.startsWith('/usr/lib/x/')).length, 3);
  const keepAncestor = groupMasks(many('/srv/app', 20), { threshold: 16, keep: ['/srv/app/necessario'] });
  assert.equal(keepAncestor.length, 20, 'ancestral do necessário não vira máscara');
});

test('sandbox-masks: caminho com espaço ou % fica fora do drop-in; montagens não-disco saem da varredura', async t => {
  const root = await mkdtemp(join(tmpdir(), 'smartme-ops-masks-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'com espaco'), 'x', { mode: 0o600 });
  await writeFile(join(root, '100%'), 'x', { mode: 0o600 });
  await writeFile(join(root, 'normal'), 'x', { mode: 0o600 });
  const lstat = p => Object.assign(Object.create(Object.getPrototypeOf(lstatSync(p))), lstatSync(p), { uid: 0 });
  const { masks, unsafe } = scan({ root, extraRoots: [], pruned: [], keep: [], pseudo: [], lstat });
  assert.deepEqual(masks, [join(root, 'normal')]);
  assert.deepEqual(unsafe.sort(), [join(root, '100%'), join(root, 'com espaco')]);
  const text = renderDropIn([...masks, ...unsafe], { note: 'nota' });
  assert.match(text, /^\[Service\]$/m);
  assert.match(text, /^# nota$/m);
  assert.equal(text.match(/^InaccessiblePaths=/gm).length, 1);
  const mountinfo = [
    '22 1 9:3 / / rw,relatime shared:1 - xfs /dev/md3 rw',
    '23 22 0:5 / /dev rw shared:2 - devtmpfs devtmpfs rw',
    '24 22 0:21 / /run rw shared:3 - tmpfs tmpfs rw',
    '25 22 9:4 / /backup rw shared:4 - xfs /dev/md4 rw',
    '26 22 0:40 / /mnt/com\\040espaco rw shared:5 - fuse.portal portal rw',
  ].join('\n');
  assert.deepEqual(pseudoMountpoints(mountinfo), ['/dev', '/run', '/mnt/com espaco']);
});

// Máscaras admitidas nas unidades do repositório: diretórios de sistema e segredos comuns a qualquer
// distribuição. Serviço que só existe em alguns hosts não entra nesta lista: o privado dele aparece
// na varredura, e o que "outros" leem vai em SMARTME_EXTRA_MASKS (sandbox-masks.mjs --mask).
const genericMasks = new Set([
  ...staticMasks,
  '/var/backups',
  ...['letsencrypt', 'ssh', 'ssl/private', 'pki/tls/private', 'sssd', 'sudoers', 'sudoers.d', 'sudo.conf'].map(
    name => `/etc/${name}`,
  ),
  ...['sudo-ldap.conf', 'security', 'polkit-1', 'shadow', 'shadow-', 'gshadow', 'gshadow-', 'crypttab'].map(
    name => `/etc/${name}`,
  ),
  ...['chrony.keys', 'NetworkManager', 'nftables', 'dhcp', 'lvm', 'grub.d', 'fwupd', 'sysconfig', 'audit'].map(
    name => `/etc/${name}`,
  ),
  ...['libaudit.conf', 'gssproxy', 'pki/rsyslog', 'nginx', 'systemd/system', 'cron.d', 'crontab'].map(
    name => `/etc/${name}`,
  ),
]);

test('sandbox-masks: unidades uid 0 têm /run vazio e as máscaras fixas que a varredura poda', async () => {
  // Modelos com marcadores: as máscaras fixas e o tmpfs não dependem do smartme.env.
  for (const unit of ['smartme-agent@.service', 'smartme-notify@.service', 'smartme-backup.service']) {
    const text = await readFile(new URL(`../deploy/${unit}`, import.meta.url), 'utf8');
    const masked = text
      .split('\n')
      .filter(line => line.startsWith('InaccessiblePaths='))
      .flatMap(line => line.slice('InaccessiblePaths='.length).split(/\s+/))
      .map(path => path.replace(/^-/, ''));
    for (const path of staticMasks) assert(masked.includes(path), `${unit} precisa mascarar ${path}`);
    // /var/backups: inteiro nos workers e no notify; o backup grava ali (SMARTME_BACKUP_DIR) e
    // recebe o que houver de privado pela varredura (install.sh: --prune só nos dois primeiros).
    assert.equal(masked.includes('/var/backups'), unit !== 'smartme-backup.service', unit);
    // A home do root entra pelo especificador %h (home do uid 0 no gerenciador do sistema).
    assert.match(text, /^TemporaryFileSystem=\/home:ro %h:ro \/run:ro$/m, unit);
    // Nada deste host nas unidades: cada máscara é genérica (pacote ou diretório de sistema) ou
    // um caminho da instalação; o específico entra só pelo 50-privado.conf gerado.
    for (const path of masked)
      assert(genericMasks.has(path) || path.startsWith('@SMARTME_ROOT@/'), `${unit}: ${path} não é máscara genérica`);
  }
  const notify = await readFile(new URL('../deploy/smartme-notify@.service', import.meta.url), 'utf8');
  assert.match(notify, /^RestartPreventExitStatus=78$/m);
  assert.match(notify, /^PrivateTmp=true$/m);
  const server = await readFile(new URL('../deploy/smartme.service', import.meta.url), 'utf8');
  assert.match(server, /^Environment=UV_THREADPOOL_SIZE=8$/m);
  assert.match(server, /^RestartPreventExitStatus=78$/m);
  // As pastas de CLI varridas vêm da home do usuário do worker (SMARTME_AGENT_HOME), não da do root.
  assert.deepEqual(boundRootsFor('/home/x'), [
    '/home/x/.local/bin',
    '/home/x/.local/share/claude',
    '/home/x/.local/share/codex',
  ]);
  assert(!staticMasks.includes('/backup') && !staticMasks.includes('/var/backups'), 'ficam para a varredura');
  // Corpos de pedidos em trânsito do nginx/httpd (client_temp…) ficam fora das três unidades.
  for (const cache of ['/var/cache/nginx', '/var/cache/httpd']) assert(staticMasks.includes(cache), cache);
});

test('sandbox-masks: só a home que o systemd resolve em %h é podada; sem ela, a do root é varrida', () => {
  const passwd = 'root:x:0:0:root:/admin/raiz:/bin/sh\nalguem:x:1000:1000::/home/alguem:/bin/sh\n';
  assert.equal(rootHome(passwd), '/admin/raiz', 'o passwd é lido, mas não decide a poda');
  assert.deepEqual(prunedRootsFor('/sintetica'), [...systemPrunedRoots, '/sintetica']);
  assert.deepEqual(prunedRootsFor(null), systemPrunedRoots, 'sem o %h do systemd, nada de home podado');
  assert(systemPrunedRoots.includes('/home') && systemPrunedRoots.includes('/run'));
  assert.equal(managerHome({ uid: 1000 }), null, 'fora do root não há como perguntar ao systemd');
  // Falha fechada: resposta ausente, relativa ou "/" é erro, nunca poda.
  for (const answer of [undefined, '', 'raiz', '/', '/a b'])
    assert.throws(() => managerHome({ uid: 0, query: () => answer }), /não é um caminho absoluto/, String(answer));
  assert.equal(managerHome({ uid: 0, query: () => '/admin/raiz' }), '/admin/raiz');
  if (process.getuid?.() === 0) {
    // O PID 1 responde por uma unidade de sonda que não fica para trás. Só a unidade desta chamada é
    // conferida: a sonda de outra suíte ou de um render pode aparecer e sumir no mesmo diretório.
    const name = `smartme-home-teste${process.pid}.service`;
    assert.match(askPid1({ name }), /^\/[^\s:%]+$/);
    assert.equal(existsSync(join('/run/systemd/system', name)), false, 'a unidade de sonda foi apagada');
  }
  // A varredura sem poda explícita não pula home nenhuma além de /home.
  const { masks } = scan({
    root: '/x',
    pseudo: [],
    keep: [],
    readdir: path => (path === '/x' ? ['raiz'] : []),
    lstat: () => stat('dir', 0o700),
  });
  assert.deepEqual(masks, ['/x/raiz']);
  assert.throws(() => rootHome('alguem:x:1000:1000::/home/alguem:/bin/sh\n'), /uid 0/);
  assert.throws(() => rootHome('root:x:0:0:root:/:/bin/sh\n'), /uid 0/, '"/" não é uma home');
});

test('sandbox-masks: --notify-home e --agent-home são opcionais (workers opcionais); home relativa é recusada', t => {
  const script = new URL('../deploy/sandbox-masks.mjs', import.meta.url).pathname;
  const usage = spawnSync(process.execPath, [script, '--notify-home', 'relativa'], { encoding: 'utf8', env: {} });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /\[--agent-home DIR\] \[--notify-home DIR\]/);
  const relative = spawnSync(process.execPath, [script, '--agent-home', '/home/x', '--notify-home', 'x'], {
    encoding: 'utf8',
    env: {},
  });
  assert.equal(relative.status, 2, 'home relativa é recusada');
  t.diagnostic('a varredura completa sem --notify-home roda no install.sh (sem o receptor)');
});

test('sandbox-masks: --mask entra no drop-in, mas nunca sobre o que as unidades usam', t => {
  const script = new URL('../deploy/sandbox-masks.mjs', import.meta.url).pathname;
  const lib64Link = (() => {
    try {
      return realpathSync('/lib64') !== '/lib64';
    } catch {
      return false;
    }
  })();
  for (const mask of [
    '/etc',
    '/etc/resolv.conf',
    '/home/x/sub',
    '/home/y',
    '/home/y/.codex',
    '/home/y/.local/bin',
    '/etc/./x',
    '/etc/x/',
    ...(lib64Link ? ['/lib64'] : []),
  ])
    assert.equal(
      spawnSync(
        process.execPath,
        [script, '--agent-home', '/home/y', '--notify-home', '/home/x/sub/z', '--mask', mask],
        {
          encoding: 'utf8',
          env: {},
        },
      ).status,
      2,
      mask,
    );
  const ok = spawnSync(
    process.execPath,
    [
      script,
      '--agent-home',
      '/home/y',
      '--mask',
      '/etc/servico-sintetico.conf',
      '--threshold',
      '1000000',
      '--max-entries',
      '100000',
    ],
    { encoding: 'utf8', env: {} },
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^InaccessiblePaths=-\/etc\/servico-sintetico\.conf$/m);
  t.diagnostic('varredura real do disco com a máscara fixa');
});

// 1.19.1: sonda deixada por um SIGKILL sai na pergunta seguinte, se
// tiver mais de uma hora; a recente, que pode ser de outra pergunta em curso, e o resto do diretório ficam.
test('sandbox-masks: a pergunta seguinte apaga sondas do %h antigas, não as recentes nem outras unidades', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'smartme-probe-')),
    hourAgo = Date.now() / 1000 - 3700;
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const name of ['smartme-home-0123456789ab.service', 'smartme-home-aaaaaaaaaaaa.service', 'smartme.service'])
    writeFileSync(join(directory, name), '[Service]\n');
  for (const name of ['smartme-home-0123456789ab.service', 'smartme.service'])
    utimesSync(join(directory, name), hourAgo, hourAgo);
  pruneProbes(directory);
  assert.deepEqual(readdirSync(directory).sort(), ['smartme-home-aaaaaaaaaaaa.service', 'smartme.service']);
  pruneProbes(join(directory, 'nao-existe'));
});
