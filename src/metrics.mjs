// Métricas de operação (1.26, B30): o servidor mede em memória e o server.mjs grava uma linha
// `operation_metrics` no journal de hora em hora e no encerramento. Nada é gravado na base; a linha
// some com a retenção do journal. Sem conteúdo e sem identificadores: o rótulo de um pedido ao /mcp
// é o nome da ferramenta, o método JSON-RPC, `batch` ou `other`, todos de listas fechadas.
//
// Histograma em escala logarítmica, com memória fixa: cada balde vale 10% a mais que o anterior, e o
// percentil informado é o limite de cima do balde (no máximo 10% acima do valor real, e nunca acima
// do máximo, que é exato). Registrar custa um logaritmo e um incremento.
import { statSync } from 'node:fs';
import { msg } from './i18n.mjs';

const step = Math.log(1.1);

export function createHistogram(floor, buckets) {
  const counts = new Uint32Array(buckets + 1);
  let count = 0,
    sum = 0,
    max = 0;
  return {
    record(value) {
      const index = value <= floor ? 0 : Math.min(buckets, Math.ceil(Math.log(value / floor) / step));
      counts[index]++;
      count++;
      sum += value;
      if (value > max) max = value;
    },
    get count() {
      return count;
    },
    // Limite de cima do menor balde que acumula a fração q das amostras; null sem amostra.
    percentile(q) {
      if (!count) return null;
      const target = Math.ceil(q * count);
      let seen = 0;
      for (let index = 0; index <= buckets; index++) {
        seen += counts[index];
        if (seen >= target) return Math.min(floor * Math.pow(1.1, index), max);
      }
      return max;
    },
    summary(unit) {
      if (!count) return { count: 0 };
      const round = unit === 'ms' ? value => Math.round(value * 100) / 100 : Math.round;
      return {
        count,
        [`p50_${unit}`]: round(this.percentile(0.5)),
        [`p95_${unit}`]: round(this.percentile(0.95)),
        [`p99_${unit}`]: round(this.percentile(0.99)),
        [`max_${unit}`]: round(max),
        [`mean_${unit}`]: round(sum / count),
      };
    },
  };
}
// Tempo: de 0,01 ms a cerca de 110 s. Tamanho: de 64 bytes a cerca de 15 MiB.
const durations = () => createHistogram(0.01, 170);
const sizes = () => createHistogram(64, 130);

// O rótulo vem de mcpMetricLabel (src/mcp/dispatch.mjs), que só devolve nomes de listas fechadas.
export function createOperationMetrics() {
  let since = Date.now(),
    requests = new Map(),
    commit = durations(),
    write = durations(),
    checkpoint = durations();
  return {
    // Um pedido ao /mcp, medido no servidor: da entrada na rota até a resposta escrita.
    request(label, ms, bytes, failed) {
      let entry = requests.get(label);
      if (!entry) requests.set(label, (entry = { time: durations(), bytes: sizes(), errors: 0 }));
      entry.time.record(ms);
      entry.bytes.record(bytes);
      if (failed) entry.errors++;
    },
    // COMMIT de uma transação (fsync; o checkpoint automático só entra aqui se a thread de checkpoint
    // parar e o WAL passar da rede de proteção, src/wal-checkpointer.mjs).
    commit(ms) {
      commit.record(ms);
    },
    // Escrita fora de transação (cada uma é o seu próprio commit).
    write(ms) {
      write.record(ms);
    },
    // Checkpoint do WAL: o explícito (TRUNCATE) e, desde a 1.27, o da thread própria (PASSIVE), que corre
    // fora do laço; só entra o checkpoint que copiou páginas.
    checkpoint(ms) {
      checkpoint.record(ms);
    },
    // Resumo da janela e recomeço. Os rótulos saem em ordem alfabética.
    take(now = Date.now()) {
      const mcp = {};
      for (const key of [...requests.keys()].sort()) {
        const entry = requests.get(key),
          time = entry.time.summary('ms'),
          size = entry.bytes.summary('bytes');
        mcp[key] = {
          ...time,
          errors: entry.errors,
          bytes_p50: size.p50_bytes,
          bytes_p95: size.p95_bytes,
          bytes_max: size.max_bytes,
        };
      }
      const out = {
        window_ms: now - since,
        mcp,
        commit: commit.summary('ms'),
        write: write.summary('ms'),
        checkpoint: checkpoint.summary('ms'),
      };
      since = now;
      requests = new Map();
      commit = durations();
      write = durations();
      checkpoint = durations();
      return out;
    },
  };
}

// Atraso do laço de eventos em ms; recomeça. O monitorEventLoopDelay do Node registra o intervalo
// entre as amostras (em nanossegundos), que já inclui a resolução: o atraso é o que passa dela.
export const eventLoopResolutionMs = 20;
export function takeEventLoopDelay(monitor) {
  if (!monitor || !monitor.count) return { count: 0 };
  const ms = ns => Math.max(0, Math.round((ns / 1e6 - eventLoopResolutionMs) * 100) / 100);
  const out = {
    count: monitor.count,
    p50_ms: ms(monitor.percentile(50)),
    p95_ms: ms(monitor.percentile(95)),
    p99_ms: ms(monitor.percentile(99)),
    max_ms: ms(monitor.max),
  };
  monitor.reset();
  return out;
}

// Tamanho do WAL da base em bytes (0 sem o arquivo; null numa base em memória).
function walBytes(file) {
  if (!file || file === ':memory:') return null;
  try {
    return statSync(file + '-wal').size;
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
}
// Linha `operation_metrics` do journal (phase 'hourly' ou 'shutdown'): o resumo da janela, o atraso do
// laço, o WAL e o custo da própria linha (line_ms).
export function operationMetricsLine(metrics, { phase, eventLoop, databaseFile, now = Date.now() }) {
  const started = performance.now();
  const line = {
    level: 'info',
    message: String(msg('services.metrics.line')),
    kind: 'operation_metrics',
    phase,
    ...metrics.take(now),
    event_loop: takeEventLoopDelay(eventLoop),
    wal_bytes: walBytes(databaseFile),
  };
  line.line_ms = Math.round((performance.now() - started) * 100) / 100;
  return line;
}
