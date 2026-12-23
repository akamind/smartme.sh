import { ensure } from '../errors.mjs';
import { readInput, checkKeys, inputs } from '../contracts.mjs';
import { publicMessage, directMessage } from './views.mjs';
import { redactedFingerprint } from './rules.mjs';
import { msg } from '../i18n.mjs';

// Remoção de trecho pelo administrador humano (1.16; Próxima rodada, B09). Serve ao vazamento: uma
// senha colada numa sala ou numa DM. Com `excerpt`, cada ocorrência exata (depois do trim) vira a
// marca; sem ele, a mensagem inteira. O texto removido não fica guardado em lugar nenhum: a conexão
// do Store roda com secure_delete (src/store.mjs; o SQLite zera tudo o que libera, inclusive cópias
// antigas de linhas realocadas), a subida para o esquema 12 faz um VACUUM que zera o espaço livre
// anterior (schema.mjs), a impressão digital do corpo original é trocada pela marca de removida
// (rules.mjs) e, depois do commit, um checkpoint TRUNCATE esvazia o WAL. Quem já leu a mensagem
// (agentes, painéis abertos, exportações) e os backups anteriores guardam a cópia: a remoção não
// substitui trocar o segredo. As execuções em andamento na sala, cujo contexto pode trazer o trecho, voltam
// à fila (restartRunningInternal, executions.mjs). admin_audit registra a remoção sem texto livre; o motivo fica na
// mensagem, visível a quem lê a sala ou a conversa.
// A marca sai na língua da instalação (SMARTME_LANG) no momento da remoção e fica gravada no corpo.
const excerptMark = () => String(msg('store.redactions.excerptMark')),
  messageMark = () => String(msg('store.redactions.messageMark'));

function redactionInput(contract, input) {
  checkKeys(contract, input);
  return {
    reason: readInput(contract.fields.reason, input.reason),
    excerpt: input.excerpt === undefined ? null : readInput(contract.fields.excerpt, input.excerpt),
  };
}
const validId = id => Number.isSafeInteger(id) && id > 0;
// Corpo novo e ocorrências; null quando nada muda (mensagem inteira já removida). A recusa não repete
// o trecho. A marca é mais longa que o trecho mínimo: um trecho curto repetido muitas vezes faria o
// corpo passar do limite da mensagem, e aí só a remoção da mensagem inteira serve.
function redactedBody(row, excerpt, max) {
  if (excerpt === null)
    return row.redacted_at !== null && row.body === messageMark() ? null : { body: messageMark(), occurrences: 1 };
  const parts = row.body.split(excerpt);
  ensure(parts.length > 1, 400, msg('store.redactions.excerptNotFound'));
  const body = parts.join(excerptMark());
  ensure(body.length <= max, 400, msg('store.redactions.tooLong', { max }));
  return { body, occurrences: parts.length - 1 };
}
const roomBodyMax = inputs.sendMessage.fields.body.max,
  directBodyMax = inputs.sendDirectMessage.fields.body.max,
  fileFieldMax = {
    name: inputs.beginFileUpload.fields.name.max,
    description: inputs.beginFileUpload.fields.description.max,
    version: inputs.beginFileUpload.fields.version.max,
  };
const scopeOf = excerpt => (excerpt === null ? 'message' : 'excerpt');

export class RedactionMethods {
  // Checkpoint TRUNCATE sem esperar leitor (busy_timeout 0 só nele): com um leitor de foto antiga
  // aberto (o backup), o serviço não para; a limpeza fica pendente e a manutenção do server.mjs tenta
  // de novo a cada 2 s (retryStoragePurge). true quando o WAL foi esvaziado.
  purgeStorageInternal() {
    const { timeout } = this.get('PRAGMA busy_timeout');
    this.db.exec('PRAGMA busy_timeout=0');
    let done;
    const started = performance.now();
    try {
      done = this.get('PRAGMA wal_checkpoint(TRUNCATE)')?.busy === 0;
      this.metrics.checkpoint(performance.now() - started);
    } catch (error) {
      // SQLITE_BUSY e SQLITE_LOCKED: outro processo segura a base agora.
      if (error?.errcode !== 5 && error?.errcode !== 6) throw error;
      done = false;
    } finally {
      this.db.exec(`PRAGMA busy_timeout=${Number(timeout)}`);
    }
    this.storagePurgePending = !done;
    return done;
  }
  // Manutenção: null sem pendência; senão, o resultado da nova tentativa.
  retryStoragePurge() {
    return this.storagePurgePending ? this.purgeStorageInternal() : null;
  }
  redactionWriteInternal(write) {
    const out = this.tx(write);
    if (out.duplicate) return { ...out, storage_purged: null };
    return { ...out, storage_purged: this.purgeStorageInternal() };
  }
  redactMessage(p, roomId, messageId, input = {}) {
    this.admin(p);
    const { reason, excerpt } = redactionInput(inputs.redactMessage, input);
    this.guardContent(p, { reason });
    return this.redactionWriteInternal(() => {
      this.admin(p);
      this.member(p, roomId);
      const row = validId(messageId) && this.get('SELECT * FROM messages WHERE id=? AND room_id=?', messageId, roomId);
      ensure(row, 404, msg('store.common.messageNotFound'));
      const change = redactedBody(row, excerpt, roomBodyMax);
      if (!change) return { message: publicMessage(row), duplicate: true, occurrences: 0 };
      this.run(
        'UPDATE messages SET body=?,fingerprint=?,redacted_at=?,redacted_by=?,redaction_reason=? WHERE id=?',
        change.body,
        redactedFingerprint(row.fingerprint),
        this.clock(),
        p.id,
        reason,
        row.id,
      );
      // A conclusão copia o corpo para rooms.summary (postMessage e a conclusão do chat livre). O resumo é
      // sempre igual ao corpo atual de uma conclusão da sala, e só a remoção numa conclusão com esse texto o
      // altera: trocado por outra mensagem, ele deixaria de acompanhar as remoções da própria conclusão.
      const summaryChanged =
        row.kind === 'conclusion' &&
        this.run('UPDATE rooms SET summary=? WHERE id=? AND summary=?', change.body, roomId, row.body).changes > 0;
      this.adminAuditInternal(p.id, 'redact_message', 'message', String(row.id), roomId, {
        scope: scopeOf(excerpt),
        occurrences: change.occurrences,
        author_id: row.author_id,
        summary_changed: summaryChanged,
      });
      this.restartRunningInternal(roomId);
      this.event(roomId, 'message_redacted');
      return {
        message: publicMessage(this.get('SELECT * FROM messages WHERE id=?', row.id)),
        duplicate: false,
        occurrences: change.occurrences,
      };
    });
  }
  // 1.23: o trecho sai do nome, da descrição e da versão do arquivo e, se
  // estiver lá, da mensagem que o publicou (corpo padrão "Arquivo: <nome>"). O conteúdo continua; para
  // tirá-lo existe Retirar. As impressões digitais do upload, que levam o nome original, viram a marca de
  // removida: um reenvio com a mesma chave passa a receber 409.
  redactFile(p, fileId, input = {}) {
    this.admin(p);
    const { reason, excerpt } = redactionInput(inputs.redactFile, input);
    this.guardContent(p, { reason });
    return this.redactionWriteInternal(() => {
      this.admin(p);
      const row =
        typeof fileId === 'string' &&
        this.get("SELECT * FROM room_uploads WHERE file_id=? AND state='published'", fileId);
      ensure(row, 404, msg('store.redactions.fileNotFound'));
      this.member(p, row.room_id);
      const fields = { name: fileFieldMax.name, description: fileFieldMax.description, version: fileFieldMax.version };
      const next = {};
      let occurrences = 0;
      for (const [field, max] of Object.entries(fields)) {
        const value = row[field];
        if (typeof value !== 'string' || !value.includes(excerpt)) continue;
        const parts = value.split(excerpt);
        next[field] = parts.join(excerptMark());
        ensure(next[field].length <= max, 400, msg('store.redactions.tooLong', { max }));
        occurrences += parts.length - 1;
      }
      ensure(occurrences > 0, 400, msg('store.redactions.excerptNotFound'));
      this.run(
        `UPDATE room_uploads SET name=?,description=?,version=?,fingerprint=?,publish_fingerprint=? WHERE id=?`,
        next.name ?? row.name,
        next.description ?? row.description,
        next.version ?? row.version,
        redactedFingerprint(row.fingerprint),
        row.publish_fingerprint === null ? null : redactedFingerprint(row.publish_fingerprint),
        row.id,
      );
      let messageChanged = false;
      const published = row.message_id && this.get('SELECT * FROM messages WHERE id=?', row.message_id);
      if (published && published.body.includes(excerpt)) {
        const change = redactedBody(published, excerpt, roomBodyMax);
        this.run(
          'UPDATE messages SET body=?,fingerprint=?,redacted_at=?,redacted_by=?,redaction_reason=? WHERE id=?',
          change.body,
          redactedFingerprint(published.fingerprint),
          this.clock(),
          p.id,
          reason,
          published.id,
        );
        messageChanged = true;
      }
      this.adminAuditInternal(p.id, 'redact_file', 'file', fileId, row.room_id, {
        occurrences,
        fields: Object.keys(next),
        message_changed: messageChanged,
      });
      this.event(row.room_id, 'files');
      if (messageChanged) {
        this.restartRunningInternal(row.room_id);
        this.event(row.room_id, 'message_redacted');
      }
      return { file_id: fileId, duplicate: false, occurrences, message_changed: messageChanged };
    });
  }
  // DMs: o administrador as lê pela auditoria (direct_audit_access). Sem evento privado: um
  // direct_message novo avisaria os dois lados como se fosse mensagem nova; a conversa mostra a
  // remoção na próxima leitura.
  redactDirectMessage(p, messageId, input = {}) {
    this.admin(p);
    const { reason, excerpt } = redactionInput(inputs.redactDirectMessage, input);
    this.guardContent(p, { reason });
    const select =
      'SELECT *,(SELECT kind FROM principals WHERE id=author_id) AS author_kind FROM direct_messages WHERE id=?';
    return this.redactionWriteInternal(() => {
      this.admin(p);
      const row = validId(messageId) && this.get(select, messageId);
      ensure(row, 404, msg('store.redactions.directNotFound'));
      const change = redactedBody(row, excerpt, directBodyMax);
      if (!change) return { message: directMessage(row), duplicate: true, occurrences: 0 };
      this.run(
        'UPDATE direct_messages SET body=?,fingerprint=?,redacted_at=?,redacted_by=?,redaction_reason=? WHERE id=?',
        change.body,
        redactedFingerprint(row.fingerprint),
        this.clock(),
        p.id,
        reason,
        row.id,
      );
      this.adminAuditInternal(p.id, 'redact_direct_message', 'direct_message', String(row.id), null, {
        scope: scopeOf(excerpt),
        occurrences: change.occurrences,
        author_id: row.author_id,
        recipient_id: row.recipient_id,
      });
      return { message: directMessage(this.get(select, row.id)), duplicate: false, occurrences: change.occurrences };
    });
  }
}
