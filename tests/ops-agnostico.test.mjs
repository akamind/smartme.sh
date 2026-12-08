// 1.14.1: adaptadores opcionais e nada como root em execução. Sem SMARTME_WORKERS não há worker (nem
// modelo, nem variáveis exigidas); a lista do ambiente do instalador prevalece; o smartme-backup roda
// como SMARTME_USER sem capabilities e grava em <base>/auto, dele; o alerta usa usuário dinâmico com
// os grupos de SMARTME_ALERT_GROUPS. Os trechos do install-lib.sh rodam sem root, com env -i.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RenderError, render, resolveVariables, templatesFor } from '../deploy/render.mjs';
import { unitNode } from './unit-node.mjs';

const deployDir = fileURLToPath(new URL('../deploy', import.meta.url));
const minimal = {
  SMARTME_ROOT: '/home/smartme-teste',
  SMARTME_ORIGIN: 'https://smartme.example.test',
  SMARTME_LISTEN: '192.0.2.5:443',
  SMARTME_TLS_CERT: '/etc/ssl/smartme/fullchain.pem',
  SMARTME_TLS_KEY: '/etc/ssl/smartme/privkey.pem',
  SMARTME_USER: 'smartme-svc',
  SMARTME_GROUP: 'www-data',
  SMARTME_PROXY_GROUP: 'nginx',
  SMARTME_NODE: unitNode,
  SMARTME_BACKUP_DIR: '/var/backups/smartme-teste',
};
const worker = {
  SMARTME_AGENT_USER: 'smartme-worker',
  SMARTME_AGENT_GROUP: 'smartme-worker',
  SMARTME_AGENT_HOME: '/home/smartme-worker',
};
const resolve = values => resolveVariables(values, 'teste', { homes: [] });
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-agnostico-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
// install-lib.sh sem rc, sem PATH herdado e sem binários do sistema que mudem estado.
function lib(script, env = {}) {
  return spawnSync(
    '/usr/bin/env',
    [
      '-i',
      'PATH=/usr/bin:/bin',
      ...Object.entries(env).map(([key, value]) => `${key}=${value}`),
      '/bin/bash',
      '--noprofile',
      '--norc',
      '-c',
      `set -euo pipefail; deploy_dir=${deployDir}; . "$deploy_dir/install-lib.sh"; ${script}`,
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

test('render sem SMARTME_WORKERS: nenhum worker, nada do worker exigido; com a lista, as variáveis voltam a ser exigidas', () => {
  const vars = resolve(minimal);
  assert(!templatesFor(vars).includes('smartme-agent@.service'));
  assert.equal(vars.SMARTME_CLAUDE_BIN, undefined);
  assert.equal(vars.SMARTME_CODEX_BIN, undefined);
  assert(!('smartme-agent@.service' in render(vars, { home: '/home/gerenciador-ficticio' })));
  assert.throws(
    () => resolve({ ...minimal, SMARTME_WORKERS: 'codex' }),
    error =>
      error instanceof RenderError &&
      ['SMARTME_AGENT_USER', 'SMARTME_AGENT_GROUP', 'SMARTME_AGENT_HOME'].every(key =>
        error.message.includes(`${key} não definida`),
      ),
  );
  const withWorker = resolve({ ...minimal, ...worker, SMARTME_WORKERS: 'claude,codex' });
  assert(templatesFor(withWorker).includes('smartme-agent@.service'));
  assert.equal(withWorker.SMARTME_CODEX_BIN, 'codex');
  for (const bad of ['codex,codex', 'gemini', 'claude codex', 'codex,'])
    assert.throws(() => resolve({ ...minimal, ...worker, SMARTME_WORKERS: bad }), /SMARTME_WORKERS=/, bad);
});

test('smartme-backup como SMARTME_USER, sem capabilities, gravando só em <base>/auto', () => {
  const unit = render(resolve(minimal), { home: '/home/gerenciador-ficticio', names: ['smartme-backup.service'] })[
    'smartme-backup.service'
  ];
  assert.match(unit, /^User=smartme-svc$/m);
  assert.match(unit, /^Group=www-data$/m);
  assert.match(unit, /^CapabilityBoundingSet=$/m);
  assert.match(unit, /^AmbientCapabilities=$/m);
  assert.match(unit, /^PrivateUsers=true$/m);
  assert.match(unit, /^BindPaths=\/var\/backups\/smartme-teste\/auto$/m);
  assert.doesNotMatch(unit, /^User=root$|CAP_|^BindPaths=\/var\/backups\/smartme-teste$/m);
});

test('smartme-alert@ com usuário dinâmico e os grupos de SMARTME_ALERT_GROUPS', () => {
  const alert = values =>
    render(resolve(values), { home: '/home/gerenciador-ficticio', names: ['smartme-alert@.service'] })[
      'smartme-alert@.service'
    ];
  const plain = alert(minimal);
  assert.match(plain, /^DynamicUser=yes$/m);
  assert.match(plain, /^SupplementaryGroups=$/m);
  assert.doesNotMatch(plain, /^User=/m);
  assert.match(
    alert({ ...minimal, SMARTME_ALERT_GROUPS: 'msmtp,systemd-journal' }),
    /^SupplementaryGroups=msmtp systemd-journal$/m,
  );
  assert.throws(() => resolve({ ...minimal, SMARTME_ALERT_GROUPS: 'msmtp root' }), /SMARTME_ALERT_GROUPS=/);
});

test('render.mjs --workers: a lista do instalador prevalece sobre a do arquivo, e vazia quer dizer nenhum', t => {
  const dir = scratch(t);
  writeFileSync(
    join(dir, 'smartme.env'),
    Object.entries({ ...minimal, ...worker, SMARTME_WORKERS: 'codex' })
      .map(([key, value]) => `${key}=${value}`)
      .join('\n') + '\n',
  );
  const run = (...extra) =>
    spawnSync(
      process.execPath,
      [join(deployDir, 'render.mjs'), '--env', join(dir, 'smartme.env'), '--no-host-check', '--export', ...extra],
      { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } },
    );
  const fromFile = run();
  assert.equal(fromFile.status, 0, fromFile.stderr);
  assert.match(fromFile.stdout, /^SMARTME_WORKERS='codex'$/m);
  const none = run('--workers', '');
  assert.equal(none.status, 0, none.stderr);
  assert.doesNotMatch(none.stdout, /^SMARTME_WORKERS=/m);
  assert.match(none.stderr, /smartme-agent@ não rendido \(sem SMARTME_WORKERS\)/);
  assert.match(run('--workers', 'claude,codex').stdout, /^SMARTME_WORKERS='claude,codex'$/m);
  assert.equal(run('--workers', 'outro').status, 1);
});

test('prepare_backup_dirs: base 0710 do grupo, auto/ do usuário 0700, subdiretórios do instalador intocados', t => {
  const dir = scratch(t),
    base = join(dir, 'backups'),
    units = join(base, '20261130T000000Z-units');
  mkdirSync(join(base, 'auto', '20261129T033000Z'), { recursive: true });
  writeFileSync(join(base, 'auto', '20261129T033000Z', 'manifest.json'), '{}');
  mkdirSync(units, { recursive: true });
  writeFileSync(join(units, '_etc_systemd_system_smartme.service'), 'antiga\n');
  chmodSync(units, 0o700);
  chmodSync(base, 0o700);
  const env = { backup_root: base, SMARTME_USER: userInfo().username, SMARTME_GROUP: groupName() };
  const first = lib('prepare_backup_dirs', env);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(statSync(base).mode & 0o777, 0o710);
  assert.equal(statSync(join(base, 'auto')).mode & 0o777, 0o700);
  assert.equal(statSync(units).mode & 0o777, 0o700);
  assert.equal(readFileSync(join(units, '_etc_systemd_system_smartme.service'), 'utf8'), 'antiga\n');
  assert.equal(readFileSync(join(base, 'auto', '20261129T033000Z', 'manifest.json'), 'utf8'), '{}');
  const again = lib('prepare_backup_dirs', env);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, '', 'idempotente: nada a ajustar');
});

test('warn_unlisted_workers: instância habilitada fora da lista só gera aviso', t => {
  const dir = scratch(t);
  mkdirSync(join(dir, 'multi-user.target.wants'));
  for (const name of ['claude', 'codex'])
    symlinkSync('/dev/null', join(dir, 'multi-user.target.wants', `smartme-agent@${name}.service`));
  const out = lib('warn_unlisted_workers "codex"', { systemd_dir: dir });
  assert.equal(out.status, 0, out.stderr);
  assert.match(
    out.stdout,
    /smartme-agent@claude está habilitado e não está em SMARTME_WORKERS \(codex\); continua como está/,
  );
  assert.doesNotMatch(out.stdout, /smartme-agent@codex/);
  assert.match(lib('warn_unlisted_workers ""', { systemd_dir: dir }).stdout, /\(nenhum\)/);
});

test('install.sh: padrão sem workers, lista do ambiente com aviso, backup antes da migração como o serviço', () => {
  const install = readFileSync(join(deployDir, 'install.sh'), 'utf8');
  assert.doesNotMatch(install, /claude codex/, 'sem o padrão antigo');
  assert.match(install, /^workers=\$\{SMARTME_WORKERS:-\}$/m);
  assert.match(install, /prevalece sobre a do smartme\.env/);
  assert.match(install, /^unset SMARTME_WORKERS$/m);
  assert.match(install, /pre_output=\$\(as_service "\$SMARTME_NODE" "\$task_root\/scripts\/backup\.mjs" --label/);
  assert.match(install, /! as_service "\$SMARTME_NODE" "\$task_root\/scripts\/restore-check\.mjs"/);
  assert(
    install.indexOf('prepare_backup_dirs') < install.indexOf('--schema-status'),
    'auto/ do usuário antes do backup',
  );
  assert(install.indexOf('if [ -n "$workers" ]; then\n  # Sessão nova') > 0, 'CLIs só conferidos com workers');
  assert.match(install, /^warn_unlisted_workers "\$workers"$/m);
});

function groupName() {
  const out = spawnSync('id', ['-gn'], { encoding: 'utf8' });
  return out.stdout.trim();
}
