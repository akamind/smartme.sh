import { lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import { fail, isPrivateFile, isSafeId, isWindows } from './core.mjs';
import { readNoFollow } from './fs-safe.mjs';
import { RECEIVER_JOURNAL_SUFFIXES, eventCursorMatches } from './cursor.mjs';
import { RECEIVER_CURSOR_SUFFIXES } from './enrollment.mjs';
import { msg } from './i18n.mjs';

// Partes do exportador JSONL watch-events (watchEvents, em watch-events.mjs): a escrita de cada referência
// no Writable local e as validações da configuração (opções, identidade e cursor do consumidor).

// Escrita de uma referência por linha. Só resolve com o callback E o drain; erro, close ou
// cancelamento rejeitam com erro fatal (sem o erro original) e encerram por `stop`.
export function referenceWriter(output, signal, stop) {
  const write = reference =>
    new Promise((resolveWrite, rejectWrite) => {
      if (signal.aborted) {
        rejectWrite(Object.assign(new Error(msg('connector.export.interrupted')), { fatal: true }));
        return;
      }
      let callbackDone = false,
        drained = false,
        settled = false;
      const cleanup = () => {
        output.removeListener('drain', onDrain);
        output.removeListener('error', onError);
        output.removeListener('close', onClose);
        signal.removeEventListener('abort', onAbort);
      };
      const finish = error => {
        if (settled) return;
        if (!error && (!callbackDone || !drained)) return;
        settled = true;
        cleanup();
        error
          ? rejectWrite(Object.assign(new Error(msg('connector.export.writeFailed')), { fatal: true }))
          : resolveWrite();
      };
      const onDrain = () => {
          drained = true;
          finish();
        },
        onError = () => {
          stop(1, 'output_error');
          finish(true);
        },
        onClose = () => {
          stop(1, 'output_closed');
          finish(true);
        };
      // Cancelar não confirma uma escrita pendente. Um erro tardio do Writable
      // precisa continuar tratado até seu callback/close, sem imprimir o erro.
      let lateError;
      const onAbort = () => {
        if (!callbackDone) {
          lateError = () => {};
          output.once('error', lateError);
          output.once('close', () => output.removeListener('error', lateError));
        }
        finish(true);
      };
      output.on('drain', onDrain);
      output.on('error', onError);
      output.on('close', onClose);
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        const accepted = output.write(JSON.stringify(reference) + '\n', error => {
          callbackDone = true;
          if (lateError) setImmediate(() => output.removeListener('error', lateError));
          if (error) onError();
          else finish();
        });
        // write(false) é backpressure, não é confirmação nem falha.
        drained = accepted !== false;
        finish();
      } catch {
        onError();
      }
    });
  return write;
}

// Opções aceitas: --state-file (obrigatória), --cursor-file e --provider.
export function checkWatchOptions(options) {
  const allowed = new Set(['state-file', 'cursor-file', 'provider']);
  if (
    !options ||
    Object.keys(options).some(key => !allowed.has(key)) ||
    typeof options['state-file'] !== 'string' ||
    !options['state-file'] ||
    (options['cursor-file'] !== undefined && (typeof options['cursor-file'] !== 'string' || !options['cursor-file'])) ||
    (options.provider !== undefined && !['claude', 'codex', 'external'].includes(options.provider))
  )
    fail(msg('connector.export.optionsInvalid'));
}

// Identidade que o exportador recusa: não é agente habilitado de provedor conhecido e ID seguro,
// tem conexão inativa ou difere do --provider informado.
export function watchIdentityRefused(identity, options) {
  return (
    identity?.kind !== 'agent' ||
    !identity.enabled ||
    (identity.connection && identity.connection.state !== 'active') ||
    !['claude', 'codex', 'external'].includes(identity.provider) ||
    !isSafeId(identity.id) ||
    (options.provider !== undefined && options.provider !== identity.provider)
  );
}

// Cursor do consumidor JSONL, antes do lock: separado da identidade, fora dos arquivos
// reservados aos receptores e num diretório privado.
export function checkCursorPath(cursorFile, stateFile) {
  if (cursorFile === stateFile) fail(msg('connector.export.separateFiles'));
  // Esses cursores pertencem aos receptores existentes, que não usam o
  // lock desta CLI. Um consumidor JSONL precisa de seu próprio arquivo.
  if (
    [...RECEIVER_CURSOR_SUFFIXES, ...RECEIVER_JOURNAL_SUFFIXES, '.inbox.events.json', '.listen.json'].some(
      suffix => cursorFile === stateFile + suffix,
    )
  )
    fail(msg('connector.export.cursorExclusive'));
  const directory = lstatSync(dirname(cursorFile));
  if (!directory.isDirectory() || (!isWindows && directory.mode & 0o077))
    fail(msg('connector.export.directoryInvalid'));
}

// Sob o lock: um cursor já gravado precisa ser privado, não ser o arquivo da identidade (`info`)
// e pertencer à mesma identidade e conexão. Cursor ausente é aceito.
export function checkSavedCursor(cursorFile, info, identity) {
  try {
    const { text } = readNoFollow(
      cursorFile,
      entry => isPrivateFile(entry, { maxBytes: 1048576 }) && !(entry.dev === info.dev && entry.ino === info.ino),
      () => fail(msg('connector.cursor.invalid')),
    );
    const saved = JSON.parse(text);
    if (!eventCursorMatches(saved, identity)) fail(msg('connector.export.cursorMismatch'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
