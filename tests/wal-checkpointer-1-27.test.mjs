// Checkpoint do WAL numa thread própria (1.27, src/wal-checkpointer.mjs): copia as páginas fora do laço
// de eventos, a conexão do servidor fica com o automático só como rede de proteção enquanto a thread roda,
// e o automático volta às 1000 páginas quando a thread para ou falha. Base em memória não tem thread.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { startWalCheckpointer, defaultCheckpoint } from '../src/wal-checkpointer.mjs';

const fileStore = t => {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-wal-'));
  const file = join(dir, 'smartme.sqlite'),
    store = new Store(file, { log: null });
  t.after(() => {
    if (!store.closed) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, file, dir };
};
const autocheckpoint = store => store.get('PRAGMA wal_autocheckpoint').wal_autocheckpoint;
const until = async (condition, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!condition()) {
    assert(Date.now() < deadline, 'prazo vencido');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

test('a thread copia as páginas do WAL; a rede de proteção vale enquanto ela roda e sai no stop', async t => {
  const { store, file } = fileStore(t);
  const copied = [];
  const checkpointer = startWalCheckpointer(store, file, {
    intervalMs: 30,
    onCheckpoint: (ms, pages) => copied.push({ ms, pages }),
    onError: error => assert.fail(error),
  });
  assert.equal(autocheckpoint(store), defaultCheckpoint.fallbackPages);
  store.db.exec('CREATE TABLE ensaio (n INTEGER, pad TEXT)');
  for (let n = 0; n < 200; n++) store.tx(() => store.run('INSERT INTO ensaio VALUES (?, ?)', n, 'x'.repeat(500)));
  await until(() => copied.reduce((sum, entry) => sum + entry.pages, 0) >= 30);
  assert(copied.every(entry => entry.ms >= 0 && entry.pages > 0));
  await checkpointer.stop();
  assert.equal(autocheckpoint(store), 1000);
  await checkpointer.stop();
});

test('falha da thread: o automático volta ao padrão e onError recebe só o erro', async t => {
  const { store, dir } = fileStore(t);
  const errors = [];
  startWalCheckpointer(store, join(dir, 'sem-pasta', 'x', 'base.sqlite'), {
    intervalMs: 30,
    onError: error => errors.push(error),
  });
  await until(() => errors.length > 0);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(errors.length, 1, 'a falha é registrada uma vez');
  assert.equal(autocheckpoint(store), 1000);
  assert.equal(typeof errors[0].name, 'string');
});

test('base em memória: sem thread', () => {
  const store = new Store(':memory:');
  assert.equal(startWalCheckpointer(store, ':memory:'), null);
  store.close();
});
