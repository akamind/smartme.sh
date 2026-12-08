// 1.15: grupo exclusivo do serviço e grupo do proxy. O render exige SMARTME_PROXY_GROUP e recusa que ele
// ou o grupo do worker sejam o do serviço; data/ fica 0750 do grupo do serviço e run/ 2750 do grupo do
// proxy, então quem só tem o grupo do proxy alcança o socket e não lista data/. Sem root e sem binários do
// host que mudem estado: env -i, bash sem rc, contas que já existem.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RenderError, render, resolveVariables } from '../deploy/render.mjs';
import { unitNode } from './unit-node.mjs';

const deployDir = fileURLToPath(new URL('../deploy', import.meta.url));
const base = {
  SMARTME_ROOT: '/home/smartme',
  SMARTME_ORIGIN: 'https://smartme.example.test',
  SMARTME_LISTEN: '192.0.2.5:443',
  SMARTME_TLS_CERT: '/etc/ssl/smartme/fullchain.pem',
  SMARTME_TLS_KEY: '/etc/ssl/smartme/privkey.pem',
  SMARTME_USER: 'smartme',
  SMARTME_GROUP: 'smartme',
  SMARTME_PROXY_GROUP: 'nginx',
  SMARTME_NODE: unitNode,
  SMARTME_BACKUP_DIR: '/var/backups/smartme',
};
const resolve = values => resolveVariables(values, 'teste', { homes: [] });
const groupName = () => spawnSync('id', ['-gn'], { encoding: 'utf8' }).stdout.trim();
function lib(script, env) {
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
// Leitura e travessia de um diretório para quem tem uid e grupos dados, pela regra do Unix (dono, grupo,
// outros, nessa ordem; sem ACL).
function canList(info, { uid, gids }) {
  const bits = info.uid === uid ? info.mode >> 6 : gids.includes(info.gid) ? info.mode >> 3 : info.mode;
  return (bits & 0o5) === 0o5;
}

test('render: SMARTME_PROXY_GROUP obrigatória e diferente do grupo do serviço; o worker com grupo próprio', () => {
  const { SMARTME_PROXY_GROUP: _omitted, ...withoutProxy } = base;
  assert.throws(() => resolve(withoutProxy), /SMARTME_PROXY_GROUP não definida/);
  assert.throws(
    () => resolve({ ...base, SMARTME_PROXY_GROUP: 'smartme' }),
    error => error instanceof RenderError && /SMARTME_PROXY_GROUP igual a SMARTME_GROUP/.test(error.message),
  );
  const worker = {
    SMARTME_WORKERS: 'codex',
    SMARTME_AGENT_USER: 'smartme-agent',
    SMARTME_AGENT_HOME: '/home/smartme-agent',
  };
  assert.throws(
    () => resolve({ ...base, ...worker, SMARTME_AGENT_GROUP: 'smartme' }),
    /SMARTME_AGENT_GROUP igual a SMARTME_GROUP: o worker não pode ler data\//,
  );
  const vars = resolve({ ...base, ...worker, SMARTME_AGENT_GROUP: 'smartme-agent' });
  const files = render(vars, { home: '/home/gerenciador-ficticio' });
  assert.match(files['smartme.service'], /^Group=smartme$/m);
  assert.match(files['smartme-agent@.service'], /^Group=smartme-agent$/m);
  assert.match(files['smartme-agent@.service'], /^SupplementaryGroups=nginx$/m);
  assert.match(files['smartme-agent@.service'], /^InaccessiblePaths=\/home\/smartme\/data \/home\/smartme\/private$/m);
});

test('prepare_service_dirs: data/ 0750 do grupo do serviço, run/ 2750 do proxy; o proxy não lista data/', t => {
  const root = mkdtempSync(join(tmpdir(), 'smartme-grupos-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const user = userInfo().username,
    group = groupName();
  // Sem root, só os próprios grupos valem para chgrp: o do proxy é o mesmo aqui, e a separação real
  // (grupos diferentes) é a que o render exige.
  const env = { task_root: root, SMARTME_USER: user, SMARTME_GROUP: group, SMARTME_PROXY_GROUP: group };
  const out = lib('prepare_service_dirs', env);
  const data = statSync(join(root, 'data')),
    run = statSync(join(root, 'run'));
  assert.equal(data.mode & 0o7777, 0o750);
  // O executor isolado (deploy/run-suite.sh) roda com RestrictSUIDSGID=true: ali o chmod 2750 é recusado,
  // e o setgid só se vê como root, no instalador.
  if (out.status !== 0 && /chmod: .*run.*Operation not permitted/.test(out.stderr)) {
    t.diagnostic('setgid de run/ não conferido: o sandbox deste executor recusa o bit');
    assert.equal(run.mode & 0o7777, 0o750);
  } else {
    assert.equal(out.status, 0, out.stderr);
    assert.equal(run.mode & 0o7777, 0o2750, 'setgid: o socket nasce com o grupo do proxy');
  }
  // Quem só tem o grupo do proxy: outro uid, e um gid que o render garante diferente do de data/.
  const proxy = { uid: process.getuid() + 1, gids: [data.gid + 1] };
  assert.equal(canList(data, proxy), false, 'o proxy não lista data/');
  assert.equal(canList(run, { uid: proxy.uid, gids: [run.gid] }), true, 'o proxy atravessa run/');
  assert.equal(canList(data, { uid: process.getuid(), gids: [] }), true, 'o serviço lista data/');
});

test('ensure_accounts: com as contas já existentes não cria nem muda nada', () => {
  const user = userInfo().username,
    group = groupName();
  const out = lib('ensure_accounts ""', {
    task_root: '/nonexistent',
    nologin_shell: '/sbin/nologin',
    SMARTME_USER: user,
    SMARTME_GROUP: group,
  });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, '');
});
