import { integer } from '../validation.mjs';
import { msg } from '../i18n.mjs';

// Valores de PRAGMA synchronous na ordem do SQLite (0 a 3).
const synchronousLevels = ['OFF', 'NORMAL', 'FULL', 'EXTRA'];
// Tabelas com marca de retenção (1.13, B09): o maior id podado fica em retention_marks, na mesma
// transação da exclusão, para o protocolo 3 avisar o consumidor que ficou atrás dele (cursor_behind).
const marked = new Set(['private_events']);
function pruneMarked(store, table, where, cutoff, batchSize, now) {
  const ids = store
    .all(
      `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} LIMIT ?) RETURNING id`,
      cutoff,
      batchSize,
    )
    .map(row => row.id);
  if (ids.length)
    store.run(
      `INSERT INTO retention_marks(name,max_deleted_id,updated_at) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET
      max_deleted_id=max(max_deleted_id,excluded.max_deleted_id),updated_at=excluded.updated_at`,
      table,
      Math.max(...ids),
      now,
    );
  return ids.length;
}

export class RetentionMethods {
  // Poda periódica (boot e a cada hora), em lotes: cada chamada apaga até batchSize
  // linhas por tabela, uma transação por tabela, e devolve more=true enquanto restar
  // algo vencido; quem chama repete cedendo o laço de eventos entre as chamadas.
  // Tabelas de auditoria nunca são tocadas (connection_audit, direct_audit_access,
  // admin_audit). Solicitações aprovadas ficam; pendentes vencidas contam como expiradas.
  //
  // O lote roda numa janela PRAGMA synchronous=NORMAL, e o valor lido antes volta no
  // finally: com FULL cada COMMIT espera o fsync do WAL. O checkpoint automático (WAL
  // acima de 1000 páginas, dentro do COMMIT que o dispara) mantém os fsyncs do WAL e da
  // base; numa base com muito acúmulo é ele que domina a poda, e por isso o server.mjs
  // faz a primeira antes do listen. A janela é segura:
  // - a chamada é síncrona (um tick, sem await): nenhuma outra transação desta conexão
  //   se intercala nela, e o valor anterior volta antes de qualquer pedido HTTP; as
  //   demais conexões (backup, restore-check) têm o próprio synchronous;
  // - em WAL, NORMAL não corrompe a base: uma queda de energia ou do sistema pode desfazer
  //   só os últimos COMMITs, aqui apenas exclusões de linhas vencidas, que a próxima
  //   execução refaz; até lá vale o estado de antes da poda (sessão vencida já é recusada
  //   pelo prazo).
  retention({ now = this.clock(), batchSize = 5000 } = {}) {
    integer(now, undefined, 0, Number.MAX_SAFE_INTEGER, msg('store.retention.nowLabel'));
    integer(batchSize, undefined, 1, 100000, msg('store.retention.batchLabel'));
    const day = 86400000,
      requestCutoff = now - 30 * day,
      expiredRequest = "state IN ('expired','rejected','pending') AND expires_at<?";
    const rules = [
      ['turn_usage', 'created_at<?', now - 2 * day],
      ['events', 'created_at<?', now - this.eventRetentionDays * day],
      ['sessions', 'expires_at<=?', now],
      ['private_events', 'created_at<?', now - 90 * day],
      ['join_requests', expiredRequest, requestCutoff],
      ['connection_requests', expiredRequest, requestCutoff],
      // Diário de entregas (1.13): regras da F1, depois das de sempre.
      ...this.deliveryRetentionRules(now),
    ];
    const counts = {};
    let more = false;
    const { synchronous } = this.get('PRAGMA synchronous'),
      previous = synchronousLevels[synchronous];
    if (!previous) throw new Error(msg('store.retention.unexpectedSynchronous', { synchronous }));
    this.db.exec('PRAGMA synchronous=NORMAL');
    try {
      // Diário de entregas (1.13.1): antes das exclusões, a incerteza de consumidor parado há mais de
      // 14 dias vira terminal (abandoned_after_stop) e passa a seguir as regras do diário abaixo.
      const settled = this.tx(() => this.settleStoppedDeliveries(now, batchSize));
      counts.deliveries_abandoned = settled.abandoned;
      if (settled.more) more = true;
      for (const [table, where, cutoff] of rules) {
        const removed = this.tx(() =>
          marked.has(table)
            ? pruneMarked(this, table, where, cutoff, batchSize, now)
            : this.run(
                `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} LIMIT ?)`,
                cutoff,
                batchSize,
              ).changes,
        );
        counts[table] = removed;
        if (removed === batchSize && this.get(`SELECT 1 FROM ${table} WHERE ${where} LIMIT 1`, cutoff)) more = true;
      }
    } finally {
      this.db.exec(`PRAGMA synchronous=${previous}`);
    }
    return { ...counts, more };
  }
}
