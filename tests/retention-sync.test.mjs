// B16, primeira retenção em base grande: Store.retention roda o lote de cada chamada numa janela
// PRAGMA synchronous=NORMAL e devolve, no finally, o valor lido antes (inclusive se o lote falha).
// Fora da janela a conexão segue no nível de antes (FULL por padrão).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';

const DAY = 86400000,
  levels = ['OFF', 'NORMAL', 'FULL', 'EXTRA'],
  // Uma transação por regra: as 6 de sempre e as 4 do diário de entregas (1.13), mais o passo do
  // diário que vem antes delas (1.13.1: tentativas e incerteza de consumidor parado).
  RULES = 11;

// Base em arquivo (WAL) com seis linhas vencidas de uso e de eventos, mais um evento recente.
// Uma transação só: em FULL cada COMMIT espera o fsync.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-retention-sync-')),
    store = new Store(join(dir, 'smartme.sqlite'), { log: null }),
    now = Date.now();
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.tx(() => {
    store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Chefe','human','admin',?)", now);
    store.run("INSERT INTO events(room_id,type,created_at) VALUES(NULL,'participants',?)", now);
    for (let i = 0; i < 6; i++) {
      store.run("INSERT INTO turn_usage(agent_id,created_at) VALUES('admin',?)", now - 3 * DAY - i);
      store.run("INSERT INTO events(room_id,type,created_at) VALUES(NULL,'participants',?)", now - 31 * DAY - i);
    }
  });
  return store;
}
const level = store => levels[store.get('PRAGMA synchronous').synchronous];
// Nível em vigor em cada transação do lote (uma por tabela) e comandos passados a db.exec.
function spy(store) {
  const seen = [],
    commands = [],
    tx = store.tx.bind(store),
    exec = store.db.exec.bind(store.db);
  store.tx = fn => {
    seen.push(level(store));
    return tx(fn);
  };
  store.db.exec = sql => {
    commands.push(sql);
    return exec(sql);
  };
  return { seen, commands };
}

test('cada lote roda em synchronous=NORMAL e o FULL de antes volta depois', t => {
  const store = fixture(t);
  assert.equal(store.get('PRAGMA journal_mode').journal_mode, 'wal');
  assert.equal(level(store), 'FULL', 'padrão da conexão');
  const { seen, commands } = spy(store);
  const first = store.retention({ batchSize: 4 });
  assert.deepEqual([first.turn_usage, first.events, first.more], [4, 4, true]);
  assert.deepEqual(seen, Array(RULES).fill('NORMAL'), 'uma transação por regra do lote');
  assert.equal(level(store), 'FULL', 'fora da janela, pedidos HTTP seguem em FULL');
  // A janela envolve exatamente o lote: abre antes da primeira transação e fecha depois da última.
  assert.equal(commands[0], 'PRAGMA synchronous=NORMAL');
  assert.equal(commands.at(-1), 'PRAGMA synchronous=FULL');
  assert.equal(commands.filter(sql => sql === 'BEGIN IMMEDIATE').length, RULES);
  assert.equal(commands.filter(sql => /^PRAGMA/.test(sql)).length, 2);
  const second = store.retention({ batchSize: 4 });
  assert.deepEqual([second.turn_usage, second.events, second.more], [2, 2, false]);
  assert.deepEqual(seen, Array(2 * RULES).fill('NORMAL'));
  assert.equal(level(store), 'FULL');
});

test('devolve o valor lido antes, qualquer que seja', t => {
  const store = fixture(t);
  const { seen } = spy(store);
  for (const before of ['EXTRA', 'OFF', 'NORMAL', 'FULL']) {
    store.db.exec(`PRAGMA synchronous=${before}`);
    store.retention({ batchSize: 1 });
    assert.equal(level(store), before, before);
    assert.deepEqual(seen.splice(0), Array(RULES).fill('NORMAL'), before);
  }
});

test('lote que falha no meio devolve o nível anterior e propaga o erro', t => {
  const store = fixture(t);
  store.db.exec('PRAGMA synchronous=EXTRA');
  const tx = store.tx.bind(store);
  let calls = 0;
  store.tx = fn => {
    // A primeira transação é o passo do diário; a quarta, a terceira tabela (sessions).
    if (++calls === 4) throw new Error('falha simulada na terceira tabela');
    return tx(fn);
  };
  assert.throws(() => store.retention(), /falha simulada/);
  assert.equal(level(store), 'EXTRA');
  // As tabelas anteriores à falha já confirmaram as próprias transações; a próxima execução
  // refaz o resto.
  assert.equal(store.get('SELECT COUNT(*) AS n FROM turn_usage').n, 0);
  assert.equal(store.get('SELECT COUNT(*) AS n FROM events').n, 1, 'só o evento recente fica');
  store.tx = tx;
  assert.equal(store.retention().more, false);
  assert.equal(level(store), 'EXTRA');
});

test('entrada inválida é recusada antes da janela; transação aberta impede mudar o nível', t => {
  const store = fixture(t);
  const { commands } = spy(store);
  assert.throws(
    () => store.retention({ now: -1 }),
    error => error.status === 400,
  );
  assert.deepEqual(commands, [], 'nenhum PRAGMA nem transação');
  // O SQLite recusa mudar synchronous dentro de uma transação: a retenção falha antes de apagar.
  store.db.exec('BEGIN');
  assert.throws(() => store.retention(), /Safety level may not be changed inside a transaction/);
  store.db.exec('ROLLBACK');
  assert.equal(level(store), 'FULL');
  assert.equal(store.get('SELECT COUNT(*) AS n FROM turn_usage').n, 6, 'nada apagado');
});
