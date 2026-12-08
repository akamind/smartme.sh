// Thread do checkpoint do WAL (1.27; src/wal-checkpointer.mjs). Conexão própria com a base e um
// checkpoint PASSIVE a cada intervalo: copiar as páginas do WAL para a base e o fsync dela correm aqui,
// fora do laço de eventos do servidor. PASSIVE não espera leitor nem escritor; o que ficou para trás sai
// na volta seguinte. Avisa a thread principal só quando copiou alguma página, com o tempo gasto.
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(workerData.file),
  checkpoint = db.prepare('PRAGMA wal_checkpoint(PASSIVE)');
// checkpointed é cumulativo desde o recomeço do WAL; o recomeço aparece como log menor que o anterior.
let lastLog = 0,
  lastDone = 0;
const timer = setInterval(() => {
  const started = performance.now(),
    { log, checkpointed } = checkpoint.get(),
    copied = log < lastLog ? checkpointed : checkpointed - lastDone;
  lastLog = log;
  lastDone = checkpointed;
  if (copied > 0) parentPort.postMessage({ pages: copied, ms: performance.now() - started });
}, workerData.intervalMs);
parentPort.on('message', message => {
  if (message !== 'stop') return;
  clearInterval(timer);
  db.close();
  parentPort.close();
});
parentPort.postMessage({ ready: true });
