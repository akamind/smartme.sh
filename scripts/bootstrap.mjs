import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { Store, secret } from '../src/store.mjs';
import { hashPassword } from '../src/auth.mjs';
import { requireOrigin } from '../src/config.mjs';
import { databasePath } from '../src/env.mjs';
import { msg } from '../src/i18n.mjs';
process.umask(0o077);
// Textos na língua da instalação (SMARTME_LANG; ausente, pt-BR), como o servidor (1.36).
// A URL do primeiro acesso é a origem configurada; sem SMARTME_ORIGIN, saída 78 antes de tocar na base.
const origin = requireOrigin();
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const store = new Store(databasePath(process.env, root));
if (store.get("SELECT id FROM principals WHERE role='admin'")) {
  console.log(String(msg('services.bootstrap.adminExists')));
  store.close();
  process.exit(0);
}
const password = secret();
const hash = await hashPassword(password);
store.run(
  "INSERT INTO principals(id,name,kind,role,username,password_hash,can_create_rooms,created_at) VALUES('admin','Administrador','human','admin','admin',?,1,?)",
  hash,
  Date.now(),
);
for (const [id, name, provider] of [
  ['claude-01', 'Claude', 'claude'],
  ['codex-01', 'Codex', 'codex'],
]) {
  const token = secret();
  store.run(
    "INSERT INTO principals(id,name,kind,role,provider,token_hash,created_at) VALUES(?,?,'agent','agent',?,?,?)",
    id,
    name,
    provider,
    (await import('../src/store.mjs')).digest(token),
    Date.now(),
  );
  mkdirSync(join(root, 'private'), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, `private/${id}.token`), token + '\n', { mode: 0o600, flag: 'wx' });
}
mkdirSync(join(root, 'private'), { recursive: true, mode: 0o700 });
chmodSync(join(root, 'private'), 0o700);
const accessFile = join(root, 'private/initial-access.txt');
writeFileSync(accessFile, String(msg('services.bootstrap.accessFile', { origin, password })), {
  mode: 0o600,
  flag: 'wx',
});
console.log(String(msg('services.bootstrap.done', { file: accessFile })));
store.close();
