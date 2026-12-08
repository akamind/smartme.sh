import { ensure } from '../errors.mjs';
import { inputs, checkKeys, codedError } from '../contracts.mjs';
import { msg } from '../i18n.mjs';
import { cleanError } from './errors.mjs';
import { measureText } from './measure.mjs';
import { fileSelect, publicFile } from './views.mjs';

// Retirada de arquivo publicado (1.13, B09): só o administrador humano, com motivo, em duas fases.
// 1. Numa transação: withdrawn_at, withdrawn_by, o motivo e admin_audit. Leitura e download novos
//    passam a responder 410 file_withdrawn (depois da ACL), e os já abertos param no próximo pedaço.
// 2. Depois do commit: remove o blob e só então grava blob_removed_at e reserved=0. A quota cai só
//    depois da remoção confirmada; falha do armazenamento deixa a retirada pendente, e cleanup() (na
//    manutenção periódica) e recover() (no boot) a concluem.

export const withdrawnError = () => codedError('file_withdrawn', msg('services.files.withdrawn'));

// Consulta pelo índice único de file_id: uma linha, sem junção. Medição local (1.13.2): cerca de
// 3,5 µs por chamada, contra cerca de 30 µs da ACL que cada pedaço de 16 KiB já revalida; num download
// de 10 MiB (640 pedaços), cerca de 2 ms a mais, dentro do ruído da medição do download inteiro.
const withdrawn = (store, fileId) =>
  store.get('SELECT withdrawn_at FROM room_uploads WHERE file_id=?', fileId)?.withdrawn_at != null;

// Leitura em curso (1.13.2): o download e a leitura de texto conferem a retirada a cada pedaço, junto
// com a ACL. Um fluxo já aberto para no primeiro pedaço depois do commit da retirada, mesmo que o
// descritor ainda tenha os bytes.
export function assertNotWithdrawn(store, fileId) {
  if (withdrawn(store, fileId)) throw withdrawnError();
}

// Abre o blob de um arquivo cuja ACL já foi conferida. Retirada confirmada antes da abertura responde
// 410; depois dela, quem lê confere a cada pedaço (assertNotWithdrawn).
export async function openBlob(service, file, range = {}) {
  let stream;
  try {
    stream = await service.storage.open({ fileId: file.id, ...range });
  } catch (error) {
    if (withdrawn(service.store, file.id)) throw withdrawnError();
    throw cleanError(error);
  }
  if (withdrawn(service.store, file.id)) {
    stream.destroy();
    throw withdrawnError();
  }
  return stream;
}

export async function withdrawFile(service, p, fileId, input = {}) {
  const { store } = service;
  store.admin(p);
  checkKeys(inputs.withdrawFile, input);
  const reason = measureText(inputs.withdrawFile.fields.reason, input.reason),
    id = measureText(inputs.getRoomFile.fields.file_id, fileId);
  store.guardContent(p, { reason });
  const { uploadId, duplicate } = store.tx(() => {
    store.admin(p);
    const row = store.get("SELECT * FROM room_uploads WHERE file_id=? AND state='published'", id);
    ensure(row, 404, msg('services.files.notFound'));
    // Repetir a retirada não muda motivo nem autoria; só tenta de novo a segunda fase.
    if (row.withdrawn_at !== null) return { uploadId: row.id, duplicate: true };
    const now = store.clock();
    store.run(
      'UPDATE room_uploads SET withdrawn_at=?,withdrawn_by=?,withdraw_reason=?,updated_at=? WHERE id=? AND withdrawn_at IS NULL',
      now,
      p.id,
      reason,
      now,
      row.id,
    );
    // details sem texto livre: o motivo fica em room_uploads.withdraw_reason.
    store.adminAuditInternal(p.id, 'withdraw_file', 'file', row.file_id, row.room_id, {
      message_id: row.message_id,
      size_bytes: row.size_bytes,
    });
    store.event(row.room_id, 'files');
    return { uploadId: row.id, duplicate: false };
  });
  const blobRemoved = await finishWithdrawal(service, uploadId);
  return {
    file: publicFile(store.get(`${fileSelect} WHERE u.id=?`, p.id, uploadId)),
    duplicate,
    blob_removed: blobRemoved,
  };
}

// Segunda fase de uma retirada. true quando o blob já não existe e a quota foi liberada.
async function finishWithdrawal(service, uploadId) {
  const { store } = service,
    row = store.get(
      'SELECT file_id,room_id,blob_removed_at FROM room_uploads WHERE id=? AND withdrawn_at IS NOT NULL',
      uploadId,
    );
  ensure(row, 404, msg('services.files.notFound'));
  if (row.blob_removed_at !== null) return true;
  try {
    await service.storage.remove({ fileId: row.file_id });
  } catch {
    // A quota continua reservada e a manutenção periódica tenta outra vez.
    return false;
  }
  const now = store.clock();
  // A quota da sala mudou: o painel relê o catálogo.
  if (
    store.run(
      'UPDATE room_uploads SET blob_removed_at=?,reserved=0,updated_at=? WHERE id=? AND blob_removed_at IS NULL',
      now,
      now,
      uploadId,
    ).changes
  )
    store.event(row.room_id, 'files');
  return true;
}

// Retiradas pendentes (blob ainda não removido): recover() e cleanup().
export async function finishPendingWithdrawals(service) {
  let finished = 0;
  for (const { id } of service.store.all(
    'SELECT id FROM room_uploads WHERE withdrawn_at IS NOT NULL AND blob_removed_at IS NULL',
  ))
    if (await finishWithdrawal(service, id)) finished++;
  return finished;
}
