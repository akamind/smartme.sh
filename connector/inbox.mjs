import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, lstatSync, unlinkSync, linkSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  TOKEN_PATTERN,
  fail,
  isAuthRefused,
  isFileId,
  isPrivateFile,
  jsonLogger,
  readState,
  removeIfPresent,
  runWithCleanup,
} from './core.mjs';
import {
  acquireReceiverLock,
  checkedLocalDirectory,
  guardedReplace,
  lockBusyFields,
  readNoFollow,
  releaseReceiverLock,
  syncDirectory,
  withFileLock,
  writeSynced,
} from './fs-safe.mjs';
import { callTool, requestJson } from './http.mjs';
import { waitForPoll } from './turns.mjs';
import { RECEIVER_CURSOR_SUFFIXES, enrollmentTarget, requireControlState } from './enrollment.mjs';
import { activityNotice, ledgerNotice, prepareExternalDelivery } from './notices.mjs';
import { RECEIVER_JOURNAL_SUFFIXES, eventCursorMatches } from './cursor.mjs';
import { watchAgentEvents } from './sse.mjs';
import { watchDeliveries } from './ledger.mjs';
import { msg } from './i18n.mjs';

export function writeInboxReference(directory, prepared, { maxPending = 1000 } = {}) {
  checkedLocalDirectory(directory, { privateOnly: true });
  if (
    !Number.isSafeInteger(maxPending) ||
    maxPending < 1 ||
    !prepared?.eligible ||
    !isFileId(prepared.principal_id) ||
    !/^smartme-[a-f0-9]{64}$/.test(prepared.delivery_id ?? '') ||
    (prepared.connection_id !== undefined &&
      (!isFileId(prepared.connection_id) || !Number.isSafeInteger(prepared.generation) || prepared.generation < 1))
  )
    fail(msg('connector.inbox.referenceInvalid'));
  const reference = activityNotice(prepared.reference).params.meta;
  const record = {
    type: 'smartme_inbox_reference',
    version: 1,
    principal_id: prepared.principal_id,
    delivery_id: prepared.delivery_id,
    ...(prepared.connection_id ? { connection_id: prepared.connection_id, generation: prepared.generation } : {}),
    reference,
  };
  const target = join(directory, prepared.delivery_id + '.json');
  try {
    const compatible = entry => isPrivateFile(entry, { maxBytes: 8192 }),
      incompatible = () => fail(msg('connector.inbox.referenceIncompatible')),
      { info, text } = readNoFollow(target, compatible, incompatible);
    if (!isDeepStrictEqual(JSON.parse(text), record)) incompatible();
    if (info.nlink !== 1) {
      // Uma queda entre link e unlink pode conservar nosso temporário. Só
      // recuperamos links extras inteiramente explicados por arquivos nossos.
      const pending = [];
      for (const name of readdirSync(directory))
        if (/^\.smartme-inbox-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.tmp$/.test(name)) {
          const path = join(directory, name),
            entry = lstatSync(path);
          if (entry.dev === info.dev && entry.ino === info.ino && compatible(entry)) pending.push(path);
        }
      if (!pending.length || pending.length !== info.nlink - 1) fail(msg('connector.inbox.unknownHardlink'));
      for (const path of pending) {
        const entry = lstatSync(path);
        if (entry.dev !== info.dev || entry.ino !== info.ino || !compatible(entry))
          fail(msg('connector.inbox.temporaryChanged'));
        unlinkSync(path);
      }
      syncDirectory(directory);
      const unfinished = () => fail(msg('connector.inbox.recoveryUnfinished')),
        recovered = readNoFollow(target, compatible, unfinished);
      if (
        recovered.info.dev !== info.dev ||
        recovered.info.ino !== info.ino ||
        recovered.info.nlink !== 1 ||
        !isDeepStrictEqual(JSON.parse(recovered.text), record)
      )
        unfinished();
    }
    syncDirectory(directory);
    return { queued: true, duplicate: true, delivery_id: prepared.delivery_id };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (readdirSync(directory).filter(name => /^smartme-[a-f0-9]{64}\.json$/.test(name)).length >= maxPending)
    fail(msg('connector.inbox.full'), { code: 'inbox_full' });
  const temporary = join(directory, '.smartme-inbox-' + randomUUID() + '.tmp');
  runWithCleanup(
    () => {
      writeSynced(temporary, JSON.stringify(record) + '\n');
      linkSync(temporary, target);
      syncDirectory(directory);
    },
    () => {
      if (removeIfPresent(temporary)) syncDirectory(directory);
    },
  );
  return { queued: true, duplicate: false, delivery_id: prepared.delivery_id };
}

function saveListenState(file, value, { controlFile } = {}) {
  const target = resolve(file),
    directory = dirname(target),
    lockPath = target + '.smartme-listen.lock';
  if (controlFile && target === resolve(controlFile)) fail(msg('connector.inbox.separateFiles'));
  checkedLocalDirectory(directory, { privateOnly: true });
  const inspect = () => {
    try {
      const { info, text } = readNoFollow(
          target,
          entry => isPrivateFile(entry, { maxBytes: 16384, singleLink: true }),
          () => fail(msg('connector.inbox.listenFileInvalid')),
        ),
        previous = JSON.parse(text);
      if (
        previous.credential_kind !== 'listen' ||
        previous.connection_id !== value.connection_id ||
        previous.generation !== value.generation
      )
        fail(msg('connector.inbox.listenTargetTaken'));
      return { info, text };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  };
  withFileLock(lockPath, () =>
    guardedReplace(target, JSON.stringify(value) + '\n', {
      original: inspect(),
      inspect,
      changedMessage: msg('connector.inbox.listenChanged'),
    }),
  );
}
async function issueListenState(
  state,
  identity,
  { request = requestJson, signal, now = Date.now, outputFile, controlFile } = {},
) {
  const connection = identity.connection;
  if (!connection || connection.credential_kind !== 'control' || connection.state !== 'active')
    fail(msg('connector.inbox.controlRequired'));
  const issued = await request(state, '/api/connections/listen', { method: 'POST', data: {}, signal });
  if (
    !TOKEN_PATTERN.test(issued?.token ?? '') ||
    issued.connection_id !== connection.id ||
    issued.generation !== connection.generation ||
    !Number.isSafeInteger(issued.expires_at) ||
    issued.expires_at <= now() + 1000 ||
    issued.expires_at > now() + 10 * 60000
  )
    fail(msg('connector.inbox.listenRefused'));
  const listen = {
    url: state.url,
    token: issued.token,
    credential_kind: 'listen',
    provider: identity.provider,
    client_kind: state.client_kind,
    participant_id: identity.id,
    connection_id: issued.connection_id,
    generation: issued.generation,
    expires_at: issued.expires_at,
  };
  if (outputFile) saveListenState(outputFile, listen, { controlFile });
  return listen;
}
export async function refreshListen(options, { request = requestJson, log = console.log, now = Date.now } = {}) {
  const target = enrollmentTarget(options, { required: true }),
    state = requireControlState(readState(target.file)),
    identity = await callTool(state, 'whoami', {}, { request });
  const outputFile = resolve(options.output ?? target.file + '.listen.json');
  const listen = await issueListenState(state, identity, { request, now, outputFile, controlFile: target.file });
  const result = {
    state_file: outputFile,
    connection_id: listen.connection_id,
    generation: listen.generation,
    expires_at: listen.expires_at,
  };
  log(JSON.stringify(result));
  return result;
}

// Arquivos da execução: control, diretório da fila e cursor próprio, privados e separados da
// identidade e dos cursores dos receptores existentes.
function inboxPaths(options) {
  if (
    !options['state-file'] ||
    Object.keys(options).some(key => !['state-file', 'cursor-file', 'inbox-dir', 'once'].includes(key))
  )
    fail(msg('connector.inbox.usage'));
  const stateFile = resolve(options['state-file']),
    state = requireControlState(readState(stateFile)),
    directory = resolve(options['inbox-dir'] ?? stateFile + '.inbox');
  const cursorFile = resolve(options['cursor-file'] ?? stateFile + '.inbox.events.json');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  checkedLocalDirectory(directory, { privateOnly: true });
  checkedLocalDirectory(dirname(cursorFile), { privateOnly: true });
  if (
    cursorFile === stateFile ||
    [...RECEIVER_CURSOR_SUFFIXES, ...RECEIVER_JOURNAL_SUFFIXES, '.listen.json'].some(
      suffix => cursorFile === stateFile + suffix,
    )
  )
    fail(msg('connector.inbox.cursorExclusive'));
  return { stateFile, state, directory, cursorFile };
}
function checkInboxIdentity(identity) {
  if (
    identity?.kind !== 'agent' ||
    !identity.enabled ||
    !isFileId(identity.id) ||
    identity.provider !== 'external' ||
    (identity.connection &&
      (identity.connection.credential_kind !== 'control' || identity.connection.state !== 'active'))
  )
    fail(msg('connector.inbox.externalRequired'), { status: 403 });
}
// Um cursor já gravado precisa ser privado e desta identidade ou conexão; ausente, nada a conferir.
function checkInboxCursor(cursorFile, identity) {
  try {
    const refused = () => fail(msg('connector.inbox.cursorRefused')),
      { text } = readNoFollow(
        cursorFile,
        info => isPrivateFile(info, { maxBytes: 1048576, singleLink: true }),
        refused,
      );
    if (!eventCursorMatches(JSON.parse(text), identity)) refused();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
// Sinal de vida da conexão a cada minuto, com runtime unknown; uma falha só é registrada.
async function inboxHeartbeat(state, { request, signal, heartbeatWait, report }) {
  while (!signal.aborted) {
    try {
      await request(state, '/api/connections/heartbeat', {
        method: 'POST',
        data: { runtime: 'unknown' },
        signal,
      });
    } catch {
      if (!signal.aborted) report('heartbeat_unavailable');
    }
    if (!signal.aborted) await heartbeatWait(60000, signal);
  }
}
// fetch do feed SSE. Numa conexão usa a credencial listen (`listen`, a primeira já emitida):
// renova faltando 45 s para vencer, ou uma vez após recusa, e encerra o fluxo antes do vencimento.
// Recusa e feed ausente param a execução (78 e 1).
function listenFeedFetch(listen, { state, identity, stateFile, request, signal, now, fetchFn, stop }) {
  return async (url, parameters) => {
    let response, streamController, timer;
    const connect = async (force = false) => {
      if (identity.connection) {
        if (force || !listen || listen.expires_at - now() <= 45000)
          listen = await issueListenState(state, identity, {
            request,
            signal,
            now,
            outputFile: stateFile + '.listen.json',
            controlFile: stateFile,
          });
        streamController = new AbortController();
        timer = setTimeout(() => streamController.abort(), Math.max(1, listen.expires_at - now() - 45000));
      }
      return fetchFn(url, {
        ...parameters,
        ...(listen
          ? {
              headers: { ...parameters.headers, Authorization: 'Bearer ' + listen.token },
              signal: AbortSignal.any([signal, streamController.signal]),
            }
          : {}),
      });
    };
    try {
      response = await connect();
      if (listen && isAuthRefused(response.status)) {
        clearTimeout(timer);
        await response.body?.cancel?.().catch(() => {});
        response = await connect(true);
      }
      if (isAuthRefused(response.status)) {
        stop(78);
        await response.body?.cancel?.().catch(() => {});
        fail(msg('connector.inbox.connectionRefused'), { status: response.status, fatal: true });
      }
      if (response.status === 404) {
        stop(1);
        await response.body?.cancel?.().catch(() => {});
        fail(msg('connector.inbox.sseRequired'), { fatal: true });
      }
      if (!response.ok) {
        clearTimeout(timer);
        await response.body?.cancel?.().catch(() => {});
        return response;
      }
      return {
        ...response,
        ok: response.ok,
        status: response.status,
        headers: response.headers,
        body: {
          async *[Symbol.asyncIterator]() {
            try {
              for await (const chunk of response.body) yield chunk;
            } finally {
              clearTimeout(timer);
            }
          },
          cancel: async () => {
            clearTimeout(timer);
            streamController?.abort();
            await response.body?.cancel?.().catch(() => {});
          },
        },
      };
    } catch (error) {
      clearTimeout(timer);
      throw error;
    }
  };
}
// Diagnósticos do feed reduzidos aos eventos da fila; identidade ou cursor recusados param com 78.
// stream_closed traz o motivo do quadro `closed` (rótulo validado) e se a credencial é recuperável.
// Diagnósticos do replay v2 (B06), já validados pelo watchAgentEvents: só números e rótulos.
const inboxReplayEvents = new Set(['replay_head', 'cursor_ahead', 'replay_complete', 'replay_frame_skipped']);
// Diagnósticos do diário de entregas (1.13) que a fila repassa: só IDs, contagens e rótulos.
const inboxLedgerEvents = new Set([
  'attempt_reported',
  'attempt_settled',
  'journal_reset',
  'backlog_full',
  'cursor_behind',
  'claim_waiting',
  'ledger_fallback',
]);

// Entrega da fila pelo diário (1.13): cada item é revalidado como no protocolo 2
// (prepareExternalDelivery) e gravado na fila (local_write, item a item, só o item em curso em voo).
// Inaplicável é cancelado; sala pausada, fila cheia e o fim de --once devolvem o resto à fila sem
// gastar tentativa. Um item por tentativa (maxItems 1): nada que nunca foi gravado fica incerto.
function inboxDispatch({ state, request, now, directory, persist, report, once }) {
  return async (items, delivery) => {
    const accepted = [];
    // halted: depois de fila cheia, erro com itens já gravados ou --once, o resto volta à fila.
    let deferred = false,
      halted = false;
    for (const item of items) {
      if (halted || delivery.signal.aborted || once.queued) {
        deferred = true;
        continue;
      }
      let prepared;
      try {
        prepared = await prepareExternalDelivery(state, ledgerNotice(item, delivery.identity), {
          request,
          signal: delivery.signal,
          now,
          principalId: delivery.identity.id,
        });
      } catch (error) {
        // Sem nada gravado, a exceção decide o relato da tentativa inteira.
        if (error.code !== 'delivery_deferred' && !accepted.length) throw error;
        deferred = true;
        halted = error.code !== 'delivery_deferred';
        continue;
      }
      if (!prepared.eligible) continue;
      delivery.sending(item.delivery_id);
      try {
        persist(directory, prepared);
      } catch (error) {
        // A gravação é atômica (link): falhou, não gravou.
        if (error.code !== 'inbox_full') return { accepted, rest: 'not_sent', error_code: 'write_failed' };
        report('inbox_full');
        deferred = halted = true;
        continue;
      }
      accepted.push(item.delivery_id);
      delivery.accepted(item.delivery_id);
      report('queued');
      if (once.enabled) once.queue();
    }
    return { accepted, rest: 'not_sent', error_code: deferred ? 'delivery_deferred' : 'inapplicable' };
  };
}

function inboxFeedLog(line, { stop, report }) {
  let item;
  try {
    item = JSON.parse(line);
  } catch {
    return;
  }
  if (item.event === 'identity_refused') stop(78);
  else if (item.event === 'consumer_stopped') {
    stop(78);
    report('consumer_stopped');
  } else if (item.event === 'cursor_reset') {
    stop(78);
    report('cursor_refused');
  } else if (['connected', 'reconnecting', 'notice_skipped'].includes(item.event)) report(item.event);
  else if (item.event === 'stream_closed')
    report('stream_closed', { reason: item.reason, recoverable: item.recoverable });
  else if (item.event === 'ledger_mode') report('ledger_mode', { consumer_id: item.consumer_id });
  else if (inboxLedgerEvents.has(item.event)) {
    const { component: _component, event, ...details } = item;
    report(event, details);
  } else if (inboxReplayEvents.has(item.event)) {
    const { component: _component, event, ...details } = item;
    report(event, details);
  }
}

// Nome do consumidor da fila no diário: um por diretório de fila (inbox:<hash do caminho>).
function inboxConsumerName(directory) {
  return 'inbox:' + createHash('sha256').update(directory).digest('hex').slice(0, 32);
}
// Produz somente referências duráveis. Não há consumidor/hook nem ACK do runtime.
export async function watchExternalInbox(
  options = {},
  {
    signals = process,
    request = requestJson,
    fetchFn = fetch,
    wait = waitForPoll,
    heartbeatWait = waitForPoll,
    log = console.error,
    now = Date.now,
    watch = watchAgentEvents,
    persist = writeInboxReference,
  } = {},
) {
  const controller = new AbortController(),
    signal = controller.signal;
  let exitCode = 0,
    lock,
    cursorLock,
    heartbeat,
    onceStop,
    onceQueued = false,
    phase = 'configuration',
    identity,
    listen;
  const report = jsonLogger('smartme-inbox', log);
  const stop = code => {
      exitCode = code;
      controller.abort();
    },
    cancel = () => stop(0);
  signals?.on('SIGTERM', cancel);
  signals?.on('SIGINT', cancel);
  try {
    const { stateFile, state, directory, cursorFile } = inboxPaths(options);
    lock = await acquireReceiverLock(join(directory, '.watch-inbox.lock'));
    if (lock.recovered) report('lock_recovered', lock.recovered);
    // Mesmo lock cooperativo da CLI JSONL: cada consumidor ainda precisa de
    // cursor próprio; bibliotecas arbitrárias podem ignorar esses locks.
    cursorLock = await acquireReceiverLock(cursorFile + '.watch-events.lock');
    if (cursorLock.recovered) report('lock_recovered', cursorLock.recovered);
    phase = 'identity';
    identity = await callTool(state, 'whoami', {}, { request, signal });
    checkInboxIdentity(identity);
    phase = 'configuration';
    checkInboxCursor(cursorFile, identity);
    phase = 'identity';
    try {
      await callTool(state, 'report_activity_capability', { support: 'none' }, { request, signal });
    } catch {
      report('activity_capability_unavailable');
    }
    if (identity.connection) {
      listen = await issueListenState(state, identity, {
        request,
        signal,
        now,
        outputFile: stateFile + '.listen.json',
        controlFile: stateFile,
      });
      heartbeat = inboxHeartbeat(state, { request, signal, heartbeatWait, report });
    }
    const feedFetch = listenFeedFetch(listen, { state, identity, stateFile, request, signal, now, fetchFn, stop });
    const once = {
      enabled: !!options.once,
      queued: false,
      queue() {
        this.queued = onceQueued = true;
        onceStop ??= setImmediate(() => stop(0));
      },
    };
    phase = 'stream';
    await watchDeliveries(state, {
      events: watch,
      consumer: { name: inboxConsumerName(directory), kind: 'inbox' },
      evidence: 'local_write',
      journalFile: cursorFile + '.attempt.json',
      maxItems: 1,
      dispatch: inboxDispatch({ state, request, now, directory, persist, report, once }),
      provider: identity.provider,
      signal,
      cursorFile,
      request,
      fetchFn: feedFetch,
      wait,
      log: line => inboxFeedLog(line, { stop, report }),
      notify: async notice => {
        if (onceQueued) fail(msg('connector.inbox.onceCaptured'), { code: 'delivery_deferred' });
        const prepared = await prepareExternalDelivery(state, notice, {
          request,
          signal,
          now,
          principalId: identity.id,
        });
        if (!prepared.eligible) return;
        persist(directory, prepared);
        report('queued');
        if (options.once) {
          onceQueued = true;
          onceStop = setImmediate(() => stop(0));
        }
      },
    });
  } catch (error) {
    if (!signal.aborted) {
      exitCode = phase === 'configuration' || isAuthRefused(error.status) ? 78 : 1;
      if (error.code === 'lock_busy') report('lock_busy', lockBusyFields(error));
      report('stopped_with_error');
    }
  } finally {
    controller.abort();
    clearImmediate(onceStop);
    await heartbeat;
    signals?.removeListener('SIGTERM', cancel);
    signals?.removeListener('SIGINT', cancel);
    for (const held of [cursorLock, lock])
      if (held) await releaseReceiverLock(held).catch(() => report('lock_cleanup_failed'));
  }
  return exitCode;
}
