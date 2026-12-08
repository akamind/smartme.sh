import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { hashPassword } from '../src/auth.mjs';
import { databasePath } from '../src/env.mjs';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const password = readFileSync(0, 'utf8').trim();
if (password.length < 12 || password.length > 300) {
  console.error('Envie uma senha entre 12 e 300 caracteres pela entrada padrão.');
  process.exit(1);
}
const store = new Store(databasePath(process.env, root));
const hash = await hashPassword(password);
store.tx(() => {
  store.run("UPDATE principals SET password_hash=? WHERE id='admin'", hash);
  store.run("DELETE FROM sessions WHERE principal_id='admin'");
});
store.close();
console.log('Senha alterada e sessões anteriores encerradas.');
