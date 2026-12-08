import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { msg } from '../i18n.mjs';

// Abre o banco do Store: diretório 0700 e arquivo 0600; ':memory:' não toca o disco.
export function openDatabase(file) {
  if (file !== ':memory:') {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(file);
  if (file !== ':memory:') chmodSync(file, 0o600);
  return db;
}

// Cache de instruções preparadas por texto SQL (FIFO, até `limit`). O SQLite as
// recompila sozinho quando o esquema muda; PRAGMA fica fora porque é raro e lê
// metadados. DDL roda por db.exec e nunca passa por aqui. close() descarta o mapa.
export function createStatementCache(db, { limit = 512 } = {}) {
  const statements = new Map();
  return {
    statement(sql) {
      if (/^\s*PRAGMA\b/i.test(sql)) return db.prepare(sql);
      let prepared = statements.get(sql);
      if (!prepared) {
        prepared = db.prepare(sql);
        if (statements.size >= limit) statements.delete(statements.keys().next().value);
        statements.set(sql, prepared);
      }
      return prepared;
    },
    get size() {
      return statements.size;
    },
    close() {
      statements.clear();
    },
  };
}

// Métodos que só valem dentro da transação de quem chama (deliveries, executions).
export function assertInTransaction(store, method) {
  if (!store.db.isTransaction) throw new Error(msg('store.common.callerTransaction', { method }));
}
