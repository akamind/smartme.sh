import { randomUUID } from 'node:crypto';
import { fail, isAuthRefused, isPrivateFile, isSafeId, jsonLogger } from './core.mjs';
import { adoptServerLanguage, msg } from './i18n.mjs';
import { readNoFollow } from './fs-safe.mjs';
import { callTool, requestJson } from './http.mjs';
import { eventCursorMatches, isLedgerId, readAttemptJournal, writeAttemptJournal } from './cursor.mjs';
import { waitForPoll } from './turns.mjs';
import { ledgerStreamOnce, receiverIdentityRefused, streamClosing, watchAgentEvents } from './sse.mjs';

// Receptor com diário de entregas no servidor (1.13, B03/B05/B08). O servidor guarda o que falta
// entregar a cada consumidor; o SSE protocolo 3 só avisa que há trabalho, que sai por
// claim_deliveries e volta relatado por report_delivery_attempt. O receptor mantém um diário local
// de tentativa (`<cursor>.attempt.json`) para relatar com honestidade depois de uma queda.

const ledgerEvents = [
  'turn',
  'response_requested',
  'consultation_result',
  'mention',
  'room_activity',
  'direct_message',
  'room_invitation',
  'invitation_resolved',
  'request_outcome',
];
const ledgerErrorCodes = [
  'runtime_unavailable',
  'runtime_rejected',
  'transport_error',
  'timeout',
  'write_failed',
  'delivery_deferred',
  'inapplicable',
  'other',
];
const ledgerEvidence = ['runtime_ack', 'local_write', 'channel_write'];
const consumerNamePattern = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const ledgerBackoff = failures => Math.min(60000, 2000 * 2 ** Math.min(Math.max(failures, 0), 5));

// O servidor anuncia o diário no manifesto: notifications.delivery_ledger_implemented e o protocolo 3
// em notifications.protocol_versions (nunca por tools/list nem /healthz). true ou false conforme o
// manifesto lido; null quando ele não pôde ser lido (rede, servidor antigo sem manifesto, resposta
// ilegível): o receptor segue no protocolo 2 e confere de novo quando o fluxo conectar.
export async function ledgerAnnounced(state, options = {}) {
  return (await ledgerManifest(state, options)).announced;
}
// O manifesto inteiro do diário: announced como em ledgerAnnounced e claimNext quando o servidor aceita
// claim_next no relato (1.27, delivery.report_claim_next): relato e claim seguinte numa só chamada.
async function ledgerManifest(state, { request = requestJson, signal } = {}) {
  let manifest;
  try {
    manifest = await request(state, '/.well-known/smartme.json', { method: 'GET', signal });
  } catch {
    return { announced: null, claimNext: false };
  }
  // 1.18: a língua do servidor vale para os textos do conector enquanto SMARTME_LANG não escolher outra.
  adoptServerLanguage(manifest?.language);
  const notifications = manifest?.notifications;
  if (!notifications || typeof notifications !== 'object') return { announced: null, claimNext: false };
  return {
    announced:
      notifications.delivery_ledger_implemented === true &&
      Array.isArray(notifications.protocol_versions) &&
      notifications.protocol_versions.includes(3),
    claimNext: manifest.delivery?.report_claim_next === true,
  };
}

// Cursor do receptor antigo (protocolo 2) a importar na primeira abertura do consumidor, ou null.
function importableCursor(cursorFile, identity) {
  if (!cursorFile) return null;
  try {
    const invalid = () => fail(msg('connector.cursor.invalid')),
      saved = JSON.parse(readNoFollow(cursorFile, info => isPrivateFile(info, { maxBytes: 1048576 }), invalid).text);
    if (!eventCursorMatches(saved, identity)) return null;
    return { after_id: saved.after_id, private_after_id: saved.private_after_id ?? 0 };
  } catch {
    return null;
  }
}
// Diário local: em arquivo quando há cursor, só em memória sem ele. Ilegível ou de outra identidade,
// recomeça vazio (journal_reset): a tentativa que ele guardava vence no servidor e fica uncertain.
function attemptJournal(file, identity, report) {
  let saved = null;
  if (file)
    try {
      saved = readAttemptJournal(file, identity);
    } catch {
      report('journal_reset');
    }
  return {
    consumer: saved?.consumer ?? null,
    attempt: saved?.attempt ?? null,
    save() {
      if (file && this.consumer) writeAttemptJournal(file, identity, this);
    },
  };
}
// Abre (ou retoma) o consumidor. Sem consumidor no diário local, importa o cursor do receptor antigo.
// null quando o servidor devolve o consumidor parado.
async function openConsumer(ctx) {
  const { journal, options, identity, report } = ctx,
    imported = journal.consumer ? null : importableCursor(options.cursorFile, identity);
  const out = await ctx.tool('open_delivery_consumer', {
    name: options.consumer.name,
    kind: options.consumer.kind ?? 'other',
    ...(imported ? { start: 'cursor', ...imported } : {}),
  });
  const consumer = out?.consumer;
  if (!isLedgerId(consumer?.id) || consumer.name !== options.consumer.name || typeof out.created !== 'boolean')
    fail(msg('connector.ledger.consumerInvalid'));
  if (consumer.state === 'stopped') return null;
  if (journal.consumer && journal.consumer.id !== consumer.id) report('consumer_replaced');
  report('consumer_opened', { consumer_id: consumer.id, created: out.created, imported: !!imported });
  journal.consumer = { id: consumer.id, name: consumer.name };
  journal.save();
  return journal.consumer;
}

// Relato de uma tentativa, idempotente no servidor: vale a repetição limitada do callTool. Sai mesmo
// com o receptor interrompido, para a decisão não se perder: 5 s por tentativa e no máximo 25 s ao todo
// (1.29). Antes os 5 s eram um prazo só, e uma parada do servidor maior que ele derrubava também as
// repetições, que falhavam na hora. Relato já
// registrado ou tentativa que o servidor não reconhece mais (inclusive de outra credencial) encerram
// o registro local sem repetir.
async function reportAttempt(ctx, args) {
  let out = null;
  try {
    out = await callTool(ctx.state, 'report_delivery_attempt', args, {
      request: ctx.options.request ?? requestJson,
      signal: AbortSignal.timeout(ctx.options.reportDeadlineMs ?? 25000),
      attemptTimeoutMs: ctx.options.reportAttemptMs ?? 5000,
      wait: ctx.options.wait,
      log: ctx.options.log,
    });
    ctx.report('attempt_reported', {
      attempt_id: args.attempt_id,
      outcome: args.outcome,
      ...(args.error_code ? { error_code: args.error_code } : {}),
      ...(args.accepted_ids ? { accepted: args.accepted_ids.length } : {}),
      ...(out?.attempt?.late === true ? { late: true } : {}),
      ...(args.claim_next ? { claim_next: out?.next?.attempt ? 'claimed' : 'none' } : {}),
    });
  } catch (error) {
    // invalid_arguments: relato que o servidor nunca aceitará (o prazo da tentativa a deixa uncertain).
    if (
      !['attempt_already_reported', 'attempt_not_found', 'attempt_holder_mismatch', 'invalid_arguments'].includes(
        error.code,
      )
    )
      throw error;
    ctx.report('attempt_settled', { attempt_id: args.attempt_id, reason: error.code });
  }
  ctx.journal.attempt = null;
  ctx.journal.save();
  return out;
}
// Tentativa que ficou aberta no diário local (queda ou relato que falhou). Com o relato já decidido,
// repete-o. Com todos os itens aceitos (queda entre o último aceite e o relato), relata accepted
// com a evidência, como a entrega teria relatado: sem error_code, e duplicate se o relato original
// chegou. Nos demais casos, claimed vira not_sent e sending (algum item em voo) vira uncertain, com os
// aceitos item a item. O not_sent do reinício leva error_code other, que gasta a tentativa: um item
// que derruba o receptor antes de sair não volta à fila para sempre (termina failed).
// 1.27: o relato perdido levava claim_next nesta mesma sessão (ctx.lostClaimNext): a repetição o leva de
// novo, o servidor devolve a tentativa que já tinha assumido (next.attempt.resumed) e ela segue para o
// despacho em vez de ficar órfã até o prazo. Devolve esse next, ou null.
async function settleJournalAttempt(ctx) {
  const attempt = ctx.journal.attempt;
  if (!attempt) return null;
  const claimNext = ctx.lostClaimNext === attempt.id && attempt.instance_id === ctx.instanceId;
  const sent = attempt.phase === 'sending',
    accepted = attempt.accepted,
    all = accepted.length > 0 && attempt.items.every(id => accepted.includes(id));
  const decided = all
    ? { outcome: 'accepted', evidence: attempt.evidence }
    : {
        outcome: sent ? 'uncertain' : 'not_sent',
        ...(sent ? {} : { error_code: 'other' }),
        ...(accepted.length ? { accepted_ids: accepted, evidence: attempt.evidence } : {}),
      };
  const out = await reportAttempt(ctx, {
    attempt_id: attempt.id,
    instance_id: attempt.instance_id,
    ...(attempt.report ?? decided),
    ...(claimNext ? { claim_next: claimOptions(ctx) } : {}),
  });
  ctx.lostClaimNext = null;
  return claimNext && out?.next && typeof out.next === 'object' ? out.next : null;
}

// Itens de uma tentativa, conferidos antes de qualquer entrega: referências sem corpo.
function checkedItems(attempt, consumerId) {
  const id = (item, key) => item[key] === undefined || isSafeId(item[key]);
  const count = (item, key) => item[key] === undefined || (Number.isSafeInteger(item[key]) && item[key] > 0);
  if (
    attempt.consumer_id !== consumerId ||
    !Array.isArray(attempt.items) ||
    attempt.items.length < 1 ||
    attempt.items.length > 50 ||
    new Set(attempt.items.map(item => item?.delivery_id)).size !== attempt.items.length ||
    !attempt.items.every(
      item =>
        item &&
        typeof item === 'object' &&
        isLedgerId(item.delivery_id) &&
        typeof item.event_key === 'string' &&
        /^[a-z]+:[A-Za-z0-9:_-]{1,200}$/.test(item.event_key) &&
        ledgerEvents.includes(item.event) &&
        ['room_id', 'response_request_id', 'turn_id', 'peer_id', 'invitation_id'].every(key => id(item, key)) &&
        ['message_id', 'private_event_id', 'in_reply_to', 'outcome_id'].every(key => count(item, key)),
    )
  )
    fail(msg('connector.ledger.attemptInvalid'));
  return attempt.items;
}
// Resultado da entrega → relato. `accepted`: IDs aceitos pelo destino; `rest`: not_sent ou uncertain
// para os demais, com `error_code`; `receipt`: recibo opaco do destino (padrão fechado, ou omitido).
function reportOutcome(ctx, items, result) {
  const all = items.map(item => item.delivery_id),
    accepted = all.filter(id => result.accepted.includes(id)),
    receipt = typeof result.receipt === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(result.receipt);
  const base = receipt ? { receipt: result.receipt } : {};
  if (accepted.length === all.length) return { ...base, outcome: 'accepted', evidence: ctx.options.evidence };
  return {
    ...base,
    outcome: result.rest === 'uncertain' ? 'uncertain' : 'not_sent',
    ...(ledgerErrorCodes.includes(result.error_code) ? { error_code: result.error_code } : {}),
    ...(accepted.length ? { accepted_ids: accepted, evidence: ctx.options.evidence } : {}),
  };
}
// Resultado para uma exceção da entrega. Antes do envio, falha de transporte, credencial ou parada do
// receptor adiam sem gastar tentativa; depois do envio, o resultado é incerto.
function failedResult(error, { sending, aborted }) {
  if (sending)
    return { accepted: [], rest: 'uncertain', error_code: error?.code === 'timeout' ? 'timeout' : 'transport_error' };
  if (aborted || error?.retryable === true || error?.code === 'delivery_deferred' || isAuthRefused(error?.status))
    return { accepted: [], rest: 'not_sent', error_code: 'delivery_deferred' };
  return { accepted: [], rest: 'not_sent', error_code: ledgerErrorCodes.includes(error?.code) ? error.code : 'other' };
}
// O que a entrega recebe além dos itens: a tentativa, a identidade, o sinal e os marcos do diário
// local. sending() põe a tentativa inteira em voo até o relato (lote ao runtime). Na escrita item a
// item, sending(id) põe só aquele item em voo e accepted(id) o tira: a fase do diário é sending só
// enquanto algum item está de fato indo para a saída, e uma queda entre dois itens relata not_sent
// para os que nunca saíram. id fora da tentativa conta como a tentativa inteira.
function deliveryHandle(ctx, attempt, record) {
  const inFlight = new Set();
  let whole = false;
  const phase = () => (whole || inFlight.size ? 'sending' : 'claimed');
  return {
    attempt,
    identity: ctx.identity,
    signal: ctx.signal,
    sending(id) {
      if (id === undefined || !record.items.includes(id)) whole = true;
      else if (!record.accepted.includes(id)) inFlight.add(id);
      if (record.phase === phase()) return;
      record.phase = phase();
      ctx.journal.save();
    },
    accepted(id) {
      if (!record.items.includes(id) || record.accepted.includes(id)) return;
      record.accepted.push(id);
      inFlight.delete(id);
      record.phase = phase();
      ctx.journal.save();
    },
  };
}
// Uma tentativa: diário local (claimed; sending antes do runtime), entrega, relato decidido gravado e
// enviado. Exceção fatal ou de credencial volta a quem chamou depois do relato; as demais só vão ao log.
async function runAttempt(ctx, attempt) {
  const { journal, options } = ctx;
  if (!isLedgerId(attempt?.id)) fail(msg('connector.ledger.attemptInvalid'));
  let items;
  try {
    items = checkedItems(attempt, journal.consumer.id);
  } catch {
    ctx.report('attempt_invalid', { attempt_id: attempt.id });
    await reportAttempt(ctx, {
      attempt_id: attempt.id,
      instance_id: ctx.instanceId,
      outcome: 'not_sent',
      error_code: 'other',
    });
    return { deferred: false };
  }
  const record = {
    id: attempt.id,
    instance_id: ctx.instanceId,
    items: items.map(item => item.delivery_id),
    phase: 'claimed',
    evidence: options.evidence,
    accepted: [],
  };
  journal.attempt = record;
  journal.save();
  ctx.report('attempt_claimed', { attempt_id: attempt.id, items: items.length });
  let result, thrown;
  try {
    result = await options.dispatch(items, deliveryHandle(ctx, attempt, record));
    if (!result || !Array.isArray(result.accepted)) fail(msg('connector.ledger.resultInvalid'));
  } catch (error) {
    thrown = error;
    result = failedResult(error, { sending: record.phase === 'sending', aborted: !!ctx.signal.aborted });
    result.accepted = [...record.accepted];
  }
  // O relato decidido só vai ao diário local se não chegar ao servidor (o reinício o repete como está).
  record.report = reportOutcome(ctx, items, result);
  const outcome = record.report,
    deferred = outcome.outcome === 'not_sent' && outcome.error_code === 'delivery_deferred' && !outcome.accepted_ids,
    stopping = !!thrown && (thrown.fatal || isAuthRefused(thrown.status)),
    // 1.27: claim_next só quando o laço seguiria direto para outro claim (sem adiamento, parada nem ready).
    claimNext = ctx.claimNext && !deferred && !stopping && !options.ready && !ctx.signal.aborted;
  let out;
  try {
    out = await reportAttempt(ctx, {
      attempt_id: attempt.id,
      instance_id: ctx.instanceId,
      ...outcome,
      ...(claimNext ? { claim_next: claimOptions(ctx) } : {}),
    });
  } catch (error) {
    journal.save();
    if (claimNext) ctx.lostClaimNext = attempt.id;
    throw error;
  }
  if (stopping) throw thrown;
  if (thrown) ctx.report('dispatch_failed', { attempt_id: attempt.id, phase: record.phase });
  const next = claimNext && out?.next && typeof out.next === 'object' ? out.next : null;
  return { deferred, next };
}
// max_items e lease_ms de um claim (claim_deliveries ou claim_next do relato).
function claimOptions(ctx) {
  const { options } = ctx;
  return {
    max_items: typeof options.maxItems === 'function' ? options.maxItems() : (options.maxItems ?? 10),
    lease_ms: options.leaseMs ?? 120000,
  };
}
// Tentativa recebida pelo claim_next que este processo não vai entregar (parada pedida durante o relato):
// volta à fila como not_sent adiado, em vez de ficar presa até o prazo.
async function releaseUnrun(ctx, attempt) {
  if (!isLedgerId(attempt?.id)) return;
  await reportAttempt(ctx, {
    attempt_id: attempt.id,
    instance_id: ctx.instanceId,
    outcome: 'not_sent',
    error_code: 'delivery_deferred',
  });
}

// Sinal de trabalho entre o fluxo e o despacho: wake() marca; next() resolve com trabalho ou parada.
function workSignal() {
  let pending = true,
    resolver = null;
  return {
    wake() {
      pending = true;
      resolver?.();
      resolver = null;
    },
    async next(signal) {
      while (!pending && !signal.aborted)
        await new Promise(resolve => {
          resolver = resolve;
          signal.addEventListener('abort', resolve, { once: true });
        });
      pending = false;
    },
  };
}
// Assume e entrega enquanto houver trabalho pronto; termina quando o claim vem vazio. Devolve a espera
// antes do próximo claim (tentativa aberta por outro processo, encerramento do servidor, adiamento).
async function drainDeliveries(ctx, deferrals, resumed = null) {
  const { options, journal, signal } = ctx;
  // Resultado do claim_next do último relato (1.27): faz as vezes do próximo claim_deliveries. resumed:
  // o da repetição de um relato perdido (settleJournalAttempt).
  let pending = resumed;
  while (!signal.aborted) {
    if (options.ready) await options.ready(signal);
    if (signal.aborted) break;
    const out =
      pending ??
      (await ctx.tool('claim_deliveries', {
        consumer_id: journal.consumer.id,
        instance_id: ctx.instanceId,
        ...claimOptions(ctx),
      }));
    if (!out || typeof out !== 'object') fail(msg('connector.ledger.claimInvalid'));
    if (out.attempt === null || out.attempt === undefined) {
      const reason = typeof out.reason === 'string' && /^[a-z_]{1,40}$/.test(out.reason) ? out.reason : 'empty';
      const asked = Number.isSafeInteger(out.retry_after_ms) && out.retry_after_ms >= 0 ? out.retry_after_ms : null;
      if (reason === 'empty') return 0;
      const pause = Math.min(
        60000,
        asked ?? (reason === 'draining' ? 5000 : reason === 'backlog_full' ? 60000 : 15000),
      );
      ctx.report('claim_waiting', { reason, wait_ms: pause });
      return pause;
    }
    const { deferred, next } = await runAttempt(ctx, out.attempt);
    if (deferred) return ledgerBackoff(deferrals.count++);
    deferrals.count = 0;
    pending = next;
  }
  if (pending?.attempt) await releaseUnrun(ctx, pending.attempt);
  return 0;
}
// Laço de despacho da sessão: relata a tentativa pendente do diário local, espera o sinal do fluxo e
// drena. Falha transitória espera com backoff; credencial, consumidor ou erro fatal encerram a sessão.
async function dispatchLoop(ctx, work, finish) {
  const { signal } = ctx,
    wait = ctx.options.wait ?? waitForPoll,
    deferrals = { count: 0 };
  let failures = 0,
    pause = 0;
  while (!signal.aborted) {
    try {
      const resumed = await settleJournalAttempt(ctx);
      if (!resumed) {
        if (pause) await wait(pause, signal);
        await work.next(signal);
      }
      pause = 0;
      if (signal.aborted) {
        if (resumed?.attempt) await releaseUnrun(ctx, resumed.attempt);
        break;
      }
      pause = await drainDeliveries(ctx, deferrals, resumed);
      if (pause) work.wake();
      failures = 0;
    } catch (error) {
      if (signal.aborted) break;
      if (error.fatal) return finish({ error });
      if (isAuthRefused(error.status)) {
        ctx.report('identity_refused');
        return finish('identity_refused');
      }
      if (error.code === 'consumer_stopped') return finish('consumer_stopped');
      if (error.code === 'consumer_not_found') return finish('fallback');
      ctx.report('dispatch_retry', /^[a-z_]{1,40}$/.test(error.code ?? '') ? { code: error.code } : {});
      pause = ledgerBackoff(failures++);
      work.wake();
    }
  }
}
// Laço do SSE protocolo 3 da sessão, com reconexão e backoff como no protocolo 2.
async function streamLoop(ctx, work, finish) {
  const { options, signal, report } = ctx,
    wait = options.wait ?? waitForPoll,
    closing = streamClosing({ report, onStreamClosed: options.onStreamClosed, onConnected: options.onConnected });
  let failures = 0;
  while (!signal.aborted) {
    try {
      const ended = await ledgerStreamOnce(ctx.state, {
        consumerId: ctx.journal.consumer.id,
        fetchFn: options.fetchFn ?? fetch,
        signal,
        report,
        closing,
        provider: ctx.identity.provider,
        onWork: () => {
          failures = 0;
          work.wake();
        },
      });
      if (signal.aborted) return;
      if (ended === 'unsupported') return finish('fallback');
      if (closing.final())
        return finish(closing.reason() === 'consumer_stopped' ? 'consumer_stopped' : closing.refused());
    } catch (error) {
      if (signal.aborted) return;
      if (error.fatal) return finish({ error });
      if (isAuthRefused(error.status) || closing.final()) return finish(closing.refused());
      failures++;
      report('reconnecting');
    }
    if (!signal.aborted) await wait(ledgerBackoff(failures), signal);
  }
}

// Identidade, consumidor e diário local da sessão; falha transitória repete com backoff. null com a
// sessão pronta; senão { outcome } (parada pedida, credencial recusada, consumidor parado, listen).
async function openSession(ctx) {
  const { options, report } = ctx,
    wait = options.wait ?? waitForPoll;
  let failures = 0;
  while (!ctx.signal.aborted) {
    try {
      const identity = await ctx.tool('whoami');
      if ((options.identityRefused ?? receiverIdentityRefused)(identity, options.provider ?? identity?.provider))
        fail(msg('connector.ledger.identityRefused'), { status: 403 });
      // A credencial listen só escuta: não abre consumidor nem assume entregas.
      if (identity.connection?.credential_kind === 'listen') return { outcome: 'listen' };
      ctx.identity = identity;
      ctx.journal = attemptJournal(options.journalFile, identity, report);
      return (await openConsumer(ctx)) ? null : { outcome: 'consumer_stopped' };
    } catch (error) {
      if (ctx.signal.aborted) break;
      if (error.fatal) throw error;
      if (isAuthRefused(error.status)) return { outcome: 'identity_refused' };
      if (error.code === 'consumer_stopped') return { outcome: 'consumer_stopped' };
      report('reconnecting');
      await wait(ledgerBackoff(++failures), ctx.signal);
    }
  }
  return { outcome: undefined };
}
// Uma sessão do diário: identidade, consumidor, fluxo p3 e despacho em paralelo até parar. Retorna
// undefined (parada pedida), 'identity_refused', 'consumer_stopped', 'fallback' (servidor recusou o p3
// ou não reconhece o consumidor) ou 'listen' (credencial sem diário); erro fatal é relançado.
async function ledgerSession(state, options, report, { claimNext = false } = {}) {
  const stop = new AbortController(),
    signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
  const ctx = {
    state,
    options,
    report,
    signal,
    instanceId: randomUUID(),
    claimNext,
    tool: (name, args = {}) =>
      callTool(state, name, args, {
        request: options.request ?? requestJson,
        signal,
        wait: options.wait,
        log: options.log,
      }),
  };
  const opened = await openSession(ctx);
  if (opened) {
    if (opened.outcome === 'identity_refused' || opened.outcome === 'consumer_stopped') report(opened.outcome);
    return opened.outcome;
  }
  report('ledger_mode', { consumer_id: ctx.journal.consumer.id, instance_id: ctx.instanceId });
  let outcome;
  const work = workSignal(),
    finish = value => {
      if (outcome === undefined) outcome = value;
      stop.abort();
    };
  await Promise.all([streamLoop(ctx, work, finish), dispatchLoop(ctx, work, finish)]);
  if (outcome?.error) throw outcome.error;
  if (outcome === 'consumer_stopped') report('consumer_stopped');
  return options.signal?.aborted ? undefined : outcome;
}

// Protocolo 2 (watchAgentEvents, ou `events` injetado) com a mesma configuração. Com `recheck`, a cada
// fluxo aberto (a partir de `recheckFrom`) confere de novo o manifesto; se o diário passou a ser
// anunciado, encerra o p2 e devolve upgraded=true.
async function eventsWithUpgrade(state, options, { recheck, recheckFrom, report }) {
  const upgrade = new AbortController(),
    signal = options.signal ? AbortSignal.any([options.signal, upgrade.signal]) : upgrade.signal;
  let opened = 0;
  const outcome = await (options.events ?? watchAgentEvents)(state, {
    ...options,
    signal,
    onConnected: async () => {
      await options.onConnected?.();
      if (!recheck || ++opened < recheckFrom) return;
      if ((await ledgerAnnounced(state, { request: options.request, signal })) === true) {
        report('ledger_available');
        upgrade.abort();
      }
    },
  });
  return { outcome, upgraded: upgrade.signal.aborted && !options.signal?.aborted };
}

// Receptor de avisos: com o diário anunciado pelo servidor, entrega pelo diário; sem ele, segue no
// protocolo 2 (watchAgentEvents, ou `events` injetado) com `notify`, como antes.
// Opções do diário:
// - consumer: { name (^[a-z0-9][a-z0-9._:-]{0,63}$, estável por destino), kind };
// - dispatch(items, delivery) entrega os itens e devolve { accepted: [delivery_id], rest, error_code,
//   receipt }; chama delivery.sending() imediatamente antes do runtime e, na escrita item a item,
//   delivery.sending(id) antes de cada item e delivery.accepted(id) depois dele. O relato tem um só
//   resto: com mais de um item por tentativa, a queda durante a escrita de um item deixa incertos ele
//   e os seguintes; por isso os receptores item a item do conector assumem um item por vez (maxItems 1);
// - evidence (runtime_ack, local_write ou channel_write); ready(signal) antes de cada claim; maxItems
//   (número ou função); leaseMs; identityRefused(identity, provider);
// - journalFile (`<cursor>.attempt.json`; sem ele, só em memória) e cursorFile (cursor do protocolo 2,
//   importado na primeira abertura do consumidor e usado no protocolo 2).
// Retorna undefined ao parar, 'identity_refused' ou 'consumer_stopped'; erro fatal da entrega é relançado.
export async function watchDeliveries(state, options = {}) {
  const report = jsonLogger('smartme-deliveries', options.log ?? console.error),
    signal = options.signal,
    wait = options.wait ?? waitForPoll;
  let ledgerAllowed =
      typeof options.dispatch === 'function' &&
      consumerNamePattern.test(options.consumer?.name ?? '') &&
      ledgerEvidence.includes(options.evidence),
    fallbacks = 0;
  while (!signal?.aborted) {
    const { announced, claimNext } = ledgerAllowed
      ? await ledgerManifest(state, { request: options.request, signal })
      : { announced: false, claimNext: false };
    if (signal?.aborted) return;
    if (announced) {
      const outcome = await ledgerSession(state, options, report, { claimNext });
      if (signal?.aborted) return;
      if (outcome !== 'fallback' && outcome !== 'listen') return outcome;
      report('ledger_fallback', { reason: outcome === 'listen' ? 'listen_credential' : 'server' });
      if (outcome === 'listen') ledgerAllowed = false;
      // O servidor anunciou o diário mas recusou o p3 ou o consumidor: espera e confere de novo.
      else {
        await wait(ledgerBackoff(fallbacks++), signal);
        continue;
      }
    }
    const { outcome, upgraded } = await eventsWithUpgrade(state, options, {
      recheck: ledgerAllowed,
      recheckFrom: announced === null ? 1 : 2,
      report,
    });
    if (!upgraded) return outcome;
  }
}
