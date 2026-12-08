// 1.25 (conector): withFileLock ganha o registro e a retomada dos receptores (um SIGKILL no
// corpo não deixa mais o lock para remoção manual), o lock nasce já com o registro (nunca vazio) e,
// depois de segurar o lock, o processo limpa os arquivos inertes de criações e retomadas de donos mortos.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { recoveryGuardPath, withFileLock } from '../connector/fs-safe.mjs';

const fsSafeUrl = pathToFileURL(fileURLToPath(new URL('../connector/fs-safe.mjs', import.meta.url))).href;
function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'smartme-locks-125-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
const deadPid = () => Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).stdout);
const record = path => JSON.parse(readFileSync(path, 'utf8'));
// Registros desta máquina: o deste processo e o de um dono morto (outro pid, sem hora de início).
function records(dir) {
  let own;
  withFileLock(join(dir, 'probe.lock'), () => (own = record(join(dir, 'probe.lock'))));
  const { start_time: _start, ...fields } = own;
  return { alive: JSON.stringify(own) + '\n', dead: JSON.stringify({ ...fields, pid: deadPid() }) + '\n' };
}
// Processo que entra no corpo do withFileLock, avisa e fica parado até ser morto.
function holder(t, lockPath) {
  const code = `const { withFileLock } = await import(${JSON.stringify(fsSafeUrl)});
    const { writeSync } = await import('node:fs');
    withFileLock(${JSON.stringify(lockPath)}, () => {
      writeSync(1, 'ready\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    });`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.exitCode === null && child.signalCode === null && child.kill('SIGKILL'));
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => String(chunk).includes('ready') && resolve());
    child.once('close', code => reject(new Error('holder saiu: ' + code)));
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  return { child, ready, kill: () => (child.kill('SIGKILL'), closed) };
}
const busyOf = action => {
  try {
    action();
  } catch (error) {
    return [error.code, error.reason];
  }
  assert.fail('o lock deveria estar ocupado');
};

test('withFileLock: dono vivo dá lock_busy; morto por SIGKILL no corpo, o lock é retomado', async t => {
  const dir = directory(t),
    lockPath = join(dir, 'config.json.smartme-install.lock'),
    owner = holder(t, lockPath);
  await owner.ready;
  assert.equal(record(lockPath).pid, owner.child.pid);
  assert.deepEqual(
    busyOf(() => withFileLock(lockPath, () => {})),
    ['lock_busy', 'owner_running'],
  );
  await owner.kill();
  let inside;
  const out = withFileLock(lockPath, () => {
    inside = record(lockPath).pid;
    return 'feito';
  });
  assert.deepEqual([out, inside, existsSync(lockPath)], ['feito', process.pid, false]);
});

test('o lock nasce com o registro: no momento da escrita o nome final ainda não existe', t => {
  const dir = directory(t),
    lockPath = join(dir, 'x.smartme-listen.lock'),
    original = fs.writeFileSync,
    seen = [];
  fs.writeFileSync = function (target, ...rest) {
    if (typeof target === 'number') seen.push(existsSync(lockPath) ? statSync(lockPath).size : 'ausente');
    return original.call(this, target, ...rest);
  };
  syncBuiltinESMExports();
  try {
    withFileLock(lockPath, () => {});
  } finally {
    fs.writeFileSync = original;
    syncBuiltinESMExports();
  }
  assert.deepEqual(seen, ['ausente']);
});

test('arquivos inertes de donos mortos saem; trava de órfão que ainda existe, dono vivo e vazio ficam', t => {
  const dir = directory(t),
    { alive, dead } = records(dir),
    hex = n => 'a'.repeat(n),
    write = (name, text) => writeFileSync(join(dir, name), text, { mode: 0o600 });
  // Lock órfão alheio que ainda pode ser retomado: a trava dele fica.
  write('outro.lock', dead);
  const otherGuard = recoveryGuardPath(
    join(dir, 'outro.lock'),
    { info: statSync(join(dir, 'outro.lock')), text: dead },
    0,
  ).slice(dir.length + 1);
  write(otherGuard, dead);
  const inert = [
    '.smartme-lock-' + hex(24) + '-0',
    '.smartme-lock-' + 'b'.repeat(24) + '.tmp',
    'meu.lock.' + hex(12) + '.tmp',
  ];
  for (const name of inert) write(name, dead);
  const kept = [
    '.smartme-lock-' + 'c'.repeat(24) + '-1',
    'meu.lock.' + 'd'.repeat(12) + '.tmp',
    'config.json.' + hex(12) + '.tmp',
  ];
  write(kept[0], alive);
  write(kept[1], '');
  write(kept[2], dead);
  withFileLock(join(dir, 'meu.lock'), () => {});
  const left = readdirSync(dir);
  for (const name of inert) assert(!left.includes(name), 'inerte ficou: ' + name);
  for (const name of [...kept, otherGuard, 'outro.lock']) assert(left.includes(name), 'removido sem prova: ' + name);
});
