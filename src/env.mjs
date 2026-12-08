// Base SQLite dos pontos de entrada (server.mjs e scripts/). Só importa src/config.mjs, src/i18n.mjs e node:*.
// Só SMARTME_* vale: os nomes anteriores (STARTME_*, até a 1.37; DOTS_*, até a 1.13) não são lidos.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError, requireConfig } from './config.mjs';
import { msg } from './i18n.mjs';

export const databaseFile = 'smartme.sqlite';
// Nomes anteriores da base: startme.sqlite (1.14 a 1.37) e dots.sqlite (até a 1.13). Não são lidos: se só
// um deles existir, o processo recusa subir (EX_CONFIG) em vez de criar uma base vazia ao lado dele e
// parecer ter perdido tudo. Esta trava NÃO é legado a retirar: é segurança de dados.
export const startmeDatabaseFile = 'startme.sqlite';
export const previousDatabaseFile = 'dots.sqlite';

// SMARTME_DATABASE; senão data/smartme.sqlite (criada pelo Store se faltar). Lança ConfigError
// quando a base padrão falta e a de um nome anterior existe.
export function resolveDatabase(env, root, { exists = existsSync } = {}) {
  if (env.SMARTME_DATABASE) return env.SMARTME_DATABASE;
  const current = join(root, 'data', databaseFile);
  if (!exists(current))
    for (const name of [startmeDatabaseFile, previousDatabaseFile]) {
      const previous = join(root, 'data', name);
      if (exists(previous)) throw new ConfigError(msg('core.config.databaseRenamed', { previous, file: databaseFile }));
    }
  return current;
}

// Pontos de entrada: o caminho da base, ou uma linha em stderr e saída 78 (requireConfig).
export const databasePath = (env = process.env, root, options) =>
  requireConfig(() => resolveDatabase(env, root, options));
