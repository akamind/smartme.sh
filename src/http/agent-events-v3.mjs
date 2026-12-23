import { ensure } from '../store.mjs';
import { deliveryContract } from '../contracts.mjs';
import { msg } from '../i18n.mjs';
import { sseFrame } from './sse.mjs';

// GET /api/agent/events?protocol=3&consumer=<id> (1.13, B03; dona: F1): sinal de "há trabalho" do
// diário de entregas. O servidor materializa as trilhas do consumidor na abertura e a cada
// materializeMs (o cursor é do servidor) e emite quadros sem id SSE: consumer (na abertura), delivery_ready (quando o que pode ser
// assumido muda), backlog_full e cursor_behind (uma vez por abertura) e closed (recusa da credencial,
// como no protocolo 2, ou consumer_stopped). O trabalho em si sai por claim_deliveries no MCP; aqui
// não há notification, cursor nem replay. A credencial listen abre o fluxo: materializar é
// contabilidade do servidor, não ação do agente.
// Plano B do §7 (custo do tick): o tick materializa no máximo a cada materializeMs; entre duas
// materializações só lê e sinaliza (delivery_ready conta como fila o que a próxima página traria). O
// claim sempre materializa, na própria transação.
const { materializeMs } = deliveryContract.limits;
export function createLedgerEvents(deps, openAgentStream) {
  const { store, io, agentStreams, agentEventsTickMs } = deps,
    limit = deliveryContract.limits.backlogLimit;
  return async ({ req, res, url, path, token, p }) => {
    const consumerId = url.searchParams.get('consumer');
    ensure(consumerId !== null, 400, msg('http.events.consumerRequired'), 'consumer_required');
    // Consumidor de outro vínculo: 404 depois da autenticação. Parado: 409, sem abrir o fluxo.
    const opening = store.deliveryStreamState(p, consumerId);
    ensure(!opening.stopped, 409, msg('http.events.consumerStopped'), 'consumer_stopped');
    store.recordConnection(p, io.clientIp(req));
    let unsubscribe = null;
    const life = openAgentStream(deps, {
      req,
      res,
      path,
      token,
      p,
      closedFrames: true,
      onCleanup: () => {
        if (!unsubscribe) return;
        unsubscribe();
        store.trackDeliveryStream(opening.consumer_id, -1);
      },
    });
    if (life.isEnded()) return;
    const { send } = life;
    let ticking = false,
      dirty = false,
      materializedAt = opening.server_time,
      lastReady = null,
      fullSent = false,
      behindSent = false;
    // Quadros do tick, na ordem: cursor_behind e backlog_full (uma vez), delivery_ready (na mudança).
    const frames = state => {
      const out = [];
      if (state.cursor_behind && !behindSent) {
        behindSent = true;
        out.push(sseFrame('cursor_behind', state.cursor_behind));
      }
      if ((state.blocked || state.open >= limit) && !fullSent) {
        fullSent = true;
        out.push(sseFrame('backlog_full', { limit, open: state.open }));
      }
      const ready = {
          queued: state.ready.queued,
          retry_due: state.ready.retry_due,
          oldest_queued_at: state.ready.oldest_queued_at,
          next_retry_at: state.ready.next_retry_at,
        },
        // O claim e a próxima chegada podem ocorrer entre dois ticks mantendo as mesmas
        // contagens. A chave mais recente da fila distingue os lotes e nunca sai no quadro.
        signature = JSON.stringify([ready, state.queued_key]);
      // Sem nada na abertura, o primeiro quadro só sai quando houver o que assumir ou esperar.
      const idle = !ready.queued && !ready.retry_due && ready.next_retry_at === null;
      if (signature !== lastReady && (lastReady !== null || !idle)) out.push(sseFrame('delivery_ready', ready));
      lastReady = signature;
      return out;
    };
    const tick = async (first = false, wake = false) => {
      if (life.isEnded()) return;
      if (ticking) {
        if (wake) dirty = true;
        return;
      }
      ticking = true;
      try {
        if (first && !(await send('retry: 3000\n\n'))) return;
        const current = life.authorize(),
          materialize = !first && store.clock() - materializedAt >= materializeMs,
          state = first ? opening : store.deliveryStreamState(current, consumerId, { materialize });
        if (materialize) materializedAt = state.server_time ?? materializedAt;
        if (state.stopped) return life.closeWith(() => ({ reason: 'consumer_stopped', recoverable: false }));
        if (first) {
          const consumer = {
            protocol: 3,
            consumer_id: state.consumer_id,
            name: state.name,
            state: state.state,
            backlog: state.backlog,
            oldest_queued_at: state.ready.oldest_queued_at,
            server_time: state.server_time,
          };
          if (!(await send(sseFrame('consumer', consumer)))) return;
        }
        for (const frame of frames(state)) if (!(await send(frame))) return;
        if (wake) return;
        if (!(await send(': heartbeat\n\n'))) return;
        store.observeConnectionTransport(current, 'signal');
        agentStreams.markSignal(p.id);
      } catch (error) {
        life.tickFailed(error);
      } finally {
        ticking = false;
        if (dirty) {
          dirty = false;
          void tick(false, true);
        }
      }
    };
    store.trackDeliveryStream(opening.consumer_id, 1);
    unsubscribe = store.deliverySignals.subscribe(p.id, () => tick(false, true));
    life.start(tick, agentEventsTickMs);
    await tick(true);
  };
}
