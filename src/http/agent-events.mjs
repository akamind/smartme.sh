import { AppError, digest, ensure } from '../store.mjs';
import { route } from './router.mjs';
import { sseFrame, sseWriter, streamInterval } from './sse.mjs';
import { expectedRefusal, logRequestFailure } from './io.mjs';
import { createLedgerEvents } from './agent-events-v3.mjs';
import { msg } from '../i18n.mjs';

// Recusa da credencial do próprio fluxo (401/403): no protocolo 2 o fluxo termina com o quadro
// closed. 404, falha interna, prazo de drain e queda do transporte encerram sem ele.
const credentialRefusal = error => error instanceof AppError && (error.status === 401 || error.status === 403);

// ?protocol= ausente ou 1: os frames de sempre (notification e cursor). 2: acrescenta
// replay_head, cursor_ahead e replay_complete. 3: diário de entregas (agent-events-v3.mjs). Outro
// valor é recusado depois da autenticação.
function eventsProtocol(value) {
  if (value === null || value === '1') return 1;
  if (value === '3') return 3;
  ensure(value === '2', 400, msg('http.events.protocolVersion'));
  return 2;
}
// Protocolo 2, na abertura: cabeça legível capturada uma vez, com a credencial e as ACLs atuais.
// Conexão durável não recebe a trilha privada; dela nada é consultado nem revelado.
// cursor_ahead é só diagnóstico: o fluxo continua do cursor do cliente, sem reinício.
function openReplay(store, current, cursor, privateCursor) {
  const privateTrack = !current.connection_id,
    head = store.replayHead(current, { includePrivate: privateTrack }),
    frames = [
      sseFrame('replay_head', {
        protocol: 2,
        after_id: cursor,
        private_after_id: privateCursor,
        head_after_id: head.head_after_id,
        head_private_after_id: head.head_private_after_id,
        private_track: privateTrack ? 'enabled' : 'disabled',
      }),
    ];
  if (cursor > head.head_after_id)
    frames.push(sseFrame('cursor_ahead', { track: 'room', after_id: cursor, head_after_id: head.head_after_id }));
  if (privateTrack && privateCursor > head.head_private_after_id)
    frames.push(
      sseFrame('cursor_ahead', {
        track: 'private',
        private_after_id: privateCursor,
        head_private_after_id: head.head_private_after_id,
      }),
    );
  return { replay: { head, privateTrack, complete: false }, frames };
}
// Uma trilha está em dia quando a página deste tick não veio cheia ou o cursor alcançou a cabeça
// capturada; a privada desabilitada está sempre em dia. Devolve o replay_complete (sem id SSE)
// só no primeiro tick com as duas em dia; quem chama o envia logo depois do cursor.
function replayCompletion(replay, batch, privateBatch, cursor, privateCursor) {
  const { head, privateTrack } = replay;
  if (
    replay.complete ||
    (batch.full && cursor < head.head_after_id) ||
    (privateTrack && privateBatch.full && privateCursor < head.head_private_after_id)
  )
    return null;
  replay.complete = true;
  return sseFrame('replay_complete', {
    after_id: cursor,
    private_after_id: privateCursor,
    head_after_id: head.head_after_id,
    head_private_after_id: head.head_private_after_id,
    scope: 'history',
  });
}

// Ciclo de vida comum dos fluxos de agentes (protocolos 1 a 3): registro do fluxo e presença de
// transporte, reautenticação pela credencial do próprio fluxo, encerramento por recusa da credencial
// (com o quadro closed a partir do protocolo 2) e escrita com contrapressão (sse.mjs). onCleanup roda
// uma vez, no fim do fluxo.
export function openAgentStream(
  { store, agentStreams, sseDrainTimeoutMs },
  { req, res, path, token, p, closedFrames, onCleanup = () => {} },
) {
  let observed = p,
    ended = false,
    stopInterval = () => {};
  const streams = agentStreams.open(p.id);
  const cleanup = () => {
    if (ended) return;
    ended = true;
    stopInterval();
    streams.delete(stream);
    agentStreams.release(p.id, streams);
    onCleanup();
    try {
      store.observeConnectionTransport(observed, 'close');
    } catch (error) {
      // O fechamento só atualiza presença; recusa de credencial já revogada é esperada.
      if (!expectedRefusal(error)) logRequestFailure(error, req, path);
    }
  };
  const stop = () => {
    cleanup();
    if (!res.writableEnded && !res.destroyed) res.end();
  };
  const fail = error => {
    if (!expectedRefusal(error)) logRequestFailure(error, req, path);
    stop();
  };
  // Último quadro closed, sem id SSE, sem esperar drain: o end() descarrega o buffer. Falha ao
  // calcular o quadro é registrada e o fluxo fecha sem ele.
  const closeWith = frame => {
    if (!ended && !res.writableEnded && !res.destroyed) {
      try {
        res.write(sseFrame('closed', frame()));
      } catch (error) {
        logRequestFailure(error, req, path);
      }
    }
    stop();
  };
  // Encerramento por recusa da credencial (reconcile, revogação ou tick). A partir do protocolo 2 o
  // último quadro é closed, com o motivo do Store.
  const refuse = () => {
    if (!closedFrames) return stop();
    closeWith(() =>
      store.streamClosure({
        principalId: p.id,
        connectionId: stream.connection_id,
        credentialKind: stream.credential_kind,
        credentialHash: stream.credential_hash,
      }),
    );
  };
  const authorize = () => {
    const current = store.authenticateToken(token);
    store.authorizeOperation(current, 'agent_events');
    observed = current;
    return current;
  };
  const stream = {
    credential_hash: digest(token),
    connection_id: p.connection_id ?? null,
    credential_kind: p.credential_kind ?? 'legacy',
    // false: credencial recusada, e quem chama encerra com refuse(). Outra falha encerra aqui
    // mesmo, sem o quadro closed (refuse() de fluxo encerrado não escreve nada).
    authorized: () => {
      try {
        return authorize().id === p.id;
      } catch (error) {
        if (!credentialRefusal(error)) fail(error);
        return false;
      }
    },
    refuse,
  };
  const send = sseWriter(res, { isEnded: () => ended, stop, drainTimeoutMs: sseDrainTimeoutMs });
  store.observeConnectionTransport(p, 'open');
  streams.add(stream);
  res.once('close', cleanup);
  res.once('error', stop);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  // O cliente pode ter caído durante uma espera anterior do pedido (a fase de arquivos do http.mjs):
  // o 'close' já passou e não se repete. Sem isto o fluxo ficaria registrado, com presença de
  // transporte aberta e um tick por segundo para sempre.
  if (res.destroyed) cleanup();
  return {
    send,
    authorize,
    refuse,
    fail,
    closeWith,
    isEnded: () => ended,
    // Erro do tick: recusa da credencial (401/403 da reautenticação) fecha com closed; outro, sem ele.
    tickFailed: error => (credentialRefusal(error) ? refuse() : fail(error)),
    start: (tick, ms) => {
      if (!ended) stopInterval = streamInterval(tick, ms);
    },
  };
}

// GET /api/agent/events (fase 5, bearer): avisos do agente por SSE. ACL, cursores,
// deduplicação e registro do fluxo ficam aqui; a escrita com contrapressão é sse.mjs. O protocolo 3
// (diário de entregas, com ?consumer=) é agent-events-v3.mjs.
export function createAgentEventRoutes(deps) {
  const { store, io, agentEventsTickMs } = deps,
    { bearer, number, clientIp } = io,
    ledgerEvents = createLedgerEvents(deps, openAgentStream);
  const events = async ({ req, res, url, path }) => {
    const token = bearer(req);
    let cursor = number(req.headers['last-event-id'] ?? url.searchParams.get('after'), 0);
    let privateCursor = number(url.searchParams.get('private_after'), 0);
    const p = store.authenticateToken(token);
    store.authorizeOperation(p, 'agent_events');
    const protocol = eventsProtocol(url.searchParams.get('protocol'));
    if (protocol === 3) return ledgerEvents({ req, res, url, path, token, p });
    store.recordConnection(p, clientIp(req));
    let ticking = false,
      // Protocolo 2: cabeças capturadas na abertura e se o replay_complete já saiu.
      replay = null;
    // Chaves já escritas nesta conexão que ainda aparecem no lote atual: turno e
    // pedido pendentes não se repetem a cada tick, e o lote relido depois de uma
    // espera de drain não reenvia o que o consumidor já recebeu.
    const seen = new Set();
    const life = openAgentStream(deps, { req, res, path, token, p, closedFrames: protocol === 2 }),
      { send, authorize } = life;
    const tick = async (first = false) => {
      if (life.isEnded() || ticking) return;
      ticking = true;
      try {
        if (first && !(await send('retry: 3000\n\n'))) return;
        if (first && protocol === 2) {
          const opened = openReplay(store, authorize(), cursor, privateCursor);
          replay = opened.replay;
          for (const frame of opened.frames) if (!(await send(frame))) return;
        }
        let current, batch, privateBatch, waited;
        do {
          waited = false;
          current = authorize();
          batch = store.inbox(current, cursor);
          // Conexões duráveis desta rodada não herdam os diálogos privados
          // do participante compartilhado. O cursor privado não revela head.
          privateBatch = current.connection_id
            ? { notifications: [], after_id: privateCursor }
            : store.privateInboxPage(current, privateCursor);
          const notifications = [...batch.notifications, ...privateBatch.notifications],
            present = new Set(notifications.map(n => n.key));
          for (const key of seen) if (!present.has(key)) seen.delete(key);
          for (const n of notifications) {
            if (seen.has(n.key)) continue;
            const accepted = await send(sseFrame('notification', n));
            if (!accepted) return;
            seen.add(n.key);
            // Depois de esperar o consumidor, o restante só sai do lote relido
            // com a credencial e as ACLs atuais.
            if (accepted === 'drained') {
              waited = true;
              break;
            }
          }
        } while (waited);
        // O cursor só avança depois que todas as notificações do lote foram aceitas.
        cursor = batch.after_id;
        privateCursor = privateBatch.after_id;
        if (!(await send(sseFrame('cursor', { after_id: cursor, private_after_id: privateCursor }, cursor)))) return;
        const completed = replay && replayCompletion(replay, batch, privateBatch, cursor, privateCursor);
        if (completed && !(await send(completed))) return;
        if (!(await send(': heartbeat\n\n'))) return;
        store.observeConnectionTransport(current, 'signal');
        deps.agentStreams.markSignal(p.id);
      } catch (error) {
        // Aqui 401/403 só vêm da reautenticação desta credencial (authorize e as conferências de
        // participante e conexão que as consultas e o sinal de presença repetem).
        life.tickFailed(error);
      } finally {
        ticking = false;
      }
    };
    life.start(tick, agentEventsTickMs);
    await tick(true);
    return;
  };
  return [route('GET', '/api/agent/events', events)];
}
