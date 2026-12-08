// Arquivos que o worker real precisa numa cópia mínima do projeto (testes que o rodam num diretório
// temporário). Desde a 1.18, config.mjs e env.mjs importam src/i18n.mjs, que lê os catálogos.
import { copyFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export async function copyWorkerFiles(directory) {
  const catalogs = (await readdir(new URL('../src/messages/', import.meta.url))).map(name => 'src/messages/' + name);
  for (const folder of ['scripts', 'src/messages']) await mkdir(join(directory, folder), { recursive: true });
  for (const file of [
    'scripts/agent-worker.mjs',
    'src/runner.mjs',
    'src/config.mjs',
    'src/env.mjs',
    'src/i18n.mjs',
    ...catalogs,
  ])
    await copyFile(new URL('../' + file, import.meta.url), join(directory, file));
}
