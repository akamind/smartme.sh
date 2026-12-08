// Texto que é SQL: usado por smartme/no-sql-in-http (acusa SQL no HTTP e no MCP) e por smartme/no-ui-text
// (isenta SQL, que não se traduz). Sem dependências: os dois plugins o importam.

// Enchimento antes do comando: espaço, parêntese e comentário SQL ('(SELECT', '/* x */ SELECT',
// '-- x\nSELECT').
const sqlPrefix = /^(?:\s|\(|\/\*[\s\S]*?\*\/|--[^\n]*(?:\n|$))*/;
// Comando SQL no começo do texto: palavra-chave seguida de mais texto que não é caminho
// ('SELECT 1', 'delete from x'; nunca 'DELETE' sozinho, que é método HTTP, nem 'DELETE /api/x')
// ou, em maiúsculas, um comando completo sozinho ('BEGIN', 'COMMIT'): em minúsculas 'end' e
// 'update' são nomes de evento.
const leadingCommand =
  /^(?:SELECT|INSERT|UPDATE|DELETE|REPLACE|WITH|PRAGMA|CREATE|DROP|ALTER|SAVEPOINT|RELEASE|ATTACH|DETACH|EXPLAIN|VALUES)\s+[^\s/]/i;
const wholeCommand = /^(?:BEGIN|COMMIT|END|ROLLBACK|VACUUM|ANALYZE|REINDEX)\b/;
export const isFiller = text => text.replace(sqlPrefix, '') === '';
export function isSqlText(text) {
  const command = text.replace(sqlPrefix, '');
  return leadingCommand.test(command) || wholeCommand.test(command);
}
