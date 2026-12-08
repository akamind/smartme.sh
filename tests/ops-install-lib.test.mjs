// deploy/install-lib.sh de verdade, fora do install.sh: o vhost passa no nginx -t (falso, pelo
// PATH) antes de ficar, e volta ao anterior quando é recusado; os drop-ins levam SMARTME_EXTRA_MASKS;
// e um sinal ao shell que roda a suíte para a unidade em vez de deixá-la até o fim.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const deployDir = fileURLToPath(new URL('../deploy', import.meta.url));
const root = process.getuid?.() === 0;
const systemdRun = root && spawnSync('systemd-run', ['--version'], { stdio: 'ignore' }).status === 0;

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-install-lib-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
// bash com set -euo pipefail, as funções carregadas e o PATH com um nginx falso (sai NGINX_RC).
function lib(dir, script, env = {}) {
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(join(dir, 'bin', 'nginx'), '#!/bin/sh\nexit "${NGINX_RC:-0}"\n');
  chmodSync(join(dir, 'bin', 'nginx'), 0o755);
  return spawnSync(
    'bash',
    ['-c', `set -euo pipefail; deploy_dir=${deployDir}; . "$deploy_dir/install-lib.sh"; ${script}`],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        nginx_bin: join(dir, 'bin', 'nginx'),
        ...env,
      },
    },
  );
}

test('install_vhost: nginx -t recusado devolve o vhost anterior (ou nenhum) e para', { skip: !root }, t => {
  const dir = scratch(t);
  writeFileSync(join(dir, 'novo.conf'), 'novo\n');
  const call = `unit_backup=${dir}/bk; install_vhost ${dir}/novo.conf ${dir}/smartme.conf ${dir}/anterior; echo CONTINUOU`;
  writeFileSync(join(dir, 'smartme.conf'), 'antigo\n');
  const refused = lib(dir, call, { NGINX_RC: '1' });
  assert.equal(refused.status, 1, refused.stderr);
  assert.doesNotMatch(refused.stdout, /CONTINUOU/);
  assert.match(refused.stderr, /nginx -t recusou o vhost rendido: .*smartme\.conf voltou ao estado anterior/);
  assert.equal(readFileSync(join(dir, 'smartme.conf'), 'utf8'), 'antigo\n', 'o vhost anterior voltou');
  rmSync(join(dir, 'smartme.conf'));
  const fresh = lib(dir, call, { NGINX_RC: '1' });
  assert.equal(fresh.status, 1);
  assert.equal(existsSync(join(dir, 'smartme.conf')), false, 'sem anterior, o vhost recusado sai');
  writeFileSync(join(dir, 'smartme.conf'), 'antigo\n');
  const ok = lib(dir, call, { NGINX_RC: '0' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /CONTINUOU/);
  assert.equal(readFileSync(join(dir, 'smartme.conf'), 'utf8'), 'novo\n');
  assert.equal(readFileSync(join(dir, 'bk', readdirSync(join(dir, 'bk'))[0]), 'utf8'), 'antigo\n', 'anterior guardado');
});

// 1.19.1: o instalador reconhece o vhost que ele mesmo gravou (carimbo com o SHA-256 das diretivas) e o
// substitui; o mudado à mão (ou de antes do carimbo) só com --replace-vhost, que mostra a diferença.
test('vhost_guard: substitui o vhost da instalação anterior; recusa o mudado à mão, salvo --replace-vhost', t => {
  const dir = scratch(t),
    rendered = join(dir, 'novo.conf'),
    installed = join(dir, 'smartme.conf');
  const guard = (replace = 'no') => lib(dir, `vhost_guard ${rendered} ${installed} ${replace}; echo SEGUIU`);
  writeFileSync(rendered, 'server {\n  listen 1.2.3.4:443 ssl;\n}\n');
  assert.match(guard().stdout, /SEGUIU/, 'sem vhost instalado');
  writeFileSync(installed, '# outro comentário\nserver {\n  listen 1.2.3.4:443 ssl;\n}\n');
  assert.match(guard().stdout, /SEGUIU/, 'só comentários diferentes');
  // O da instalação anterior: carimbado pelo vhost_stamp e intocado.
  writeFileSync(installed, 'server {\n  listen 1.2.3.4:443 ssl;\n  server_name antigo.example;\n}\n');
  assert.equal(lib(dir, `vhost_stamp ${installed}`).status, 0);
  const stampLines = readFileSync(installed, 'utf8')
    .split('\n')
    .filter(l => l.startsWith('# smartme.sh: sha256'));
  assert.equal(stampLines.length, 1);
  assert.match(stampLines[0], /^# smartme\.sh: sha256 das diretivas rendidas [0-9a-f]{64}$/);
  const previous = guard();
  assert.equal(previous.status, 0, previous.stderr);
  assert.match(previous.stdout, /é o da instalação anterior, sem mudança à mão: será substituído/);
  assert.match(previous.stdout, /SEGUIU/);
  // Mudado à mão depois do carimbo: recusa, sem tocar no arquivo.
  const edited = readFileSync(installed, 'utf8').replace('antigo.example', 'editado.example');
  writeFileSync(installed, edited);
  const refused = guard();
  assert.equal(refused.status, 1);
  assert.doesNotMatch(refused.stdout, /SEGUIU/);
  assert.match(
    refused.stderr,
    /Já existe uma configuração diferente em .*smartme\.conf.*--replace-vhost\. Nada foi alterado\./,
  );
  assert.equal(readFileSync(installed, 'utf8'), edited);
  // Sem carimbo (instalado antes da 1.19.1), o mesmo.
  writeFileSync(installed, 'server {\n  listen 1.2.3.4:443 ssl;\n  server_name antigo.example;\n}\n');
  assert.equal(guard().status, 1);
  // --replace-vhost: segue e mostra a diferença das diretivas.
  const replaced = guard('yes');
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.match(replaced.stdout, /SEGUIU/);
  assert.match(replaced.stderr, /--replace-vhost: .* será substituído/);
  assert.match(replaced.stderr, /^- {2}server_name antigo\.example;$/m);
});

test('generate_dropins: SMARTME_EXTRA_MASKS entra nos dois drop-ins (workers/receptor e backup)', t => {
  const dir = scratch(t);
  const out = lib(dir, `generate_dropins ${dir}/privado.conf ${dir}/backup.conf`, {
    SMARTME_NODE: process.execPath,
    SMARTME_GROUP: 'root',
    SMARTME_AGENT_HOME: '/home/smartme-worker-inexistente',
    SMARTME_EXTRA_MASKS: '/etc/servico-sintetico.conf,/etc/outro-servico-sintetico',
    backup_root: '/var/backups/smartme-teste-inexistente',
  });
  assert.equal(out.status, 0, out.stderr);
  for (const name of ['privado.conf', 'backup.conf']) {
    const text = readFileSync(join(dir, name), 'utf8');
    assert.match(text, /^InaccessiblePaths=-\/etc\/servico-sintetico\.conf$/m, name);
    assert.match(text, /^InaccessiblePaths=-\/etc\/outro-servico-sintetico$/m, name);
  }
});

// Unidade da suíte em que o processo com este marcador roda (pelo cgroup), ou null.
function unitOf(marker) {
  const pid = spawnSync('pgrep', ['-f', `^/bin/sleep ${marker}$`], { encoding: 'utf8' })
    .stdout.trim()
    .split('\n')[0];
  if (!pid) return null;
  return readFileSync(`/proc/${pid}/cgroup`, 'utf8').match(/(smartme-suite-[0-9a-f]+)\.service/)?.[1] ?? null;
}
const until = async (check, ms = 30000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 200)))
    if (check()) return true;
  return false;
};
const active = unit => spawnSync('systemctl', ['is-active', `${unit}.service`], { encoding: 'utf8' }).stdout.trim();

for (const [label, script] of [
  ['run-suite.sh', marker => `exec bash ${deployDir}/run-suite.sh ${'$TREE'} /bin/sleep ${marker}`],
  [
    'run_suite do install.sh',
    marker => `SMARTME_NODE=${process.execPath}; run_suite ${'$TREE'} /bin/sleep ${marker}; echo FIM`,
  ],
]) {
  test(`${label}: um TERM ao shell para a unidade da suíte na hora`, { skip: !systemdRun }, async t => {
    const dir = scratch(t),
      tree = join(dir, 'arvore'),
      marker = String(3000 + Math.floor(Math.random() * 900));
    mkdirSync(join(tree, 'tests'), { recursive: true });
    writeFileSync(join(tree, 'package.json'), '{}\n');
    // Fora de um checkout só entra o que "outros" leem; a suíte roda com umask 077.
    chmodSync(join(tree, 'package.json'), 0o644);
    chmodSync(join(tree, 'tests'), 0o755);
    chmodSync(tree, 0o755);
    const child = spawn(
      'bash',
      ['-c', `set -euo pipefail; deploy_dir=${deployDir}; . "$deploy_dir/install-lib.sh"; ${script(marker)}`],
      { env: { ...process.env, TREE: tree }, stdio: 'ignore', detached: true },
    );
    const exited = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
    t.after(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // o grupo já terminou
      }
    });
    assert(await until(() => unitOf(marker)), 'a suíte começou');
    const unit = unitOf(marker);
    // Se o teste falhar, a unidade não fica rodando até o RuntimeMaxSec.
    t.after(() => spawnSync('systemctl', ['stop', `${unit}.service`], { stdio: 'ignore' }));
    process.kill(child.pid, 'SIGTERM');
    const result = await Promise.race([exited, new Promise(resolve => setTimeout(() => resolve('preso'), 20000))]);
    assert.notEqual(result, 'preso', 'o shell terminou');
    assert.equal(result.code, 130);
    assert(await until(() => active(unit) !== 'active' && !unitOf(marker), 15000), `${unit} parou`);
  });
}
