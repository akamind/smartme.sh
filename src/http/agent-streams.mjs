// Registro por instância dos fluxos SSE de agentes e dos sinais de presença
// (último MCP e último sinal SSE). Informativo: não prova leitura nem entrega.
export function createAgentStreams(store, { clock = Date.now } = {}) {
  const agentStreams = new Map(),
    mcpLastSeen = new Map(),
    sseLastSignal = new Map(),
    activityStamped = new Map();
  // Conjunto do participante, criado na abertura do fluxo; release apaga o vazio. 1.19: o primeiro fluxo
  // aberto e o último fechado avisam o painel (evento participants), que mostra o agente online ou offline
  // na hora, sem esperar outra mudança.
  function open(principalId) {
    let streams = agentStreams.get(principalId);
    if (!streams) {
      streams = new Set();
      agentStreams.set(principalId, streams);
      if (!store.closed) store.event(null, 'participants');
    }
    return streams;
  }
  function release(principalId, streams) {
    if (streams.size || agentStreams.get(principalId) !== streams) return;
    agentStreams.delete(principalId);
    // O último fluxo pode fechar no desligamento, com a base já fechada: aí não há painel a avisar.
    if (!store.closed) store.event(null, 'participants');
  }
  // 1.19: o sinal do fluxo aberto conta como atividade da identidade (no máximo uma gravação por minuto),
  // para o encerramento por inatividade (Store.endIdleSessions) não alcançar quem só está escutando.
  function markSignal(principalId) {
    const now = clock();
    sseLastSignal.set(principalId, now);
    const last = activityStamped.get(principalId);
    if (last !== undefined && now - last < 60000) return;
    activityStamped.set(principalId, now);
    if (!store.closed) store.touchActivity(principalId, now);
  }
  // Encerramento por credencial (participante desativado, credencial recusada, conexão revogada):
  // refuse() fecha o fluxo e, no protocolo 2, escreve antes o quadro closed com o motivo.
  function reconcile(principal) {
    for (const stream of agentStreams.get(principal.id) ?? [])
      if (!principal.enabled || !stream.authorized()) stream.refuse();
  }
  function stopConnection(connectionId) {
    for (const streams of agentStreams.values())
      for (const stream of streams) if (stream.connection_id === connectionId) stream.refuse();
  }
  function runtime(principal) {
    reconcile(principal);
    const connections = agentStreams.get(principal.id)?.size ?? 0;
    return {
      mcp_last_seen_at: mcpLastSeen.get(principal.id) ?? null,
      connections: store.connectionPresence(principal.id),
      sse: { connected: connections > 0, connections, last_signal_at: sseLastSignal.get(principal.id) ?? null },
    };
  }
  // Fluxos SSE abertos por uma conexão (ou pela identidade de sessão, sem conexão): o transporte do
  // diagnóstico (1.16, B19).
  function streamsOf(principalId, connectionId = null) {
    let count = 0;
    for (const stream of agentStreams.get(principalId) ?? [])
      if ((stream.connection_id ?? null) === connectionId) count++;
    return count;
  }
  return {
    open,
    release,
    reconcile,
    stopConnection,
    runtime,
    streamsOf,
    markSignal,
    markMcp: principalId => mcpLastSeen.set(principalId, Date.now()),
  };
}
