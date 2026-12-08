import { isAuthRefused } from './core.mjs';
import { ledgerNotice } from './notices.mjs';
import { watchDeliveries } from './ledger.mjs';
import { msg } from './i18n.mjs';

// Canal do Claude Code (serve --channel): supervisão do receptor de avisos e avisos de estado da
// conexão. Os avisos de estado só informam: o modelo os repassa ao usuário, sem publicar em sala.
// Textos em msg(): saem na língua do conector quando o aviso é escrito.
const informUser = msg('connector.channel.informUser'),
  sessionEnded = msg('connector.channel.sessionEnded', { inform: informUser });
// Texto por motivo do quadro `closed`, com a recuperação que o contrato do servidor associa a ele.
// Sem "no painel": a sessão temporária encerrada pelo próprio dono também chega como disabled.
const refusalNotices = {
  disabled: { recoverable: true, content: msg('connector.channel.disabled', { inform: informUser }) },
  credential_replaced: {
    recoverable: false,
    content: msg('connector.channel.credentialReplaced', { ended: sessionEnded }),
  },
  connection_revoked: {
    recoverable: false,
    content: msg('connector.channel.connectionRevoked', { ended: sessionEnded }),
  },
  connection_closed: {
    recoverable: false,
    content: msg('connector.channel.connectionClosed', { ended: sessionEnded }),
  },
};
// credential_expired, refused, recusa sem quadro (unknown) e motivo novo: texto da recuperação.
const refusedRetrying = msg('connector.channel.refusedRetrying', { inform: informUser }),
  refusedFinal = msg('connector.channel.refusedFinal', { ended: sessionEnded }),
  restoredNotice = msg('connector.channel.restored');
// Consumidor do diário parado (administrador ou parada explícita): os avisos não voltam nesta sessão.
// Também o do modo sob demanda (on-demand.mjs).
export const consumerStoppedNotice = msg('connector.channel.consumerStopped', { inform: informUser });
// O comportamento segue sempre `recoverable`; o texto do motivo só vale quando a recuperação confere.
function refusalContent(reason, recoverable) {
  const known = Object.hasOwn(refusalNotices, reason) ? refusalNotices[reason] : null;
  if (known?.recoverable === recoverable) return known.content;
  return recoverable ? refusedRetrying : refusedFinal;
}

// Aviso único do canal para um lote do diário de entregas: um item mantém o aviso de sempre; vários
// viram um aviso com as instruções de cada tipo (sem repetir) e a lista compacta de identificadores.
function channelBatchNotice(notices) {
  if (notices.length === 1) return notices[0];
  const instructions = [...new Set(notices.map(notice => notice.params.content))],
    lines = notices.map(
      (notice, index) =>
        index +
        1 +
        '. ' +
        Object.entries(notice.params.meta)
          .map(([key, value]) => key + '=' + value)
          .join(' '),
    );
  return {
    jsonrpc: '2.0',
    method: 'notifications/claude/channel',
    params: {
      content:
        msg('connector.channel.batch', { count: notices.length }) +
        '\n' +
        instructions.join('\n') +
        '\n' +
        lines.join('\n'),
      meta: { event: 'batch', count: String(notices.length) },
    },
  };
}
// Entrega do canal pelo diário: o lote vira um único aviso; a escrita confirmada no STDIO é a
// evidência (channel_write). Sem revalidação local: o servidor revalida cada item no claim.
function channelDispatch(write) {
  return async (items, delivery) => {
    const notices = items.map(item => ledgerNotice(item, delivery.identity));
    delivery.sending();
    await write(channelBatchNotice(notices));
    return { accepted: items.map(item => item.delivery_id) };
  };
}
// Receptor do canal: com SSE, o diário de entregas quando o servidor o anuncia (watchDeliveries,
// que volta ao `watch` do protocolo 2 sem ele); sem SSE, o polling legado como antes. Serve à ponte
// (superviseChannel) e ao modo sob demanda (on-demand.mjs), com o mesmo consumidor e a mesma evidência.
export function channelWatch(channel) {
  if (!channel.sse) return channel.watch;
  return (state, options) =>
    watchDeliveries(state, {
      ...options,
      provider: 'claude',
      events: channel.watch,
      consumer: { name: 'claude-channel', kind: 'claude_channel' },
      evidence: 'channel_write',
      journalFile: options.cursorFile + '.attempt.json',
      dispatch: channelDispatch(channel.write),
    });
}
// Supervisiona o receptor do canal (`watch`): falha, fim do fluxo ou recusa são registrados e o
// receptor recomeça com espera crescente, sem derrubar as ferramentas da sessão. Recusada a
// credencial, o modelo recebe um único aviso connection_refused, com o motivo do quadro `closed` ou
// `unknown`, até o fluxo voltar a abrir: aí recebe connection_restored e o aviso é rearmado. Motivo
// não recuperável (token substituído, conexão revogada ou encerrada) encerra a supervisão, porque o
// mesmo token não volta a valer. O polling legado (`sse` falso) não tem quadro nem abertura de
// fluxo para avisar a volta e continua sem esses avisos.
export async function superviseChannel(channel) {
  const { state, sse, write, signal, report, interval, wait, now } = channel,
    watch = channelWatch(channel);
  // closed: último quadro `closed` da tentativa atual (onStreamClosed), esquecido a cada fluxo aberto.
  let failures = 0,
    closed,
    refusalNotified = false;
  const notice = (content, meta) =>
    write({ jsonrpc: '2.0', method: 'notifications/claude/channel', params: { content: String(content), meta } });
  const options = {
    notify: write,
    signal,
    request: channel.request,
    ...(channel.fetchFn ? { fetchFn: channel.fetchFn } : {}),
    interval,
    log: channel.log,
    wait,
    now,
    seen: channel.seen,
    cursorFile: channel.file + '.replies.json',
    onStreamClosed: info => {
      closed = info;
    },
    onConnected: async () => {
      closed = null;
      if (!refusalNotified) return;
      refusalNotified = false;
      await notice(restoredNotice, { event: 'connection_restored' });
    },
  };
  while (!signal.aborted) {
    const startedAt = now();
    let outcome,
      failed = false;
    closed = null;
    try {
      outcome = await watch(state, options);
    } catch (error) {
      failed = true;
      if (isAuthRefused(error?.status)) outcome = 'identity_refused';
    }
    if (signal.aborted) break;
    if (outcome === 'consumer_stopped') {
      report('channel_stopped', { reason: 'consumer_stopped', final: true });
      await notice(consumerStoppedNotice, { event: 'consumer_stopped' }).catch(() =>
        report('notice_failed', { notice: 'consumer_stopped' }),
      );
      break;
    }
    const refused = outcome === 'identity_refused',
      final = refused && closed?.recoverable === false;
    report(failed ? 'channel_failed' : 'channel_stopped', {
      reason: refused ? 'identity_refused' : failed ? 'connection_or_protocol' : 'stream_ended',
      ...(refused && closed ? { close_reason: closed.reason } : {}),
      ...(final ? { final: true } : {}),
    });
    if (refused && sse && !refusalNotified) {
      refusalNotified = true;
      const reason = closed?.reason ?? 'unknown';
      // Escrita recusada é falha do STDIO, que serve já trata; aqui ela só é registrada.
      await notice(refusalContent(reason, !final), { event: 'connection_refused', reason }).catch(() =>
        report('notice_failed', { notice: 'connection_refused' }),
      );
    }
    if (final) break;
    failures = now() - startedAt > 60000 ? 1 : failures + 1;
    // Uma recusa pode ser desfeita no painel (reativação); a espera maior evita insistência.
    await wait(Math.min(refused ? 300000 : 60000, interval * 2 ** Math.min(failures - 1, 6)), signal);
  }
}
