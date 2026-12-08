// ── panel/messages/executions.js
// Textos de panel/executions.js, nas duas línguas (public/i18n.js).
SmartmeI18n.messages({
  'executions.systemError.expired': {
    en: 'The execution time ran out before the reply.',
    'pt-BR': 'O tempo da execução acabou antes da resposta.',
  },
  'executions.systemError.credential': {
    en: "The agent's credential was changed during the execution.",
    'pt-BR': 'A credencial do agente foi trocada durante a execução.',
  },
  'executions.systemError.connectionClosed': {
    en: 'The connection running it was closed.',
    'pt-BR': 'A conexão que executava foi encerrada.',
  },
  'executions.systemError.requestExpired': {
    en: 'The reply deadline passed.',
    'pt-BR': 'O prazo de resposta venceu.',
  },
  'executions.history.priorError': {
    en: '{reason} (previous error: {error})',
    'pt-BR': '{reason} (erro anterior: {error})',
  },
  'executions.state.pending': { en: 'Open', 'pt-BR': 'Aberto' },
  'executions.state.resolved': { en: 'Answered', 'pt-BR': 'Respondido' },
  'executions.state.dismissed': { en: 'Closed without a reply', 'pt-BR': 'Encerrado sem resposta' },
  'executions.execution.pending': { en: 'Waiting for execution', 'pt-BR': 'Aguardando execução' },
  'executions.execution.running': { en: 'Running', 'pt-BR': 'Em execução' },
  'executions.execution.completed': { en: 'Execution completed', 'pt-BR': 'Execução concluída' },
  'executions.execution.failed': { en: 'Execution failed', 'pt-BR': 'Execução falhou' },
  'executions.execution.interrupted': { en: 'Execution interrupted', 'pt-BR': 'Execução interrompida' },
  'executions.outcome.dismissed': { en: 'Dismissed by the recipient', 'pt-BR': 'Dispensado pelo destinatário' },
  'executions.outcome.cancelled': { en: 'Cancelled', 'pt-BR': 'Cancelado' },
  'executions.outcome.expired': { en: 'Deadline passed', 'pt-BR': 'Prazo vencido' },
  'executions.outcome.roomClosed': { en: 'Room closed', 'pt-BR': 'Sala encerrada' },
  'executions.action.assigned': { en: 'Assigned', 'pt-BR': 'Atribuída' },
  'executions.action.reassigned': { en: 'Reassigned', 'pt-BR': 'Reassociada' },
  'executions.action.reopened': { en: 'Reopened', 'pt-BR': 'Reaberta' },
  'executions.action.cancelled': { en: 'Cancelled', 'pt-BR': 'Cancelada' },
  'executions.action.lateResultRefused': { en: 'Late result refused', 'pt-BR': 'Resultado tardio recusado' },
  'executions.history.empty': {
    en: 'No actions recorded. The history shows assignment, reassignment, reopening, cancellation and refused late results; an execution failure appears on the card itself.',
    'pt-BR':
      'Nenhuma ação registrada. O histórico mostra atribuição, reassociação, reabertura, cancelamento e resultado tardio recusado; a falha da execução aparece no próprio cartão.',
  },
  'executions.connectionShort': { en: 'connection {id}', 'pt-BR': 'conexão {id}' },
  'executions.jobGone': {
    en: 'This job is no longer in the open room. Refresh the Status and try again.',
    'pt-BR': 'Este trabalho não está mais na sala aberta. Atualize o Status e tente de novo.',
  },
  'executions.meta.dispatch': { en: 'Dispatch #{seq}', 'pt-BR': 'Despacho nº {seq}' },
  'executions.meta.reopens': { en: 'Reopens: {used} of {limit}', 'pt-BR': 'Reaberturas: {used} de {limit}' },
  'executions.meta.reopensLimit': {
    en: 'Reopens: {used} of {limit} (limit reached)',
    'pt-BR': 'Reaberturas: {used} de {limit} (limite atingido)',
  },
  'executions.meta.deadline': { en: 'Deadline: {date}', 'pt-BR': 'Prazo: até {date}' },
  'executions.meta.deadlineLate': {
    en: 'Deadline: {date} (passed; closes on the next sweep)',
    'pt-BR': 'Prazo: até {date} (vencido; encerra na próxima varredura)',
  },
  'executions.meta.executor': { en: 'Executor: {connection}', 'pt-BR': 'Executor: {connection}' },
  'executions.meta.noExecutor': { en: 'No executor', 'pt-BR': 'Sem executor' },
  'executions.meta.reply': { en: 'Reply: message #{id}', 'pt-BR': 'Resposta: mensagem #{id}' },
  'executions.button.reassign': { en: 'Reassign', 'pt-BR': 'Reassociar' },
  'executions.button.reopen': { en: 'Reopen', 'pt-BR': 'Reabrir' },
  'executions.button.reopenLimit': { en: 'Reopen limit reached', 'pt-BR': 'Limite de reaberturas atingido' },
  'executions.button.cancel': { en: 'Cancel request', 'pt-BR': 'Cancelar pedido' },
  'executions.button.history': { en: 'History', 'pt-BR': 'Histórico' },
  'executions.button.hideHistory': { en: 'Hide history', 'pt-BR': 'Ocultar histórico' },
  'executions.history.label': { en: 'Execution history', 'pt-BR': 'Histórico de execução' },
  'executions.history.loading': { en: 'Loading history…', 'pt-BR': 'Carregando histórico…' },
  'executions.history.event': { en: 'Event', 'pt-BR': 'Evento' },
  'executions.history.dispatch': { en: 'dispatch #{seq}', 'pt-BR': 'despacho nº {seq}' },
  'executions.history.noConnection': { en: 'no connection', 'pt-BR': 'sem conexão' },
  'executions.history.by': { en: 'by {name}', 'pt-BR': 'por {name}' },
  'executions.history.reason': { en: 'reason: {reason}', 'pt-BR': 'motivo: {reason}' },
  'executions.job.turn': { en: 'Turn for {name}', 'pt-BR': 'Turno de {name}' },
  'executions.job.request': { en: 'Request to {name}', 'pt-BR': 'Pedido a {name}' },
  'executions.job.requestMessage': {
    en: 'Request to {name} · message #{id}',
    'pt-BR': 'Pedido a {name} · mensagem #{id}',
  },
  'executions.job.outcome': { en: 'Outcome: {outcome}', 'pt-BR': 'Desfecho: {outcome}' },
  'executions.job.outcomeReason': {
    en: 'Outcome: {outcome} · reason: “{reason}”',
    'pt-BR': 'Desfecho: {outcome} · motivo: “{reason}”',
  },
  'executions.job.error': { en: 'Execution error: {error}', 'pt-BR': 'Erro da execução: {error}' },
  'executions.title': { en: 'Requests and execution', 'pt-BR': 'Pedidos e execução' },
  'executions.empty': {
    en: 'No open reply requests or turns in this room.',
    'pt-BR': 'Nenhum pedido de resposta ou turno em aberto nesta sala.',
  },
  'executions.more': {
    en: 'Showing the {limit} most relevant requests.',
    'pt-BR': 'Mostrando os {limit} pedidos mais relevantes.',
  },
  'executions.history.noEvents': {
    en: 'The server answered the history without events.',
    'pt-BR': 'O servidor respondeu ao histórico sem events.',
  },
  'executions.history.forbidden': {
    en: 'Only the human admin can view the execution history.',
    'pt-BR': 'Somente o administrador humano consulta o histórico de execução.',
  },
  'executions.history.unsupported': {
    en: 'This server does not offer the execution history yet.',
    'pt-BR': 'Este servidor ainda não oferece o histórico de execução.',
  },
  'executions.history.failed': {
    en: 'Could not load the history: {error}',
    'pt-BR': 'Não foi possível carregar o histórico: {error}',
  },
  'executions.field.reasonPermanent': {
    en: 'The reason is kept permanently in the history and cannot be redacted: do not paste credentials.',
    'pt-BR': 'O motivo fica para sempre no histórico e não pode ser removido: não cole credenciais.',
  },
  'executions.field.reason': { en: 'Reason', 'pt-BR': 'Motivo' },
  'executions.client.undeclared': { en: 'client not declared', 'pt-BR': 'cliente não declarado' },
  'executions.client.declared': { en: 'client {client}', 'pt-BR': 'cliente {client}' },
  'executions.client.stateUndeclared': { en: 'state not declared', 'pt-BR': 'estado não declarado' },
  'executions.field.interrupt': {
    en: 'Interrupt the execution in progress (voids the authorization of the current turn)',
    'pt-BR': 'Interromper a execução em andamento (anula a autorização do turno em curso)',
  },
  'executions.refusal.running': {
    en: 'The execution started while the dialog was open: check "Interrupt" to reassign.',
    'pt-BR': 'A execução começou enquanto o diálogo estava aberto: marque "Interromper" para reassociar.',
  },
  'executions.refusal.uncertain': {
    en: 'The previous connection still has a notice for this request being sent or uncertain. Choose "Abandon" (it no longer delivers this notice) or "Keep" (reconcile later in Deliveries).',
    'pt-BR':
      'A conexão anterior ainda tem um aviso deste pedido em envio ou incerto. Escolha "Abandonar" (ela não entrega mais este aviso) ou "Manter" (reconciliar depois em Entregas).',
  },
  'executions.refusal.reopenLimit': {
    en: 'The request has already used its 3 reopens: cancel or reassign it.',
    'pt-BR': 'O pedido já usou as 3 reaberturas: cancele ou reassocie.',
  },
  'executions.refusal.notReopenable': {
    en: 'Only an execution that failed or was interrupted can be reopened.',
    'pt-BR': 'Só uma execução que falhou ou foi interrompida pode ser reaberta.',
  },
  'executions.refusal.notPending': { en: 'The request is no longer open.', 'pt-BR': 'O pedido já não está aberto.' },
  'executions.refusal.notAuthor': {
    en: 'Only the message author or the admin can cancel this request.',
    'pt-BR': 'Só o autor da mensagem ou o administrador cancela este pedido.',
  },
  'executions.refusal.reloaded': { en: 'The Status was reloaded.', 'pt-BR': 'O Status foi relido.' },
  'executions.reassign.noOptions': {
    en: "No other active connection of this participant can speak in this room. Widen a connection's scope in Participants › Connections.",
    'pt-BR':
      'Nenhuma outra conexão ativa deste participante pode falar nesta sala. Amplie o escopo de uma conexão em Participantes › Conexões.',
  },
  'executions.eyebrow': { en: 'EXECUTION', 'pt-BR': 'EXECUÇÃO' },
  'executions.reassign.titleTurn': { en: 'Reassign turn for {name}', 'pt-BR': 'Reassociar turno de {name}' },
  'executions.reassign.titleRequest': { en: 'Reassign request for {name}', 'pt-BR': 'Reassociar pedido de {name}' },
  'executions.reassign.summaryTurn': {
    en: 'Moves this turn to another connection of the same participant.',
    'pt-BR': 'Move este turno para outra conexão do mesmo participante.',
  },
  'executions.reassign.summaryTurnSeq': {
    en: 'Moves this turn to another connection of the same participant, as dispatch #{seq}.',
    'pt-BR': 'Move este turno para outra conexão do mesmo participante, com despacho nº {seq}.',
  },
  'executions.reassign.summaryRequest': {
    en: 'Moves this request to another connection of the same participant.',
    'pt-BR': 'Move este pedido para outra conexão do mesmo participante.',
  },
  'executions.reassign.summaryRequestSeq': {
    en: 'Moves this request to another connection of the same participant, as dispatch #{seq}.',
    'pt-BR': 'Move este pedido para outra conexão do mesmo participante, com despacho nº {seq}.',
  },
  'executions.reassign.summaryTail': {
    en: "A late result from the previous connection is refused and stays in the history. Future requests follow the room's route.",
    'pt-BR':
      'Um resultado tardio da conexão anterior é recusado e fica no histórico. Pedidos futuros seguem a rota da sala.',
  },
  'executions.reassign.connection': { en: 'New connection', 'pt-BR': 'Nova conexão' },
  'executions.reassign.chooseConnection': { en: 'Choose the connection', 'pt-BR': 'Escolha a conexão' },
  'executions.reassign.uncertain': {
    en: 'Notice being sent or uncertain on the previous connection',
    'pt-BR': 'Aviso em envio ou incerto na conexão anterior',
  },
  'executions.reassign.noDecision': { en: 'No decision for now', 'pt-BR': 'Sem decisão por enquanto' },
  'executions.reassign.abandon': { en: 'Abandon', 'pt-BR': 'Abandonar' },
  'executions.reassign.keep': { en: 'Keep', 'pt-BR': 'Manter' },
  'executions.reassign.uncertainHint': {
    en: 'Decide only when the previous connection still has a notice for this job being sent or uncertain. Abandon: it no longer delivers that notice. Keep: reconcile later in Deliveries.',
    'pt-BR':
      'Só é preciso decidir quando a conexão anterior ainda tem um aviso deste trabalho em envio ou incerto. Abandonar: ela não entrega mais esse aviso. Manter: reconciliar depois em Entregas.',
  },
  'executions.reassign.duplicate': {
    en: 'The execution was already on this connection.',
    'pt-BR': 'A execução já estava nesta conexão.',
  },
  'executions.reassign.duplicateSeq': {
    en: 'The execution was already on this connection (dispatch #{seq}).',
    'pt-BR': 'A execução já estava nesta conexão (despacho nº {seq}).',
  },
  'executions.reassign.done': {
    en: 'Execution reassigned. The previous connection no longer publishes in this job.',
    'pt-BR': 'Execução reassociada. A conexão anterior não publica mais neste trabalho.',
  },
  'executions.reassign.doneSeq': {
    en: 'Execution reassigned (dispatch #{seq}). The previous connection no longer publishes in this job.',
    'pt-BR': 'Execução reassociada (despacho nº {seq}). A conexão anterior não publica mais neste trabalho.',
  },
  'executions.reassign.abandoned': {
    en: {
      one: '{count} delivery being sent or uncertain was abandoned.',
      other: '{count} deliveries being sent or uncertain were abandoned.',
    },
    'pt-BR': {
      one: '{count} entrega em envio ou incerta foi abandonada.',
      other: '{count} entregas em envio ou incertas foram abandonadas.',
    },
  },
  'executions.reopen.limit': {
    en: 'This request has already been reopened {limit} times.',
    'pt-BR': 'Este pedido já foi reaberto {limit} vezes.',
  },
  'executions.reopen.title': { en: 'Reopen execution', 'pt-BR': 'Reabrir execução' },
  'executions.reopen.summaryInterrupted': {
    en: 'The interrupted execution goes back to the queue.',
    'pt-BR': 'A execução interrompida volta para a fila.',
  },
  'executions.reopen.summaryInterruptedSeq': {
    en: 'The interrupted execution goes back to the queue as dispatch #{seq}.',
    'pt-BR': 'A execução interrompida volta para a fila com despacho nº {seq}.',
  },
  'executions.reopen.summaryFailed': {
    en: 'The failed execution goes back to the queue.',
    'pt-BR': 'A execução que falhou volta para a fila.',
  },
  'executions.reopen.summaryFailedSeq': {
    en: 'The failed execution goes back to the queue as dispatch #{seq}.',
    'pt-BR': 'A execução que falhou volta para a fila com despacho nº {seq}.',
  },
  'executions.reopen.summaryTail': {
    en: 'Reopens used: {used} of {limit}. The previous error stays in the history; there is no automatic reopening.',
    'pt-BR': 'Reaberturas usadas: {used} de {limit}. O erro anterior fica no histórico; não há reabertura automática.',
  },
  'executions.reopen.done': { en: 'Execution reopened.', 'pt-BR': 'Execução reaberta.' },
  'executions.reopen.doneSeq': {
    en: 'Execution reopened (dispatch #{seq}).',
    'pt-BR': 'Execução reaberta (despacho nº {seq}).',
  },
  'executions.cancel.eyebrow': { en: 'REPLY REQUEST', 'pt-BR': 'PEDIDO DE RESPOSTA' },
  'executions.cancel.title': { en: 'Cancel request to {name}', 'pt-BR': 'Cancelar pedido a {name}' },
  'executions.cancel.summaryRunning': {
    en: 'The execution in progress is interrupted and publishes no reply.',
    'pt-BR': 'A execução em andamento é interrompida e não publica resposta.',
  },
  'executions.cancel.summaryPending': {
    en: 'The request is no longer dispatched.',
    'pt-BR': 'O pedido deixa de ser despachado.',
  },
  'executions.cancel.summaryTail': {
    en: 'It ends as cancelled, and the recipient and the author see the reason.',
    'pt-BR': 'Ele sai como cancelado, e o destinatário e o autor veem o motivo.',
  },
  'executions.cancel.reasonHint': { en: 'The recipient sees this text.', 'pt-BR': 'O destinatário vê este texto.' },
  'executions.cancel.confirm': {
    en: 'Close this request without a reply',
    'pt-BR': 'Encerrar este pedido sem resposta',
  },
  'executions.cancel.alreadyClosed': {
    en: 'The request was already closed ({state}).',
    'pt-BR': 'O pedido já estava encerrado ({state}).',
  },
  'executions.cancel.stateUnknown': { en: 'state not reported', 'pt-BR': 'estado não informado' },
  'executions.cancel.duplicate': {
    en: 'The request was already cancelled.',
    'pt-BR': 'O pedido já estava cancelado.',
  },
  'executions.cancel.done': { en: 'Request cancelled.', 'pt-BR': 'Pedido cancelado.' },
});
