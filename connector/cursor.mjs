import { randomBytes } from 'node:crypto';
import { renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { fail, isPrivateFile, removeIfPresent, runWithCleanup } from './core.mjs';
import { readNoFollow, syncDirectory, writePrivateJson, writeSynced } from './fs-safe.mjs';
import { msg } from './i18n.mjs';

export function readReplyCursor(file, principalId) {
  if (!file) return 0;
  try {
    const cursor = JSON.parse(readNoFollow(file, isPrivateFile, () => fail(msg('connector.cursor.invalid'))).text);
    return cursor.principal_id === principalId && Number.isSafeInteger(cursor.after_id) && cursor.after_id >= 0
      ? cursor.after_id
      : 0;
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
}
export function saveReplyCursor(file, principalId, afterId) {
  if (file) writePrivateJson(file, { principal_id: principalId, after_id: afterId });
}
export function eventCursorMatches(saved, identity) {
  return (
    !!saved &&
    saved.principal_id === identity.id &&
    Number.isSafeInteger(saved.after_id) &&
    saved.after_id >= 0 &&
    (saved.private_after_id === undefined ||
      (Number.isSafeInteger(saved.private_after_id) && saved.private_after_id >= 0)) &&
    (saved.seen === undefined ||
      (Array.isArray(saved.seen) &&
        saved.seen.every(key => typeof key === 'string' && /^[a-zA-Z0-9:_-]{1,240}$/.test(key)))) &&
    (identity.connection
      ? saved.connection_id === identity.connection.id && saved.generation === identity.connection.generation
      : saved.connection_id === undefined)
  );
}

// Diário local de tentativa do receptor com diário de entregas (1.13, B03): `<cursor>.attempt.json`,
// 0600, com o consumidor aberto e a tentativa em curso. Cada gravação vai a um temporário com fsync,
// é renomeada sobre o destino e sincroniza o diretório, antes do passo que ela protege: a tentativa
// assumida (phase claimed) antes de entregar e o início do envio (phase sending) antes de chamar o
// runtime. No reinício, claimed vira not_sent e sending vira uncertain.
// Diários locais dos receptores com nome derivado da identidade: nenhum cursor de consumidor pode usá-los.
export const RECEIVER_JOURNAL_SUFFIXES = [
  '.events.json.attempt.json',
  '.replies.json.attempt.json',
  '.inbox.events.json.attempt.json',
];
const LEDGER_UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;
export const isLedgerId = value => typeof value === 'string' && LEDGER_UUID.test(value);
const journalEvidence = ['runtime_ack', 'local_write', 'channel_write'];
// Relato já decidido e ainda não confirmado pelo servidor (queda ou rede): repetido como está.
function journalReportValid(report, attempt) {
  return (
    report === undefined ||
    (!!report &&
      typeof report === 'object' &&
      ['accepted', 'not_sent', 'uncertain'].includes(report.outcome) &&
      (report.evidence === undefined || journalEvidence.includes(report.evidence)) &&
      (report.receipt === undefined ||
        (typeof report.receipt === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(report.receipt))) &&
      (report.error_code === undefined || /^[a-z_]{1,40}$/.test(report.error_code)) &&
      (report.accepted_ids === undefined ||
        (Array.isArray(report.accepted_ids) && report.accepted_ids.every(id => attempt.items.includes(id)))) &&
      (report.not_sent_ids === undefined ||
        (Array.isArray(report.not_sent_ids) && report.not_sent_ids.every(id => attempt.items.includes(id)))))
  );
}
function journalAttemptValid(attempt) {
  return (
    attempt === null ||
    (!!attempt &&
      typeof attempt === 'object' &&
      isLedgerId(attempt.id) &&
      isLedgerId(attempt.instance_id) &&
      Array.isArray(attempt.items) &&
      attempt.items.length >= 1 &&
      attempt.items.length <= 50 &&
      attempt.items.every(isLedgerId) &&
      ['claimed', 'sending'].includes(attempt.phase) &&
      journalEvidence.includes(attempt.evidence) &&
      Array.isArray(attempt.accepted) &&
      attempt.accepted.every(id => attempt.items.includes(id)) &&
      (attempt.in_flight === undefined ||
        (Array.isArray(attempt.in_flight) && attempt.in_flight.every(id => attempt.items.includes(id)))) &&
      journalReportValid(attempt.report, attempt))
  );
}
// Diário desta identidade (e conexão), ou null quando ausente. Inválido ou de outra identidade lança.
export function readAttemptJournal(file, identity) {
  let saved;
  try {
    const invalid = () => fail(msg('connector.cursor.journalInvalid'));
    saved = JSON.parse(readNoFollow(file, info => isPrivateFile(info, { maxBytes: 65536 }), invalid).text);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.clientSafe) throw error;
    fail(msg('connector.cursor.journalInvalid'));
  }
  if (
    saved?.version !== 1 ||
    saved.principal_id !== identity.id ||
    (identity.connection
      ? saved.connection_id !== identity.connection.id || saved.generation !== identity.connection.generation
      : saved.connection_id !== undefined) ||
    !isLedgerId(saved.consumer?.id) ||
    typeof saved.consumer.name !== 'string' ||
    !journalAttemptValid(saved.attempt)
  )
    fail(msg('connector.cursor.journalInvalid'));
  return { consumer: { id: saved.consumer.id, name: saved.consumer.name }, attempt: saved.attempt };
}
export function writeAttemptJournal(file, identity, { consumer, attempt }) {
  const text =
    JSON.stringify({
      version: 1,
      principal_id: identity.id,
      ...(identity.connection
        ? { connection_id: identity.connection.id, generation: identity.connection.generation }
        : {}),
      consumer: { id: consumer.id, name: consumer.name },
      attempt: attempt ?? null,
    }) + '\n';
  const temporary = file + '.' + randomBytes(6).toString('hex') + '.tmp';
  runWithCleanup(
    () => {
      writeSynced(temporary, text);
      renameSync(temporary, file);
      syncDirectory(dirname(file));
    },
    () => removeIfPresent(temporary),
  );
}
