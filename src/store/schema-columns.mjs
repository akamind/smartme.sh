// Colunas acrescentadas por passo idempotente da escada (src/store/schema.mjs e schema-v11.mjs):
// só as que faltam, com a definição completa. Chamado dentro da transação de migração.
const tableColumns = (store, table) =>
  new Set(store.all('PRAGMA table_info(' + table + ')').map(column => column.name));
// Devolve as colunas criadas agora (vazio quando a tabela já tinha todas).
export function addColumns(store, table, definitions) {
  const known = tableColumns(store, table),
    added = [];
  for (const [column, definition] of Object.entries(definitions))
    if (!known.has(column)) {
      store.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      added.push(column);
    }
  return added;
}
