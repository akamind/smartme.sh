// Intervalo do tick de um fluxo; a função devolvida o limpa com o mesmo par de temporizadores que o
// criou. Os testes trocam setInterval/clearInterval globais por mocks: um fluxo que fecha tarde, já
// com outro par instalado, chamaria o clearInterval errado e deixaria o intervalo real vivo.
export function streamInterval(tick, ms) {
  const clear = clearInterval,
    handle = setInterval(tick, ms);
  return () => clear(handle);
}

export const sseFrame = (event, data, id) =>
  (id === undefined ? '' : 'id: ' + id + '\n') + 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';

// Escrita SSE com contrapressão, comum ao painel e aos agentes. write() → false não
// é falha: o frame já entrou no Writable, mas nada mais sai até 'drain'. close/error
// encerram a espera; o prazo é finito e, esgotado, encerra o fluxo (stop).
// Resolve true (aceito), 'drained' (aceito depois de esperar o consumidor: quem chama
// relê identidade e ACL antes do próximo frame) ou false (fluxo encerrado).
export function sseWriter(res, { isEnded, stop, drainTimeoutMs }) {
  const open = () => !isEnded() && !res.writableEnded && !res.destroyed;
  const drain = () =>
    new Promise(resolve => {
      if (!open()) {
        resolve(false);
        return;
      }
      const done = ok => {
        clearTimeout(timeout);
        res.removeListener('drain', onDrain);
        res.removeListener('close', onClose);
        res.removeListener('error', onClose);
        resolve(ok);
      };
      const onDrain = () => done(true),
        onClose = () => done(false);
      const timeout = setTimeout(() => {
        stop();
        done(false);
      }, drainTimeoutMs);
      res.once('drain', onDrain);
      res.once('close', onClose);
      res.once('error', onClose);
    });
  return async text => {
    if (!open()) return false;
    if (res.write(text)) return true;
    return (await drain()) && open() ? 'drained' : false;
  };
}
