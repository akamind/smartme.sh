// Retomada de lock órfão dos receptores (1.13.1). Um receptor morto por SIGKILL deixava o lock e o
// reinício saía com 78 (lock_busy, pid_running false) até alguém apagar o arquivo. Agora o lock
// versão 2 registra pid, hora de início, boot_id e hostname, e o reinício o retoma só quando é
// certo que o dono morreu. Os donos e os concorrentes são processos reais.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  lstatSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
} from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acquireReceiverLock, releaseReceiverLock, recoveryGuardPath } from '../connector/fs-safe.mjs';
import { createState, watchEvents } from '../public/client.mjs';

const fsSafeUrl = pathToFileURL(fileURLToPath(new URL('../connector/fs-safe.mjs', import.meta.url))).href;
const cli = fileURLToPath(new URL('../public/client.mjs', import.meta.url));
const linux = existsSync('/proc/self/stat');
const machineId = ['/etc/machine-id', '/var/lib/dbus/machine-id']
  .map(path => (existsSync(path) ? readFileSync(path, 'utf8').trim() : ''))
  .find(Boolean);
// Início deste boot (btime de /proc/stat) e um instante anterior a ele, para o mtime de um lock gravado
// no boot anterior.
const bootMs = linux ? Number(readFileSync('/proc/stat', 'utf8').match(/^btime (\d+)$/m)[1]) * 1000 : 0;
const beforeBoot = path => utimesSync(path, new Date(bootMs - 60000), new Date(bootMs - 60000));
const PRINCIPAL = '11111111-2222-4333-8444-555555555555';

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'smartme-receiver-lock-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
async function until(check, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}
const deadPid = () => Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).stdout);
const readRecord = path => JSON.parse(readFileSync(path, 'utf8'));
const writeLock = (path, record) => writeFileSync(path, JSON.stringify(record) + '\n', { mode: 0o600 });
const startTime = pid => {
  const text = readFileSync('/proc/' + pid + '/stat', 'utf8');
  return text.slice(text.lastIndexOf(')') + 2).split(' ')[19];
};
async function busy(path) {
  const error = await acquireReceiverLock(path).then(
    lock => {
      releaseReceiverLock(lock);
      assert.fail('o lock deveria continuar ocupado: ' + path);
    },
    error => error,
  );
  assert.equal(error.code, 'lock_busy', error.message);
  assert.equal(error.lock_file, path);
  return error;
}

// Processo real que segura locks pelo mesmo acquireReceiverLock dos receptores. `auto` trava ao
// iniciar; `wait` avisa que está pronto e só trava ao receber "go" (largada simultânea da corrida).
// Fim do stdin: solta os locks e sai.
const HOLDER = `
const [mode, ...paths] = process.argv.slice(1);
const { acquireReceiverLock, releaseReceiverLock } = await import(${JSON.stringify(fsSafeUrl)});
const held = [];
async function run() {
  const results = [];
  for (const path of paths)
    try {
      const lock = await acquireReceiverLock(path);
      held.push(lock);
      results.push({ won: true, recovered: lock.recovered ?? null });
    } catch (error) {
      if (error.code !== 'lock_busy') throw error;
      results.push({ won: false, reason: error.reason, owner: error.pid ?? null });
    }
  process.stdout.write(JSON.stringify({ pid: process.pid, results }) + '\\n');
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  if (chunk.includes('go')) run();
});
process.stdin.on('end', async () => {
  for (const lock of held) await releaseReceiverLock(lock);
  process.exit(0);
});
if (mode === 'auto') await run();
else process.stdout.write(JSON.stringify({ ready: process.pid }) + '\\n');
`;
function holder(t, paths, mode = 'auto') {
  const child = spawn(process.execPath, ['--input-type=module', '-e', HOLDER, mode, ...paths], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exited = new Promise(resolve => child.once('close', resolve));
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  const lines = [],
    waiting = [];
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(end + 1)) {
      const line = JSON.parse(buffer.slice(0, end));
      if (waiting.length) waiting.shift()(line);
      else lines.push(line);
    }
  });
  return {
    child,
    next: () =>
      lines.length
        ? Promise.resolve(lines.shift())
        : new Promise((resolve, reject) => {
            waiting.push(resolve);
            exited.then(code => reject(new Error('holder saiu antes de responder: ' + code)));
          }),
    go: () => child.stdin.write('go\n'),
    release: () => {
      child.stdin.end();
      return exited;
    },
    kill: () => {
      child.kill('SIGKILL');
      return exited;
    },
  };
}
// Lock órfão de verdade: um processo trava e morre por SIGKILL (o Node o colhe no 'close').
async function orphan(t, paths) {
  const owner = holder(t, paths);
  const { pid, results } = await owner.next();
  assert(results.every(result => result.won));
  await owner.kill();
  return pid;
}

test('lock versão 2: pid, hora de início, boot_id e hostname do dono, 0600', async t => {
  const dir = directory(t),
    lockFile = join(dir, 'cursor.json.watch-events.lock'),
    owner = holder(t, [lockFile]),
    { pid } = await owner.next(),
    record = readRecord(lockFile);
  assert.equal(statSync(lockFile).mode & 0o777, 0o600);
  assert.equal(record.version, 2);
  assert.equal(record.pid, pid);
  assert.equal(record.hostname, hostname());
  if (linux) {
    assert.equal(record.start_time, startTime(pid));
    assert.equal(record.boot_id, readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim());
    assert.match(record.pid_ns, /^pid:\[\d+\]$/);
  }
  await owner.release();
  assert(!existsSync(lockFile));
});

test('receptor morto por SIGKILL: o reinício retoma o lock e registra lock_recovered', async t => {
  const dir = directory(t),
    lockFile = join(dir, 'cursor.json.watch-events.lock'),
    previous = await orphan(t, [lockFile]);
  assert.equal(readRecord(lockFile).pid, previous, 'o SIGKILL deixa o lock');
  const lock = await acquireReceiverLock(lockFile);
  t.after(() => releaseReceiverLock(lock));
  assert.deepEqual(lock.recovered, { lock_file: lockFile, previous_pid: previous, reason: 'pid_gone' });
  assert.equal(readRecord(lockFile).pid, process.pid);
  assert.equal(statSync(lockFile).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir), ['cursor.json.watch-events.lock'], 'a trava de retomada não sobra');
  // Outro reinício com o novo dono vivo continua recusado.
  const error = await busy(lockFile);
  assert.equal(error.reason, 'owner_running');
  assert.equal(error.pid, process.pid);
  assert.equal(error.pid_running, true);
});

test('dono vivo dá lock_busy e o lock fica intacto', async t => {
  const dir = directory(t),
    lockFile = join(dir, '.watch-inbox.lock'),
    owner = holder(t, [lockFile]),
    { pid } = await owner.next(),
    before = readFileSync(lockFile, 'utf8');
  const error = await busy(lockFile);
  assert.equal(error.reason, 'owner_running');
  assert.equal(error.pid, pid);
  assert.equal(error.pid_running, true);
  assert.equal(readFileSync(lockFile, 'utf8'), before);
  // Pid vivo sem hora de início registrada: não há como provar reutilização.
  const other = join(dir, 'sem-hora.lock'),
    { start_time: _ignored, ...withoutStart } = readRecord(lockFile);
  writeLock(other, withoutStart);
  assert.equal((await busy(other)).reason, 'owner_running');
  assert.deepEqual(readRecord(other), withoutStart);
  await owner.release();
});

test('PID reutilizado: pid de processo vivo com outra hora de início é retomado', { skip: !linux }, async t => {
  const dir = directory(t),
    alive = holder(t, [join(dir, 'referencia.lock')]),
    { pid } = await alive.next(),
    reference = readRecord(join(dir, 'referencia.lock')),
    lockFile = join(dir, 'reutilizado.lock');
  assert.notEqual(startTime(pid), '1');
  writeLock(lockFile, { ...reference, start_time: '1' });
  const lock = await acquireReceiverLock(lockFile);
  t.after(() => releaseReceiverLock(lock));
  assert.deepEqual(lock.recovered, { lock_file: lockFile, previous_pid: pid, reason: 'pid_reused' });
  assert.equal(alive.child.exitCode, null, 'o processo vivo não é tocado');
  // Outro boot da mesma máquina (mesmo machine-id, lock gravado antes deste boot): nenhum processo do
  // boot anterior existe, mesmo que o pid exista agora.
  const rebooted = join(dir, 'reboot.lock');
  writeLock(rebooted, { ...reference, boot_id: randomUUID() });
  beforeBoot(rebooted);
  const again = await acquireReceiverLock(rebooted);
  t.after(() => releaseReceiverLock(again));
  assert.deepEqual(again.recovered, { lock_file: rebooted, previous_pid: pid, reason: 'rebooted' });
  // Espaço de PIDs diferente: o pid não prova nada e o lock fica.
  const namespaced = join(dir, 'ns.lock');
  writeLock(namespaced, { ...reference, pid: deadPid(), pid_ns: 'pid:[1]' });
  assert.equal((await busy(namespaced)).reason, 'unverifiable');
  await alive.release();
});

// SEG-1131-03: só o boot_id diferente era lido como reboot, e o lock de um dono vivo noutra máquina
// com o mesmo hostname (diretório do cursor compartilhado) era retomado. Agora o reboot exige o mesmo
// machine-id e o lock gravado antes do início deste boot.
test(
  'mesmo hostname e outro boot_id: outro machine-id, machine-id ausente ou lock posterior ao boot dão other_host',
  { skip: !linux || !machineId },
  async t => {
    const dir = directory(t),
      alive = holder(t, [join(dir, 'referencia.lock')]),
      { pid } = await alive.next(),
      reference = readRecord(join(dir, 'referencia.lock'));
    assert.equal(reference.pid, pid);
    assert.equal(reference.machine_id, machineId, 'o lock registra o machine-id');
    const { machine_id: _ignored, ...withoutMachine } = reference;
    const cases = [
      // Máquina clonada (mesmo machine-id e hostname), lock gravado agora: não é um boot anterior daqui.
      ['clone.lock', { ...reference, boot_id: randomUUID() }, false],
      ['outra-maquina.lock', { ...reference, machine_id: 'f'.repeat(32), boot_id: randomUUID() }, true],
      ['sem-machine-id.lock', { ...withoutMachine, boot_id: randomUUID() }, true],
      ['sem-machine-id-mesmo-boot.lock', { ...withoutMachine, pid: deadPid() }, true],
    ];
    for (const [name, record, old] of cases) {
      const lockFile = join(dir, name);
      writeLock(lockFile, record);
      if (old) beforeBoot(lockFile);
      const before = readFileSync(lockFile, 'utf8'),
        error = await busy(lockFile);
      assert.equal(error.reason, 'other_host', name);
      assert.equal(error.pid_running, undefined, name);
      assert.equal(readFileSync(lockFile, 'utf8'), before, name);
    }
    assert.equal(alive.child.exitCode, null, 'o dono vivo não é tocado');
    await alive.release();
  },
);

test('lock versão 1: pid inexistente é retomado; pid vivo dá lock_busy', async t => {
  const dir = directory(t),
    gone = join(dir, 'v1-morto.lock'),
    running = join(dir, 'v1-vivo.lock'),
    dead = deadPid();
  writeLock(gone, { version: 1, pid: dead });
  const lock = await acquireReceiverLock(gone);
  t.after(() => releaseReceiverLock(lock));
  assert.deepEqual(lock.recovered, { lock_file: gone, previous_pid: dead, reason: 'pid_gone' });
  assert.equal(readRecord(gone).version, 2);
  writeLock(running, { version: 1, pid: process.pid });
  const error = await busy(running);
  assert.equal(error.reason, 'owner_running');
  assert.deepEqual(readRecord(running), { version: 1, pid: process.pid });
});

test('hostname diferente, conteúdo alheio ou permissão aberta: lock_busy sem remover', async t => {
  const dir = directory(t),
    dead = deadPid(),
    cases = [
      ['outro-host.lock', JSON.stringify({ version: 2, pid: dead, hostname: 'outro-host.example.test' }), 'other_host'],
      ['sem-host.lock', JSON.stringify({ version: 2, pid: dead }), 'unverifiable'],
      ['versao-3.lock', JSON.stringify({ version: 3, pid: dead, hostname: hostname() }), 'unverifiable'],
      ['texto.lock', 'outro consumidor', 'unverifiable'],
      ['vazio.lock', '', 'unverifiable'],
    ];
  for (const [name, contents, reason] of cases) {
    writeFileSync(join(dir, name), contents, { mode: 0o600 });
    const error = await busy(join(dir, name));
    assert.equal(error.reason, reason, name);
    assert.equal(readFileSync(join(dir, name), 'utf8'), contents, name);
  }
  const open = join(dir, 'aberto.lock');
  writeLock(open, { version: 1, pid: dead });
  if (process.platform !== 'win32') {
    spawnSync('chmod', ['0644', open]);
    assert.equal((await busy(open)).reason, 'unverifiable');
    assert.deepEqual(readRecord(open), { version: 1, pid: dead });
  }
  assert.equal(readdirSync(dir).filter(name => name.startsWith('.smartme-lock-')).length, 0);
});

test('link simbólico no lock ou na trava de retomada é recusado sem seguir nem remover', async t => {
  const dir = directory(t),
    target = join(dir, 'alvo.json'),
    contents = JSON.stringify({ version: 1, pid: deadPid() }) + '\n';
  writeFileSync(target, contents, { mode: 0o600 });
  for (const [name, pointsTo] of [
    ['symlink.lock', target],
    ['pendente.lock', join(dir, 'nao-existe')],
  ]) {
    const lockFile = join(dir, name);
    symlinkSync(pointsTo, lockFile);
    assert.equal((await busy(lockFile)).reason, 'unverifiable');
    assert(lstatSync(lockFile).isSymbolicLink(), name);
  }
  assert.equal(readFileSync(target, 'utf8'), contents);
  assert(!existsSync(join(dir, 'nao-existe')));
  // Symlink plantado no nome da trava de retomada: a trava não é criada e o lock órfão fica.
  const lockFile = join(dir, 'orfao.lock');
  writeFileSync(lockFile, contents, { mode: 0o600 });
  const guard = recoveryGuardPath(lockFile, { info: statSync(lockFile), text: contents }, 0);
  symlinkSync(target, guard);
  assert.equal((await busy(lockFile)).reason, 'recovery_in_progress');
  assert.equal(readFileSync(lockFile, 'utf8'), contents);
  assert(lstatSync(guard).isSymbolicLink());
  assert.equal(readFileSync(target, 'utf8'), contents);
});

test('trava de retomada: dono vivo segura; dono morto cede a vaga seguinte e sai depois', async t => {
  const dir = directory(t),
    alive = holder(t, [join(dir, 'referencia.lock')]),
    { pid } = await alive.next(),
    reference = readRecord(join(dir, 'referencia.lock')),
    contents = JSON.stringify({ version: 1, pid: deadPid() }) + '\n',
    lockFile = join(dir, 'orfao.lock');
  writeFileSync(lockFile, contents, { mode: 0o600 });
  const observed = { info: statSync(lockFile), text: contents },
    first = recoveryGuardPath(lockFile, observed, 0);
  writeLock(first, reference);
  const error = await busy(lockFile);
  assert.equal(error.reason, 'recovery_in_progress');
  assert.equal(readFileSync(lockFile, 'utf8'), contents);
  assert.equal(readRecord(first).pid, pid);
  // A trava abandonada por um processo morto não prende a retomada para sempre.
  writeLock(first, { ...reference, pid: deadPid() });
  const lock = await acquireReceiverLock(lockFile);
  t.after(() => releaseReceiverLock(lock));
  assert.equal(lock.recovered.reason, 'pid_gone');
  assert(!existsSync(first));
  assert(!existsSync(recoveryGuardPath(lockFile, observed, 1)));
  assert.deepEqual(readdirSync(dir).sort(), ['orfao.lock', 'referencia.lock']);
  await alive.release();
});

test(
  'corrida: N reinícios simultâneos sobre o mesmo lock órfão têm exatamente um vencedor',
  { timeout: 60000 },
  async t => {
    const rounds = 4,
      racers = 8;
    for (let round = 0; round < rounds; round++) {
      const dir = directory(t),
        lockFile = join(dir, 'cursor.json.watch-events.lock'),
        previous = await orphan(t, [lockFile]),
        contenders = Array.from({ length: racers }, () => holder(t, [lockFile], 'wait'));
      await Promise.all(contenders.map(contender => contender.next()));
      for (const contender of contenders) contender.go();
      const outcomes = await Promise.all(contenders.map(contender => contender.next()));
      const winners = outcomes.filter(outcome => outcome.results[0].won);
      assert.equal(winners.length, 1, JSON.stringify(outcomes));
      const [winner] = winners;
      assert.deepEqual(winner.results[0].recovered, {
        lock_file: lockFile,
        previous_pid: previous,
        reason: 'pid_gone',
      });
      for (const outcome of outcomes)
        if (outcome !== winner)
          assert(
            ['owner_running', 'recovery_in_progress'].includes(outcome.results[0].reason),
            JSON.stringify(outcome),
          );
      // Ninguém trocou o lock do vencedor vivo: ele continua no caminho, com o pid dele. O caminho não
      // fica livre na retomada, então nenhum início comum vence sem retomar (recovered nulo).
      assert.equal(readRecord(lockFile).pid, winner.pid);
      assert.deepEqual(readdirSync(dir), ['cursor.json.watch-events.lock']);
      await Promise.all(contenders.map(contender => contender.release()));
      assert.deepEqual(readdirSync(dir), []);
    }
  },
);

// Receptores reais pela CLI: fetch falso por --import, sem rede. O primeiro processo morre por
// SIGKILL com os locks; o segundo os retoma, registra lock_recovered e encerra com 0 no SIGTERM.
const PRELOAD = `
import { writeFileSync } from 'node:fs';
const frame = (event, data) => 'event: ' + event + '\\ndata: ' + JSON.stringify(data) + '\\n\\n';
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (input, options = {}) => {
  const path = new URL(input).pathname;
  if (path === '/.well-known/smartme.json')
    return json({ notifications: { protocol_versions: [1, 2], delivery_ledger_implemented: false } });
  if (path === '/mcp') {
    const data = JSON.parse(options.body),
      name = data.params?.name,
      output =
        name === 'whoami'
          ? { id: '${PRINCIPAL}', kind: 'agent', provider: 'external', enabled: true, can_contact: true }
          : name === 'report_activity_capability'
            ? { support: 'none' }
            : undefined;
    if (!output) return new Response('{}', { status: 400 });
    return json({ jsonrpc: '2.0', id: data.id, result: { structuredContent: output } });
  }
  writeFileSync(process.env.SMARTME_TEST_STREAMING, String(process.pid));
  return new Response(
    new ReadableStream({
      start(controller) {
        const keep = setInterval(() => {}, 1000);
        controller.enqueue(new TextEncoder().encode(frame('cursor', { after_id: 0, private_after_id: 0 })));
        options.signal?.addEventListener('abort', () => {
          clearInterval(keep);
          controller.close();
        }, { once: true });
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
};
`;
function receiver(t, dir, args) {
  const preload = join(dir, 'preload.mjs'),
    streaming = join(dir, 'streaming.txt');
  writeFileSync(preload, PRELOAD);
  rmSync(streaming, { force: true });
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, cli, ...args], {
    env: { ...process.env, SMARTME_TEST_STREAMING: streaming },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  let stderr = '';
  child.stderr.on('data', chunk => (stderr += chunk));
  const exited = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  return {
    child,
    exited,
    // Em fluxo: os locks já foram tomados e o SSE abriu. Falso se o processo saiu antes.
    streaming: () => until(() => existsSync(streaming) || child.exitCode !== null).then(() => existsSync(streaming)),
    logs: () =>
      stderr
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line)),
  };
}
async function killedAndRestarted(t, dir, args, lockFiles) {
  const first = receiver(t, dir, args);
  assert(await first.streaming(), 'o primeiro receptor entra em fluxo');
  for (const lockFile of lockFiles) assert.equal(readRecord(lockFile).pid, first.child.pid);
  first.child.kill('SIGKILL');
  assert.equal((await first.exited).signal, 'SIGKILL');
  for (const lockFile of lockFiles) assert(existsSync(lockFile), 'o SIGKILL deixa ' + lockFile);
  const second = receiver(t, dir, args);
  const streaming = await second.streaming();
  second.child.kill('SIGTERM');
  const { code } = await second.exited,
    logs = second.logs();
  assert(streaming, 'o reinício entra em fluxo: ' + JSON.stringify(logs));
  assert.equal(code, 0, JSON.stringify(logs));
  const recovered = logs.filter(line => line.event === 'lock_recovered');
  assert.deepEqual(
    recovered.map(({ lock_file: lockFile, previous_pid: pid, reason }) => ({ lockFile, pid, reason })),
    lockFiles.map(lockFile => ({ lockFile, pid: first.child.pid, reason: 'pid_gone' })),
  );
  for (const lockFile of lockFiles) assert(!existsSync(lockFile), 'a saída normal remove ' + lockFile);
  return logs;
}

test('watch-events real: SIGKILL e reinício retomam <cursor>.watch-events.lock', { timeout: 30000 }, async t => {
  const dir = directory(t),
    stateFile = join(dir, 'identity.json'),
    cursorFile = join(dir, 'cursor.json');
  createState(stateFile, { url: 'https://smartme.example.test', name: 'QA', provider: 'external' });
  const logs = await killedAndRestarted(
    t,
    dir,
    ['watch-events', '--state-file', stateFile, '--cursor-file', cursorFile],
    [cursorFile + '.watch-events.lock'],
  );
  assert(logs.every(line => line.component === 'smartme-watch-events'));
  assert.equal(logs.find(line => line.event === 'lock_recovered').provider, 'external');
});

test('watch-inbox real: SIGKILL deixa as duas travas e o reinício retoma ambas', { timeout: 30000 }, async t => {
  const dir = directory(t),
    stateFile = join(dir, 'control.json'),
    cursorFile = join(dir, 'cursor.json'),
    inbox = join(dir, 'inbox');
  createState(stateFile, { url: 'https://smartme.example.test', provider: 'external', client_kind: 'antigravity' });
  const logs = await killedAndRestarted(
    t,
    dir,
    ['watch-inbox', '--state-file', stateFile, '--cursor-file', cursorFile, '--inbox-dir', inbox],
    [join(inbox, '.watch-inbox.lock'), cursorFile + '.watch-events.lock'],
  );
  assert(logs.every(line => line.component === 'smartme-inbox'));
});

test('diretório do cursor por symlink é recusado antes do lock: o órfão fica', async t => {
  const dir = directory(t),
    real = join(dir, 'real'),
    linked = join(dir, 'link'),
    stateFile = join(dir, 'identity.json'),
    contents = JSON.stringify({ version: 1, pid: deadPid() }) + '\n',
    logs = [];
  mkdirSync(real, { mode: 0o700 });
  symlinkSync(real, linked);
  writeFileSync(join(real, 'cursor.json.watch-events.lock'), contents, { mode: 0o600 });
  createState(stateFile, { url: 'https://smartme.example.test', name: 'QA', provider: 'external' });
  const identity = { id: 'agent-1', kind: 'agent', provider: 'external', enabled: true };
  const code = await watchEvents(
    { 'state-file': stateFile, 'cursor-file': join(linked, 'cursor.json') },
    {
      output: new PassThrough(),
      signals: new EventEmitter(),
      request: async (_s, path, { data }) =>
        path === '/mcp' ? { jsonrpc: '2.0', id: data.id, result: { structuredContent: identity } } : {},
      fetchFn: () => assert.fail('configuração recusada não abre SSE'),
      wait: () => assert.fail('configuração recusada não repete'),
      log: line => logs.push(JSON.parse(line)),
    },
  );
  assert.equal(code, 78);
  assert.equal(readFileSync(join(real, 'cursor.json.watch-events.lock'), 'utf8'), contents);
  assert(!logs.some(line => line.event === 'lock_recovered'));
  unlinkSync(linked);
});
