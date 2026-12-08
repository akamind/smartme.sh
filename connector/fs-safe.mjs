import { createHash, randomBytes } from 'node:crypto';
import {
  readFileSync,
  writeFileSync,
  lstatSync,
  fstatSync,
  renameSync,
  unlinkSync,
  openSync,
  closeSync,
  fsyncSync,
  linkSync,
  readdirSync,
  readlinkSync,
  constants as fsConstants,
} from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  EXCLUSIVE_CREATE,
  fail,
  isPrivateFile,
  isWindows,
  ownedByCurrentUser,
  removeIfPresent,
  runWithCleanup,
} from './core.mjs';
import { msg } from './i18n.mjs';

// Leitura sem corrida entre checagem e uso: abre sem seguir symlink (O_NONBLOCK não trava em
// FIFO), confere tipo/dono/modo no próprio descritor e lê por ele. Trocar o caminho depois da
// checagem não muda o arquivo lido. Symlink ou arquivo recusado chama `invalid` (que lança);
// ENOENT propaga para quem trata o arquivo como opcional. Sem O_NOFOLLOW (Windows), um lstat
// prévio mantém a recusa de symlink como antes.
const NOFOLLOW_READ = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
export function readNoFollow(path, accept, invalid) {
  if (!fsConstants.O_NOFOLLOW && !lstatSync(path).isFile()) invalid();
  let fd;
  try {
    fd = openSync(path, NOFOLLOW_READ);
  } catch (error) {
    // ELOOP (Linux/macOS) ou EMLINK (FreeBSD): o último componente é symlink; ENXIO: socket.
    if (['ELOOP', 'EMLINK', 'ENXIO'].includes(error.code)) invalid();
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!accept(info)) invalid();
    return { info, text: readFileSync(fd, 'utf8') };
  } finally {
    closeSync(fd);
  }
}
// Cursor privado: temporário exclusivo 0600 e rename atômico sobre o destino.
export function writePrivateJson(file, value) {
  writePrivateText(file, JSON.stringify(value) + '\n');
}
// Grava `text` num temporário exclusivo 0600 e o renomeia sobre `file` (rename substitui o destino).
// `beforeRename` pode recusar a troca lançando um erro; o temporário nunca sobra.
export function writePrivateText(
  file,
  text,
  { temporary = file + '.' + randomBytes(6).toString('hex') + '.tmp', beforeRename } = {},
) {
  runWithCleanup(
    () => {
      writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
      beforeRename?.();
      renameSync(temporary, file);
    },
    () => removeIfPresent(temporary),
  );
}
// Lock cooperativo síncrono (instaladores, refresh-listen e o listen do watch-inbox). Desde a 1.25 tem o
// mesmo registro e a mesma retomada dos receptores: um SIGKILL na janela do corpo não deixa mais o lock
// para remoção manual. Só removemos o lock que este processo criou.
export function withFileLock(lockPath, body) {
  const lock = acquireLock(lockPath);
  return runWithCleanup(body, () => releaseIfOwned(lockPath, lock.info, lockRecordText()));
}
// Remove o lock só se o caminho ainda aponta para o arquivo que este processo criou ou observou: mesmo
// dev/ino e o mesmo texto. O inode sozinho não basta: no ext4 um arquivo criado logo depois de um
// unlink costuma receber o mesmo número, e o lock que outro processo recriou passaria por nosso (1.39.1).
// Sem `text` só na escrita do nosso lock que acabou de falhar, quando o conteúdo é desconhecido.
function releaseIfOwned(path, created, text) {
  try {
    const current = lstatSync(path);
    if (current.dev !== created.dev || current.ino !== created.ino) return;
    if (text !== undefined && readLockFile(path)?.text !== text) return;
    unlinkSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

// Locks dos receptores, versão 2. Um receptor morto por SIGKILL deixa o lock; o reinício o retoma
// só quando é certo que o dono morreu e, na dúvida, sai com lock_busy. O lock registra
//   { version: 2, pid, hostname, machine_id?, start_time?, boot_id?, pid_ns?, time_ns? }
// machine_id vem de /etc/machine-id (ou /var/lib/dbus/machine-id) e distingue duas máquinas com o
// mesmo hostname num diretório compartilhado (NFS). start_time é o campo 22 de /proc/PID/stat (ticks
// desde o boot) e boot_id vem de /proc/sys/kernel/random/boot_id. pid_ns e time_ns dizem em que
// espaço de PIDs e de tempo o pid e o start_time valem (outro contêiner com o mesmo hostname e
// diretório não prova nada pelo pid). Fora do Linux só existem pid, hostname e, se houver, machine_id.
// A versão 1 (até a 1.13.0) registrava só o pid.
const LOCK_MAX_BYTES = 1024,
  RECOVERY_SLOTS = 4;
const procText = path => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
};
const procLink = path => {
  try {
    return readlinkSync(path);
  } catch {
    return undefined;
  }
};
// Campo 22 de /proc/PID/stat. O campo 2 (nome do comando) pode ter espaços e parênteses: os campos
// seguintes começam depois do último ')', a partir do campo 3.
function processStartTime(pid) {
  const text = procText('/proc/' + pid + '/stat'),
    value = text?.slice(text.lastIndexOf(')') + 2).split(' ')[19];
  return /^\d+$/.test(value ?? '') ? value : undefined;
}
const machineId = () => (procText('/etc/machine-id') ?? procText('/var/lib/dbus/machine-id'))?.trim() || undefined;
// Início deste boot (btime de /proc/stat, em segundos, arredondado para baixo), em ms.
function bootStartMs() {
  const seconds = procText('/proc/stat')?.match(/^btime (\d+)$/m)?.[1];
  return seconds ? Number(seconds) * 1000 : undefined;
}
let lockContext;
// Ambiente deste processo, lido uma vez. /proc só vale se descreve o nosso espaço de PIDs
// (/proc/self aponta para o nosso pid); um /proc de outro espaço daria a hora de outro processo.
function currentLockContext() {
  if (lockContext) return lockContext;
  const proc = procLink('/proc/self') === String(process.pid),
    fields = {
      hostname: hostname(),
      machine_id: machineId(),
      start_time: proc ? processStartTime(process.pid) : undefined,
      boot_id: proc ? procText('/proc/sys/kernel/random/boot_id')?.trim() : undefined,
      pid_ns: proc ? procLink('/proc/self/ns/pid') : undefined,
      time_ns: proc ? procLink('/proc/self/ns/time') : undefined,
    };
  lockContext = {
    proc,
    bootMs: proc ? bootStartMs() : undefined,
    fields: Object.fromEntries(Object.entries(fields).filter(([, value]) => value)),
  };
  return lockContext;
}
const lockRecordText = () => JSON.stringify({ version: 2, pid: process.pid, ...currentLockContext().fields }) + '\n';
function pidRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: o processo existe, de outro usuário.
    return error.code !== 'ESRCH';
  }
}
const optionalText = value => value === undefined || (typeof value === 'string' && value.length > 0);
// Veredito sobre o dono registrado: `dead` (pid_gone, pid_reused, rebooted) só com prova; senão
// `reason` diz por que o lock continua ocupado (owner_running, other_host, unverifiable).
function judgeLock(entry) {
  const record = entry?.record,
    pid = record?.pid;
  if (!Number.isSafeInteger(pid) || pid < 1) return { reason: 'unverifiable' };
  if (record.version === 1)
    return pidRunning(pid)
      ? { pid, pid_running: true, reason: 'owner_running' }
      : { pid, pid_running: false, dead: 'pid_gone' };
  const { proc, bootMs, fields: here } = currentLockContext();
  if (
    record.version !== 2 ||
    typeof record.hostname !== 'string' ||
    !['machine_id', 'start_time', 'boot_id', 'pid_ns', 'time_ns'].every(key => optionalText(record[key]))
  )
    return { pid, reason: 'unverifiable' };
  // Mesmo hostname não prova a mesma máquina: machine-id diferente, ou só de um lado, é outro host.
  if (record.hostname !== here.hostname || record.machine_id !== here.machine_id) return { pid, reason: 'other_host' };
  // Outro boot da mesma máquina: nenhum processo do boot anterior existe mais. Só com o machine-id dos
  // dois lados e o lock gravado antes do início deste boot: uma VM clonada repete o machine-id e o
  // hostname, mas o lock que ela grava num diretório compartilhado é posterior ao nosso boot.
  if (record.boot_id && here.boot_id && record.boot_id !== here.boot_id)
    return record.machine_id && bootMs !== undefined && entry.info?.mtimeMs < bootMs
      ? { pid, dead: 'rebooted' }
      : { pid, reason: 'other_host' };
  if (record.pid_ns !== here.pid_ns || record.time_ns !== here.time_ns) return { pid, reason: 'unverifiable' };
  if (!pidRunning(pid)) return { pid, pid_running: false, dead: 'pid_gone' };
  // A hora de início de um processo nunca muda: outra hora no mesmo pid é outro processo.
  const started = record.start_time && proc ? processStartTime(pid) : undefined;
  if (started && started !== record.start_time) return { pid, pid_running: true, dead: 'pid_reused' };
  return { pid, pid_running: true, reason: 'owner_running' };
}
// Lê um lock (ou trava de retomada) sem seguir symlink: arquivo privado do usuário, até 1 KiB.
// Ausente: undefined. Symlink, outro dono, permissão, tamanho ou JSON inválido: sem `record`.
function readLockFile(path) {
  try {
    const { info, text } = readNoFollow(
      path,
      entry => isPrivateFile(entry, { maxBytes: LOCK_MAX_BYTES }),
      () => fail(msg('connector.fsSafe.lockUnreadable')),
    );
    try {
      return { info, text, record: JSON.parse(text) };
    } catch {
      return { info, text };
    }
  } catch (error) {
    return error.code === 'ENOENT' ? undefined : {};
  }
}
const BUSY_MESSAGES = {
  owner_running: (path, pid) => msg('connector.fsSafe.lockOwnerRunning', { path, pid }),
  other_host: (path, pid) => msg('connector.fsSafe.lockOtherHost', { path, pid }),
  recovery_in_progress: path => msg('connector.fsSafe.lockRecovering', { path }),
  unverifiable: path => msg('connector.fsSafe.lockUnverifiable', { path }),
};
function lockBusy(path, verdict = judgeLock(readLockFile(path))) {
  const reason = BUSY_MESSAGES[verdict.reason] ? verdict.reason : 'unverifiable';
  fail(BUSY_MESSAGES[reason](path, verdict.pid), {
    code: 'lock_busy',
    lock_file: path,
    reason,
    pid: verdict.pid,
    pid_running: verdict.pid_running,
  });
}
// Campos do diagnóstico JSON lock_busy nos receptores (JSON.stringify omite os indefinidos).
export const lockBusyFields = error => ({
  lock_file: error.lock_file,
  reason: error.reason,
  pid: error.pid,
  pid_running: error.pid_running,
});
// Cria `path` já com o conteúdo, sem instante em que exista vazio: grava um temporário exclusivo
// 0600 e o liga ao nome final. link() falha com EEXIST se o nome existir (inclusive symlink), nunca
// substitui nem segue nada. Devolve o stat do arquivo criado, ou undefined se o nome já existia.
function createLinked(path, text) {
  const temporary = path + '.' + randomBytes(6).toString('hex') + '.tmp';
  return runWithCleanup(
    () => {
      const fd = openSync(temporary, EXCLUSIVE_CREATE, 0o600);
      let info;
      try {
        writeFileSync(fd, text);
        info = fstatSync(fd);
      } finally {
        closeSync(fd);
      }
      try {
        linkSync(temporary, path);
      } catch (error) {
        if (error.code === 'EEXIST') return undefined;
        throw error;
      }
      return info;
    },
    () => removeIfPresent(temporary),
  );
}
// Retomada atômica. Só quem segura a trava de retomada substitui um lock órfão, e só depois de relê-lo
// dentro dela: mesmo arquivo (dev/ino e texto) e dono ainda comprovadamente morto. A trava é
// própria daquele lock órfão (nome derivado do caminho, dev/ino e texto observados) e nasce completa
// por createLinked. A troca é um rename() do nosso lock já escrito sobre o órfão. Daí:
//  - N reinícios simultâneos disputam o mesmo nome e um só cria a trava. Os outros saem com
//    lock_busy (recovery_in_progress) ou, chegando depois, acham o lock novo do vencedor;
//  - o lock de um processo vivo nunca é removido. Dentro da trava, só outro dono da mesma trava
//    trocaria aquele arquivo, e nenhum processo cria lock enquanto o caminho existe (O_EXCL). O
//    caminho nunca fica livre durante a retomada: um início comum não entra no meio dela;
//  - se o dono da trava morre no meio, a vaga seguinte (até RECOVERY_SLOTS) só é usada quando o dono
//    da anterior está comprovadamente morto, pelas mesmas regras do lock. Dono vivo, mesmo parado,
//    segura a trava: o reinício sai com lock_busy. As vagas abandonadas saem depois do sucesso, quando
//    aquele lock órfão já não existe e nenhuma releitura dentro delas poderia mais trocá-lo.
export function recoveryGuardPath(lockPath, observed, slot) {
  const digest = createHash('sha256')
    .update([basename(lockPath), observed.info.dev, observed.info.ino, observed.text].join('\n'))
    .digest('hex');
  return join(dirname(lockPath), '.smartme-lock-' + digest.slice(0, 24) + '-' + slot);
}
function takeRecoveryGuard(lockPath, observed, verdict) {
  const abandoned = [];
  for (let slot = 0; slot < RECOVERY_SLOTS; slot++) {
    const path = recoveryGuardPath(lockPath, observed, slot);
    let info;
    try {
      info = createLinked(path, lockRecordText());
    } catch {
      // Sem link() (sistema de arquivos sem hardlink) não há retomada segura.
      lockBusy(lockPath, { ...verdict, reason: 'unverifiable' });
    }
    if (info) return { path, info, abandoned };
    const holder = readLockFile(path);
    if (!holder?.info || !judgeLock(holder).dead) lockBusy(lockPath, { ...verdict, reason: 'recovery_in_progress' });
    abandoned.push({ path, info: holder.info, text: holder.text });
  }
  lockBusy(lockPath, { ...verdict, reason: 'unverifiable' });
}
// Nosso lock escrito num temporário exclusivo 0600 e posto sobre o órfão por rename(), que troca a
// entrada sem seguir symlink. Devolve o stat do arquivo que fica no caminho.
function replaceLockFile(lockPath) {
  const temporary = join(dirname(lockPath), '.smartme-lock-' + randomBytes(12).toString('hex') + '.tmp');
  return runWithCleanup(
    () => {
      const fd = openSync(temporary, EXCLUSIVE_CREATE, 0o600);
      let info;
      try {
        writeFileSync(fd, lockRecordText());
        info = fstatSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, lockPath);
      return info;
    },
    () => removeIfPresent(temporary),
  );
}
function recoverLock(lockPath, observed) {
  const verdict = judgeLock(observed);
  if (!verdict.dead) lockBusy(lockPath, verdict);
  const guard = takeRecoveryGuard(lockPath, observed, verdict);
  try {
    const current = readLockFile(lockPath);
    // Ausente: o dono da trava anterior morreu depois da troca, ou alguém o apagou; a criação comum decide.
    if (!current) return { info: createLockFile(lockPath) ?? lockBusy(lockPath) };
    const again = judgeLock(current),
      same =
        current.info?.dev === observed.info.dev &&
        current.info.ino === observed.info.ino &&
        current.text === observed.text;
    if (!same || !again.dead) lockBusy(lockPath, again.dead ? { ...again, reason: 'recovery_in_progress' } : again);
    const info = replaceLockFile(lockPath);
    for (const stale of guard.abandoned)
      try {
        releaseIfOwned(stale.path, stale.info, stale.text);
      } catch {
        // Vaga abandonada que fica: inerte, aquele lock órfão já não existe.
      }
    return { info, recovered: { lock_file: lockPath, previous_pid: verdict.pid, reason: again.dead } };
  } finally {
    try {
      releaseIfOwned(guard.path, guard.info, lockRecordText());
    } catch {
      // Trava nossa que sobra: quando este processo sair, a próxima vaga a contorna.
    }
  }
}
// Sem hardlink no sistema de arquivos, link() falha com um destes.
const NO_HARDLINK = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);
// Cria o lock já com o registro (createLinked): desde a 1.25 ele nunca existe vazio, que dava
// `unverifiable` e remoção manual. Sem hardlink, recua para O_EXCL e escrita, como antes. Devolve o
// stat, ou undefined se o nome já existia.
function createLockFile(lockPath) {
  try {
    return createLinked(lockPath, lockRecordText());
  } catch (error) {
    if (!NO_HARDLINK.has(error.code)) throw error;
  }
  let fd;
  try {
    fd = openSync(lockPath, EXCLUSIVE_CREATE, 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') return undefined;
    throw error;
  }
  const info = fstatSync(fd);
  try {
    writeFileSync(fd, lockRecordText());
  } catch (error) {
    closeSync(fd);
    releaseIfOwned(lockPath, info);
    throw error;
  }
  closeSync(fd);
  return info;
}
// Arquivos inertes deixados por um processo morto no meio de uma criação ou retomada (1.25): travas de
// retomada `.smartme-lock-<hash>-N`, temporários `.smartme-lock-<hex>.tmp` e `<lock>.<hex>.tmp`. Sai só o
// que tem o registro de um dono comprovadamente morto e, se for trava de retomada, cujo lock órfão já
// não existe neste diretório (a trava de uma retomada que ainda pode acontecer fica). Melhor esforço,
// depois de este processo segurar o lock; um temporário morto antes da escrita (vazio) fica.
const INERT_NAME = /^\.smartme-lock-[0-9a-f]{24}(?:-\d+)?(?:\.[0-9a-f]{12})?\.tmp$|^\.smartme-lock-[0-9a-f]{24}-\d+$/;
function liveGuardNames(directory, names) {
  const live = new Set();
  for (const name of names) {
    if (!name.endsWith('.lock')) continue;
    const path = join(directory, name),
      observed = readLockFile(path);
    if (!observed?.info) continue;
    for (let slot = 0; slot < RECOVERY_SLOTS; slot++) live.add(basename(recoveryGuardPath(path, observed, slot)));
  }
  return live;
}
function sweepInertLockFiles(lockPath) {
  const directory = dirname(lockPath);
  let names;
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  const ownTemporary = new RegExp(
      '^' + basename(lockPath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.[0-9a-f]{12}\\.tmp$',
    ),
    candidates = names.filter(name => INERT_NAME.test(name) || ownTemporary.test(name));
  if (!candidates.length) return;
  const live = liveGuardNames(directory, names);
  for (const name of candidates) {
    if (live.has(name)) continue;
    const path = join(directory, name),
      entry = readLockFile(path);
    if (!entry?.info || !judgeLock(entry).dead) continue;
    try {
      releaseIfOwned(path, entry.info, entry.text);
    } catch {
      // Fica para a próxima vez.
    }
  }
}
// Lock cooperativo (O_EXCL ou link(), 0600, sem seguir symlink). Ocupado por um dono comprovadamente
// morto, é retomado e `recovered` traz { lock_file, previous_pid, reason }; senão, lock_busy.
function acquireLock(lockPath) {
  let lock;
  const info = createLockFile(lockPath);
  if (info) lock = { info };
  else {
    const observed = readLockFile(lockPath);
    // Sumiu entre a recusa e a leitura: o dono acabou de sair. Uma nova tentativa comum decide.
    lock = observed ? recoverLock(lockPath, observed) : { info: createLockFile(lockPath) ?? lockBusy(lockPath) };
  }
  sweepInertLockFiles(lockPath);
  return lock;
}
// Lock dos receptores: `lock.recovered` vai para a linha lock_recovered do receptor.
export async function acquireReceiverLock(lockPath) {
  return { path: lockPath, ...acquireLock(lockPath) };
}
// Só leitura (doctor, 1.16): null sem lock; senão, se o dono ainda roda e o pid. Nunca retoma nem apaga.
export function inspectReceiverLock(lockPath) {
  const observed = readLockFile(lockPath);
  if (!observed) return null;
  const verdict = judgeLock(observed);
  return {
    held: !verdict.dead,
    pid: Number.isSafeInteger(verdict.pid) ? verdict.pid : null,
    reason: verdict.dead ?? verdict.reason,
  };
}
export async function releaseReceiverLock(lock) {
  releaseIfOwned(lock.path, lock.info, lockRecordText());
}

export function checkedLocalDirectory(directory, { privateOnly = false } = {}) {
  const info = lstatSync(directory);
  if (!info.isDirectory() || !ownedByCurrentUser(info) || (!isWindows && info.mode & (privateOnly ? 0o077 : 0o022)))
    fail(msg('connector.fsSafe.directoryUnsafe'));
  return info;
}
export function syncDirectory(directory) {
  const fd = openSync(directory, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
export function writeSynced(file, text) {
  const fd = openSync(file, EXCLUSIVE_CREATE, 0o600);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
// Publica `text` em `target` somente se o destino continuar igual ao `original` lido sob o lock.
// Sem original, link() cria o arquivo novo sem sobrescrever outro criado em paralelo.
export function guardedReplace(target, text, { original, inspect, changedMessage, beforeCommit, backupFile }) {
  const temporary = target + '.smartme-' + randomBytes(8).toString('hex') + '.tmp';
  runWithCleanup(
    () => {
      writeSynced(temporary, text);
      beforeCommit?.();
      const current = inspect();
      if (
        !!original !== !!current ||
        (original &&
          (current.info.dev !== original.info.dev ||
            current.info.ino !== original.info.ino ||
            current.text !== original.text))
      )
        fail(changedMessage);
      if (original) {
        if (backupFile) writeSynced(backupFile, original.text);
        renameSync(temporary, target);
      } else linkSync(temporary, target);
      syncDirectory(dirname(target));
    },
    () => removeIfPresent(temporary),
  );
}
