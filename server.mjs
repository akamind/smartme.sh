import { createServer } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { existsSync, unlinkSync, chmodSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './src/store.mjs';
import { createHandler, requestDeadlines } from './src/http.mjs';
import { createRoomFileService } from './src/room-file-service.mjs';
import { createRetentionRunner } from './src/retention-runner.mjs';
import { requireConfig, requireOrigin, startupRetentionMsFromEnv, languageFromEnv } from './src/config.mjs';
import { msg, setServerLanguage } from './src/i18n.mjs';
import { databasePath } from './src/env.mjs';
import { operationMetricsLine, eventLoopResolutionMs } from './src/metrics.mjs';
import { startWalCheckpointer } from './src/wal-checkpointer.mjs';

process.umask(0o077);
// Sem SMARTME_ORIGIN canônica nada sobe: saída 78 antes de abrir a base ou criar o socket. O
// servidor recusa a forma não canônica (barra final, caminho, porta padrão…) como o render.
// Língua primeiro: as recusas de configuração seguintes já saem nela.
setServerLanguage(requireConfig(() => languageFromEnv()));
const origin = requireOrigin(process.env, { canonical: true });
const startupRetentionMs = requireConfig(() => startupRetentionMsFromEnv());
const root = dirname(fileURLToPath(import.meta.url));
const databaseFile = databasePath(process.env, root);
const store = new Store(databaseFile, {
  dailyTurnLimit: Number(process.env.SMARTME_DAILY_TURN_LIMIT ?? 200),
});
if (!store.get("SELECT id FROM principals WHERE role='admin'")) {
  console.error(String(msg('services.server.bootstrapFirst')));
  store.close();
  process.exit(1);
}
const fileService = await createRoomFileService(store, {
  rootDir: process.env.SMARTME_FILES_DIRECTORY ?? join(root, 'data/files'),
});
store.fileService = fileService;
const server = createServer(
  createHandler(store, {
    origin,
    publicDir: join(root, 'public'),
    secureCookies: origin.startsWith('https:'),
    trustUnixProxy: !!process.env.SMARTME_SOCKET,
    fileService,
  }),
);
// O Node só aceita requestTimeout global, verificado a cada 30 s. Ele cobre a rota
// mais longa (upload de 10 MiB por até 10 min, mais folga); o JSON e as demais rotas
// têm prazo curto próprio no handler. Cabeçalhos continuam com prazo curto.
server.requestTimeout = requestDeadlines.uploadMs + 30000;
server.headersTimeout = requestDeadlines.headersMs;
server.maxHeadersCount = 40;
const socket = process.env.SMARTME_SOCKET;
// Retenção em lotes (src/retention-runner.mjs): a poda inicial antes do listen, com orçamento
// (phase 'startup'), o que sobrou dela logo depois do listen ('startup-deferred') e depois uma por
// hora ('hourly'). Uma linha JSON por execução; o encerramento espera a execução em curso, que
// para no próximo intervalo entre lotes, antes de fechar o banco.
const retention = createRetentionRunner(store);
// 1.26 (B30): atraso do laço de eventos, amostrado a cada 20 ms; entra na linha operation_metrics.
const eventLoop = monitorEventLoopDelay({ resolution: eventLoopResolutionMs });
eventLoop.enable();
let retentionTimer = null,
  maintenance = null,
  checkpointer = null,
  stopping = false;
// SIGTERM/SIGINT. A linha 'Encerramento pedido.' sai já no sinal, com a soma parcial da retenção em
// curso: se o lote seguinte ficar preso num checkpoint do WAL além do TimeoutStopSec, o journal
// ainda tem as contagens. Daí em diante store.draining recusa trabalho novo (503 draining no HTTP,
// claim_turn com draining) e as licenças em curso seguem no banco; os pedidos em andamento têm 3 s.
function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  store.draining = true;
  const progress = retention.stop();
  console.log(
    JSON.stringify({ level: 'info', message: msg('services.server.shutdownRequested'), signal, retention: progress }),
  );
  clearInterval(maintenance);
  clearInterval(retentionTimer);
  logOperationMetrics('shutdown');
  // Na poda inicial ainda não há servidor escutando nem conexões a esperar (ali o
  // server.close() só devolveria ERR_SERVER_NOT_RUNNING ao callback).
  if (!server.listening) {
    closeAndExit();
    return;
  }
  server.close(closeAndExit);
  server.closeIdleConnections();
  setTimeout(() => {
    server.closeAllConnections();
  }, 3000).unref();
}
// A retenção em curso para no próximo intervalo entre lotes e registra a sua linha; só
// então o banco fecha.
async function closeAndExit() {
  await retention.running;
  await checkpointer?.stop();
  store.close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
server.on('error', error => {
  clearInterval(maintenance);
  clearInterval(retentionTimer);
  console.error(String(msg('services.server.startFailed', { reason: error.code ?? error.name })));
  store.close();
  process.exit(1);
});

// Poda inicial antes do listen, com orçamento. Numa base com muito acúmulo (backup antigo
// restaurado, instalação com base velha) o checkpoint do WAL segura o laço por segundos a cada poucos
// lotes; antes do listen isso não atrasa pedido nenhum, mas o nginx responde 502, os workers voltam
// pelo Restart= do systemd e os receptores reconectam com espera crescente. Por isso a fase inicial
// para quando o orçamento vence e o resto corre depois do listen ('startup-deferred'): com qualquer
// acúmulo, o serviço escuta em no máximo orçamento + 1 lote. Numa base normal leva milissegundos.
// SIGTERM aqui para entre dois lotes e sai sem escutar; uma falha só é registrada e o serviço sobe.
const startup = await retention.run('startup', { budgetMs: startupRetentionMs });
// 1.27: checkpoint do WAL numa thread própria (src/wal-checkpointer.mjs), depois da poda inicial; a falha
// só é registrada, pelo nome do erro, e o checkpoint automático volta ao padrão.
if (!stopping)
  checkpointer = startWalCheckpointer(store, databaseFile, {
    onCheckpoint: ms => store.metrics.checkpoint(ms),
    onError: error => console.error(String(msg('services.server.walCheckpointerFailed', { error: error.name }))),
  });
if (!stopping) listen(() => startup === 'deferred' && retention.run('startup-deferred'));

function listen(afterListen) {
  if (socket) {
    mkdirSync(dirname(socket), { recursive: true, mode: 0o750 });
    if (existsSync(socket)) {
      if (!statSync(socket).isSocket()) throw new Error(String(msg('services.server.notSocket')));
      unlinkSync(socket);
    }
    server.listen(socket, () => {
      chmodSync(socket, 0o660);
      started(msg('services.server.listeningSocket', { socket }), afterListen);
    });
  } else
    server.listen(Number(process.env.SMARTME_PORT ?? 8787), process.env.SMARTME_HOST ?? '127.0.0.1', () =>
      started(
        msg('services.server.listeningHttp', {
          // A porta de fato aberta: com SMARTME_PORT=0 (ensaio de carga) o sistema escolhe uma livre.
          url: `http://${process.env.SMARTME_HOST ?? '127.0.0.1'}:${server.address().port}`,
        }),
        afterListen,
      ),
    );
  let fileMaintenanceRunning = false;
  maintenance = setInterval(() => {
    try {
      store.sweep();
      store.retryStoragePurge();
    } catch (error) {
      console.error(String(msg('services.server.maintenanceFailed', { error: error.name })));
    }
    if (!fileMaintenanceRunning) {
      fileMaintenanceRunning = true;
      fileService
        .cleanup()
        .catch(error => console.error(String(msg('services.server.fileMaintenanceFailed', { error: error.name }))))
        .finally(() => (fileMaintenanceRunning = false));
    }
  }, 2000);
}
// message: msg() da linha de subida, na língua da instalação.
function started(message, afterListen) {
  console.log(String(message));
  retentionTimer = setInterval(() => {
    retention.run('hourly');
    logDeliveryLedger();
    logOperationMetrics('hourly');
    endIdleSessions();
  }, 3600000);
  retentionTimer.unref();
  afterListen();
}
// 1.19: identidades de sessão sem atividade há 24 h se encerram (Store.endIdleSessions, lotes de 100).
// Uma linha JSON quando alguma foi encerrada; a falha só é registrada, pelo nome do erro.
function endIdleSessions() {
  try {
    let ended = 0,
      batch;
    do {
      batch = store.endIdleSessions();
      ended += batch;
    } while (batch === 100 && !stopping);
    if (ended)
      console.log(JSON.stringify({ level: 'info', message: String(msg('services.server.idleSessionsEnded')), ended }));
  } catch (error) {
    console.error(String(msg('services.server.maintenanceFailed', { error: error.name })));
  }
}
// Linha horária do diário de entregas (store.deliveryStats, já no formato do journal, com level
// warn quando há incerteza com mais de 24 h ou consumidor no teto). Só leitura; a falha só é
// registrada, pelo nome do erro.
function logDeliveryLedger() {
  try {
    console.log(JSON.stringify(store.deliveryStats()));
  } catch (error) {
    console.error(
      JSON.stringify({
        level: 'error',
        message: msg('services.server.deliveryLedgerFailed'),
        kind: 'delivery_ledger',
        error: error.name,
      }),
    );
  }
}
// Linha horária de métricas de operação (1.26, B30; src/metrics.mjs): também sai no encerramento, com a
// janela parcial. Sem conteúdo nem identificadores; a falha só é registrada, pelo nome do erro.
function logOperationMetrics(phase) {
  try {
    console.log(JSON.stringify(operationMetricsLine(store.metrics, { phase, eventLoop, databaseFile })));
  } catch (error) {
    console.error(
      JSON.stringify({
        level: 'error',
        message: msg('services.server.operationMetricsFailed'),
        kind: 'operation_metrics',
        error: error.name,
      }),
    );
  }
}
