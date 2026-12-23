import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { AppError, ensure, str, digest, publicMessage } from './store.mjs';
import { createRoomFileStorage } from './room-files.mjs';
import { inputs, readInput, checkKeys, codedError } from './contracts.mjs';
import { msg } from './i18n.mjs';
import { number, measureText, measureNumber } from './files/measure.mjs';
import { cleanError } from './files/errors.mjs';
import { readFileText } from './files/text.mjs';
import { publicUpload, publicFile, fileSelect } from './files/views.mjs';
import { listFiles, decorateRoom } from './files/catalog.mjs';
import { assertReplaceable } from './files/versions.mjs';
import {
  openBlob,
  withdrawnError,
  assertNotWithdrawn,
  withdrawFile,
  finishPendingWithdrawals,
} from './files/withdraw.mjs';

const MIB = 1024 * 1024;
// Controles de direção do texto: no nome ou na versão, inverteriam o que vem depois deles no catálogo
// e no parecer (1.13.2). Controles C0, DEL e C1 (U+0080 a U+009F): o nome já recusava C0 e DEL antes
// da idempotência; C1 no nome e qualquer controle na versão (texto aparado) passavam e saíam crus no
// JSON do terminal (SEG-1132B-02). O schema MCP recusa os mesmos (formats.fileName e
// formats.fileVersion), antes de chegar aqui; o serviço confere depois da busca de idempotência.
const bidiControl = /[\u202a-\u202e\u2066-\u2069]/u,
  // eslint-disable-next-line no-control-regex
  textControl = /[\u0000-\u001f\u007f-\u009f]/u,
  // 1.23: invisíveis de formatação e separadores de linha (a mesma lista de formats.fileName).
  invisibleFormat = /[\u200b\u2060-\u2064\u180e\ufeff\u2028\u2029\u00ad]/u;
// Rótulos, limites e chaves vêm dos contratos (src/contracts.mjs), com as mesmas mensagens de
// str() e number(). Ficam aqui: o tamanho máximo (configuração do armazenamento) e o SHA-256.
const uploadShape = inputs.beginFileUpload.fields,
  publishShape = inputs.publishRoomFile.fields;

// Coordena bytes privados e SQLite. Nenhum anexo é executado ou descompactado.
export async function createRoomFileService(store, options = {}) {
  const storage =
    options.storage ??
    (await createRoomFileStorage({ rootDir: options.rootDir, maxFileBytes: options.maxFileBytes ?? 10 * MIB }));
  const service = new RoomFileService(store, storage, options);
  await service.recover();
  return service;
}
export class RoomFileService {
  constructor(
    store,
    storage,
    { roomQuotaBytes = 100 * MIB, globalQuotaBytes = 1024 * MIB, uploadTtlMs = 15 * 60000 } = {},
  ) {
    this.store = store;
    this.storage = storage;
    this.roomQuotaBytes = roomQuotaBytes;
    this.globalQuotaBytes = globalQuotaBytes;
    this.uploadTtlMs = uploadTtlMs;
    this.active = new Set();
    for (const value of [roomQuotaBytes, globalQuotaBytes, uploadTtlMs])
      number(value, 1, Number.MAX_SAFE_INTEGER, msg('services.labels.fileConfiguration'));
    // A tabela room_uploads pertence à escada de migrações do Store (versão 10).
  }
  permission(p, roomId, speak = false) {
    this.store.authorizeOperation(p, speak ? 'begin_file_upload' : 'get_room_file');
    const room = this.store.member(p, roomId, speak);
    if (speak) {
      if (!this.store.db.isTransaction) this.store.sweep();
      const current = this.store.member(p, roomId, true);
      ensure(['active', 'waiting'].includes(current.state), 409, msg('services.files.roomPausedOrClosed'));
      return current;
    }
    return room;
  }
  owned(p, id, speak = false) {
    this.store.active(p);
    const row = this.store.get(
      'SELECT * FROM room_uploads WHERE id=? AND author_id=?',
      measureText(inputs.getFileUpload.fields.upload_id, id),
      p.id,
    );
    ensure(
      row &&
        (row.author_connection_id ?? null) === (p.connection_id ?? null) &&
        (row.author_connection_generation ?? null) === (p.connection_generation ?? null),
      404,
      msg('services.files.uploadNotFound'),
    );
    this.permission(p, row.room_id, speak);
    return row;
  }
  expireInternal() {
    this.store.run(
      "UPDATE room_uploads SET state='expired',error_code='expired',updated_at=? WHERE state IN ('pending','ready','receiving') AND expires_at<=?",
      this.store.clock(),
      this.store.clock(),
    );
  }
  async recover() {
    for (const row of this.store.all("SELECT * FROM room_uploads WHERE state='receiving'")) {
      // Uma instância única do backend chama isto antes de começar a atender.
      let complete = false;
      try {
        const found = await this.storage.inspectStage({ stageId: row.stage_id });
        complete = found.byteLength === row.size_bytes && found.sha256 === row.sha256;
      } catch {
        // Estágio ausente ou ilegível conta como incompleto: é descartado abaixo
        // e o upload volta a pendente para o cliente reenviar os bytes.
      }
      if (!complete) await this.storage.discard({ stageId: row.stage_id });
      this.store.run(
        'UPDATE room_uploads SET state=?,updated_at=? WHERE id=?',
        complete ? 'ready' : 'pending',
        this.store.clock(),
        row.id,
      );
    }
    await this.cleanup();
  }
  beginUpload(p, input) {
    // 1.16: chaves fechadas no serviço, como no schema do MCP e na lista do HTTP.
    checkKeys(inputs.beginFileUpload, input);
    // O mesmo valor aparado vale para a permissão, a impressão digital, a cota e a gravação.
    const roomId = measureText(uploadShape.room_id, input.room_id);
    this.permission(p, roomId, true);
    const name = measureText(uploadShape.name, input.name);
    // Controles são recusados de propósito: o nome é exibido e nunca vira caminho.
    // eslint-disable-next-line no-control-regex
    ensure(!/[\\/\u0000-\u001f\u007f]/u.test(name), 400, msg('services.files.displayNameOnly'));
    const size = number(input.size_bytes, 0, this.storage.maxFileBytes, msg('services.labels.fileSize')),
      sha256 = str(input.sha256, 'SHA-256', 64).toLowerCase();
    // Como no parecer de artefato: maiúsculas são normalizadas e só hex de 64 caracteres passa.
    ensure(/^[0-9a-f]{64}$/.test(sha256), 400, msg('services.files.shaHex'));
    const key = measureText(uploadShape.request_key, input.request_key),
      description = measureText(uploadShape.description, input.description ?? ''),
      version = measureText(uploadShape.version, input.version ?? '');
    // Versão e tipo declarado (1.13): o tipo é informativo; o download continua binário.
    const replaces =
        input.replaces_file_id === undefined ? null : measureText(uploadShape.replaces_file_id, input.replaces_file_id),
      mediaType = input.media_type === undefined ? null : readInput(uploadShape.media_type, input.media_type);
    // Nome, versão e descrição aparecem no catálogo e na sala: guardados antes de reservar a cota.
    this.store.guardContent(p, { name, description, version });
    const fingerprintData = [roomId, name, size, sha256, description, version];
    if (p.connection_id) fingerprintData.push(p.connection_id, p.connection_generation);
    // Só com os campos da 1.13: a impressão digital de um upload sem eles não muda.
    if (replaces !== null || mediaType !== null)
      fingerprintData.push({ replaces_file_id: replaces, media_type: mediaType });
    const fingerprint = digest(JSON.stringify(fingerprintData));
    return this.store.tx(() => {
      this.expireInternal();
      this.store.member(p, roomId, true);
      const prior = this.store.get('SELECT * FROM room_uploads WHERE author_id=? AND request_key=?', p.id, key);
      if (prior) {
        ensure(
          prior.fingerprint === fingerprint &&
            (prior.author_connection_id ?? null) === (p.connection_id ?? null) &&
            (prior.author_connection_generation ?? null) === (p.connection_generation ?? null),
          409,
          msg('services.files.keyReused'),
        );
        return { upload: publicUpload(prior), duplicate: true };
      }
      // Depois da busca de idempotência: o reenvio de um upload gravado antes da 1.13.2, com os mesmos
      // dados, continua duplicate; upload novo com esses controles é recusado antes da reserva.
      ensure(!bidiControl.test(name) && !bidiControl.test(version), 400, msg('services.files.bidiControls'));
      ensure(!textControl.test(name) && !textControl.test(version), 400, msg('services.files.controlCharacters'));
      ensure(
        !invisibleFormat.test(name) && !invisibleFormat.test(version),
        400,
        msg('services.files.invisibleCharacters'),
      );
      if (replaces !== null) assertReplaceable(this.store, roomId, replaces);
      const now = this.store.clock();
      ensure(
        this.store.get(
          "SELECT COUNT(*) AS n FROM room_uploads WHERE author_id=? AND state IN ('pending','receiving','ready') AND reserved=1",
          p.id,
        ).n < 2,
        429,
        msg('services.files.twoActiveUploads'),
      );
      ensure(
        this.store.get('SELECT COUNT(*) AS n FROM room_uploads WHERE author_id=? AND created_at>?', p.id, now - 3600000)
          .n < 30,
        429,
        msg('services.files.hourlyLimit'),
      );
      const roomUsed = this.store.get(
        'SELECT COALESCE(SUM(size_bytes),0) AS n FROM room_uploads WHERE room_id=? AND reserved=1',
        roomId,
      ).n;
      const globalUsed = this.store.get('SELECT COALESCE(SUM(size_bytes),0) AS n FROM room_uploads WHERE reserved=1').n;
      ensure(
        roomUsed + size <= this.roomQuotaBytes && globalUsed + size <= this.globalQuotaBytes,
        413,
        msg('services.files.quotaReached'),
      );
      const id = randomUUID();
      this.store.run(
        `INSERT INTO room_uploads(id,room_id,author_id,request_key,fingerprint,stage_id,file_id,name,size_bytes,sha256,description,version,state,created_at,updated_at,expires_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?)`,
        id,
        roomId,
        p.id,
        key,
        fingerprint,
        randomUUID(),
        randomUUID(),
        name,
        size,
        sha256,
        description,
        version,
        now,
        now,
        now + this.uploadTtlMs,
      );
      if (p.connection_id)
        this.store.run(
          'UPDATE room_uploads SET author_connection_id=?,author_connection_generation=? WHERE id=?',
          p.connection_id,
          p.connection_generation,
          id,
        );
      if (replaces !== null || mediaType !== null)
        this.store.run('UPDATE room_uploads SET replaces_file_id=?,media_type=? WHERE id=?', replaces, mediaType, id);
      return { upload: publicUpload(this.store.get('SELECT * FROM room_uploads WHERE id=?', id)), duplicate: false };
    });
  }
  getUpload(p, id) {
    this.expireInternal();
    return { upload: publicUpload(this.owned(p, id)) };
  }
  async receive(p, id, source, { signal, revalidate = () => p } = {}) {
    const row = this.owned(p, id, true);
    this.expireInternal();
    ensure(!this.active.has(id), 409, msg('services.files.alreadyReceiving'));
    const state = this.store.get('SELECT state FROM room_uploads WHERE id=?', id).state;
    ensure(
      state === 'pending',
      409,
      state === 'ready' || state === 'published'
        ? msg('services.files.bytesAlreadyReceived')
        : msg('services.files.noBytesAccepted'),
    );
    this.store.tx(() => {
      this.owned(p, id, true);
      ensure(
        this.store.run(
          "UPDATE room_uploads SET state='receiving',updated_at=? WHERE id=? AND state='pending'",
          this.store.clock(),
          id,
        ).changes,
        409,
        msg('services.files.uploadBusy'),
      );
    });
    this.active.add(id);
    let sourceError;
    const checkedSource = (async function* () {
      try {
        for await (const chunk of source) yield chunk;
      } catch (error) {
        sourceError = error;
        throw error;
      }
    })();
    try {
      await this.storage.stage({
        stageId: row.stage_id,
        source: checkedSource,
        signal,
        expectedBytes: row.size_bytes,
        expectedSha256: row.sha256,
      });
      const current = revalidate();
      ensure(current?.id === p.id, 401, msg('services.files.transferIdentity'));
      this.owned(current, id, true);
      this.expireInternal();
      ensure(
        this.store.run(
          "UPDATE room_uploads SET state='ready',updated_at=? WHERE id=? AND state='receiving'",
          this.store.clock(),
          id,
        ).changes,
        409,
        msg('services.files.uploadExpired'),
      );
      return this.getUpload(p, id);
    } catch (error) {
      this.store.run(
        "UPDATE room_uploads SET state='failed',error_code='upload_failed',updated_at=? WHERE id=? AND state<>'published'",
        this.store.clock(),
        id,
      );
      await this.storage
        .discard({ stageId: row.stage_id })
        .then(() => this.store.run('UPDATE room_uploads SET reserved=0 WHERE id=?', id))
        .catch(() => {});
      throw cleanError(sourceError ?? error);
    } finally {
      this.active.delete(id);
    }
  }
  async publish(p, input, { revalidate = () => p } = {}) {
    checkKeys(inputs.publishRoomFile, input);
    let row = this.owned(p, input.upload_id, true);
    this.expireInternal();
    const room = this.store.member(p, row.room_id, true),
      free = room.participation_mode === 'open' && room.limit_policy === 'time_only';
    // Só uma publicação nova precisa da licença: a repetição da já confirmada devolve o resultado, mesmo
    // que a sala tenha passado a exigi-la.
    if (p.kind === 'agent' && !free && row.state !== 'published')
      this.store.assertLeaseArgs(p, input, undefined, {
        status: 409,
        message: msg('services.files.licenseRequired'),
        required: true,
        typed: true,
      });
    this.store.assertLeaseArgs(p, input, undefined, { typed: true });
    const key = measureText(publishShape.request_key, input.request_key),
      // Corpo padrão gravado na mensagem (e na impressão digital): na língua da instalação.
      body =
        input.body === undefined
          ? String(msg('services.files.defaultBody', { name: row.name }))
          : measureText(publishShape.body, input.body);
    let logicalReply = input.reply_to === undefined ? null : measureNumber(publishShape.reply_to, input.reply_to);
    if (input.turn_id !== undefined) {
      // A licença pode ser renovada; a pergunta à qual a operação pertence não.
      const execution =
        this.store.get(
          'SELECT message_id AS reply_to FROM response_requests WHERE id=? AND room_id=? AND recipient_id=?',
          input.turn_id,
          row.room_id,
          p.id,
        ) ??
        this.store.get(
          'SELECT request_message_id AS reply_to FROM turns WHERE id=? AND room_id=? AND agent_id=?',
          input.turn_id,
          row.room_id,
          p.id,
        );
      if (!execution) throw codedError('license_invalid', msg('services.files.executionMismatch'));
      ensure(logicalReply === null || logicalReply === execution.reply_to, 400, msg('services.files.replyToExecution'));
      logicalReply = execution.reply_to;
    }
    const fingerprint = digest(
      JSON.stringify([
        row.id,
        body,
        logicalReply,
        input.mentions ?? [],
        input.notify ?? 'room',
        input.requires_response ?? false,
        input.recipient_id ?? null,
        // Prazo dos pedidos (1.13, F2): só quando informado, para não mudar impressões anteriores.
        ...(input.respond_within_seconds !== undefined
          ? [['respond_within_seconds', input.respond_within_seconds]]
          : []),
      ]),
    );
    const published = () => {
      const current = this.store.get('SELECT * FROM room_uploads WHERE id=?', row.id);
      if (current.state !== 'published') return null;
      ensure(
        current.publish_key === key && current.publish_fingerprint === fingerprint,
        409,
        msg('services.files.publishedElsewhere'),
      );
      return {
        file: this.getFile(p, current.file_id).file,
        message: publicMessage(this.store.get('SELECT * FROM messages WHERE id=?', current.message_id)),
        duplicate: true,
      };
    };
    const prior = published();
    if (prior) return prior;
    ensure(
      this.store.get('SELECT state FROM room_uploads WHERE id=?', row.id).state === 'ready',
      409,
      msg('services.files.receiveFirst'),
    );
    // Versão inválida recusada antes de promover o blob; a transação confere de novo.
    if (row.replaces_file_id !== null) assertReplaceable(this.store, row.room_id, row.replaces_file_id);
    // A chave só fica vinculada ao upload quando a publicação é aceita (UPDATE final, na mesma
    // transação da mensagem). Uma tentativa recusada não prende o upload a uma chave.
    // Resultado tardio de uma execução reassociada para outra conexão (1.13, F2): registra e recusa.
    if (input.turn_id !== undefined) this.store.refuseLateResult(p, input.turn_id, 'publish_room_file');
    // Também a resposta só por reply_to ao trabalho tirado desta conexão (1.13.2), com os vínculos que
    // o chat livre confere na mensagem respondida (pedidos e turnos dela destinados ao autor).
    if (input.turn_id === undefined && logicalReply !== null && p.connection_id)
      for (const job of this.store.all(
        `SELECT id FROM response_requests WHERE room_id=? AND message_id=? AND recipient_id=?
        UNION ALL SELECT id FROM turns WHERE room_id=? AND request_message_id=? AND agent_id=?`,
        row.room_id,
        logicalReply,
        p.id,
        row.room_id,
        logicalReply,
        p.id,
      ))
        this.store.refuseLateResult(p, job.id, 'publish_room_file');
    if (
      input.turn_id !== undefined &&
      !this.store.turnStatus(p, input.turn_id, input.turn_token, input.expected_dispatch_seq).active
    )
      throw codedError('license_invalid', msg('services.files.licenseExpired'));
    try {
      await this.storage.commit({
        stageId: row.stage_id,
        fileId: row.file_id,
        expectedBytes: row.size_bytes,
        expectedSha256: row.sha256,
      });
    } catch (error) {
      throw cleanError(error);
    }
    return this.store.tx(() => {
      const current = revalidate();
      ensure(current?.id === p.id, 401, msg('services.files.publishIdentity'));
      p = current;
      row = this.owned(p, row.id, true);
      const duplicate = published();
      if (duplicate) return duplicate;
      ensure(row.state === 'ready' && row.expires_at > this.store.clock(), 409, msg('services.files.notReady'));
      if (row.replaces_file_id !== null) assertReplaceable(this.store, row.room_id, row.replaces_file_id);
      const message = this.store.postMessage(
        p,
        row.room_id,
        {
          body,
          kind: 'message',
          requires_response: input.requires_response ?? false,
          ...(logicalReply !== null ? { reply_to: logicalReply } : {}),
          ...(input.mentions !== undefined ? { mentions: input.mentions } : {}),
          ...(input.notify !== undefined ? { notify: input.notify } : {}),
          ...(input.recipient_id ? { recipient_id: input.recipient_id } : {}),
          ...(input.turn_id ? { turn_id: input.turn_id, turn_token: input.turn_token } : {}),
          ...(input.expected_dispatch_seq !== undefined ? { expected_dispatch_seq: input.expected_dispatch_seq } : {}),
          ...(input.respond_within_seconds !== undefined
            ? { respond_within_seconds: input.respond_within_seconds }
            : {}),
          request_key: 'file-publish:' + digest(key),
        },
        { inTransaction: true },
      );
      ensure(!message.duplicate, 409, msg('services.files.publishKeyUsed'));
      this.store.run(
        "UPDATE room_uploads SET state='published',publish_key=?,publish_fingerprint=?,message_id=?,published_at=?,updated_at=? WHERE id=?",
        key,
        fingerprint,
        message.message.id,
        this.store.clock(),
        this.store.clock(),
        row.id,
      );
      this.store.event(row.room_id, 'files');
      return { file: this.getFile(p, row.file_id).file, message: publicMessage(message.message), duplicate: false };
    });
  }
  // Vista do arquivo publicado: 404 sem ACL, 410 file_withdrawn depois dela. Sem acesso à sala, a
  // recusa é a de um file_id inexistente (1.13.2, I4): não revela que o arquivo existe.
  getFile(p, fileId) {
    const row = this.store.get(
      `${fileSelect} WHERE u.file_id=? AND u.state='published'`,
      p.id,
      measureText(inputs.getRoomFile.fields.file_id, fileId),
    );
    ensure(row, 404, msg('services.files.notFound'));
    this.readable(p, row.room_id);
    if (row.withdrawn_at !== null) throw withdrawnError();
    return { file: publicFile(row) };
  }
  // ACL de leitura de um arquivo (vista, texto e cada pedaço do download): a sala que não aparece
  // a p (404) vira a recusa de arquivo inexistente. As demais recusas passam intactas.
  readable(p, roomId) {
    try {
      return this.permission(p, roomId);
    } catch (error) {
      if (error.status === 404) throw new AppError(404, msg('services.files.notFound'));
      throw error;
    }
  }
  // Catálogo e anexos de get_room: src/files/catalog.mjs.
  listFiles(p, roomId, input = {}) {
    return listFiles(this, p, roomId, input);
  }
  decorateRoom(p, room) {
    return decorateRoom(this, p, room);
  }
  // Fluxo do download. Cada pedaço revalida a ACL e a retirada (1.13.2): retirado no meio, o fluxo
  // falha com 410 antes do pedaço seguinte. Readable.from lê no máximo um pedaço adiante. O download
  // completo entra na cobertura de busca.
  async download(p, fileId) {
    const { file } = this.getFile(p, fileId),
      stream = await openBlob(this, file);
    const service = this;
    return {
      file,
      stream: Readable.from(
        (async function* () {
          let sent = 0;
          for await (const chunk of stream) {
            service.readable(p, file.room_id);
            assertNotWithdrawn(service.store, file.id);
            sent += chunk.length;
            yield chunk;
          }
          if (sent === file.size_bytes) service.recordFetch(p, file, 0, sent);
        })(),
      ),
    };
  }
  // Cobertura de busca (file_fetches): maior prefixo contíguo entregue; um salto não conta.
  recordFetch(p, file, offset, bytes) {
    this.store.recordFileFetch(p, file.id, { offset, bytes });
  }
  // Retirada pelo administrador humano: src/files/withdraw.mjs.
  async withdraw(p, fileId, input) {
    return withdrawFile(this, p, fileId, input);
  }
  // Leitura paginada de texto: src/files/text.mjs.
  async readText(p, input) {
    checkKeys(inputs.readFileText, input);
    return readFileText(this, p, input);
  }
  async cleanup() {
    this.expireInternal();
    let cleaned = 0;
    for (const row of this.store.all("SELECT * FROM room_uploads WHERE reserved=1 AND state IN ('failed','expired')")) {
      if (this.active.has(row.id)) continue;
      try {
        await this.storage.discard({ stageId: row.stage_id });
        await this.storage.remove({ fileId: row.file_id });
        this.store.run("UPDATE room_uploads SET reserved=0 WHERE id=? AND state IN ('failed','expired')", row.id);
        cleaned++;
      } catch {
        // A cota continua reservada e a manutenção periódica tenta outra vez.
      }
    }
    return { cleaned, withdrawn: await finishPendingWithdrawals(this) };
  }
}
