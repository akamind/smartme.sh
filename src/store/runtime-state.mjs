// Estado de execução do processo (1.13, B17; F0, depois F7). Durante o encerramento (store.draining,
// gravado pelo server.mjs no SIGTERM) nenhum trabalho novo é assumido: quem pede recebe
// retry_after_ms e tenta de novo; as licenças em curso continuam valendo no banco.
const drainRetryMs = 5000;
export class RuntimeStateMethods {
  // null quando o processo aceita trabalho novo; senão { retry_after_ms }.
  acceptingWork() {
    return this.draining ? { retry_after_ms: drainRetryMs } : null;
  }
}
