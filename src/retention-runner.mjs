// Retenção em lotes do processo do servidor (server.mjs). Cada lote é store.retention({now}): síncrono,
// uma transação por tabela, more=true enquanto restar algo vencido. Entre lotes o laço cede a vez
// (pause, setImmediate por padrão), e nunca há duas execuções sobrepostas.
//
// Fases (B16, 1.10; B17, 1.13):
// - 'startup', antes do listen, com orçamento (budgetMs, de SMARTME_STARTUP_RETENTION_MS): nenhum lote
//   começa depois de o orçamento vencer, então o servidor escuta em no máximo orçamento + 1 lote;
// - 'startup-deferred', o que sobrou da inicial, logo depois do listen, em lotes entre os pedidos;
// - 'hourly', de hora em hora.
// Uma linha JSON por execução, com a fase, as contagens somadas, os lotes e a duração:
// 'Retenção concluída.', 'Retenção adiada.' (orçamento vencido; deferred: true), 'Retenção
// interrompida.' (stop() no meio; interrupted: true) ou 'Falha na retenção.' (no logError).
// stop() vale para sempre: a execução em curso para no próximo intervalo entre lotes e nenhuma outra
// começa. progress() devolve a soma parcial da execução em curso, para a linha do SIGTERM.
import { msg } from './i18n.mjs';

export function createRetentionRunner(
  store,
  {
    clock = Date.now,
    log = line => console.log(line),
    logError = line => console.error(line),
    pause = () => new Promise(resolve => setImmediate(resolve)),
  } = {},
) {
  let current = null,
    stopped = false;
  const snapshot = progress => ({
    phase: progress.phase,
    removed: { ...progress.removed },
    abandoned: progress.abandoned,
    batches: progress.batches,
    durationMs: clock() - progress.startedAt,
  });

  async function prune(progress, budgetMs) {
    // O corte é o instante do início da execução, o mesmo para todos os lotes dela.
    const now = progress.startedAt;
    let more = true,
      outcome = 'completed';
    try {
      while (more) {
        if (progress.batches) await pause();
        if (stopped) {
          outcome = 'interrupted';
          break;
        }
        if (clock() - progress.startedAt >= budgetMs) {
          outcome = 'deferred';
          break;
        }
        // Lote síncrono: as contagens entram na soma no mesmo tick, antes de qualquer sinal.
        const { more: pending, ...counts } = store.retention({ now });
        progress.batches++;
        more = pending === true;
        // 1.34: o abandono da incerteza de consumidor parado não é exclusão; sai em abandoned, fora de removed.
        for (const [table, count] of Object.entries(counts))
          if (table === 'deliveries_abandoned') progress.abandoned += count;
          else if (typeof count === 'number') progress.removed[table] = (progress.removed[table] ?? 0) + count;
      }
      const { phase, removed, abandoned, batches, durationMs } = snapshot(progress);
      const message = {
        completed: msg('services.retention.completed'),
        deferred: msg('services.retention.deferred'),
        interrupted: msg('services.retention.interrupted'),
      }[outcome];
      log(
        JSON.stringify({
          level: 'info',
          message,
          phase,
          removed,
          deliveries_abandoned: abandoned,
          batches,
          interrupted: outcome === 'interrupted',
          ...(outcome === 'deferred' ? { deferred: true, budgetMs } : {}),
          durationMs,
        }),
      );
      return outcome;
    } catch (error) {
      const { phase, removed, abandoned, batches, durationMs } = snapshot(progress);
      logError(
        JSON.stringify({
          level: 'error',
          message: msg('services.retention.failed'),
          phase,
          error: error?.message ?? null,
          removed,
          deliveries_abandoned: abandoned,
          batches,
          durationMs,
        }),
      );
      return 'failed';
    }
  }

  return {
    // Resultado: 'completed', 'deferred', 'interrupted', 'failed' ou null (outra execução em curso,
    // cujo fim a promessa acompanha, ou runner já parado).
    run(phase, { budgetMs = Infinity } = {}) {
      if (current) return current.done.then(() => null);
      if (stopped) return Promise.resolve(null);
      const progress = { phase, startedAt: clock(), removed: {}, abandoned: 0, batches: 0 };
      current = { progress, done: null };
      const execution = current;
      execution.done = prune(progress, budgetMs).finally(() => {
        if (current === execution) current = null;
      });
      return execution.done;
    },
    stop() {
      stopped = true;
      return this.progress();
    },
    progress() {
      return current ? snapshot(current.progress) : null;
    },
    // Promessa da execução em curso (null fora dela): o encerramento a espera antes de fechar o banco.
    get running() {
      return current?.done ?? null;
    },
  };
}
