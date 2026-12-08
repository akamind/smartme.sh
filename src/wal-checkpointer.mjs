import { Worker } from 'node:worker_threads';

// Checkpoint do WAL fora do laço de eventos (1.27). No ensaio da 1.26 o checkpoint automático, que o
// SQLite faz dentro do COMMIT de quem passa de 1000 páginas, segurava o servidor inteiro por até 1,1 s.
// Aqui uma thread com conexão própria (src/wal-checkpointer-worker.mjs) faz o checkpoint PASSIVE a cada
// intervalo, e a conexão do servidor só recorre ao automático acima de fallbackPages (rede de proteção se
// a thread parar). Falha da thread: o automático volta às 1000 páginas de sempre e onError registra.
// onCheckpoint recebe o tempo de cada checkpoint que copiou páginas (métricas da linha horária).
export const defaultCheckpoint = Object.freeze({ intervalMs: 1000, fallbackPages: 10000 });

export function startWalCheckpointer(
  store,
  file,
  {
    intervalMs = defaultCheckpoint.intervalMs,
    fallbackPages = defaultCheckpoint.fallbackPages,
    onCheckpoint,
    onError,
  } = {},
) {
  if (file === ':memory:') return null;
  const restore = () => {
    if (!store.closed) store.db.exec('PRAGMA wal_autocheckpoint=1000');
  };
  store.db.exec(`PRAGMA wal_autocheckpoint=${Number(fallbackPages)}`);
  const worker = new Worker(new URL('./wal-checkpointer-worker.mjs', import.meta.url), {
    workerData: { file, intervalMs },
  });
  let stopping = false;
  const exited = new Promise(resolve => worker.once('exit', resolve));
  worker.on('message', message => {
    if (message?.pages) onCheckpoint?.(message.ms, message.pages);
  });
  // O 'exit' sempre vem depois do 'error': ali o automático volta ao padrão e a falha sai uma vez só.
  let failure = null;
  worker.on('error', error => (failure = error));
  worker.on('exit', code => {
    if (stopping) return;
    restore();
    if (failure || code !== 0) onError?.(failure ?? Object.assign(new Error(), { name: 'WorkerExit', code }));
  });
  worker.unref();
  return {
    // Para antes do store.close(): a thread fecha a sua conexão, e o automático volta ao padrão.
    async stop(timeoutMs = 2000) {
      if (stopping) return;
      stopping = true;
      worker.postMessage('stop');
      const timer = setTimeout(() => worker.terminate(), timeoutMs);
      await exited;
      clearTimeout(timer);
      restore();
    },
  };
}
