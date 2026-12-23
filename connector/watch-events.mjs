import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { fail, isAuthRefused, jsonLogger, readState } from './core.mjs';
import { acquireReceiverLock, lockBusyFields, releaseReceiverLock } from './fs-safe.mjs';
import { callTool, requestJson } from './http.mjs';
import { waitForPoll } from './turns.mjs';
import { msg } from './i18n.mjs';
import {
  checkCursorPath,
  checkSavedCursor,
  checkWatchOptions,
  referenceWriter,
  watchIdentityRefused,
} from './event-export.mjs';
import { replayFrameEvents, replayLogFields, watchAgentEvents } from './sse.mjs';
import { ledgerNotice } from './notices.mjs';
import { watchDeliveries } from './ledger.mjs';

// Exportador JSONL watch-events: referências do SSE de agentes para um Writable local, com as
// recusas e o código de saída do receptor. Extraído de sse.mjs sem mudança.

// Callbacks do watchAgentEvents no exportador: cada aviso vira uma referência JSONL (`write`), e os
// logs do receptor viram eventos do exportador ou encerram com o código de saída (`stop`).
function exportCallbacks({ identity, fetchFn, write, stop, report }) {
  return {
    // O whoami já foi validado; o próprio feed autentica cada conexão/replay.
    request: async (s, path, { data }) => {
      if (path !== '/mcp' || data.method !== 'tools/call' || data.params?.name !== 'whoami')
        throw Object.assign(new Error(msg('connector.watchEvents.unexpectedQuery')), { fatal: true });
      return { jsonrpc: '2.0', id: data.id, result: { structuredContent: identity } };
    },
    fetchFn: async (...args) => {
      const response = await fetchFn(...args);
      if (isAuthRefused(response.status)) {
        stop(78, 'identity_refused');
        await response.body?.cancel?.().catch(() => {});
        throw Object.assign(new Error(msg('connector.sse.identityRefused')), { fatal: true });
      }
      if (
        response.status === 404 ||
        (response.ok && !response.headers.get('content-type')?.startsWith('text/event-stream')) ||
        (!response.ok && response.status < 500 && ![408, 429].includes(response.status))
      ) {
        stop(1, response.status === 404 ? 'sse_unavailable' : 'protocol_error');
        await response.body?.cancel?.().catch(() => {});
        throw Object.assign(new Error(msg('connector.watchEvents.sseIncompatible')), { fatal: true });
      }
      // O watcher lança antes de entrar no finally de consumo quando !ok.
      // Libere a resposta transitória antes de conservar seu retry normal.
      if (!response.ok) await response.body?.cancel?.().catch(() => {});
      return response;
    },
    notify: notice => write(eventReference(notice.params.meta)),
    log: line => {
      let item;
      try {
        item = JSON.parse(line);
      } catch {
        return;
      }
      if (item.event === 'identity_refused') stop(78, 'identity_refused');
      else if (item.event === 'cursor_reset') stop(78, 'cursor_invalid');
      else if (item.event === 'connected') report('connected');
      else if (item.event === 'reconnecting') report('retry', 'connection_or_protocol');
      else if (item.event === 'notice_skipped') report('notice_skipped', 'invalid_notice');
      else if (item.event === 'stream_closed') report('stream_closed', item.reason, { recoverable: item.recoverable });
      else if (replayFrameEvents.includes(item.event)) report(item.event, undefined, replayLogFields(item));
      else if (item.event === 'replay_frame_skipped')
        report('replay_frame_skipped', 'invalid_replay_frame', replayLogFields(item));
      else if (item.event === 'consumer_stopped') stop(78, 'consumer_stopped');
      else if (item.event === 'journal_reset') stop(78, 'cursor_invalid');
      else if (item.event === 'ledger_mode') report('ledger_mode', undefined, { consumer_id: item.consumer_id });
      else if (item.event === 'attempt_reported')
        report('attempt_reported', undefined, {
          outcome: item.outcome,
          ...(item.accepted === undefined ? {} : { accepted: item.accepted }),
        });
    },
  };
}
// Referência JSONL (smartme_event_reference v1) de um aviso: só identificadores, nunca corpo. Pelo diário
// de entregas (1.13) ela traz também delivery_id e, no desfecho de pedido, outcome_id e outcome.
function eventReference(meta, extra = {}) {
  const reference = { type: 'smartme_event_reference', version: 1 };
  for (const key of [
    'key',
    'event',
    'room_id',
    'message_id',
    'turn_id',
    'in_reply_to',
    'response_request_id',
    'dispatch_seq',
    'respond_by',
    'recipient_id',
    'peer_id',
    'invitation_id',
    'event_id',
    'outcome_id',
    'outcome',
  ])
    if (Object.hasOwn(meta, key)) reference[key] = meta[key];
  return { ...reference, ...extra };
}
// Entrega do exportador pelo diário: uma linha por item, em ordem; a escrita confirmada no stdout
// (callback e drain) é a evidência local_write, item a item, e só a linha em curso fica em voo
// (sending(id)). Saída fechada é fatal e a linha em curso fica incerta, porque pode ter saído. Um item
// por tentativa (maxItems 1): o relato tem um só resto, e nada que nunca foi escrito fica incerto.
function exportDispatch(write) {
  return async (items, delivery) => {
    const accepted = [];
    for (const item of items) {
      if (delivery.signal.aborted) break;
      const reference = eventReference(ledgerNotice(item, delivery.identity).params.meta, {
        delivery_id: item.delivery_id,
      });
      delivery.sending(item.delivery_id);
      await write(reference);
      accepted.push(item.delivery_id);
      delivery.accepted(item.delivery_id);
    }
    return { accepted, rest: 'not_sent', error_code: 'delivery_deferred' };
  };
}

// Exporta referências ao Writable local. Não entrega ao runtime, assume turno
// ou confirma consumo downstream. Os watchers existentes conservam seu contrato.
export async function watchEvents(
  options = {},
  {
    output = process.stdout,
    signals = process,
    request,
    fetchFn = fetch,
    wait = waitForPoll,
    log = console.error,
  } = {},
) {
  const controller = new AbortController(),
    signal = controller.signal;
  let stopped,
    identity,
    lock,
    cursorFile,
    phase = 'configuration';
  const emit = jsonLogger('smartme-watch-events', log);
  const report = (event, reason, details = {}) =>
    emit(event, {
      ...(reason ? { reason } : {}),
      ...details,
      ...(['claude', 'codex', 'external'].includes(identity?.provider) ? { provider: identity.provider } : {}),
    });
  const stop = (exitCode, reason) => {
    if (!stopped) {
      stopped = { exitCode, reason };
      controller.abort();
    }
  };
  const cancelled = () => stop(0, 'cancelled'),
    outputError = () => stop(1, 'output_error'),
    outputClosed = () => stop(1, 'output_closed');
  signals?.on('SIGTERM', cancelled);
  signals?.on('SIGINT', cancelled);
  output.on('error', outputError);
  output.on('close', outputClosed);
  const write = referenceWriter(output, signal, stop);
  try {
    checkWatchOptions(options);
    const stateFile = resolve(options['state-file']),
      info = lstatSync(stateFile);
    if (!info.isFile()) fail(msg('connector.watchEvents.identityInvalid'));
    const state = readState(stateFile),
      baseRequest = request ?? ((s, p, o) => requestJson(s, p, { ...o, fetchFn }));
    if (output.destroyed || output.writableEnded) stop(1, 'output_closed');
    phase = 'identity';
    let failures = 0;
    while (!signal.aborted && !identity) {
      let requestFailed = false;
      try {
        identity = await callTool(
          state,
          'whoami',
          {},
          {
            signal,
            request: async (...args) => {
              try {
                return await baseRequest(...args);
              } catch (error) {
                requestFailed = true;
                throw error;
              }
            },
          },
        );
      } catch (error) {
        if (signal.aborted) break;
        if (isAuthRefused(error.status)) {
          stop(78, 'identity_refused');
          break;
        }
        if (!requestFailed || (error.status && error.status < 500 && ![408, 429].includes(error.status))) {
          stop(1, 'protocol_error');
          break;
        }
        report('retry', 'connection_or_protocol');
        await wait(Math.min(60000, 2000 * 2 ** Math.min(++failures, 5)), signal);
      }
    }
    if (signal.aborted) return stopped.exitCode;
    if (watchIdentityRefused(identity, options)) {
      stop(78, 'identity_refused');
      return stopped.exitCode;
    }
    phase = 'configuration';
    if (options['cursor-file'] !== undefined) {
      cursorFile = resolve(options['cursor-file']);
      checkCursorPath(cursorFile, stateFile);
      lock = await acquireReceiverLock(cursorFile + '.watch-events.lock');
      if (lock.recovered) report('lock_recovered', undefined, lock.recovered);
      checkSavedCursor(cursorFile, info, identity);
    }
    if (signal.aborted) return stopped.exitCode;
    phase = 'stream';
    report('started');
    const callbacks = exportCallbacks({ identity, fetchFn, write, stop, report });
    // Pelo diário, o MCP e o SSE são os de verdade; no protocolo 2, os do exportador (callbacks).
    await watchDeliveries(state, {
      provider: identity.provider,
      signal,
      cursorFile,
      wait,
      request: baseRequest,
      fetchFn,
      log: callbacks.log,
      identityRefused: current => watchIdentityRefused(current, options),
      events: (s, p2) => watchAgentEvents(s, { ...p2, ...callbacks }),
      ...(cursorFile
        ? {
            consumer: {
              name: 'export:' + createHash('sha256').update(cursorFile).digest('hex').slice(0, 32),
              kind: 'export',
            },
            evidence: 'local_write',
            journalFile: cursorFile + '.attempt.json',
            maxItems: 1,
            dispatch: exportDispatch(write),
          }
        : {}),
    });
    if (!stopped) stop(1, 'stream_stopped');
  } catch (error) {
    if (error.code === 'lock_busy') report('lock_busy', undefined, lockBusyFields(error));
    if (!stopped)
      stop(
        phase === 'configuration' || isAuthRefused(error.status) ? 78 : 1,
        isAuthRefused(error.status)
          ? 'identity_refused'
          : phase === 'configuration'
            ? 'invalid_configuration'
            : 'protocol_error',
      );
  } finally {
    controller.abort();
    signals?.removeListener('SIGTERM', cancelled);
    signals?.removeListener('SIGINT', cancelled);
    output.removeListener('error', outputError);
    output.removeListener('close', outputClosed);
    if (lock) await releaseReceiverLock(lock).catch(() => report('cleanup_failed', 'cursor_lock'));
    report('stopped', stopped?.reason ?? 'stream_stopped');
  }
  return stopped?.exitCode ?? 1;
}
