import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { databasePath } from '../src/env.mjs';
process.umask(0o077);
const root = join(dirname(fileURLToPath(import.meta.url)), '..'),
  provider = process.argv[2];
if (!['claude', 'codex'].includes(provider)) {
  console.error('Uso: node scripts/set-worker-token.mjs claude|codex < arquivo-seguro');
  process.exit(1);
}
const token = readFileSync(0, 'utf8').trim(),
  store = new Store(databasePath(process.env, root));
const p = store.authenticateToken(token);
if (p.id !== `${provider}-01`) {
  console.error('A credencial não pertence ao worker padrão selecionado.');
  store.close();
  process.exit(1);
}
const file = join(root, `private/${provider}-01.token`),
  temp = file + '.new';
writeFileSync(temp, token + '\n', { mode: 0o600 });
renameSync(temp, file);
store.close();
console.log('Credencial do worker atualizada. Reinicie o serviço correspondente.');
