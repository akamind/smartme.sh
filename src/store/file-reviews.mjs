import { ensure } from '../errors.mjs';
import { inputs, readInput } from '../contracts.mjs';
import { msg } from '../i18n.mjs';

// Pareceres de artefato e cobertura de busca de arquivos (1.13, B09).
export class FileReviewMethods {
  // O parecer fica preso ao arquivo e ao SHA-256 de origem: nova versão não o herda. Arquivo
  // retirado é recusado (409 file_withdrawn): não há mais o que revisar.
  validateArtifactReview(roomId, review) {
    if (!review) return;
    ensure(this.fileService, 503, msg('store.fileReviews.unavailable'));
    const file = this.get(
      "SELECT sha256,withdrawn_at FROM room_uploads WHERE file_id=? AND room_id=? AND state='published'",
      review.file_id,
      roomId,
    );
    ensure(file, 404, msg('store.fileReviews.reviewedNotFound'));
    ensure(file.withdrawn_at === null, 409, msg('store.fileReviews.reviewedWithdrawn'), 'file_withdrawn');
    ensure(file.sha256 === review.sha256, 409, msg('store.fileReviews.shaMismatch'));
  }
  // Maior prefixo contíguo entregue a p por read_file_text ou pelo download completo (file_fetches):
  // evidência de busca, não de leitura. Um trecho que começa depois do prefixo (salto) não conta. O
  // chamador já conferiu a ACL; range = {offset, bytes} do que foi entregue.
  recordFileFetch(p, fileId, range) {
    const file = this.get("SELECT size_bytes FROM room_uploads WHERE file_id=? AND state='published'", fileId);
    ensure(file, 404, msg('store.fileReviews.notFound'));
    const { offset, bytes } = range,
      end = offset + bytes;
    ensure(
      Number.isSafeInteger(offset) &&
        Number.isSafeInteger(bytes) &&
        offset >= 0 &&
        bytes >= 0 &&
        end <= file.size_bytes,
      400,
      msg('store.fileReviews.badRange'),
    );
    const now = this.clock(),
      completeAt = end === file.size_bytes ? now : null;
    // Uma instrução por caso, atômica sem transação: o prefixo só cresce.
    if (offset === 0)
      this.run(
        `INSERT INTO file_fetches(file_id,principal_id,contiguous_bytes,complete_at,first_at,last_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(file_id,principal_id) DO UPDATE SET contiguous_bytes=MAX(contiguous_bytes,excluded.contiguous_bytes),
        complete_at=COALESCE(complete_at,excluded.complete_at),last_at=excluded.last_at`,
        fileId,
        p.id,
        end,
        completeAt,
        now,
        now,
      );
    else
      this.run(
        `UPDATE file_fetches SET contiguous_bytes=MAX(contiguous_bytes,?),complete_at=COALESCE(complete_at,?),last_at=?
        WHERE file_id=? AND principal_id=? AND contiguous_bytes>=?`,
        end,
        completeAt,
        now,
        fileId,
        p.id,
        offset,
      );
  }
  // GET /api/files/:file_id/fetches (administrador humano): cobertura de busca por principal, também
  // de arquivo retirado (a evidência não é apagada).
  fileFetches(p, fileId) {
    this.admin(p);
    const file = this.get(
      "SELECT file_id,room_id,size_bytes,withdrawn_at FROM room_uploads WHERE file_id=? AND state='published'",
      readInput(inputs.getRoomFile.fields.file_id, fileId),
    );
    ensure(file, 404, msg('store.fileReviews.notFound'));
    const fetches = this.all(
      `SELECT f.principal_id,p.name AS principal_name,p.kind AS principal_kind,f.contiguous_bytes,f.complete_at,
      f.first_at,f.last_at FROM file_fetches f JOIN principals p ON p.id=f.principal_id
      WHERE f.file_id=? ORDER BY f.first_at,f.principal_id`,
      file.file_id,
    );
    return {
      file: {
        id: file.file_id,
        room_id: file.room_id,
        size_bytes: file.size_bytes,
        withdrawn: file.withdrawn_at !== null,
      },
      fetches: fetches.map(row => ({ ...row, complete: row.complete_at !== null })),
    };
  }
}
