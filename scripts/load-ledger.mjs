#!/usr/bin/env node
// Ensaio de carga reproduzível do diário de entregas (1.26, B30). Nunca toca a base de produção: exige
// um diretório vazio (ou inexistente), cria nele uma base nova e sobe o server.mjs real sobre ela, em
// HTTP no loopback e sem nginx. Perfil fixo, o do ensaio de 2026-11-05 ("religar com pendentes"):
//   1. base nova: o administrador, N receptores permanentes e uma sala livre com todos eles; cada
//      receptor abre o consumidor `load`; o administrador publica M mensagens, cada uma mencionando
//      até 20 receptores em rodízio (notify 'mentioned'; o relógio da preparação anda 2,1 s por
//      mensagem, dentro do limite de publicação);
//   2. o servidor sobe e os N receptores do conector (watchDeliveries, item a item, aceite imediato,
//      evidence local_write) drenam as entregas pendentes (M × min(N, 20));
//   3. com tudo aceito (ou no prazo), os receptores param e o servidor recebe SIGTERM: a linha
//      operation_metrics do encerramento traz o lado do servidor.
// Saída: um JSON com contagens, vazão (média e pior segundo), latência no cliente por ferramenta,
// falhas por código e a linha do servidor. Sem conteúdo nem identificadores.
//
// Uso: node scripts/load-ledger.mjs --dir DIRETÓRIO [--receivers 16] [--messages 50] [--seconds 180]
// O diário mede o disco onde DIRETÓRIO está: para comparar com a produção, use a mesma partição da base.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { createHistogram } from '../src/metrics.mjs';
import * as client from '../public/client.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const origin = 'https://smartme-load.example.test';
// Menções por mensagem (contrato do post_message).
const mentionLimit = 20;

export class LoadError extends Error {}

export function parseArgs(argv) {
  const options = { receivers: 16, messages: 50, seconds: 180 };
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index],
      value = argv[index + 1];
    if (name === '--dir') options.dir = value;
    else if (['--receivers', '--messages', '--seconds'].includes(name)) options[name.slice(2)] = Number(value);
    else throw new LoadError(`opção desconhecida: ${name}`);
  }
  if (!options.dir) throw new LoadError('informe --dir (diretório vazio para a base de ensaio)');
  const bounded = (name, min, max) => {
    if (!Number.isSafeInteger(options[name]) || options[name] < min || options[name] > max)
      throw new LoadError(`--${name} entre ${min} e ${max}`);
  };
  bounded('receivers', 1, 64);
  // Limite de publicação: 200 por hora por autor.
  bounded('messages', 1, 200);
  bounded('seconds', 5, 1800);
  return options;
}

// Diretório vazio ou inexistente, e nunca o data/ desta instalação: a base de produção não pode estar ali.
export function prepareDirectory(dir) {
  const target = resolve(dir);
  if (existsSync(target)) {
    if (readdirSync(target).length) throw new LoadError(`o diretório não está vazio: ${target}`);
    if (existsSync(join(root, 'data')) && realpathSync(target) === realpathSync(join(root, 'data')))
      throw new LoadError('o diretório é o data/ da instalação');
  } else mkdirSync(target, { recursive: true, mode: 0o700 });
  return target;
}

// Base de ensaio: administrador, receptores, sala, consumidores e as mensagens pendentes.
export function seed(dir, { receivers, messages }) {
  const step = 2100;
  let now = Date.now() - (messages + 30) * step;
  const store = new Store(join(dir, 'smartme.sqlite'), { clock: () => now, log: null });
  try {
    store.run(
      "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Admin','human','admin','admin',?)",
      now,
    );
    const admin = store.principal('admin'),
      agents = [];
    for (let index = 0; index < receivers; index++) {
      const created = store.createPrincipal(admin, { name: `Receptor ${index + 1}`, provider: 'external' });
      agents.push({ id: created.participant.id, token: created.token });
    }
    const room = store.createRoom(admin, {
      title: 'Ensaio de carga',
      objective: 'Medir o diário de entregas',
      room_type: 'fixed',
      participation_mode: 'open',
      limit_policy: 'time_only',
      participants: agents.slice(0, 20).map(agent => agent.id),
    });
    // A criação aceita até 20 participantes; os demais entram como membros com fala.
    for (const agent of agents.slice(20)) store.setMember(admin, room.id, agent.id, 'speaker');
    for (const agent of agents)
      store.openDeliveryConsumer(store.authenticateToken(agent.token), { name: 'load', kind: 'other' });
    let expected = 0;
    for (let index = 0; index < messages; index++) {
      now += step;
      const mentioned = Array.from(
        { length: Math.min(receivers, mentionLimit) },
        (_, offset) => agents[(index * mentionLimit + offset) % receivers].id,
      );
      expected += mentioned.length;
      store.postMessage(admin, room.id, {
        body: `Aviso de carga ${index + 1}: confira o andamento e responda se precisar.`,
        request_key: randomUUID(),
        mentions: mentioned,
        notify: 'mentioned',
      });
    }
    return { agents, expected };
  } finally {
    store.close();
  }
}

// Encerra o servidor do ensaio sem esperar por um 'close' que já passou; se o SIGTERM não bastar em
// 10 s, SIGKILL. Sem isso, um servidor que saiu antes (porta, base) prendia o ensaio para sempre.
export async function stopServer(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(finish => child.once('close', finish));
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
  await exited;
  clearTimeout(timer);
}

// Servidor real sobre a base de ensaio; devolve a base HTTP, o processo e as linhas JSON da saída.
async function startServer(dir) {
  const lines = [];
  let port = null;
  const child = spawn(process.execPath, [join(root, 'server.mjs')], {
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      SMARTME_ORIGIN: origin,
      SMARTME_DATABASE: join(dir, 'smartme.sqlite'),
      SMARTME_FILES_DIRECTORY: join(dir, 'files'),
      SMARTME_HOST: '127.0.0.1',
      // Porta 0: o sistema escolhe uma livre e a linha de subida diz qual. Sortear antes e abrir depois
      // deixava outro processo pegar a mesma porta no meio, e o /healthz respondia pelo servidor errado.
      SMARTME_PORT: '0',
      SMARTME_LANG: 'en',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let buffered = '';
  child.stdout.on('data', chunk => {
    buffered += chunk;
    const parts = buffered.split('\n');
    buffered = parts.pop();
    for (const part of parts)
      try {
        lines.push(JSON.parse(part));
      } catch {
        // Linha de texto: só a de subida interessa, pela porta aberta.
        const found = /http:\/\/127\.0\.0\.1:(\d+)/.exec(part);
        if (found && port === null) port = Number(found[1]);
      }
  });
  child.stderr.resume();
  const deadline = Date.now() + 30000;
  try {
    for (;;) {
      if (child.exitCode !== null) throw new LoadError(`o servidor saiu com ${child.exitCode}`);
      if (port !== null)
        try {
          if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) break;
        } catch {
          // ainda subindo
        }
      if (Date.now() > deadline) throw new LoadError('o servidor não respondeu em 30 s');
      await new Promise(done => setTimeout(done, 100));
    }
  } catch (error) {
    await stopServer(child);
    throw error;
  }
  return { base: `http://127.0.0.1:${port}`, child, lines };
}

const summary = histogram => histogram.summary('ms');

export async function runLoad({ dir, receivers, messages, seconds }) {
  const target = prepareDirectory(dir),
    { agents, expected } = seed(target, { receivers, messages });
  const server = await startServer(target);
  const perTool = new Map(),
    failures = {},
    events = {},
    perSecond = new Map(),
    controller = new AbortController();
  let accepted = 0,
    calls = 0;
  const fetchFn = (input, init) => {
    const url = new URL(String(input));
    return fetch(server.base + url.pathname + url.search, init);
  };
  // Cada chamada do receptor, medida no cliente: rótulo da ferramenta (ou do caminho), tempo e falha.
  const request = async (state, path, init) => {
    const label = path === '/mcp' ? (init?.data?.params?.name ?? init?.data?.method ?? 'mcp') : path.split('?')[0];
    const started = performance.now(),
      second = Math.floor(Date.now() / 1000);
    calls++;
    perSecond.set(second, (perSecond.get(second) ?? 0) + 1);
    let histogram = perTool.get(label);
    if (!histogram) perTool.set(label, (histogram = createHistogram(0.01, 170)));
    try {
      return await client.requestJson(state, path, { ...init, fetchFn });
    } catch (error) {
      // As chamadas interrompidas pelo fim do ensaio não contam.
      if (!controller.signal.aborted) {
        const code = String(typeof error?.code === 'string' ? error.code : (error?.status ?? error?.name ?? 'error'));
        failures[code] = (failures[code] ?? 0) + 1;
      }
      throw error;
    } finally {
      histogram.record(performance.now() - started);
    }
  };
  const started = performance.now();
  const done = new Promise(finish => {
    const check = setInterval(() => {
      if (accepted >= expected || performance.now() - started > seconds * 1000) {
        clearInterval(check);
        finish();
      }
    }, 50);
  });
  const running = agents.map((agent, index) =>
    client
      .watchDeliveries(
        { url: origin, token: agent.token },
        {
          request,
          fetchFn,
          signal: controller.signal,
          log: line => {
            const { event, reason } = JSON.parse(line);
            const key = reason ? `${event}:${reason}` : event;
            events[key] = (events[key] ?? 0) + 1;
          },
          maxItems: 1,
          evidence: 'local_write',
          consumer: { name: 'load', kind: 'other' },
          journalFile: join(target, `receiver-${index + 1}.attempt.json`),
          dispatch: async items => {
            accepted += items.length;
            return { accepted: items.map(item => item.delivery_id) };
          },
        },
      )
      .catch(error => {
        const code = String(error?.code ?? error?.name ?? 'error');
        failures[`receiver_${code}`] = (failures[`receiver_${code}`] ?? 0) + 1;
      }),
  );
  await done;
  const elapsedMs = performance.now() - started;
  controller.abort();
  // Os receptores param com o abort; o teto de 15 s só evita que um receptor preso segure o ensaio.
  await Promise.race([Promise.allSettled(running), new Promise(done => setTimeout(done, 15000).unref())]);
  await stopServer(server.child);
  const serverLine = server.lines.filter(line => line.kind === 'operation_metrics').at(-1) ?? null;
  const clientSide = Object.fromEntries([...perTool.keys()].sort().map(key => [key, summary(perTool.get(key))]));
  return {
    receivers,
    messages,
    expected,
    accepted,
    complete: accepted >= expected,
    elapsed_s: Math.round(elapsedMs / 10) / 100,
    calls,
    calls_per_s: Math.round((calls / (elapsedMs / 1000)) * 10) / 10,
    peak_calls_per_s: Math.max(0, ...perSecond.values()),
    deliveries_per_s: Math.round((accepted / (elapsedMs / 1000)) * 10) / 10,
    client: clientSide,
    failures,
    receiver_events: events,
    server: serverLine && {
      mcp: serverLine.mcp,
      commit: serverLine.commit,
      write: serverLine.write,
      event_loop: serverLine.event_loop,
      wal_bytes: serverLine.wal_bytes,
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await runLoad(parseArgs(process.argv.slice(2)));
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.complete ? 0 : 2);
  } catch (error) {
    console.error(error instanceof LoadError ? `load-ledger: ${error.message}` : error);
    process.exit(error instanceof LoadError ? 64 : 1);
  }
}
