// 1.39.1 (conector): a saída só remove o lock se o caminho ainda tem o mesmo arquivo (dev/ino) com o mesmo
// texto que este processo gravou. Antes bastava o dev/ino; no ext4 o lock que outro processo recria logo
// depois de um unlink costuma ganhar o mesmo número de inode, e a saída o apagava (achado pela primeira
// execução do CI público, num runner Ubuntu). Aqui a troca é uma regravação no lugar, no mesmo inode,
// o que reproduz o caso em qualquer sistema de arquivos.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireReceiverLock, releaseReceiverLock, withFileLock } from '../connector/fs-safe.mjs';

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'smartme-lock-release-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
// Outro dono no mesmo inode: writeFileSync abre o arquivo existente com O_TRUNC, sem recriá-lo.
function replaceInPlace(path) {
  const inode = statSync(path).ino;
  writeFileSync(path, 'outro dono\n');
  assert.equal(statSync(path).ino, inode, 'a regravação precisa manter o inode');
}

test('withFileLock: lock de outro dono no mesmo inode fica na saída', t => {
  const path = join(directory(t), 'install.lock');
  withFileLock(path, () => replaceInPlace(path));
  assert.equal(readFileSync(path, 'utf8'), 'outro dono\n');
});

test('receptor: lock de outro dono no mesmo inode fica na saída', async t => {
  const path = join(directory(t), 'cursor.json.watch-events.lock');
  const lock = await acquireReceiverLock(path);
  replaceInPlace(path);
  await releaseReceiverLock(lock);
  assert.equal(readFileSync(path, 'utf8'), 'outro dono\n');
});

test('o próprio lock, intacto, sai como antes', async t => {
  const dir = directory(t);
  withFileLock(join(dir, 'install.lock'), () => assert(existsSync(join(dir, 'install.lock'))));
  assert(!existsSync(join(dir, 'install.lock')));
  const lock = await acquireReceiverLock(join(dir, 'cursor.json.watch-events.lock'));
  await releaseReceiverLock(lock);
  assert(!existsSync(join(dir, 'cursor.json.watch-events.lock')));
});
