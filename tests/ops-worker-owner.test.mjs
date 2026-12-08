// Dono de worker-state no install.sh. Com os workers fora do root (INSTALL.md, "Workers e usuário dedicado"), o
// install.sh recriava a pasta como root:root 0700 (`install -d` aplica dono e modo também a uma
// pasta existente) e o worker perdia a própria pasta de estado. O dono vem de SMARTME_AGENT_USER e
// SMARTME_AGENT_GROUP do deploy/smartme.env, validados por deploy/worker-owner.sh antes de qualquer mudança.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const script = join(root, 'deploy/worker-owner.sh');
const me = execFileSync('id', ['-un'], { encoding: 'utf8' }).trim();
const myGroup = execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim();

function owner(t, text) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-worker-owner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envFile = join(dir, 'smartme.env');
  writeFileSync(envFile, text);
  const out = spawnSync('bash', [script, envFile], { encoding: 'utf8' });
  return { status: out.status, stdout: out.stdout.trim(), stderr: out.stderr };
}

test('worker-owner.sh devolve SMARTME_AGENT_USER:SMARTME_AGENT_GROUP do smartme.env, com aspas opcionais', t => {
  assert.deepEqual(
    owner(t, `# comentário\nSMARTME_AGENT_USER=${me}\nSMARTME_AGENT_GROUP=${myGroup}\nSMARTME_ROOT=/x\n`),
    {
      status: 0,
      stdout: `${me}:${myGroup}`,
      stderr: '',
    },
  );
  const quoted = owner(t, `SMARTME_AGENT_USER="${me}"\nSMARTME_AGENT_GROUP='${myGroup}'\n`);
  assert.deepEqual([quoted.status, quoted.stdout], [0, `${me}:${myGroup}`]);
});

test('worker-owner.sh recusa usuário ou grupo ausente ou inexistente', t => {
  for (const text of [
    'SMARTME_AGENT_GROUP=root\n',
    `SMARTME_AGENT_USER=\nSMARTME_AGENT_GROUP=${myGroup}\n`,
    `SMARTME_AGENT_USER=${me}\n`,
    `SMARTME_AGENT_USER=smartme-usuario-que-nao-existe\nSMARTME_AGENT_GROUP=${myGroup}\n`,
    `SMARTME_AGENT_USER=${me}\nSMARTME_AGENT_GROUP=smartme-grupo-que-nao-existe\n`,
  ]) {
    const out = owner(t, text);
    assert.equal(out.status, 1, text);
    assert.equal(out.stdout, '', text);
    assert.match(out.stderr, /worker-state não foi alterada/, text);
  }
});

test('install.sh resolve o dono antes dos testes e não fixa root:root em worker-state', () => {
  const install = readFileSync(join(root, 'deploy/install.sh'), 'utf8');
  // 1.15: o instalador cria as contas que faltam depois da suíte; o dono é validado logo depois delas e
  // antes de qualquer mudança em worker-state.
  const resolve = install.indexOf('deploy/worker-owner.sh'),
    accounts = install.indexOf('\nensure_accounts "$workers"'),
    folder = install.indexOf('"$task_root/worker-state"');
  assert(
    accounts > 0 && resolve > accounts && resolve < folder,
    'o dono é validado depois das contas e antes da pasta',
  );
  assert.match(install, /worker-owner\.sh" "\$env_file"/, 'lê o smartme.env, não um drop-in');
  assert(!/install -d -o root -g root -m 0700 "\$task_root\/worker-state"/.test(install));
  assert.match(
    install,
    /install -d -o "\$\{worker_owner%%:\*\}" -g "\$\{worker_owner#\*:\}" -m 0700 "\$task_root\/worker-state"/,
  );
});
