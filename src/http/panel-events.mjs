import { digest } from '../store.mjs';
import { route } from './router.mjs';
import { sseFrame, sseWriter, streamInterval } from './sse.mjs';
import { expectedRefusal, logRequestFailure } from './io.mjs';

// Atividade das salas visíveis: um snapshot por sala quando o conteúdo muda. Sala que sai da ACL
// recebe snapshot vazio, só se esta conexão já a conhecia.
function panelActivity({ store, currentPrincipal, write, roomReadable }) {
  const activitySeen = new Map();
  const activity = async () => {
    const signals = store.activitySignals;
    if (!signals) return true;
    const current = currentPrincipal();
    if (!current) return false;
    const visible = new Set(signals.rooms(current));
    for (const roomId of visible) {
      let snapshot;
      const principal = currentPrincipal();
      if (!principal) return false;
      try {
        snapshot = signals.snapshot(principal, roomId);
      } catch (error) {
        if ([403, 404].includes(error.status)) {
          visible.delete(roomId);
          continue;
        }
        throw error;
      }
      const { server_now: _serverNow, snapshot_seq: _snapshotSeq, ...content } = snapshot,
        signature = JSON.stringify(content);
      if (activitySeen.get(roomId) !== signature) {
        const written = await write('activity', snapshot, { allowed: actor => roomReadable(actor, roomId) });
        if (!written) return false;
        if (written !== 'skipped') activitySeen.set(roomId, signature);
      }
    }
    const refreshed = currentPrincipal();
    if (!refreshed) return false;
    const authorized = new Set(signals.rooms(refreshed));
    for (const roomId of activitySeen.keys())
      if (!authorized.has(roomId)) {
        // Só esvazia IDs que esta conexão já conhecia antes de perder ACL.
        if (!(await write('activity', signals.emptySnapshot(roomId)))) return false;
        activitySeen.delete(roomId);
      }
    return true;
  };
  return activity;
}
// Som: mensagens de sala e DMs chegadas depois dos heads lidos na abertura desta conexão.
function panelSound({ store, currentPrincipal, write, roomReadable, contactReadable }, heads) {
  let { messageHead, directHead } = heads;
  const sound = async () => {
    const current = currentPrincipal();
    if (!current) return false;
    const messages = store.messagesAfterId(messageHead);
    for (const message of messages) {
      messageHead = message.id;
      const notification = {
        id: 'room:' + digest('panel-room:' + message.id),
        author_id: message.author_id,
        kind: 'room',
        initial_replay: false,
      };
      if (
        !(await write(
          'update',
          { room_id: message.room_id, type: 'message', event_id: null, notification },
          { allowed: actor => roomReadable(actor, message.room_id) },
        ))
      )
        return false;
    }
    const high = store.maxDirectMessageId();
    const directs = store.directMessagesForPanel(current.id, directHead, high);
    for (const message of directs) {
      directHead = message.id;
      // Auditoria administrativa não torna o Chefe interlocutor de DMs.
      // Revalide também as concessões atuais de ambas as partes.
      const notification = {
        id: 'direct:' + digest('panel-direct:' + message.id),
        author_id: message.author_id,
        kind: 'direct',
        initial_replay: false,
      };
      if (
        !(await write(
          'update',
          { room_id: null, type: 'direct_message', event_id: null, notification },
          { allowed: actor => actor.id === current.id && contactReadable(actor, message.author_id) },
        ))
      )
        return false;
    }
    if (directs.length < 200) directHead = high;
    return true;
  };
  return sound;
}
// GET /api/events (fase 8, sessão): atualizações, atividade e som do painel por SSE.
// Cada frame relê sessão e ACL; a escrita com contrapressão é sse.mjs.
export function createPanelEventRoutes({ store, io, sseDrainTimeoutMs }) {
  const { session, number } = io;
  const events = async ({ req, res, url, path, p }) => {
    let cursor = number(req.headers['last-event-id'] ?? url.searchParams.get('after'), 0);
    // O som representa chegada neste painel conectado. Heads novos por
    // conexão excluem histórico e backlog de reconexão, independentemente
    // do cursor persistente dos updates. Nunca associar eventos a mensagens
    // por timestamp: várias publicações podem ter o mesmo created_at.
    const heads = { messageHead: store.maxMessageId(), directHead: store.maxDirectMessageId() };
    let ended = false,
      ticking = false,
      stopInterval = () => {};
    const cleanup = () => {
      if (ended) return;
      ended = true;
      stopInterval();
    };
    const stop = () => {
      cleanup();
      if (!res.writableEnded && !res.destroyed) res.end();
    };
    const currentPrincipal = () => {
      const current = session(req);
      if (!current || current.principal.id !== p.id) {
        stop();
        return null;
      }
      return current.principal;
    };
    const roomReadable = (principal, roomId) => {
      try {
        store.member(principal, roomId);
        return true;
      } catch (error) {
        if ([403, 404].includes(error.status)) return false;
        throw error;
      }
    };
    const contactReadable = (principal, authorId) => {
      try {
        store.contactPair(principal, authorId);
        return true;
      } catch (error) {
        if ([400, 403, 404].includes(error.status)) return false;
        throw error;
      }
    };
    const send = sseWriter(res, { isEnded: () => ended, stop, drainTimeoutMs: sseDrainTimeoutMs });
    const write = async (event, data, { id, allowed } = {}) => {
      if (ended || res.writableEnded || res.destroyed) return false;
      const principal = currentPrincipal();
      if (!principal) return false;
      if (allowed && !allowed(principal)) return 'skipped';
      const accepted = await send(sseFrame(event, data, id));
      // A escrita anterior já entrou no transporte. Novas fotos/envios
      // sempre relêem identidade e ACL depois desta espera, sem alegar
      // recolhimento do frame que já havia sido aceito pelo Writable.
      return accepted === 'drained' ? !!currentPrincipal() : accepted;
    };
    res.once('close', cleanup);
    res.once('error', stop);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (!(await send('retry: 3000\n\n'))) return;
    const activity = panelActivity({ store, currentPrincipal, write, roomReadable }),
      sound = panelSound({ store, currentPrincipal, write, roomReadable, contactReadable }, heads);
    const tick = async () => {
      if (ended || ticking) return;
      ticking = true;
      try {
        const current = currentPrincipal();
        if (!current) return;
        store.sweep();
        const events = store.events(current, cursor);
        for (const e of events) {
          if (
            !(await write(
              'update',
              { room_id: e.room_id, type: e.type, event_id: e.id },
              {
                id: e.id,
                allowed: actor => (e.room_id === null ? actor.role === 'admin' : roomReadable(actor, e.room_id)),
              },
            ))
          )
            return;
          cursor = e.id;
        }
        if (!(await activity()) || !(await sound())) return;
        if (!(await send(': heartbeat\n\n'))) return;
        currentPrincipal();
      } catch (error) {
        if (!expectedRefusal(error)) logRequestFailure(error, req, path);
        stop();
      } finally {
        ticking = false;
      }
    };
    stopInterval = streamInterval(tick, 2000);
    await tick();
    return;
  };
  return [route('GET', '/api/events', events)];
}
