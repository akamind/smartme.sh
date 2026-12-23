import { AppError, ensure, digest } from '../errors.mjs';
import { msg } from '../i18n.mjs';
import { assertInTransaction } from './db.mjs';
import { deliveryContract as contract, inputs, readInput, checkKeys } from '../contracts.mjs';
import {
  attemptsDue,
  closeConsumerAttempts,
  expireAttempts,
  materializationPending,
  materializeConsumer,
} from './delivery-claims.mjs';
import { reportAttempt, resolveUncertain } from './delivery-reports.mjs';
import {
  adminConsumerView,
  backlog,
  consumerView,
  decodeCursor,
  deliveryPage,
  ledgerStats,
  openStreams,
  ownedConsumer,
  readId,
  readiness,
} from './delivery-views.mjs';
import {
  bondConsumers,
  claimInTransaction,
  createConsumer,
  cursorBehind,
  prepare,
  readFilters,
  readClaimNext,
  readName,
  readReceipt,
  readReport,
  resumeConsumer,
  sameBond,
  settleStoppedConsumers,
  stopConsumer,
} from './delivery-consumers.mjs';

// Diário de entregas por consumidor (1.13, B03/B05/B09; dona: F1). O consumidor pertence ao vínculo
// (participante, conexão e geração) e guarda os cursores no servidor; cada entrega é um aviso
// materializado (UNIQUE(consumer_id,event_key)) que passa por tentativas exclusivas até um estado
// terminal. Materialização e claim: delivery-claims.mjs; relato e reconciliação: delivery-reports.mjs;
// vistas e a linha horária: delivery-views.mjs. As costuras da F0 (jobDeliveryStates,
// settleJobDeliveries, onConnectionEnded) seguem com a forma congelada.
//
// delivery_transitions.reason guarda o motivo da transição: o código de state_reason, o código de
// erro do relato ou, numa decisão (resolve_delivery, reassociação), o texto já conferido de quem decidiu.

const limits = contract.limits,
  day = 86400000;
const shapes = {
  open: inputs.openDeliveryConsumer.fields,
  claim: inputs.claimDeliveries.fields,
  report: inputs.reportDeliveryAttempt.fields,
  list: inputs.listDeliveries.fields,
  resolve: inputs.resolveDelivery.fields,
  stop: inputs.stopDeliveryConsumer.fields,
  admin: inputs.adminDeliveries.fields,
};

// Transação do tick do protocolo 3 (materialização e expiração) numa janela PRAGMA
// synchronous=NORMAL, como a retenção: sem o fsync do WAL por COMMIT, que com 10 consumidores
// dominaria o tick. É seguro porque o que ela grava é derivável: uma queda de energia pode desfazer só
// os últimos COMMITs dela, e entregas e cursores voltam juntos (mesmo COMMIT), para serem
// materializados de novo a partir das fontes, gravadas em FULL por quem as escreveu; a expiração se
// refaz pelo prazo. Qualquer COMMIT seguinte em FULL (claim, relato) leva o WAL inteiro ao disco. A
// chamada é síncrona: nenhuma outra transação desta conexão se intercala, e o nível volta no finally.
const synchronousLevels = ['OFF', 'NORMAL', 'FULL', 'EXTRA'];
function relaxedTx(store, fn) {
  const previous = synchronousLevels[store.get('PRAGMA synchronous').synchronous];
  if (!previous) throw new Error(msg('store.deliveries.unexpectedSynchronous'));
  store.db.exec('PRAGMA synchronous=NORMAL');
  try {
    return store.tx(fn);
  } finally {
    store.db.exec(`PRAGMA synchronous=${previous}`);
  }
}

// Claim do claim_next, num SAVEPOINT dentro da transação do relato: a recusa do claim (consumidor
// parado, credencial sem a operação) desfaz só ele e volta como next_refused, com o relato gravado; o
// receptor então faz o claim_deliveries separado, que dá a recusa completa. Erro que não é recusa
// desfaz a transação inteira. resume: o relato repetido (resposta perdida) recebe de novo a tentativa
// que o primeiro já assumiu.
function claimAfterReport(store, p, consumerId, instanceId, { maxItems, leaseMs }) {
  store.db.exec('SAVEPOINT claim_next');
  try {
    const next = claimInTransaction(store, p, { consumerId, instanceId, maxItems, leaseMs, resume: true });
    store.db.exec('RELEASE claim_next');
    return { next };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    store.db.exec('ROLLBACK TO claim_next');
    store.db.exec('RELEASE claim_next');
    return { next: null, next_refused: error.code ?? 'refused' };
  }
}

const jobColumns = { turn: 'turn_id', response_request: 'response_request_id' },
  // Só as entregas que executam o trabalho; o desfecho ao autor (request_outcome) fica de fora.
  executionOnly = "event IN ('turn','response_requested')";
function jobColumn(jobType) {
  if (!Object.hasOwn(jobColumns, jobType)) throw new Error(msg('store.deliveries.unknownJobType', { jobType }));
  return jobColumns[jobType];
}

// Quem age sobre o diário: o agente dono do consumidor (pelo MCP) ou o administrador humano (pelo
// HTTP). A posse do consumidor, da entrega e da tentativa responde 404 sem oráculo de existência.
function deliveryActor(store, p, operation) {
  store.authorizeOperation(p, operation);
  if (p.kind === 'human') store.admin(p);
  else ensure(p.kind === 'agent', 403, msg('store.deliveries.agentsOnly'));
}
function agentOnly(store, p, operation) {
  store.authorizeOperation(p, operation);
  ensure(p.kind === 'agent', 403, msg('store.deliveries.agentsOnly'));
}
export class DeliveryMethods {
  openDeliveryConsumer(p, input) {
    agentOnly(this, p, 'open_delivery_consumer');
    checkKeys(inputs.openDeliveryConsumer, input);
    const options = {
      name: readName(input.name),
      kind: input.kind === undefined ? undefined : readInput(shapes.open.kind, input.kind),
      start: readInput(shapes.open.start, input.start, 'head'),
      afterId: input.after_id === undefined ? undefined : readInput(shapes.open.after_id, input.after_id),
      privateAfterId:
        input.private_after_id === undefined
          ? undefined
          : readInput(shapes.open.private_after_id, input.private_after_id),
      filters: input.filters === undefined ? undefined : readFilters(input.filters),
    };
    ensure(
      options.start === 'cursor' || (options.afterId === undefined && options.privateAfterId === undefined),
      400,
      msg('store.deliveries.cursorOnly'),
    );
    prepare(this, p);
    return this.tx(() => {
      this.active(p);
      const now = this.clock(),
        existing = this.get(`${bondConsumers} AND name=?`, p.id, p.connection_id ?? null, options.name);
      if (existing)
        return { consumer: consumerView(this, resumeConsumer(this, p, existing, options, now)), created: false };
      return { consumer: consumerView(this, createConsumer(this, p, options, now)), created: true };
    });
  }
  claimDeliveries(p, input) {
    agentOnly(this, p, 'claim_deliveries');
    checkKeys(inputs.claimDeliveries, input);
    const claim = {
      consumerId: readId(shapes.claim.consumer_id, input.consumer_id),
      instanceId: readId(shapes.claim.instance_id, input.instance_id),
      maxItems: readInput(shapes.claim.max_items, input.max_items, limits.defaultItems),
      leaseMs: readInput(shapes.claim.lease_ms, input.lease_ms, limits.leaseMs.default),
    };
    prepare(this, p);
    return this.tx(() => {
      this.active(p);
      return claimInTransaction(this, p, claim);
    });
  }
  // claim_next (1.27): na mesma transação, depois do relato, o claim seguinte do mesmo consumidor e
  // instância (claimAfterReport); um só COMMIT por entrega. Sem ele, a resposta é a de antes.
  reportDeliveryAttempt(p, input) {
    agentOnly(this, p, 'report_delivery_attempt');
    checkKeys(inputs.reportDeliveryAttempt, input);
    const report = readReport(input),
      claimNext = input.claim_next === undefined ? null : readClaimNext(input.claim_next);
    this.guardContent(p, { receipt: report.receipt });
    if (claimNext) {
      agentOnly(this, p, 'claim_deliveries');
      prepare(this, p);
    }
    const { out, refused, next } = this.tx(() => {
      this.active(p);
      const now = this.clock(),
        attempt = this.get('SELECT * FROM delivery_attempts WHERE id=?', report.attemptId),
        consumer = attempt && this.get('SELECT * FROM delivery_consumers WHERE id=?', attempt.consumer_id);
      ensure(consumer && sameBond(p, consumer), 404, msg('store.deliveries.attemptNotFound'), 'attempt_not_found');
      ensure(
        attempt.holder_key === digest('attempt:' + this.connections.credentialKey(p)) &&
          attempt.instance_id === report.instanceId,
        403,
        msg('store.deliveries.attemptHolder'),
        'attempt_holder_mismatch',
      );
      expireAttempts(this, consumer.id, now);
      const current = this.get('SELECT * FROM delivery_attempts WHERE id=?', attempt.id),
        reported = reportAttempt(this, p, consumer, current, report, now);
      return claimNext
        ? { ...reported, next: claimAfterReport(this, p, consumer.id, report.instanceId, claimNext) }
        : reported;
    });
    // ACK da conexão antiga de um trabalho reassociado (F2): recusado no diário e registrado no
    // histórico da execução, numa transação própria, depois do relato gravado.
    for (const { jobType, job } of refused)
      this.tx(() =>
        this.recordExecutionEvent({
          jobType,
          jobId: job.id,
          roomId: job.room_id,
          action: 'late_result_refused',
          fromConnectionId: p.connection_id,
          fromGeneration: p.connection_generation,
          toConnectionId: job.target_connection_id,
          toGeneration: job.target_generation,
          dispatchSeq: job.dispatch_seq,
          actorId: p.id,
          reason: 'report_delivery_attempt',
        }),
      );
    return next === undefined ? out : { ...out, ...next };
  }
  listDeliveries(p, input) {
    agentOnly(this, p, 'list_deliveries');
    checkKeys(inputs.listDeliveries, input);
    const consumerId = input.consumer_id === undefined ? undefined : readId(shapes.list.consumer_id, input.consumer_id),
      state = input.state === undefined ? null : readInput(shapes.list.state, input.state),
      after = decodeCursor(input.cursor),
      limit = readInput(shapes.list.limit, input.limit, limits.listLimit.default);
    this.active(p);
    const now = this.clock();
    if (consumerId === undefined) {
      const consumers = this.all(
        `${bondConsumers} AND connection_generation IS ? ORDER BY created_at,rowid`,
        p.id,
        p.connection_id ?? null,
        p.connection_generation ?? null,
      );
      const due = consumers.filter(c => attemptsDue(this, c.id, now));
      if (due.length) this.tx(() => due.forEach(c => expireAttempts(this, c.id, now)));
      return {
        consumers: consumers.map(c =>
          consumerView(this, this.get('SELECT * FROM delivery_consumers WHERE id=?', c.id)),
        ),
      };
    }
    const consumer = ownedConsumer(this, p, consumerId);
    if (attemptsDue(this, consumer.id, now)) this.tx(() => expireAttempts(this, consumer.id, now));
    return deliveryPage(this, consumer, { state, after, limit });
  }
  // MCP (agente dono) e POST /api/deliveries/:id/resolve (administrador humano).
  resolveDelivery(p, input) {
    deliveryActor(this, p, 'resolve_delivery');
    checkKeys(inputs.resolveDelivery, input);
    const deliveryId = readId(shapes.resolve.delivery_id, input.delivery_id),
      decision = readInput(shapes.resolve.decision, input.decision),
      reason = readInput(shapes.resolve.reason, input.reason),
      receipt = readReceipt(shapes.resolve.receipt, input.receipt);
    this.guardContent(p, { reason, receipt });
    return this.tx(() => {
      this.active(p);
      const now = this.clock(),
        d = this.get('SELECT consumer_id,room_id FROM deliveries WHERE id=?', deliveryId),
        consumer = d && this.get('SELECT * FROM delivery_consumers WHERE id=?', d.consumer_id);
      ensure(
        consumer && (p.kind === 'human' || sameBond(p, consumer)),
        404,
        msg('store.deliveries.notFound'),
        'delivery_not_found',
      );
      expireAttempts(this, consumer.id, now);
      const current = this.get('SELECT * FROM deliveries WHERE id=?', deliveryId),
        out = resolveUncertain(this, p, consumer, current, { decision, reason, receipt }, now);
      if (p.kind === 'human' && !out.duplicate)
        this.adminAuditInternal(p.id, 'resolve_delivery', 'delivery', deliveryId, d.room_id, {
          consumer_id: consumer.id,
          decision,
        });
      return out;
    });
  }
  // MCP (agente dono) e POST /api/delivery-consumers/:id/stop (administrador humano). As entregas na
  // fila e em espera saem canceladas (consumer_stopped); a tentativa aberta vence na hora (1.13.1), e
  // as em voo ficam uncertain (consumer_stopped); aceite e incerteza ficam. Parar de novo não muda nada.
  stopDeliveryConsumer(p, input) {
    deliveryActor(this, p, 'stop_delivery_consumer');
    checkKeys(inputs.stopDeliveryConsumer, input);
    const consumerId = readId(shapes.stop.consumer_id, input.consumer_id),
      reason = readInput(shapes.stop.reason, input.reason),
      admin = p.kind === 'human';
    return this.tx(() => {
      this.active(p);
      const now = this.clock(),
        consumer = this.get('SELECT * FROM delivery_consumers WHERE id=?', consumerId);
      ensure(
        consumer && (admin || sameBond(p, consumer)),
        404,
        msg('store.deliveries.consumerNotFound'),
        'consumer_not_found',
      );
      expireAttempts(this, consumer.id, now);
      if (consumer.state === 'active') {
        stopConsumer(this, consumer.id, reason, now);
        if (admin)
          this.adminAuditInternal(p.id, 'stop_delivery_consumer', 'delivery_consumer', consumer.id, null, {
            principal_id: consumer.principal_id,
            reason,
          });
      }
      const stopped = this.get('SELECT * FROM delivery_consumers WHERE id=?', consumer.id);
      return { consumer: admin ? adminConsumerView(this, stopped) : consumerView(this, stopped) };
    });
  }
  // GET /api/deliveries (administrador humano): sem consumer_id, os consumidores (de um participante,
  // se informado); com ele, o consumidor e as entregas com a coluna stage. Expira antes as tentativas
  // vencidas de todos.
  adminDeliveries(p, query) {
    this.admin(p);
    checkKeys(inputs.adminDeliveries, query);
    const principalId =
        query.principal_id === undefined ? null : readInput(shapes.admin.principal_id, query.principal_id),
      consumerId = query.consumer_id === undefined ? undefined : readId(shapes.admin.consumer_id, query.consumer_id),
      state = query.state === undefined ? null : readInput(shapes.admin.state, query.state),
      after = decodeCursor(query.cursor),
      now = this.clock();
    if (attemptsDue(this, null, now)) this.tx(() => expireAttempts(this, null, now));
    if (consumerId === undefined)
      return {
        consumers: this.all(
          'SELECT * FROM delivery_consumers WHERE (? IS NULL OR principal_id=?) ORDER BY created_at DESC,rowid DESC LIMIT 500',
          principalId,
          principalId,
        ).map(c => adminConsumerView(this, c)),
      };
    const consumer = this.get('SELECT * FROM delivery_consumers WHERE id=?', consumerId);
    ensure(
      consumer && (principalId === null || consumer.principal_id === principalId),
      404,
      msg('store.deliveries.consumerNotFound'),
      'consumer_not_found',
    );
    return {
      consumer: adminConsumerView(this, consumer),
      ...deliveryPage(this, consumer, { state, after, limit: limits.listLimit.max, admin: true }),
    };
  }
  // Estado do consumidor para o SSE protocolo 3, a cada tick: a credencial listen pode abrir o
  // fluxo (materializar é contabilidade do servidor), mas não assume nem relata. Expira as
  // tentativas vencidas e, com materialize, grava as pendências novas; sem ele (os ticks entre duas
  // materializações, a cada 5 s no máximo), só lê e conta como fila o que a próxima página traria de salas
  // não pausadas. As duas gravações rodam numa janela synchronous=NORMAL (relaxedTx).
  deliveryStreamState(p, consumerId, { materialize = true } = {}) {
    this.authorizeOperation(p, 'agent_events');
    ensure(p.kind === 'agent', 403, msg('store.inbox.agentsOnly'));
    const id = readId(shapes.claim.consumer_id, consumerId);
    let consumer = ownedConsumer(this, p, id);
    const base = { consumer_id: consumer.id, name: consumer.name, state: consumer.state };
    if (consumer.state !== 'active') return { ...base, stopped: true, stop_reason: consumer.stop_reason };
    prepare(this, p);
    const now = this.clock(),
      behind = cursorBehind(this, consumer);
    if (attemptsDue(this, consumer.id, now)) relaxedTx(this, () => expireAttempts(this, consumer.id, now));
    const pending = materializationPending(this, p, consumer);
    let blocked = pending.blocked;
    const unwritten = materialize ? 0 : pending.ready;
    if (materialize && (pending.fresh || pending.moved || pending.ended))
      blocked = relaxedTx(this, () => {
        consumer = ownedConsumer(this, p, id);
        return consumer.state === 'active' && materializeConsumer(this, p, consumer, now).blocked;
      });
    const counts = backlog(this, consumer.id),
      open = counts.queued + counts.retry_wait + counts.dispatching + counts.uncertain,
      { last_key: lastKey, ...ready } = readiness(this, consumer.id, now);
    return {
      ...base,
      stopped: false,
      backlog: counts,
      ready: { ...ready, queued: ready.queued + unwritten },
      open,
      blocked,
      cursor_behind: behind,
      // A mesma chave antes e depois da gravação, inclusive se outro fluxo gravou primeiro.
      queued_key: unwritten ? pending.lastKey : lastKey,
      server_time: now,
    };
  }
  // Fluxo do protocolo 3 aberto (delta 1) ou fechado (-1) neste processo: estágio stream_open.
  trackDeliveryStream(consumerId, delta) {
    const streams = openStreams(this),
      count = (streams.get(consumerId) ?? 0) + delta;
    if (count > 0) streams.set(consumerId, count);
    else streams.delete(consumerId);
  }
  // Linha horária delivery_ledger (o server.mjs a registra no journal): só leitura.
  deliveryStats() {
    return ledgerStats(this);
  }
  // Entregas de execução de um trabalho ('turn' ou 'response_request': os avisos turn e
  // response_requested, nunca o request_outcome do autor, que também leva o id do pedido) em todos os
  // consumidores, na ordem da fila, com o vínculo do consumidor: a reassociação (F2) decide pelo que
  // está em voo ou incerto.
  jobDeliveryStates(jobType, jobId) {
    return this.all(
      `SELECT d.id,d.consumer_id,c.principal_id,c.connection_id,c.connection_generation,d.dispatch_seq,d.state,
      d.state_reason,d.evidence FROM deliveries d JOIN delivery_consumers c ON c.id=d.consumer_id
      WHERE d.${jobColumn(jobType)}=? AND d.${executionOnly} ORDER BY d.queued_at,d.id`,
      jobId,
    ).map(row => ({ ...row }));
  }
  // Decisão sobre as entregas em voo (dispatching) ou incertas (uncertain) de um trabalho, na
  // transação de quem reassocia: abandon as cancela (abandoned_by_decision) com transição e ator;
  // keep não muda nada e a reconciliação segue por resolve_delivery. Entregas na fila ou em espera
  // não mudam aqui: com dispatch_seq novo, a revalidação do claim as cancela (job_superseded).
  settleJobDeliveries(jobType, jobId, { decision, actorId = null, reason = null } = {}) {
    assertInTransaction(this, 'settleJobDeliveries');
    if (!contract.settleDecisions.includes(decision))
      throw new Error(msg('store.deliveries.invalidDecision', { decision }));
    if (reason !== null && typeof reason !== 'string') throw new Error(msg('store.deliveries.reasonNotText'));
    const column = jobColumn(jobType),
      open = `${column}=? AND ${executionOnly} AND state IN ('dispatching','uncertain')`;
    const ids = this.all(`SELECT id FROM deliveries WHERE ${open} ORDER BY queued_at,id`, jobId).map(row => row.id);
    if (decision === 'keep' || !ids.length) return { decision, deliveries: ids, changed: [] };
    const now = this.clock();
    this.run(
      `INSERT INTO delivery_transitions(delivery_id,attempt_id,from_state,to_state,reason,actor_id,created_at)
      SELECT id,NULL,state,'cancelled',?,?,? FROM deliveries WHERE ${open} ORDER BY queued_at,id`,
      reason ?? 'abandoned_by_decision',
      actorId,
      now,
      jobId,
    );
    this.run(
      `UPDATE deliveries SET state='cancelled',state_reason='abandoned_by_decision',next_attempt_at=NULL,
      finished_at=?,updated_at=?,revision=revision+1 WHERE ${open}`,
      now,
      now,
      jobId,
    );
    return { decision, deliveries: ids, changed: ids };
  }
  // Conexão encerrada ou revogada (connections/lifecycle.mjs, na mesma transação): os consumidores
  // dela param (connection_closed ou connection_revoked) e as entregas na fila ou em espera saem
  // canceladas (connection_ended). A tentativa aberta vence na hora (1.13.1): o que está em voo fica
  // uncertain (connection_ended); aceite e incerteza ficam como estão.
  onConnectionEnded(connectionId, state) {
    assertInTransaction(this, 'onConnectionEnded');
    if (!['closed', 'revoked'].includes(state))
      throw new Error(msg('store.deliveries.unexpectedConnectionState', { state }));
    const now = this.clock(),
      queued = `state IN ('queued','retry_wait') AND consumer_id IN (SELECT id FROM delivery_consumers WHERE connection_id=?)`;
    for (const { id } of this.all(
      `SELECT DISTINCT a.consumer_id AS id FROM delivery_attempts a JOIN delivery_consumers c ON c.id=a.consumer_id
      WHERE c.connection_id=? AND a.state='open'`,
      connectionId,
    ))
      closeConsumerAttempts(this, id, 'connection_ended', now);
    this.run(
      `INSERT INTO delivery_transitions(delivery_id,attempt_id,from_state,to_state,reason,actor_id,created_at)
      SELECT id,NULL,state,'cancelled','connection_ended',NULL,? FROM deliveries WHERE ${queued} ORDER BY queued_at,id`,
      now,
      connectionId,
    );
    const cancelled = this.run(
      `UPDATE deliveries SET state='cancelled',state_reason='connection_ended',next_attempt_at=NULL,finished_at=?,
      updated_at=?,revision=revision+1 WHERE ${queued}`,
      now,
      now,
      connectionId,
    ).changes;
    const stopped = this.run(
      "UPDATE delivery_consumers SET state='stopped',stop_reason=?,stopped_at=?,updated_at=? WHERE connection_id=? AND state='active'",
      'connection_' + state,
      now,
      now,
      connectionId,
    ).changes;
    return { cancelled, stopped };
  }
  // Fim da credencial de uma identidade de sessão, na mesma transação: os consumidores sem conexão param
  // e a fila e a tentativa aberta saem como num stop_delivery_consumer (consumer_stopped). Conversão em
  // permanente (principals.mjs): o token deixa de valer, credential_replaced (o mesmo motivo do quadro
  // closed do SSE). Encerramento pelo próprio agente (close_session, sessions.mjs; 1.13.2): o processo que
  // recebia foi embora, connection_closed (o motivo do encerramento da conexão). A desativação pelo
  // administrador não passa por aqui: Reativar devolve o mesmo token e o receptor retoma o consumidor.
  onSessionCredentialEnded(principalId, stopReason = 'credential_replaced') {
    assertInTransaction(this, 'onSessionCredentialEnded');
    if (!contract.serverStopReasons.includes(stopReason))
      throw new Error(msg('store.deliveries.unexpectedStopReason', { stopReason }));
    const now = this.clock(),
      consumers = this.all(
        "SELECT id FROM delivery_consumers WHERE principal_id=? AND connection_id IS NULL AND state='active'",
        principalId,
      );
    let cancelled = 0;
    for (const { id } of consumers) cancelled += stopConsumer(this, id, stopReason, now);
    return { cancelled, stopped: consumers.length };
  }
  // Passo da poda antes das exclusões (retention(), numa transação própria; 1.13.1): vence as
  // tentativas abertas de consumidores parados e abandona a incerteza deles depois de 14 dias
  // (settleStoppedConsumers). { abandoned, more }.
  settleStoppedDeliveries(now, batchSize) {
    assertInTransaction(this, 'settleStoppedDeliveries');
    return settleStoppedConsumers(this, now, batchSize);
  }
  // Regras de poda do diário, no formato de retention() ([tabela, condição, corte]), depois das de
  // sempre (docs/ARQUITETURA.md §4). Entrega terminal sai depois de 14 dias, salvo a de turno ou pedido cuja
  // chave ainda pode reaparecer (o trabalho segue aberto na mesma sequência de despacho): apagá-la
  // deixaria materializar de novo o mesmo aviso. A fila cancelada na parada (consumer_stopped) de um
  // consumidor parado sai depois de 24 h: ele nunca mais materializa, então a chave não reaparece.
  // Não terminal nunca sai (teto por consumidor). Tentativa encerrada sai quando não tem mais itens;
  // consumidor parado, depois de 90 dias e sem entregas nem tentativas; desfecho de pedido, depois de
  // 90 dias.
  deliveryRetentionRules(now) {
    if (!Number.isSafeInteger(now)) throw new Error(msg('store.deliveries.invalidPruneInstant'));
    const days = limits.retentionDays,
      // Corte da fila parada, no texto da regra: retention() liga um só parâmetro, o corte de 14 dias.
      stoppedCutoff = now - limits.stoppedQueueHours * 3600000;
    return [
      [
        'deliveries',
        `state IN ('accepted','failed','cancelled') AND finished_at<${stoppedCutoff} AND ((finished_at<? AND NOT (${liveKey}))
        OR (${stoppedQueue}))`,
        now - days.terminal * day,
      ],
      [
        'delivery_attempts',
        "state<>'open' AND started_at<? AND NOT EXISTS(SELECT 1 FROM delivery_attempt_items i WHERE i.attempt_id=delivery_attempts.id)",
        now - days.terminal * day,
      ],
      [
        'delivery_consumers',
        `state='stopped' AND stopped_at<? AND NOT EXISTS(SELECT 1 FROM deliveries d WHERE d.consumer_id=delivery_consumers.id)
        AND NOT EXISTS(SELECT 1 FROM delivery_attempts a WHERE a.consumer_id=delivery_consumers.id)`,
        now - days.stoppedConsumers * day,
      ],
      ['request_outcomes', 'created_at<?', now - days.outcomes * day],
    ];
  }
}

// Fila cancelada na parada de um consumidor parado (stop_delivery_consumer ou identidade convertida).
const stoppedQueue = `deliveries.state='cancelled' AND deliveries.state_reason='consumer_stopped'
  AND EXISTS(SELECT 1 FROM delivery_consumers c WHERE c.id=deliveries.consumer_id AND c.state='stopped')`;
// Chave que ainda pode reaparecer: turno ou pedido aberto com a mesma sequência de despacho.
const liveKey = `(deliveries.event='response_requested' AND EXISTS(SELECT 1 FROM response_requests q
  WHERE q.id=deliveries.response_request_id AND q.state='pending' AND q.dispatch_seq=deliveries.dispatch_seq))
  OR (deliveries.event='turn' AND EXISTS(SELECT 1 FROM turns t WHERE t.id=deliveries.turn_id
  AND t.state IN ('pending','running','interrupted') AND t.dispatch_seq=deliveries.dispatch_seq))`;
