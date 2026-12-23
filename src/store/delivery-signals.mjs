// Acorda os fluxos do diário após COMMIT. É só uma otimização local: o receptor não recebe
// dados daqui. O fluxo consulta o Store de novo, com credencial, filtros e escopo atuais.
// Os ticks periódicos cobrem prazos, alterações externas e recuperação do transporte.
// Cada aviso relê o estado de todos os fluxos das salas tocadas, em sequência, no laço do servidor:
// as mudanças da mesma janela dividem uma só releitura por fluxo, e o custo não cresce com a rajada.
const windowMs = 100;
const changes = new Set(['message', 'turn', 'response_request', 'room', 'connection_route', 'connection_assignment']);

export function createDeliverySignals(store) {
  const streams = new Map(),
    staged = new Set(),
    ready = new Set();
  let task;
  function commit() {
    if (!staged.size) return;
    for (const wake of staged) ready.add(wake);
    staged.clear();
    task ??= setTimeout(() => {
      task = undefined;
      const batch = [...ready];
      ready.clear();
      for (const wake of batch) wake();
    }, windowMs);
  }
  function notify(principalId) {
    for (const wake of streams.get(principalId) ?? []) staged.add(wake);
    if (!store.db.isTransaction) commit();
  }
  return {
    windowMs,
    subscribe(principalId, wake) {
      let watchers = streams.get(principalId);
      if (!watchers) streams.set(principalId, (watchers = new Set()));
      watchers.add(wake);
      return () => {
        watchers.delete(wake);
        if (!watchers.size) streams.delete(principalId);
        staged.delete(wake);
        ready.delete(wake);
      };
    },
    room(roomId, type) {
      if (!roomId || !streams.size || !changes.has(type)) return;
      for (const member of store.all('SELECT principal_id FROM members WHERE room_id=?', roomId))
        notify(member.principal_id);
    },
    notify,
    commit,
    rollback: () => staged.clear(),
    close() {
      clearTimeout(task);
      streams.clear();
      staged.clear();
      ready.clear();
    },
  };
}
