#!/usr/bin/env node
// Homes para deploy/render.mjs, deploy/sandbox-masks.mjs e as varreduras de publicação, sem
// caminhos fixos: as do passwd (lido direto de /etc/passwd, sem NSS: o uid 0 e as contas de
// sistema são sempre locais) e a que o systemd do sistema resolve em %h, perguntada ao PID 1.
//   node deploy/passwd.mjs manager-home   imprime o %h do gerenciador do sistema (só como root)
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const absoluteHome = home => /^\/[^\s:%]+$/.test(home);

// [{ name, uid, home }] de cada linha "nome:x:uid:gid:gecos:home:shell".
export function passwdEntries(text = readFileSync('/etc/passwd', 'utf8')) {
  return text
    .split('\n')
    .map(line => line.split(':'))
    .filter(fields => fields.length >= 7 && fields[0] && !fields[0].startsWith('#'))
    .map(([name, , uid, , , home]) => ({ name, uid, home }));
}

// Home do uid 0 no passwd. Não é necessariamente o %h das unidades: o systemd não consulta o
// passwd para o root (managerHome).
export function rootHome(text) {
  const entry = passwdEntries(text).find(({ uid, home }) => uid === '0' && absoluteHome(home));
  if (!entry) throw new Error('/etc/passwd não traz uma home absoluta para o uid 0');
  return entry.home;
}

// Homes absolutas de todas as contas (sem "/"), sem repetição.
export function passwdHomes(text) {
  return [...new Set(passwdEntries(text).map(({ home }) => home))].filter(absoluteHome);
}

// Sinais que, sem ouvinte, matam o processo na hora, com a unidade de sonda ainda no lugar.
const probeSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
// Segura esses sinais enquanto a sonda existe. Como a sonda é síncrona, o ouvinte só roda no próximo
// giro do laço, com a unidade já apagada; ali ele devolve o sinal com a ação padrão, e o processo
// termina pelo mesmo sinal. Sinal que já tem ouvinte de quem chama continua com ele. Devolve a
// liberação, que espera esse giro para não engolir um sinal pendente, e o repasse imediato de um
// sinal seguro (relay), para quando o systemctl morre pelo sinal que o grupo inteiro recebeu (Ctrl-C):
// o erro da sonda sairia antes do giro, com a pilha e a saída 1.
function holdSignals() {
  const held = probeSignals.filter(signal => process.listenerCount(signal) === 0),
    release = () => held.forEach(signal => process.removeListener(signal, relay)),
    relay = signal => {
      release();
      process.kill(process.pid, signal);
    };
  held.forEach(signal => process.on(signal, relay));
  return { release: () => setImmediate(release), relay: signal => held.includes(signal) && relay(signal) };
}

// Pergunta ao PID 1: uma unidade de sonda em /run/systemd/system (carregada sob demanda, sem
// daemon-reload, apagada logo depois) com Environment=...=%h, e o valor resolvido por systemctl show.
// É a resposta do próprio gerenciador, não uma imitação do cálculo dele. SIGINT, SIGTERM e SIGHUP
// no meio não deixam a unidade para trás (holdSignals); se o systemctl morre por um desses sinais, o
// processo termina pelo mesmo sinal, com a unidade apagada. `directory`, `systemctl` e `name` só mudam
// nos testes.
// Sonda deixada por um SIGKILL (que não passa por holdSignals) fica inerte em /run até o reboot. A pergunta
// seguinte apaga as de mais de uma hora; as recentes podem ser de outra pergunta em curso (1.19.1).
const staleProbe = /^smartme-home-[0-9a-f]{12}\.service$/,
  staleProbeMs = 3600000;
export function pruneProbes(directory, now = Date.now()) {
  let names;
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  for (const entry of names.filter(entry => staleProbe.test(entry))) {
    const file = join(directory, entry);
    try {
      const info = lstatSync(file);
      if (info.isFile() && now - info.mtimeMs > staleProbeMs) rmSync(file, { force: true });
    } catch {
      // Apagada por outra pergunta no meio: nada a fazer.
    }
  }
}
export function askPid1({
  directory = '/run/systemd/system',
  systemctl = 'systemctl',
  name = `smartme-home-${randomBytes(6).toString('hex')}.service`,
} = {}) {
  pruneProbes(directory);
  const file = join(directory, name),
    signals = holdSignals();
  try {
    writeFileSync(file, '[Service]\nType=oneshot\nExecStart=/bin/true\nEnvironment=SMARTME_HOME_PROBE=%h\n', {
      mode: 0o644,
      flag: 'wx',
    });
    try {
      const out = spawnSync(systemctl, ['show', '--property=Environment', '--value', name], { encoding: 'utf8' });
      if (out.signal) {
        rmSync(file, { force: true });
        signals.relay(out.signal);
      }
      if (out.error || out.status !== 0)
        throw new Error(`systemctl show não respondeu: ${out.error?.message ?? out.stderr.trim()}`);
      return out.stdout
        .trim()
        .split(/\s+/)
        .find(item => item.startsWith('SMARTME_HOME_PROBE='))
        ?.slice('SMARTME_HOME_PROBE='.length);
    } finally {
      rmSync(file, { force: true });
    }
  } finally {
    signals.release();
  }
}

// %h do gerenciador do sistema, perguntado ao PID 1 (askPid1). Falha fechada: resposta ausente ou
// que não é um caminho absoluto (inclusive "/") é erro. Fora do root não há como perguntar: devolve
// null, e quem chama decide (a varredura de máscaras não poda nada no lugar).
let cachedManagerHome;
export function managerHome({ uid = process.getuid?.(), query } = {}) {
  if (uid !== 0) return null;
  if (!query && cachedManagerHome) return cachedManagerHome;
  const value = (query ?? askPid1)();
  if (!absoluteHome(value ?? '')) throw new Error('o %h do systemd não é um caminho absoluto');
  if (!query) cachedManagerHome = value;
  return value;
}

// Para as varreduras de publicação (scripts/export-public.mjs e testes): toda forma conhecida da
// home do root neste host, sem escrevê-la: passwd, o %h do systemd e, como root, o homedir.
export const rootHomes = () =>
  [...new Set([rootHome(), managerHome(), process.getuid?.() === 0 ? homedir() : null])].filter(
    home => home && absoluteHome(home),
  );

if (import.meta.main) {
  if (process.argv[2] !== 'manager-home') {
    console.error('Uso: passwd.mjs manager-home');
    process.exit(64);
  }
  const home = managerHome();
  if (!home) {
    console.error('passwd.mjs: o %h do gerenciador do sistema só pode ser perguntado como root');
    process.exit(1);
  }
  process.stdout.write(home + '\n');
}
