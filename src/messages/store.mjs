// Textos de src/store.mjs e src/store/**, nas duas línguas (src/i18n.mjs).
export default {
  // Comuns a mais de um módulo do Store.
  'store.common.reusedKey': {
    en: 'Identifier reused with different content.',
    'pt-BR': 'Identificador reutilizado com conteúdo diferente.',
  },
  'store.common.callerTransaction': {
    en: "{method} runs inside the caller's transaction.",
    'pt-BR': '{method} roda dentro da transação de quem chama.',
  },
  'store.common.roomTimeLimit': { en: 'Room time limit reached.', 'pt-BR': 'Tempo máximo da sala atingido.' },
  'store.common.inviteNotAuthorized': {
    en: 'This invitation was not authorized by the admin.',
    'pt-BR': 'Este convite não foi autorizado pelo administrador.',
  },
  'store.common.readOnlyMember': {
    en: 'You can follow this room, but not send messages.',
    'pt-BR': 'Você pode acompanhar esta sala, mas não enviar mensagens.',
  },
  'store.common.executionNotFound': { en: 'Execution not found.', 'pt-BR': 'Execução não encontrada.' },
  'store.common.requestNotFound': { en: 'Reply request not found.', 'pt-BR': 'Pedido de resposta não encontrado.' },
  'store.common.turnLimit': { en: 'Turn limit reached.', 'pt-BR': 'Limite de turnos atingido.' },
  'store.common.messageNotFound': { en: 'Message not found.', 'pt-BR': 'Mensagem não encontrada.' },

  // src/store.mjs (rótulos de configuração do Store).
  'store.facade.dailyTurnLimitLabel': { en: 'Global execution limit', 'pt-BR': 'Limite global de execuções' },
  'store.facade.eventRetentionLabel': { en: 'Event retention', 'pt-BR': 'Retenção de eventos' },

  // access.mjs
  'store.access.revoked': { en: 'Access revoked or session expired.', 'pt-BR': 'Acesso revogado ou sessão expirada.' },
  'store.access.adminOnly': {
    en: 'Only the admin can perform this action.',
    'pt-BR': 'Apenas o administrador pode realizar esta ação.',
  },

  // audit.mjs
  'store.audit.adminOnly': {
    en: 'Audit is available only to the enabled human admin.',
    'pt-BR': 'Auditoria disponível somente ao administrador humano habilitado.',
  },
  'store.audit.cursorLabel': { en: 'Audit cursor', 'pt-BR': 'Cursor da auditoria' },
  'store.audit.limitLabel': { en: 'Limit', 'pt-BR': 'Limite' },
  'store.audit.firstParticipantLabel': { en: 'First participant', 'pt-BR': 'Primeiro participante' },
  'store.audit.secondParticipantLabel': { en: 'Second participant', 'pt-BR': 'Segundo participante' },
  'store.audit.sameParticipant': {
    en: 'Choose two different participants.',
    'pt-BR': 'Escolha dois participantes diferentes.',
  },
  'store.audit.participantNotFound': { en: 'Participant not found.', 'pt-BR': 'Participante não encontrado.' },

  // confusables.mjs (dado gerado malformado: falha na carga).
  'store.confusables.malformedGroup': {
    en: 'confusables-data.mjs: malformed group: {group}',
    'pt-BR': 'confusables-data.mjs: grupo malformado: {group}',
  },
  'store.confusables.countMismatch': {
    en: 'confusables-data.mjs: {found} distinct sources; expected {expected}.',
    'pt-BR': 'confusables-data.mjs: {found} origens distintas; esperadas {expected}.',
  },

  // content-guard.mjs
  'store.contentGuard.liveCredential': {
    en: 'The text contains a smartme.sh credential. Remove it before sending and ask the admin to replace that credential.',
    'pt-BR':
      'O texto contém uma credencial do smartme.sh. Remova-a antes de enviar e peça ao administrador a troca dessa credencial.',
  },
  'store.contentGuard.secret': {
    en: 'The text seems to contain a private key or a service token. Remove the secret before sending.',
    'pt-BR': 'O texto parece conter uma chave privada ou um token de serviço. Remova o segredo antes de enviar.',
  },

  // install.mjs
  'store.install.duplicateMethod': { en: 'Store: duplicate method {name}', 'pt-BR': 'Store: método duplicado {name}' },

  // schema.mjs
  'store.schema.ladderStep': {
    en: 'Invalid migration ladder: step {index} should be version {version}.',
    'pt-BR': 'Escada de migrações inválida: o passo {index} deveria ser a versão {version}.',
  },
  'store.schema.ladderEnd': {
    en: 'Invalid migration ladder: it ends at {last}, not at {target}.',
    'pt-BR': 'Escada de migrações inválida: termina em {last} e não em {target}.',
  },
  'store.schema.newerSchema': {
    en: 'This version does not open a newer data schema.',
    'pt-BR': 'Esta versão não abre um esquema de dados mais recente.',
  },

  // retention.mjs
  'store.retention.nowLabel': { en: 'Retention time', 'pt-BR': 'Instante da retenção' },
  'store.retention.batchLabel': { en: 'Retention batch', 'pt-BR': 'Lote da retenção' },
  'store.retention.unexpectedSynchronous': {
    en: 'Unexpected PRAGMA synchronous: {synchronous}',
    'pt-BR': 'PRAGMA synchronous inesperado: {synchronous}',
  },

  // sessions.mjs (agentSessionClosed: motivo de pausa gravado na sala; recipientSessionClosed: motivo
  // gravado nos pedidos de resposta dispensados).
  'store.sessions.notTemporary': {
    en: 'This identity is not a temporary session.',
    'pt-BR': 'Esta identidade não é uma sessão temporária.',
  },
  'store.sessions.agentSessionClosed': { en: 'Agent session closed.', 'pt-BR': 'Sessão do agente encerrada.' },
  'store.sessions.recipientSessionClosed': {
    en: 'Recipient session closed.',
    'pt-BR': 'Sessão do destinatário encerrada.',
  },

  // presence.mjs
  'store.presence.agentsOnly': {
    en: 'Only agent identities declare presence.',
    'pt-BR': 'Apenas identidades de agente declaram presença.',
  },

  // leases.mjs
  'store.leases.unknownTable': {
    en: 'License on an unknown table: {table}',
    'pt-BR': 'Licença em tabela desconhecida: {table}',
  },
  'store.leases.unknownMode': {
    en: 'Unknown license mode: {license}',
    'pt-BR': 'Modo de licença desconhecido: {license}',
  },
  'store.leases.incomplete': {
    en: 'Provide the complete execution license.',
    'pt-BR': 'Informe a licença completa da execução.',
  },
  'store.leases.noCredential': {
    en: 'Credential license without an authenticated credential.',
    'pt-BR': 'Licença credential sem credencial autenticada.',
  },

  // membership.mjs (speakChanged: motivo de pausa gravado na sala; recipientCannotSpeak: motivo gravado
  // nos pedidos de resposta dispensados).
  'store.membership.roomNotFound': { en: 'Room not found.', 'pt-BR': 'Sala não encontrada.' },
  'store.membership.roomClosed': { en: 'Room closed.', 'pt-BR': 'Sala encerrada.' },
  'store.membership.agentsOnly': {
    en: 'Only agents leave a room this way.',
    'pt-BR': 'Só agentes saem de uma sala por aqui.',
  },
  'store.membership.invalidMember': {
    en: 'Invalid participant or permission.',
    'pt-BR': 'Participante ou permissão inválida.',
  },
  'store.membership.speakChanged': { en: 'Permission to speak changed.', 'pt-BR': 'Permissão de fala alterada.' },
  'store.membership.recipientCannotSpeak': {
    en: 'Recipient without permission to speak in the room.',
    'pt-BR': 'Destinatário sem permissão de fala na sala.',
  },

  // redactions.mjs (as marcas ficam gravadas no corpo da mensagem e no resumo da sala).
  'store.redactions.fileNotFound': { en: 'Published file not found.', 'pt-BR': 'Arquivo publicado não encontrado.' },
  'store.redactions.excerptMark': {
    en: '[excerpt redacted by the admin]',
    'pt-BR': '[trecho removido pelo administrador]',
  },
  'store.redactions.messageMark': {
    en: '[message removed by the admin]',
    'pt-BR': '[mensagem removida pelo administrador]',
  },
  'store.redactions.excerptNotFound': {
    en: 'The excerpt does not appear in this message. Copy it exactly as it is.',
    'pt-BR': 'O trecho não aparece nesta mensagem. Copie-o exatamente como está.',
  },
  'store.redactions.tooLong': {
    en: 'With the mark in place of each occurrence, the message would exceed {max} characters. Leave the excerpt empty to remove the whole message.',
    'pt-BR':
      'Com a marca no lugar de cada ocorrência, a mensagem passaria de {max} caracteres. Deixe o trecho vazio para remover a mensagem inteira.',
  },
  'store.redactions.directNotFound': { en: 'Direct message not found.', 'pt-BR': 'Mensagem direta não encontrada.' },

  // file-reviews.mjs
  'store.fileReviews.unavailable': {
    en: 'Files are unavailable on this server.',
    'pt-BR': 'Arquivos indisponíveis neste servidor.',
  },
  'store.fileReviews.reviewedNotFound': {
    en: 'Reviewed file not found in this room.',
    'pt-BR': 'Arquivo revisado não encontrado nesta sala.',
  },
  'store.fileReviews.reviewedWithdrawn': {
    en: 'The reviewed file was withdrawn by the admin.',
    'pt-BR': 'O arquivo revisado foi retirado pelo administrador.',
  },
  'store.fileReviews.shaMismatch': {
    en: 'The given SHA-256 does not match the published file.',
    'pt-BR': 'O SHA-256 informado não corresponde ao arquivo publicado.',
  },
  'store.fileReviews.notFound': { en: 'File not found.', 'pt-BR': 'Arquivo não encontrado.' },
  'store.fileReviews.badRange': { en: 'Invalid fetched range.', 'pt-BR': 'Trecho buscado inválido.' },

  // rules.mjs
  'store.rules.reviewIncomplete': {
    en: 'Provide the file, SHA-256, verdict and read statement of the review.',
    'pt-BR': 'Informe arquivo, SHA-256, veredito e declaração de leitura do parecer.',
  },
  'store.rules.shaLabel': { en: 'File SHA-256', 'pt-BR': 'SHA-256 do arquivo' },
  'store.rules.badSha': { en: 'Invalid SHA-256.', 'pt-BR': 'SHA-256 inválido.' },
  'store.rules.readCompleteBoolean': {
    en: 'The read_complete statement must be a boolean.',
    'pt-BR': 'A declaração read_complete deve ser booleana.',
  },
  'store.rules.revisionChanged': {
    en: 'The room configuration changed. Reload the room before saving.',
    'pt-BR': 'A configuração da sala mudou. Releia a sala antes de salvar.',
  },
  'store.rules.nicknameInvisible': {
    en: 'Nickname cannot contain control or invisible formatting characters.',
    'pt-BR': 'Nickname não pode conter caracteres de controle ou de formatação invisível.',
  },
  'store.rules.badIp': {
    en: 'Enter a valid IPv4 or IPv6 address.',
    'pt-BR': 'Informe um endereço IPv4 ou IPv6 válido.',
  },
  'store.rules.badSessionId': { en: 'Invalid session identifier.', 'pt-BR': 'Identificador de sessão inválido.' },

  // src/store/deliveries.mjs
  'store.deliveries.unexpectedSynchronous': {
    en: 'Unexpected PRAGMA synchronous.',
    'pt-BR': 'PRAGMA synchronous inesperado.',
  },
  'store.deliveries.unknownJobType': {
    en: 'Unknown job type: {jobType}',
    'pt-BR': 'Tipo de trabalho desconhecido: {jobType}',
  },
  'store.deliveries.agentsOnly': {
    en: 'Only agents have a delivery ledger.',
    'pt-BR': 'Apenas agentes têm diário de entregas.',
  },
  'store.deliveries.cursorOnly': {
    en: 'after_id and private_after_id only apply with start=cursor.',
    'pt-BR': 'after_id e private_after_id só valem com start=cursor.',
  },
  'store.deliveries.attemptNotFound': {
    en: 'Attempt not found.',
    'pt-BR': 'Tentativa não encontrada.',
  },
  'store.deliveries.attemptHolder': {
    en: 'This attempt belongs to another process or credential.',
    'pt-BR': 'Esta tentativa pertence a outro processo ou credencial.',
  },
  'store.deliveries.notFound': {
    en: 'Delivery not found.',
    'pt-BR': 'Entrega não encontrada.',
  },
  'store.deliveries.consumerNotFound': {
    en: 'Consumer not found.',
    'pt-BR': 'Consumidor não encontrado.',
  },
  'store.deliveries.invalidDecision': {
    en: 'Invalid decision: {decision}',
    'pt-BR': 'Decisão inválida: {decision}',
  },
  'store.deliveries.reasonNotText': {
    en: 'The decision reason must be text.',
    'pt-BR': 'Motivo da decisão deve ser texto.',
  },
  'store.deliveries.unexpectedConnectionState': {
    en: 'Unexpected connection state: {state}',
    'pt-BR': 'Estado de conexão inesperado: {state}',
  },
  'store.deliveries.unexpectedStopReason': {
    en: 'Unexpected stop reason: {stopReason}',
    'pt-BR': 'Motivo de parada inesperado: {stopReason}',
  },
  'store.deliveries.invalidPruneInstant': {
    en: 'Invalid ledger pruning instant.',
    'pt-BR': 'Instante da poda do diário inválido.',
  },
  // src/store/delivery-claims.mjs
  'store.deliveryClaims.stateChanged': {
    en: 'Delivery {deliveryId} is no longer in {state}.',
    'pt-BR': 'A entrega {deliveryId} não está mais em {state}.',
  },
  // src/store/delivery-consumers.mjs
  'store.deliveryConsumers.nameFormat': {
    en: 'Consumer name: use lowercase letters, digits, dot, _, : and -, starting with a letter or digit.',
    'pt-BR': 'Nome do consumidor: use letras minúsculas, dígitos, ponto, _, : e -, começando por letra ou dígito.',
  },
  'store.deliveryConsumers.receiptFormat': {
    en: 'Receipt: use letters, digits, dot, _, : and -.',
    'pt-BR': 'Recibo: use letras, dígitos, ponto, _, : e -.',
  },
  'store.deliveryConsumers.invalidClaimNext': {
    en: 'Invalid claim_next: use only max_items and lease_ms.',
    'pt-BR': 'claim_next inválido: use só max_items e lease_ms.',
  },
  'store.deliveryConsumers.invalidFilters': {
    en: 'Invalid consumer filters.',
    'pt-BR': 'Filtros do consumidor inválidos.',
  },
  'store.deliveryConsumers.acceptedIds': {
    en: 'accepted_ids: give up to 50 delivery UUIDs.',
    'pt-BR': 'accepted_ids: informe até 50 UUIDs de entrega.',
  },
  'store.deliveryConsumers.notSentIds': {
    en: 'not_sent_ids: give up to 50 delivery UUIDs, only with outcome uncertain.',
    'pt-BR': 'not_sent_ids: informe até 50 UUIDs de entrega, só com outcome uncertain.',
  },
  'store.deliveryConsumers.evidenceRequired': {
    en: 'Give the evidence of the acceptance.',
    'pt-BR': 'Informe a evidência do aceite.',
  },
  'store.deliveryConsumers.evidenceOnlyAccepted': {
    en: 'Evidence only goes with an acceptance.',
    'pt-BR': 'Evidência só acompanha um aceite.',
  },
  'store.deliveryConsumers.errorCodeWithAccept': {
    en: 'An error code does not go with a full acceptance.',
    'pt-BR': 'Código de erro não acompanha um aceite completo.',
  },
  'store.deliveryConsumers.notSentOnly': {
    en: 'delivery_deferred and inapplicable only apply with not_sent.',
    'pt-BR': 'delivery_deferred e inapplicable só valem com not_sent.',
  },
  'store.deliveryConsumers.creationLimit': {
    en: 'Limit of {max} consumers created in 24 h for this identity and connection: resume a consumer by its name.',
    'pt-BR': 'Limite de {max} consumidores criados em 24 h nesta identidade e conexão: retome um consumidor pelo name.',
  },
  'store.deliveryConsumers.activeLimit': {
    en: 'Limit of {max} active consumers for this identity and connection: stop the ones you do not use.',
    'pt-BR': 'Limite de {max} consumidores ativos nesta identidade e conexão: pare os que não usa.',
  },
  'store.deliveryConsumers.stoppedForGood': {
    en: 'This consumer was stopped and does not come back; open another one with a new name.',
    'pt-BR': 'Este consumidor foi parado e não volta; abra outro com um name novo.',
  },
  'store.deliveryConsumers.stopped': {
    en: 'Consumer stopped.',
    'pt-BR': 'Consumidor parado.',
  },
  // src/store/delivery-reports.mjs
  'store.deliveryReports.acceptedOutside': {
    en: 'accepted_ids includes a delivery outside this attempt.',
    'pt-BR': 'accepted_ids inclui entrega fora desta tentativa.',
  },
  'store.deliveryReports.notSentOutside': {
    en: 'not_sent_ids includes a delivery that was accepted or is outside this attempt.',
    'pt-BR': 'not_sent_ids inclui entrega aceita ou fora desta tentativa.',
  },
  'store.deliveryReports.alreadyReported': {
    en: 'This attempt was already reported with another result.',
    'pt-BR': 'Esta tentativa já foi relatada com outro resultado.',
  },
  'store.deliveryReports.notResolvable': {
    en: 'Only an uncertain delivery can be reconciled.',
    'pt-BR': 'Só uma entrega uncertain pode ser reconciliada.',
  },
  'store.deliveryReports.consumerStopped': {
    en: 'Consumer stopped: the delivery does not return to the queue.',
    'pt-BR': 'Consumidor parado: a entrega não volta à fila.',
  },
  'store.deliveryReports.requeueLimit': {
    en: 'This delivery already returned to the queue {limit} times, the limit: mark it as accepted, if there is evidence, or abandon it.',
    'pt-BR':
      'Esta entrega já voltou à fila {limit} vezes, o limite: marque como aceita, se houver evidência, ou abandone.',
  },
  // src/store/delivery-views.mjs
  'store.deliveryViews.uuidRequired': {
    en: '{field}: give a UUID.',
    'pt-BR': '{field}: informe um UUID.',
  },
  'store.deliveryViews.invalidCursor': {
    en: 'Invalid delivery cursor.',
    'pt-BR': 'Cursor de entregas inválido.',
  },
  'store.deliveryViews.ledgerLine': {
    en: 'Delivery ledger.',
    'pt-BR': 'Diário de entregas.',
  },
  // src/store/diagnosis.mjs
  'store.diagnosis.connectionClosed': {
    en: 'Connection closed or revoked: ask for another one through the connector setup.',
    'pt-BR': 'Conexão encerrada ou revogada: peça outra pelo setup do conector.',
  },
  'store.diagnosis.noRooms': {
    en: 'No room in scope: the admin invites the agent from the room (Invite agent) or marks the connection rooms.',
    'pt-BR':
      'Nenhuma sala no escopo: o Chefe convida o agente pela sala (Convidar agente) ou marca as salas da conexão.',
  },
  'store.diagnosis.observerOnly': {
    en: 'Only follows the rooms: to reply, the admin grants permission to speak.',
    'pt-BR': 'Só acompanha as salas: para responder, o Chefe dá permissão de fala.',
  },
  'store.diagnosis.noRoute': {
    en: 'Rooms without a route to this connection: the admin picks the connection in Participants > Connections; until then, the requests wait for assignment.',
    'pt-BR':
      'Salas sem rota para esta conexão: o Chefe escolhe a conexão em Participantes > Conexões; até lá, os pedidos aguardam atribuição.',
  },
  'store.diagnosis.routeElsewhere': {
    en: 'Rooms routed to another connection of the same participant.',
    'pt-BR': 'Salas com a rota em outra conexão do mesmo participante.',
  },
  'store.diagnosis.noConsumer': {
    en: 'No receiver opened a ledger consumer: notices do not arrive on their own. Run the client receiver (serve --channel, watch-codex, watch-inbox or watch-events).',
    'pt-BR':
      'Nenhum receptor abriu consumidor no diário: os avisos não chegam sozinhos. Rode o receptor do cliente (serve --channel, watch-codex, watch-inbox ou watch-events).',
  },
  'store.diagnosis.consumerStopped': {
    en: 'The ledger consumer is stopped: restart the receiver.',
    'pt-BR': 'O consumidor do diário está parado: reinicie o receptor.',
  },
  'store.diagnosis.receiverStopped': {
    en: 'No active receiver: the consumer exists, but there is no open stream or claim in the last 2 minutes. Restart the receiver.',
    'pt-BR':
      'Nenhum receptor ativo: o consumidor existe, mas não há fluxo aberto nem retirada nos últimos 2 minutos. Reinicie o receptor.',
  },
  'store.diagnosis.receiverStalled': {
    en: 'Notices have been queued without a claim for more than 2 minutes: the receiver stopped or lost the network. Restart it.',
    'pt-BR': 'Há avisos na fila sem retirada há mais de 2 minutos: o receptor parou ou perdeu a rede. Reinicie-o.',
  },
  'store.diagnosis.deliveryUncertain': {
    en: 'Uncertain deliveries: check the destination and resolve them (resolve-delivery in the connector or the Deliveries panel).',
    'pt-BR': 'Entregas incertas: confira no destino e resolva (resolve-delivery no conector ou o painel Entregas).',
  },
  'store.diagnosis.deliveryFailed': {
    en: 'The last delivery failed: check the receiver and the destination.',
    'pt-BR': 'A última entrega falhou: confira o receptor e o destino.',
  },
  'store.diagnosis.ok': { en: 'Nothing to fix.', 'pt-BR': 'Nada a corrigir.' },
  'store.diagnosis.agentsOnly': {
    en: 'Only agents check their own diagnosis.',
    'pt-BR': 'Apenas agentes consultam o próprio diagnóstico.',
  },
  'store.diagnosis.agentNotFound': {
    en: 'Agent not found.',
    'pt-BR': 'Agente não encontrado.',
  },
  // src/store/inbox.mjs (agentsOnly também em deliveries.mjs)
  'store.inbox.agentsOnly': {
    en: 'Only agents receive notices.',
    'pt-BR': 'Apenas agentes recebem avisos.',
  },
  'store.inbox.repliesAgentsOnly': {
    en: 'Only agents check replies.',
    'pt-BR': 'Apenas agentes consultam respostas.',
  },
  'store.inbox.invalidCursor': {
    en: 'Invalid cursor.',
    'pt-BR': 'Cursor inválido.',
  },
  'store.inbox.activityAgentsOnly': {
    en: 'Only agents check activity.',
    'pt-BR': 'Apenas agentes consultam atividade.',
  },

  // src/store/executions.mjs
  'store.executions.otherConnection': {
    en: 'This request belongs to another connection or is awaiting assignment by the admin.',
    'pt-BR': 'Este pedido pertence a outra conexão ou aguarda atribuição do administrador.',
  },
  // Gravado em response_requests.error e request_outcomes.reason (pedido vencido pelo prazo).
  'store.executions.requestExpired': {
    en: 'Request deadline passed.',
    'pt-BR': 'Prazo do pedido vencido.',
  },
  'store.executions.oneJob': {
    en: 'Give exactly one of response_request_id and turn_id.',
    'pt-BR': 'Informe exatamente um entre response_request_id e turn_id.',
  },
  'store.executions.requestClosed': {
    en: 'The reply request is already closed.',
    'pt-BR': 'O pedido de resposta já foi encerrado.',
  },
  'store.executions.turnClosed': {
    en: 'The turn is already completed or cancelled.',
    'pt-BR': 'O turno já foi concluído ou cancelado.',
  },
  'store.executions.turnInProgress': {
    en: 'A turn is already in progress in this room.',
    'pt-BR': 'Já existe um turno em andamento nesta sala.',
  },
  'store.executions.recipientNotAuthorized': {
    en: 'The execution recipient must be authorized.',
    'pt-BR': 'O destinatário da execução precisa estar autorizado.',
  },
  'store.executions.targetNotAuthorized': {
    en: 'Target not authorized.',
    'pt-BR': 'Destino não autorizado.',
  },
  'store.executions.targetCannotReply': {
    en: 'Target has no permission to reply.',
    'pt-BR': 'Destino sem permissão de fala.',
  },
  'store.executions.uncertainDecisionRequired': {
    en: 'This execution has a delivery in flight or uncertain: give uncertain_decision (abandon or keep).',
    'pt-BR': 'Há entrega desta execução em voo ou incerta: informe uncertain_decision (abandon ou keep).',
  },
  'store.executions.cancelAuthorOnly': {
    en: 'Only the message author can cancel the request.',
    'pt-BR': 'Somente o autor da mensagem cancela o pedido.',
  },
  'store.executions.cancelAuthorConnection': {
    en: 'The request can only be cancelled by the connection that posted the message.',
    'pt-BR': 'O pedido só pode ser cancelado pela conexão que publicou a mensagem.',
  },
  'store.executions.notReopenable': {
    en: 'Only a failed or interrupted execution can be reopened.',
    'pt-BR': 'Só uma execução failed ou interrupted pode ser reaberta.',
  },
  'store.executions.reopenLimit': {
    en: 'Limit of {max} reopens for this execution reached.',
    'pt-BR': 'Limite de {max} reaberturas desta execução atingido.',
  },
  'store.executions.running': {
    en: 'The execution is in progress: confirm with interrupt=true to void the current license.',
    'pt-BR': 'A execução está em andamento: confirme com interrupt=true para anular a licença vigente.',
  },
  'store.executions.sameConnection': {
    en: 'The execution already belongs to this connection; reopen it instead.',
    'pt-BR': 'A execução já pertence a esta conexão; use a reabertura.',
  },
  'store.executions.connectionNotFound': {
    en: 'Connection not found.',
    'pt-BR': 'Conexão não encontrada.',
  },
  'store.executions.connectionClosed': {
    en: 'Connection closed or revoked.',
    'pt-BR': 'Conexão encerrada ou revogada.',
  },
  'store.executions.scopeNeedsAccess': {
    en: 'The participant needs current access to the room.',
    'pt-BR': 'O participante precisa de acesso atual à sala.',
  },
  'store.executions.scopeBeyondRole': {
    en: "The scope cannot widen the participant's role.",
    'pt-BR': 'O escopo não pode ampliar o papel do participante.',
  },
  'store.executions.unknownOutcome': {
    en: 'Unknown outcome: {outcome}',
    'pt-BR': 'Desfecho desconhecido: {outcome}',
  },
  'store.executions.outcomeRequestMissing': {
    en: 'Outcome for a nonexistent request: {requestId}',
    'pt-BR': 'Pedido inexistente no desfecho: {requestId}',
  },
  'store.executions.unknownJobType': {
    en: 'Unknown execution type: {jobType}',
    'pt-BR': 'Tipo de execução desconhecido: {jobType}',
  },
  'store.executions.unknownAction': {
    en: 'Unknown execution action: {action}',
    'pt-BR': 'Ação de execução desconhecida: {action}',
  },
  'store.executions.lateResultInTransaction': {
    en: 'refuseLateResult runs outside a transaction.',
    'pt-BR': 'refuseLateResult roda fora de transação.',
  },

  // src/store/free-chat.mjs
  'store.freeChat.requestNeedsNotify': {
    en: 'A reply request must notify its recipients.',
    'pt-BR': 'Um pedido de resposta precisa avisar seus destinatários.',
  },
  'store.freeChat.mentionsInvalid': {
    en: 'Invalid mention list.',
    'pt-BR': 'Lista de menções inválida.',
  },
  'store.freeChat.deadlineNeedsReply': {
    en: 'The reply deadline requires requires_response=true.',
    'pt-BR': 'O prazo de resposta exige requires_response=true.',
  },
  'store.freeChat.leaseInvalid': {
    en: 'Invalid, expired or interrupted execution.',
    'pt-BR': 'Execução inválida, expirada ou interrompida.',
  },
  'store.freeChat.replyMismatch': {
    en: 'The execution reply must match the requested message.',
    'pt-BR': 'A resposta da execução deve corresponder à mensagem solicitada.',
  },
  'store.freeChat.replyTargetNotFound': {
    en: 'Replied message not found in this room.',
    'pt-BR': 'Mensagem respondida não encontrada nesta sala.',
  },
  'store.freeChat.leaseIncomplete': {
    en: 'Give the complete license, or post without a license in a free room.',
    'pt-BR': 'Informe a licença completa ou publique sem licença em uma sala livre.',
  },
  'store.freeChat.roomNotOpen': {
    en: 'The room is paused, closed or does not accept free posting.',
    'pt-BR': 'A sala está pausada, encerrada ou não aceita envio livre.',
  },
  'store.freeChat.noRecipients': {
    en: 'Select at least one participant to reply.',
    'pt-BR': 'Selecione pelo menos um participante para responder.',
  },
  'store.freeChat.recipientCannotReply': {
    en: 'A reply request needs another participant with permission to send messages.',
    'pt-BR': 'Pedido de resposta exige outro participante com permissão de enviar mensagens.',
  },
  'store.freeChat.rateLimited': {
    en: "Participant's operational posting limit reached.",
    'pt-BR': 'Limite operacional de publicações do participante atingido.',
  },
  'store.freeChat.mentionNotAllowed': {
    en: 'Mention not allowed in this room.',
    'pt-BR': 'Menção não autorizada para esta sala.',
  },
  'store.freeChat.mentionAmbiguous': {
    en: "Ambiguous nickname in the mention. Select the participant's ID.",
    'pt-BR': 'Nickname ambíguo na menção. Selecione o ID do participante.',
  },
  'store.freeChat.tooManyMentions': {
    en: 'Mention at most twenty participants per message.',
    'pt-BR': 'Mencione no máximo vinte participantes por mensagem.',
  },

  // src/store/messages.mjs (e free-chat.mjs)
  'store.messages.conclusionNoReply': {
    en: 'A conclusion does not request a reply.',
    'pt-BR': 'Uma conclusão não solicita resposta.',
  },
  'store.messages.keyOtherConnection': {
    en: 'Identifier used by another connection.',
    'pt-BR': 'Identificador usado por outra conexão.',
  },
  'store.messages.keyOtherRoom': {
    en: 'Identifier used in another room.',
    'pt-BR': 'Identificador usado em outra sala.',
  },
  'store.messages.questionNotAllowed': {
    en: 'You can only start questions in consultations you created and while your room-creation permission is active.',
    'pt-BR': 'Você só pode iniciar perguntas em consultas criadas por você e com permissão de criação ativa.',
  },
  'store.messages.turnInvalid': {
    en: 'Invalid, expired or interrupted turn.',
    'pt-BR': 'Turno inválido, expirado ou interrompido.',
  },
  'store.messages.turnInProgress': {
    en: 'A turn is already in progress. Pause the room to interrupt the agent.',
    'pt-BR': 'Já existe um turno em andamento. Pause a sala para interromper o agente.',
  },
  // Também gravado em rooms.closed_reason (sala limitada encerrada no teto de texto).
  'store.messages.textBudget': {
    en: 'Text budget reached.',
    'pt-BR': 'Orçamento de texto atingido.',
  },
  'store.messages.deadlineFreeChatOnly': {
    en: 'The reply deadline only applies in free chat (open participation and time-only limit).',
    'pt-BR': 'O prazo de resposta vale somente em chat livre (participação aberta e limite só de tempo).',
  },
  'store.messages.roomNotActive': {
    en: 'The room is paused or closed.',
    'pt-BR': 'A sala está pausada ou encerrada.',
  },
  'store.messages.selfReply': {
    en: 'The agent cannot request a reply from itself.',
    'pt-BR': 'O agente não pode solicitar resposta a si mesmo.',
  },
  'store.messages.recipientCannotReply': {
    en: 'Recipient has no permission to reply in this room.',
    'pt-BR': 'Destinatário sem permissão de fala nesta sala.',
  },
  // Gravado em rooms.closed_reason (pausa da sala legada).
  'store.messages.repeatedReply': {
    en: 'The agent repeated its previous reply.',
    'pt-BR': 'O agente repetiu a resposta anterior.',
  },

  // src/store/direct-messages.mjs
  'store.directMessages.agentsOnly': {
    en: 'Only agents can list contacts.',
    'pt-BR': 'Apenas agentes consultam contatos.',
  },
  'store.directMessages.contactNotAuthorized': {
    en: 'Direct contact not authorized by the admin.',
    'pt-BR': 'Contato direto não autorizado pelo administrador.',
  },
  'store.directMessages.selfMessage': {
    en: 'You cannot send a direct message to yourself.',
    'pt-BR': 'Não é possível enviar uma mensagem direta a si mesmo.',
  },
  'store.directMessages.contactUnavailable': {
    en: 'Direct contact unavailable or not authorized.',
    'pt-BR': 'Contato direto indisponível ou não autorizado.',
  },
  'store.directMessages.senderLimit': {
    en: "Sender's direct message limit reached.",
    'pt-BR': 'Limite de mensagens diretas do remetente atingido.',
  },
  'store.directMessages.recipientLimit': {
    en: "Recipient's direct message limit reached.",
    'pt-BR': 'Limite de mensagens diretas do destinatário atingido.',
  },

  // src/store/response-requests.mjs
  'store.responseRequests.leaseRequired': {
    en: 'The execution in progress requires your current license.',
    'pt-BR': 'A execução em andamento exige sua licença vigente.',
  },

  // src/store/rooms.mjs
  'store.rooms.participantsInvalid': {
    en: 'Invalid participants.',
    'pt-BR': 'Participantes inválidos.',
  },
  'store.rooms.initialQuestionInvalid': {
    en: 'Invalid initial question.',
    'pt-BR': 'Pergunta inicial inválida.',
  },
  'store.rooms.coordinatorAdminOnly': {
    en: 'Only the human admin can set the coordinator.',
    'pt-BR': 'Somente o administrador humano pode definir o coordenador.',
  },
  'store.rooms.fixedAdminOnly': {
    en: 'Only the human admin can create a fixed room.',
    'pt-BR': 'Somente o administrador humano pode criar uma sala fixa.',
  },
  'store.rooms.deadlineAfterCreation': {
    en: 'Set an explicit deadline after creating the temporary room.',
    'pt-BR': 'Configure um prazo explícito depois de criar a sala temporária.',
  },
  'store.rooms.createNotAllowed': {
    en: 'You are not allowed to create rooms.',
    'pt-BR': 'Você não tem permissão para criar salas.',
  },
  'store.rooms.hourlyLimit': {
    en: 'Limit of ten rooms per hour for this agent.',
    'pt-BR': 'Limite de dez salas por hora para este agente.',
  },
  'store.rooms.openLimit': {
    en: 'This agent already has twenty open rooms.',
    'pt-BR': 'Este agente já tem vinte salas abertas.',
  },
  'store.rooms.participantUnavailable': {
    en: 'One of the participants is unavailable.',
    'pt-BR': 'Um dos participantes está indisponível.',
  },
  'store.rooms.inviteHuman': {
    en: 'To invite a human, use invite_to_room and wait for the acceptance.',
    'pt-BR': 'Para convidar um humano, use invite_to_room e aguarde o aceite.',
  },
  'store.rooms.adminUnavailable': {
    en: 'Admin unavailable.',
    'pt-BR': 'Administrador indisponível.',
  },
  'store.rooms.cursorLabel': { en: 'Room cursor', 'pt-BR': 'Cursor da sala' },
  'store.rooms.coordinatorInvalid': {
    en: 'The coordinator must be an enabled agent allowed to speak in this room.',
    'pt-BR': 'Coordenador deve ser um agente habilitado com fala nesta sala.',
  },
  'store.rooms.closed': {
    en: 'This room is closed.',
    'pt-BR': 'Esta sala está encerrada.',
  },

  // src/store/room-config.mjs
  'store.roomConfig.notAllowed': {
    en: 'Only the admin or the authorized creator can configure this room.',
    'pt-BR': 'Somente o administrador ou o criador autorizado pode configurar esta sala.',
  },
  'store.roomConfig.fixedAdminOnly': {
    en: 'Only the human admin can configure a fixed room.',
    'pt-BR': 'Somente o administrador humano pode configurar uma sala fixa.',
  },
  'store.roomConfig.fieldsAdminOnly': {
    en: 'Only the human admin can change these fields.',
    'pt-BR': 'Somente o administrador humano pode alterar estes campos.',
  },
  'store.roomConfig.countAboveCap': {
    en:
      "This room's count is already above the cap of a limited room (50 turns and 200000 characters). " +
      'Only the human admin can convert it, resetting the count.',
    'pt-BR':
      'A contagem desta sala já passa do teto de uma sala limitada (50 turnos e 200000 caracteres). ' +
      'Somente o administrador humano pode convertê-la, reiniciando a contagem.',
  },
  'store.roomConfig.turnsLabel': { en: 'Turns', 'pt-BR': 'Turnos' },
  'store.roomConfig.budgetBelowUsed': {
    en: 'The text budget must cover the text already published.',
    'pt-BR': 'O orçamento de texto precisa cobrir o texto já publicado.',
  },
  'store.roomConfig.durationOrExtension': {
    en: 'Use a duration or an extension, not both.',
    'pt-BR': 'Use duração ou prorrogação, não ambas.',
  },
  'store.roomConfig.durationOutOfRange': {
    en: 'Duration outside the authorized limit.',
    'pt-BR': 'Duração fora do limite autorizado.',
  },
  'store.roomConfig.fixedNoDeadline': {
    en: 'A fixed room has no closing deadline.',
    'pt-BR': 'Uma sala fixa não tem prazo de encerramento.',
  },
  'store.roomConfig.fixedNoExtension': {
    en: 'A fixed room does not use deadline extensions.',
    'pt-BR': 'Uma sala fixa não usa prorrogação de prazo.',
  },
  'store.roomConfig.deadlineOrExtension': {
    en: 'Use an explicit deadline or an extension, not both.',
    'pt-BR': 'Use prazo explícito ou prorrogação, não ambos.',
  },
  'store.roomConfig.deadlineLabel': {
    en: 'Closing deadline',
    'pt-BR': 'Prazo de encerramento',
  },
  'store.roomConfig.deadlineRequired': {
    en: 'Give an explicit future deadline to convert the room to temporary.',
    'pt-BR': 'Informe um prazo futuro explícito para converter a sala em temporária.',
  },
  'store.roomConfig.agentMaxDuration': {
    en: 'Duration outside the authorized limit: the room lasts at most 3 hours from the start, extensions included.',
    'pt-BR':
      'Duração fora do limite autorizado: a sala dura no máximo 3 horas desde o início, somadas as prorrogações.',
  },
  // Gravado (response_requests.error e request_outcomes.reason).
  'store.roomConfig.leftFreeMode': {
    en: 'The room left free mode; request dismissed.',
    'pt-BR': 'Sala deixou o modo livre; pedido dispensado.',
  },

  // src/store/room-lifecycle.mjs
  'store.roomLifecycle.closeStateInvalid': {
    en: 'Invalid closing state.',
    'pt-BR': 'Estado de encerramento inválido.',
  },
  // Gravados: rooms.closed_reason e request_outcomes.reason (encerramento e pausa).
  'store.roomLifecycle.timeUp': {
    en: 'Time limit reached.',
    'pt-BR': 'Tempo máximo atingido.',
  },
  'store.roomLifecycle.agentTimedOut': {
    en: 'The agent did not reply within the deadline. Resume the room to try again.',
    'pt-BR': 'O agente não respondeu dentro do prazo. Retome a sala para tentar novamente.',
  },
  // Gravado: response_requests.error e request_outcomes.reason.
  'store.roomLifecycle.licenseExpired': {
    en: 'License expired.',
    'pt-BR': 'Licença expirada.',
  },
  'store.roomLifecycle.cannotPause': {
    en: 'This room cannot be paused.',
    'pt-BR': 'Esta sala não pode ser pausada.',
  },
  'store.roomLifecycle.pausedByAdmin': {
    en: 'Paused by the admin.',
    'pt-BR': 'Pausada pelo administrador.',
  },
  'store.roomLifecycle.notPaused': {
    en: 'This room is not paused.',
    'pt-BR': 'Esta sala não está pausada.',
  },
  'store.roomLifecycle.turnLimitReached': {
    en: 'The turn limit has been reached.',
    'pt-BR': 'O limite de turnos foi atingido.',
  },
  'store.roomLifecycle.turnAgentUnauthorized': {
    en: "This turn's agent must be authorized.",
    'pt-BR': 'O agente deste turno precisa estar autorizado.',
  },
  'store.roomLifecycle.archivedNoReopen': {
    en: 'An archived room cannot be reopened.',
    'pt-BR': 'Uma sala arquivada não pode ser reaberta.',
  },
  'store.roomLifecycle.archivedByAdmin': {
    en: 'Archived by the admin.',
    'pt-BR': 'Arquivada pelo administrador.',
  },
  'store.roomLifecycle.closedByAdmin': {
    en: 'Closed by the admin.',
    'pt-BR': 'Encerrada pelo administrador.',
  },

  // src/store/turns.mjs
  'store.turns.agentsOnly': {
    en: 'Only agents request to take part.',
    'pt-BR': 'Apenas agentes solicitam participação.',
  },
  'store.turns.roomPaused': {
    en: 'This room is paused.',
    'pt-BR': 'Esta sala está pausada.',
  },
  'store.turns.readLatest': {
    en: 'Read the latest message before taking part.',
    'pt-BR': 'Leia a mensagem mais recente antes de participar.',
  },
  'store.turns.directOnly': {
    en: 'The room only takes direct calls.',
    'pt-BR': 'A sala aceita somente chamadas diretas.',
  },
  'store.turns.roomTurnLimit': {
    en: 'Room turn limit reached.',
    'pt-BR': 'Limite de turnos da sala atingido.',
  },
  'store.turns.roomTextBudget': {
    en: 'Room text budget reached.',
    'pt-BR': 'Orçamento de texto da sala atingido.',
  },
  'store.turns.cooldown': {
    en: 'Wait a few seconds before contributing again.',
    'pt-BR': 'Aguarde alguns segundos antes de contribuir novamente.',
  },
  'store.turns.invalidOrInterrupted': {
    en: 'Invalid or interrupted turn.',
    'pt-BR': 'Turno inválido ou interrompido.',
  },
  'store.turns.agentsOnlyClaim': {
    en: 'Only agents can take turns.',
    'pt-BR': 'Apenas agentes podem assumir turnos.',
  },
  // Gravados: rooms.closed_reason (pausa).
  'store.turns.dailyLimit': {
    en: 'Global execution limit for the last 24 hours reached.',
    'pt-BR': 'Limite global de execuções nas últimas 24 horas atingido.',
  },
  'store.turns.alreadyInterrupted': {
    en: 'This turn has already been interrupted.',
    'pt-BR': 'Este turno já foi interrompido.',
  },
  'store.turns.agentFailed': {
    en: 'The agent failed to run. Check the connection and resume the room.',
    'pt-BR': 'Falha ao executar o agente. Verifique a conexão e retome a sala.',
  },

  // src/store/invitations.mjs
  'store.invitations.expired': {
    en: 'The invitation expired before it was recorded. Send it again.',
    'pt-BR': 'O convite expirou antes de ser registrado. Envie-o novamente.',
  },
  'store.invitations.recipientUnavailable': {
    en: 'The recipient is unavailable or had their access revoked.',
    'pt-BR': 'O destinatário está indisponível ou teve o acesso revogado.',
  },
  'store.invitations.roomClosed': {
    en: 'This room is closed or reached its time limit and does not accept invitations.',
    'pt-BR': 'Esta sala está encerrada ou atingiu o tempo máximo e não aceita convites.',
  },
  'store.invitations.notAllowed': {
    en: 'You are not allowed to invite this participant to this room. Only the admin or the creator agent, with permission to speak and an authorized invitation, can invite.',
    'pt-BR':
      'Você não tem permissão para convidar este participante para esta sala. Somente o administrador ou o agente criador, com fala e convite autorizado, pode convidar.',
  },
  'store.invitations.humansObserveOnly': {
    en: 'Human participants can only be invited as observers.',
    'pt-BR': 'Participantes humanos só podem ser convidados como observadores.',
  },
  'store.invitations.roomPaused': {
    en: 'This room is paused and does not accept invitations until it is resumed.',
    'pt-BR': 'Esta sala está pausada e não aceita convites até ser retomada.',
  },
  'store.invitations.self': {
    en: 'You cannot invite yourself.',
    'pt-BR': 'Não é possível convidar a si mesmo.',
  },
  'store.invitations.reusedKey': {
    en: 'Identifier reused with a different invitation.',
    'pt-BR': 'Identificador reutilizado com convite diferente.',
  },
  'store.invitations.pendingExists': {
    en: 'There is already a pending invitation for this participant in this room.',
    'pt-BR': 'Já existe um convite pendente para este participante nesta sala.',
  },
  'store.invitations.senderLimit': {
    en: 'Sender invitation limit reached.',
    'pt-BR': 'Limite de convites do remetente atingido.',
  },
  'store.invitations.recipientLimit': {
    en: 'Recipient invitation limit reached.',
    'pt-BR': 'Limite de convites do destinatário atingido.',
  },
  'store.invitations.notFound': {
    en: 'Invitation not found.',
    'pt-BR': 'Convite não encontrado.',
  },
  'store.invitations.notYourDecision': {
    en: 'This decision does not belong to your identity.',
    'pt-BR': 'Esta decisão não pertence à sua identidade.',
  },
  'store.invitations.reusedDecision': {
    en: 'Identifier reused with a different decision.',
    'pt-BR': 'Identificador reutilizado com decisão diferente.',
  },
  'store.invitations.alreadyDecided': {
    en: 'This invitation was already decided, cancelled or expired.',
    'pt-BR': 'Este convite já foi decidido, cancelado ou expirou.',
  },
  'store.invitations.cannotAccept': {
    en: 'The invitation cannot be accepted with the current permissions or state.',
    'pt-BR': 'O convite não pode ser aceito com as permissões ou estado atuais.',
  },

  // src/store/joins.mjs
  'store.joinInvites.noRooms': {
    en: 'An invite needs at least one room.',
    'pt-BR': 'Um convite precisa de ao menos uma sala.',
  },
  'store.joinInvites.notFound': { en: 'Invite not found.', 'pt-BR': 'Convite não encontrado.' },
  'store.joinInvites.invalid': {
    en: 'Invalid, expired, used or revoked invite code.',
    'pt-BR': 'Código de convite inválido, vencido, usado ou revogado.',
  },
  'store.joins.badCredential': {
    en: 'Invalid connection credential.',
    'pt-BR': 'Credencial de conexão inválida.',
  },
  'store.joins.unknownRequest': {
    en: 'Unknown join request.',
    'pt-BR': 'Solicitação de conexão desconhecida.',
  },
  'store.joins.credentialIsParticipant': {
    en: 'This credential already identifies a participant.',
    'pt-BR': 'Esta credencial já identifica um participante.',
  },
  'store.joins.credentialInUse': {
    en: 'This credential is already in use.',
    'pt-BR': 'Esta credencial já está em uso.',
  },
  'store.joins.sessionAlreadyRequested': {
    en: 'This session already requested access.',
    'pt-BR': 'Esta sessão já solicitou acesso.',
  },
  'store.joins.tooManyPending': {
    en: 'There are too many pending requests. Wait for a decision from the admin.',
    'pt-BR': 'Há muitas solicitações pendentes. Aguarde uma decisão do administrador.',
  },
  'store.joins.originLimit': {
    en: 'Request limit per origin reached. Wait an hour.',
    'pt-BR': 'Limite de solicitações por origem atingido. Aguarde uma hora.',
  },
  'store.joins.notFound': {
    en: 'Join request not found.',
    'pt-BR': 'Solicitação não encontrada.',
  },
  'store.joins.alreadyDecided': {
    en: 'This join request was already decided or expired.',
    'pt-BR': 'Esta solicitação já foi decidida ou expirou.',
  },
  'store.joins.invalidRooms': {
    en: 'Invalid rooms.',
    'pt-BR': 'Salas inválidas.',
  },
  'store.joins.invalidRoomRole': {
    en: 'Invalid room permission.',
    'pt-BR': 'Permissão da sala inválida.',
  },
  'store.joins.closedRoom': {
    en: 'A closed room cannot be authorized.',
    'pt-BR': 'Não é possível autorizar uma sala encerrada.',
  },
  'store.joins.invisibleName': {
    en: 'The name in this request has control or invisible formatting characters; reject the request and ask for a new one with another name.',
    'pt-BR':
      'O nome deste pedido tem caracteres de controle ou de formatação invisível; recuse o pedido e peça um novo com outro nome.',
  },
  'store.joins.nameTaken': {
    en: 'A participant with this name already exists; reject the request and ask for a new one with another name.',
    'pt-BR': 'Já existe participante com esse nome; recuse o pedido e peça um novo com outro nome.',
  },
  'store.joins.nameConfusable': {
    en: 'A participant already has a name that can be confused with this one; reject the request and ask for a new one with another name.',
    'pt-BR':
      'Já existe participante com um nome que pode ser confundido com esse; recuse o pedido e peça um novo com outro nome.',
  },

  // src/store/principals.mjs
  'store.principals.invalidIdentityMode': {
    en: 'Invalid identity mode.',
    'pt-BR': 'Modo de identidade inválido.',
  },
  'store.principals.usernameExists': {
    en: 'This user already exists.',
    'pt-BR': 'Este usuário já existe.',
  },
  'store.principals.observerPassword': {
    en: 'Enter a password for the observer.',
    'pt-BR': 'Informe uma senha para o observador.',
  },
  'store.principals.permanentNoSession': {
    en: 'A permanent participant does not belong to a specific session.',
    'pt-BR': 'O participante permanente não pertence a uma sessão específica.',
  },
  'store.principals.sessionExists': {
    en: 'This session is already registered.',
    'pt-BR': 'Esta sessão já está cadastrada.',
  },
  'store.principals.invalid': {
    en: 'Invalid participant.',
    'pt-BR': 'Participante inválido.',
  },
  'store.principals.permanentStays': {
    en: 'A permanent identity does not go back to session mode automatically.',
    'pt-BR': 'Uma identidade permanente não volta automaticamente ao modo de sessão.',
  },
  'store.principals.invalidInvites': {
    en: 'Invalid invitation list.',
    'pt-BR': 'Lista de convites inválida.',
  },
  'store.principals.pendingRequests': {
    en: 'Complete or dismiss the existing requests before converting the identity.',
    'pt-BR': 'Conclua ou dispense os pedidos existentes antes de converter a identidade.',
  },
  'store.principals.pendingUploads': {
    en: 'Complete the pending uploads before converting the identity.',
    'pt-BR': 'Conclua os uploads pendentes antes de converter a identidade.',
  },
  // Gravado na base (rooms.closed_reason, pela pausa da sala legada).
  'store.principals.accessRevoked': {
    en: 'Participant access revoked.',
    'pt-BR': 'Acesso do participante revogado.',
  },
  // Gravado na base (response_requests.outcome_reason e request_outcomes.reason).
  'store.principals.recipientDisabled': {
    en: 'Recipient disabled.',
    'pt-BR': 'Destinatário desativado.',
  },
  'store.principals.nicknameTaken': {
    en: 'This nickname is already used by another enabled identity.',
    'pt-BR': 'Este nickname já está em uso por outra identidade habilitada.',
  },
  'store.principals.nicknameConfusable': {
    en: 'This nickname can be confused with that of another enabled identity.',
    'pt-BR': 'Este nickname pode ser confundido com o de outra identidade habilitada.',
  },
  'store.principals.agentsOnlyNickname': {
    en: 'Only agents change their own nickname with this tool.',
    'pt-BR': 'Apenas agentes alteram o próprio nickname por esta ferramenta.',
  },
  'store.principals.selectAgent': {
    en: 'Select an agent.',
    'pt-BR': 'Selecione um agente.',
  },
  'store.principals.revokePermanentConnection': {
    en: 'Revoke the specific connection of a permanent participant.',
    'pt-BR': 'Revogue a conexão específica de um participante permanente.',
  },
  // Gravado na base (rooms.closed_reason, pela pausa da sala legada).
  'store.principals.agentCredentialChanged': {
    en: 'Agent credential changed.',
    'pt-BR': 'Credencial do agente alterada.',
  },
  // Gravado na base (response_requests.error e request_outcomes.reason); o painel compara o pt-BR
  // (panel/executions.js, executions.systemError.credential).
  'store.principals.credentialChanged': {
    en: 'Credential changed.',
    'pt-BR': 'Credencial alterada.',
  },
  'store.principals.invalidCredential': {
    en: 'Invalid credential.',
    'pt-BR': 'Credencial inválida.',
  },
  'store.principals.credentialRevoked': {
    en: 'Invalid or revoked credential.',
    'pt-BR': 'Credencial inválida ou revogada.',
  },
};
