import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readState } from './core.mjs';
import { keepingLanguage } from './i18n.mjs';
import { removeSessionFiles } from './enrollment.mjs';
import { acquireReceiverLock, releaseReceiverLock } from './fs-safe.mjs';

// Trava da sessão sob demanda (1.35): `<arquivo da identidade>.session.lock`, com o registro do dono
// (o mesmo dos receptores, fs-safe.mjs). Um processo derrubado deixa a trava com o dono morto; a abertura
// seguinte do modo sob demanda encerra essa sessão no servidor e apaga os arquivos dela. Sessão sem trava
// (anterior à 1.35) ou de dono vivo fica como está.
export const sessionLockPath = file => file + '.session.lock';
const sessionFileName = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;

// Varre `directory` uma vez. Só a sessão cuja trava foi retomada de um dono comprovadamente morto é
// limpa; o encerramento no servidor vai só para a origem desta execução (`url`), com prazo curto, e a
// falha dele não impede a limpeza local: a credencial vence no servidor depois de 24 h sem uso (1.19).
export async function sweepOrphanSessions({ directory, url, request, report, timeoutMs = 2000 }) {
  let names;
  try {
    names = readdirSync(directory);
  } catch {
    return 0;
  }
  let cleaned = 0;
  for (const name of names) {
    if (!sessionFileName.test(name) || !names.includes(name + '.session.lock')) continue;
    const file = join(directory, name);
    let lock;
    try {
      lock = await acquireReceiverLock(sessionLockPath(file));
    } catch {
      continue; // dono vivo, de outro host ou trava ilegível: nunca é apagada por aqui
    }
    try {
      // Sem `recovered`, a trava sumiu entre a listagem e a retomada: o dono saiu e limpou sozinho.
      if (!lock.recovered) continue;
      let state = null;
      try {
        state = keepingLanguage(() => readState(file));
      } catch {
        // arquivo ilegível de um dono morto: só a limpeza local
      }
      if (state?.url === url)
        await request(state, '/api/connection/close', {
          method: 'POST',
          data: {},
          signal: AbortSignal.timeout(timeoutMs),
        }).catch(() => {});
      if (removeSessionFiles(file).length) report('session_cleanup_failed');
      else cleaned++;
    } finally {
      await releaseReceiverLock(lock);
    }
  }
  if (cleaned) report('orphan_sessions_cleaned', { count: cleaned });
  return cleaned;
}
