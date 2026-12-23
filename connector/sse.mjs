import { checkOrigin, fail, isAuthRefused, isPrivateFile, jsonLogger } from './core.mjs';
import { readNoFollow, writePrivateJson } from './fs-safe.mjs';
import { callTool, requestJson } from './http.mjs';
import { eventCursorMatches } from './cursor.mjs';
import { waitForPoll, watchTurns } from './turns.mjs';
import { activityNotice } from './notices.mjs';
import { msg } from './i18n.mjs';

const privateCursorInvalid = () => fail(msg('connector.cursor.invalid'));

// Diagnósticos do replay (protocolo 2 do SSE): cabeça legível capturada, cursor à frente dela e
// término do histórico. Chegam ao log só como números e rótulos e nunca alteram o cursor.
export const replayFrameEvents = ['replay_head', 'cursor_ahead', 'replay_complete'];
const replayCursorValue = value => Number.isSafeInteger(value) && value >= 0;
// Campos relatados de um frame do replay; null quando o frame está malformado.
function replayReport(event, data) {
  if (!data || typeof data !== 'object') return null;
  const cursors = keys => keys.every(key => replayCursorValue(data[key]));
  if (event === 'replay_head') {
    const enabled = data.private_track === 'enabled';
    if (
      data.protocol !== 2 ||
      !(enabled || data.private_track === 'disabled') ||
      !cursors(['after_id', 'private_after_id', 'head_after_id']) ||
      (enabled ? !replayCursorValue(data.head_private_after_id) : data.head_private_after_id !== null)
    )
      return null;
    return {
      head_after_id: data.head_after_id,
      head_private_after_id: data.head_private_after_id,
      private_track: data.private_track,
    };
  }
  if (event === 'cursor_ahead') {
    const keys =
      data.track === 'room'
        ? ['after_id', 'head_after_id']
        : data.track === 'private'
          ? ['private_after_id', 'head_private_after_id']
          : null;
    if (!keys || !cursors(keys)) return null;
    return { track: data.track, ...Object.fromEntries(keys.map(key => [key, data[key]])) };
  }
  if (
    data.scope !== 'history' ||
    !cursors(['after_id', 'private_after_id', 'head_after_id']) ||
    !(data.head_private_after_id === null || replayCursorValue(data.head_private_after_id))
  )
    return null;
  return {
    after_id: data.after_id,
    private_after_id: data.private_after_id,
    head_after_id: data.head_after_id,
    head_private_after_id: data.head_private_after_id,
    scope: 'history',
  };
}
// Campos desses diagnósticos que o watch-events repassa ao stderr: só números e rótulos.
const replayLogKeys = [
  'track',
  'after_id',
  'private_after_id',
  'head_after_id',
  'head_private_after_id',
  'private_track',
  'scope',
  'frame',
];
export const replayLogFields = item =>
  Object.fromEntries(replayLogKeys.filter(key => Object.hasOwn(item, key)).map(key => [key, item[key]]));
// Relata um diagnóstico do replay, ou o frame pulado, e avisa onReplayComplete no término.
async function reportReplayFrame(item, report, onReplayComplete) {
  const info = replayReport(item.event, item.data);
  if (!info) return report('replay_frame_skipped', { frame: item.event });
  report(item.event, info);
  if (item.event === 'replay_complete') await onReplayComplete?.({ ...info });
}
// Quadros do protocolo 3 (diário de entregas, 1.13): sinais de que há trabalho e avisos de
// operação. O trabalho em si sai por claim_deliveries; o p3 não emite notification nem cursor.
const ledgerFrameEvents = ['consumer', 'delivery_ready', 'backlog_full', 'cursor_behind'];
// JSON inválido num diagnóstico do replay, num quadro do p3 ou no `closed` não derruba o fluxo: o
// frame chega sem dados e é pulado com log. Nos demais eventos o erro continua encerrando a conexão.
function eventStreamData(event, text) {
  if (!replayFrameEvents.includes(event) && !ledgerFrameEvents.includes(event) && event !== 'closed')
    return JSON.parse(text);
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export async function* parseEventStream(body) {
  const decoder = new TextDecoder();
  let buffer = '',
    event = 'message',
    data = [];
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    if (buffer.length > 1048576) fail(msg('connector.sse.eventTooLarge'));
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).replace(/\r$/, '');
      buffer = buffer.slice(end + 1);
      if (!line) {
        if (data.length) yield { event, data: eventStreamData(event, data.join('\n')) };
        event = 'message';
        data = [];
      } else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      if (data.reduce((n, s) => n + s.length, 0) > 1048576) fail(msg('connector.sse.eventTooLarge'));
    }
  }
}
// Turno e pedido de resposta pendentes são "estado atual": o servidor reenvia o aviso enquanto
// a pendência existir e deduplica por stream. Mensagens, respostas e eventos privados são
// históricos: avançam pelo cursor e são deduplicados pelas chaves persistidas.
const isCurrentStateKey = key => key.startsWith('turn:') || key.startsWith('response:');
// Identidade que o receptor recusa: não é agente habilitado do provedor pedido ou tem conexão inativa.
export function receiverIdentityRefused(current, provider) {
  return (
    current.kind !== 'agent' ||
    current.provider !== provider ||
    !current.enabled ||
    (current.connection && current.connection.state !== 'active')
  );
}
// Aviso de um evento `notification`. Inválido ou de tipo desconhecido, relata notice_skipped e
// devolve null.
function streamNotice(data, report) {
  try {
    return activityNotice(data);
  } catch {
    // Evento novo ou malformado não trava o receptor; o evento `cursor` avança depois dele.
    const type = data?.event;
    report('notice_skipped', {
      reason: 'invalid_notice',
      ...(typeof type === 'string' && /^[a-z][a-z_]{0,39}$/.test(type) ? { event_type: type } : {}),
    });
    return null;
  }
}
// Quadro `closed` (protocolo 2): o último antes de o servidor encerrar o fluxo por motivo de
// credencial, com o motivo (rótulo) e se o mesmo token pode voltar a valer (`recoverable`:
// identidade reativada, listen renovada). Inválido, é pulado com log, sem derrubar o fluxo. O motivo
// vale até a próxima abertura do fluxo: entra no identity_refused seguinte e, não recuperável, faz a
// recusa ser imediata, sem reconectar. Servidores 1.11.0 e anteriores não enviam o quadro.
export function streamClosing({ report, onStreamClosed, onConnected }) {
  let closed = null;
  return {
    // Fluxo aberto com sucesso: esquece o motivo anterior e avisa onConnected.
    async opened() {
      closed = null;
      await onConnected?.();
    },
    // true quando o quadro é válido: depois dele o fluxo não entrega mais nada.
    async frame(data) {
      if (
        !data ||
        typeof data !== 'object' ||
        typeof data.reason !== 'string' ||
        !/^[a-z_]{1,40}$/.test(data.reason) ||
        typeof data.recoverable !== 'boolean'
      ) {
        report('frame_skipped', { frame: 'closed' });
        return false;
      }
      closed = { reason: data.reason, recoverable: data.recoverable };
      report('stream_closed', closed);
      await onStreamClosed?.({ ...closed });
      return true;
    },
    final: () => closed?.recoverable === false,
    reason: () => closed?.reason,
    refused() {
      report('identity_refused', closed ? { reason: closed.reason } : {});
      return 'identity_refused';
    },
  };
}

// Receptor SSE com cursor privado; sem SSE no servidor (404), segue pelo polling legado.
// Retorna 'identity_refused' quando a credencial é recusada. Eventos desconhecidos são pulados.
// `seen` (Map chave → sala), quando informado, dá aos avisos de estado atual o escopo da sessão
// do chamador (canal Claude): ficam só em memória, fora do cursor, e o chamador pode esquecê-los
// por sala. Sem ele, receptores duráveis (Codex, filas) persistem essas chaves para não repetir
// a entrega ao reiniciar enquanto a pendência for a mesma.
// Pede o protocolo 2 (servidores 1.9.x ignoram o parâmetro): replay_head, cursor_ahead e
// replay_complete viram log, e onReplayComplete(info) é avisado no término do histórico.
// O quadro `closed` vira log (stream_closed) e onStreamClosed({ reason, recoverable }); não
// recuperável, retorna 'identity_refused' sem reconectar. onConnected() é avisado a cada fluxo
// aberto com sucesso.
export async function watchAgentEvents(
  state,
  {
    notify,
    signal,
    provider = 'claude',
    cursorFile,
    request = requestJson,
    fetchFn = fetch,
    wait = waitForPoll,
    log = console.error,
    interval = 5000,
    now = Date.now,
    seen,
    onReplayComplete,
    onStreamClosed,
    onConnected,
  } = {},
) {
  const report = jsonLogger('smartme-events', log),
    sessionScoped = seen !== undefined,
    pending = seen ?? new Map(),
    history = new Set(),
    closing = streamClosing({ report, onStreamClosed, onConnected });
  let identity,
    after = 0,
    privateAfter = 0,
    failures = 0;
  const loadCursor = () => {
    if (!cursorFile) return;
    try {
      const saved = JSON.parse(readNoFollow(cursorFile, isPrivateFile, privateCursorInvalid).text);
      if (!eventCursorMatches(saved, identity)) fail(msg('connector.sse.cursorOtherIdentity'));
      after = saved.after_id;
      if (Number.isSafeInteger(saved.private_after_id) && saved.private_after_id >= 0)
        privateAfter = saved.private_after_id;
      // Cursores antigos também guardavam chaves de estado atual; na sessão elas não valem.
      for (const key of (saved.seen ?? []).slice(-500))
        if (!isCurrentStateKey(key)) history.add(key);
        else if (!sessionScoped) pending.set(key, null);
    } catch (error) {
      if (error.code !== 'ENOENT') report('cursor_reset');
    }
  };
  const save = () => {
    if (!cursorFile) return;
    writePrivateJson(cursorFile, {
      principal_id: identity.id,
      ...(identity.connection
        ? { connection_id: identity.connection.id, generation: identity.connection.generation }
        : {}),
      after_id: after,
      private_after_id: privateAfter,
      seen: [...history, ...(sessionScoped ? [] : pending.keys())].slice(-500),
    });
  };
  while (!signal?.aborted) {
    try {
      // Dentro do laço: smartme.sh indisponível ao iniciar vira nova tentativa, não rejeição.
      if (!identity) {
        const current = await callTool(state, 'whoami', {}, { request, signal, wait });
        if (receiverIdentityRefused(current, provider)) fail(msg('connector.ledger.identityRefused'), { status: 403 });
        identity = current;
        loadCursor();
      }
      const res = await fetchFn(
        checkOrigin(state.url) + '/api/agent/events?protocol=2&after=' + after + '&private_after=' + privateAfter,
        { headers: { Authorization: 'Bearer ' + state.token, Accept: 'text/event-stream' }, redirect: 'error', signal },
      );
      if (isAuthRefused(res.status)) fail(msg('connector.sse.identityRefused'), { status: res.status });
      if (res.status === 404) {
        await res.body?.cancel?.().catch(() => {});
        return watchTurns(state, {
          notify,
          signal,
          provider,
          cursorFile: cursorFile ? cursorFile + '.legacy.json' : undefined,
          request,
          wait,
          log,
          interval,
          now,
          seen: pending,
        });
      }
      if (!res.ok || !res.headers.get('content-type')?.startsWith('text/event-stream'))
        fail(msg('connector.sse.eventsUnavailable'));
      report('connected', { provider });
      failures = 0;
      const streamKeys = new Set();
      let firstBatch = true;
      try {
        await closing.opened();
        for await (const item of parseEventStream(res.body)) {
          if (signal?.aborted) break;
          if (item.event === 'notification') {
            const notice = streamNotice(item.data, report);
            if (!notice) continue;
            const key = notice.params.meta.key;
            if (isCurrentStateKey(key)) {
              // No mesmo stream o servidor só repete a chave depois que a pendência saiu e voltou
              // (pausa e retomada, por exemplo): é um aviso novo.
              const repeated = streamKeys.has(key);
              streamKeys.add(key);
              if (pending.has(key) && !repeated) continue;
              // Registrada antes do aviso: o cliente pode chamar claim_turn antes do callback de escrita.
              pending.set(key, notice.params.meta.room_id ?? null);
              try {
                await notify(notice);
              } catch (error) {
                pending.delete(key);
                throw error;
              }
              if (signal?.aborted) {
                pending.delete(key);
                break;
              }
            } else {
              if (history.has(key)) continue;
              await notify(notice);
              if (signal?.aborted) break;
              history.add(key);
              if (history.size > 500) history.delete(history.values().next().value);
            }
            save();
          } else if (item.event === 'cursor') {
            if (!Number.isSafeInteger(item.data.after_id) || item.data.after_id < after)
              fail(msg('connector.sse.cursorInvalid'));
            const nextPrivate = item.data.private_after_id ?? privateAfter;
            if (!Number.isSafeInteger(nextPrivate) || nextPrivate < privateAfter) privateCursorInvalid();
            after = item.data.after_id;
            privateAfter = nextPrivate;
            if (firstBatch) {
              // O primeiro lote de cada stream traz todas as pendências atuais; as ausentes acabaram.
              firstBatch = false;
              for (const key of pending.keys()) if (isCurrentStateKey(key) && !streamKeys.has(key)) pending.delete(key);
            }
            save();
          } else if (replayFrameEvents.includes(item.event)) await reportReplayFrame(item, report, onReplayComplete);
          else if (item.event === 'closed' && (await closing.frame(item.data))) break;
        }
      } finally {
        await res.body?.cancel?.().catch(() => {});
      }
      if (closing.final() && !signal?.aborted) return closing.refused();
    } catch (error) {
      if (signal?.aborted) return;
      if (error.fatal) throw error;
      if (isAuthRefused(error.status) || closing.final()) return closing.refused();
      failures++;
      report('reconnecting');
    }
    if (!signal?.aborted) await wait(Math.min(60000, 2000 * 2 ** Math.min(failures, 5)), signal);
  }
}

// Campos de um quadro do p3 que vão ao log ou ao receptor (só números e rótulos); null se malformado.
const ledgerCounter = value => Number.isSafeInteger(value) && value >= 0;
function ledgerFrame(event, data, consumerId) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const counters = keys => keys.every(key => ledgerCounter(data[key]));
  if (event === 'consumer')
    return data.protocol === 3 && data.consumer_id === consumerId && typeof data.state === 'string'
      ? { state: data.state }
      : null;
  if (event === 'delivery_ready')
    return counters(['queued', 'retry_due']) ? { queued: data.queued, retry_due: data.retry_due } : null;
  if (event === 'backlog_full') return counters(['limit', 'open']) ? { limit: data.limit, open: data.open } : null;
  return data.track === 'private' && counters(['private_after_id', 'max_pruned_id'])
    ? { track: 'private', private_after_id: data.private_after_id, max_pruned_id: data.max_pruned_id }
    : null;
}
// Código de uma recusa HTTP em JSON (até 4 KiB), ou null.
async function refusalCode(res) {
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > 4096) return null;
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))?.code ?? null;
  } catch {
    return null;
  }
}
// Uma conexão do SSE protocolo 3 do consumidor: `consumer` e `delivery_ready` chamam onWork();
// backlog_full e cursor_behind viram log. Retorna 'ended' quando o fluxo termina (inclusive depois
// do quadro `closed`, tratado por `closing`), 'unsupported' quando o servidor recusa o protocolo
// ou não reconhece o consumidor (400 ou 404) e 'consumer_stopped' quando ele foi parado com o fluxo
// caído (409 com esse código: definitivo). Credencial recusada lança com o status.
export async function ledgerStreamOnce(state, { consumerId, fetchFn, signal, report, closing, onWork, provider }) {
  const res = await fetchFn(
    checkOrigin(state.url) + '/api/agent/events?protocol=3&consumer=' + encodeURIComponent(consumerId),
    { headers: { Authorization: 'Bearer ' + state.token, Accept: 'text/event-stream' }, redirect: 'error', signal },
  );
  const discard = () => res.body?.cancel?.().catch(() => {});
  if (isAuthRefused(res.status)) {
    await discard();
    fail(msg('connector.sse.identityRefused'), { status: res.status });
  }
  if (res.status === 400 || res.status === 404) {
    await discard();
    return 'unsupported';
  }
  if (res.status === 409 && (await refusalCode(res)) === 'consumer_stopped') return 'consumer_stopped';
  if (!res.ok || !res.headers.get('content-type')?.startsWith('text/event-stream')) {
    await discard();
    fail(msg('connector.sse.deliveriesUnavailable'));
  }
  report('connected', { provider, protocol: 3 });
  try {
    await closing.opened();
    for await (const item of parseEventStream(res.body)) {
      if (signal?.aborted) break;
      if (item.event === 'closed') {
        if (await closing.frame(item.data)) break;
        continue;
      }
      if (!ledgerFrameEvents.includes(item.event)) continue;
      const info = ledgerFrame(item.event, item.data, consumerId);
      if (!info) report('frame_skipped', { frame: item.event });
      else if (item.event === 'consumer' || item.event === 'delivery_ready') onWork(info);
      else report(item.event, info);
    }
  } finally {
    await discard();
  }
  return 'ended';
}
