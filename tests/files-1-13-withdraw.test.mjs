// Retirada de arquivo (1.13, B09): só o administrador humano, com motivo e admin_audit; duas fases
// (marca na transação, blob removido depois do commit e só então a quota liberada); recover() e
// cleanup() concluem as pendentes; 410 file_withdrawn depois da ACL; lápide sem nome nem SHA.
import test from 'node:test';
import assert from 'node:assert/strict';
import { access, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRoomFileService } from '../src/room-file-service.mjs';
import { fixture, request, diskBytes, refusal } from './files-1-13-fixture.mjs';

const withdrawn = refusal(410, 'file_withdrawn', 'Este arquivo foi retirado pelo administrador.');
const exists = path =>
  access(path).then(
    () => true,
    () => false,
  );
const reason = 'Conteúdo publicado por engano';

test('retirada: só o administrador humano, motivo obrigatório e admin_audit sem texto livre', async t => {
  const f = await fixture(t),
    file = await f.publish();
  for (const p of [f.a, f.observer])
    await assert.rejects(f.files.withdraw(p, file.id, { reason }), {
      status: 403,
      message: 'Apenas o administrador pode realizar esta ação.',
    });
  for (const input of [{}, { reason: '   ' }, { reason: 'x'.repeat(301) }])
    await assert.rejects(f.files.withdraw(f.admin, file.id, input), {
      status: 400,
      message: 'Motivo da retirada: informe entre 1 e 300 caracteres.',
    });
  await assert.rejects(f.files.withdraw(f.admin, file.id, { reason, extra: 1 }), {
    status: 400,
    message: 'Argumentos desconhecidos ou inválidos.',
  });
  await assert.rejects(f.files.withdraw(f.admin, randomUUID(), { reason }), {
    status: 404,
    message: 'Arquivo não encontrado.',
  });
  assert.equal(f.upload(file.id).withdrawn_at, null, 'nenhuma recusa marca o arquivo');

  const out = await f.files.withdraw(f.admin, file.id, { reason: '  ' + reason + '  ' });
  assert.equal(out.duplicate, false);
  assert.equal(out.blob_removed, true);
  assert.deepEqual(out.file.withdrawn, { at: f.store.clock(), reason });
  const row = f.upload(file.id);
  assert.equal(row.withdrawn_by, f.admin.id);
  assert.equal(row.withdraw_reason, reason);
  assert.equal(row.reserved, 0);
  assert.equal(row.state, 'published', 'a linha continua publicada: a mensagem e os pareceres não mudam');
  const audits = () => f.store.adminAuditLog(f.admin).entries.filter(entry => entry.action === 'withdraw_file'),
    [audit] = audits();
  assert.deepEqual(
    { action: audit.action, target_type: audit.target_type, target_id: audit.target_id, room_id: audit.room_id },
    { action: 'withdraw_file', target_type: 'file', target_id: file.id, room_id: f.room.id },
  );
  assert.deepEqual(audit.details, { message_id: file.message_id, size_bytes: file.size_bytes });
  assert(!JSON.stringify(audit).includes(reason), 'o motivo fica em room_uploads, não em admin_audit');

  // Repetir não muda motivo nem autoria e não grava outra auditoria.
  f.advance(1000);
  const again = await f.files.withdraw(f.admin, file.id, { reason: 'Outro motivo' });
  assert.equal(again.duplicate, true);
  assert.deepEqual(again.file.withdrawn, out.file.withdrawn);
  assert.equal(audits().length, 1);
});

test('lápide e 410: ACL antes da retirada, sem nome nem SHA; catálogo e get_room mostram a lápide', async t => {
  const f = await fixture(t),
    file = await f.publish(f.a, Buffer.from('segredo-no-nome'), { name: 'credencial-vazada.txt' }),
    kept = await f.publish();
  await f.files.withdraw(f.admin, file.id, { reason });
  for (const p of [f.a, f.b, f.observer, f.admin]) {
    assert.throws(() => f.files.getFile(p, file.id), withdrawn);
    await assert.rejects(f.files.readText(p, { file_id: file.id }), withdrawn);
    await assert.rejects(f.files.download(p, file.id), withdrawn);
  }
  // Quem não é membro recebe a mesma recusa de um arquivo vigente da sala e de um file_id inexistente:
  // a ACL vem antes do 410 e não revela que o arquivo existe (1.13.2, I4).
  const missing = { status: 404, message: 'Arquivo não encontrado.' };
  for (const id of [file.id, kept.id, randomUUID()]) {
    assert.throws(() => f.files.getFile(f.outsider, id), missing);
    await assert.rejects(f.files.readText(f.outsider, { file_id: id }), missing);
    await assert.rejects(f.files.download(f.outsider, id), missing);
  }
  assert.throws(() => f.files.listFiles(f.outsider, f.room.id, { include_withdrawn: true }), { status: 404 });

  const ids = input => f.files.listFiles(f.b, f.room.id, input).files.map(entry => entry.id);
  assert.deepEqual(ids({}), [kept.id], 'por padrão o catálogo não mostra lápides');
  const listed = f.files.listFiles(f.b, f.room.id, { include_withdrawn: true }).files;
  assert.deepEqual(
    listed.map(entry => entry.id),
    [kept.id, file.id],
  );
  const tombstone = listed[1];
  const decorated = f.files.decorateRoom(f.b, f.store.roomDetail(f.b, f.room.id));
  for (const view of [tombstone, decorated.messages.find(message => message.id === file.message_id).files[0]]) {
    assert.deepEqual(Object.keys(view).sort(), [
      'author_id',
      'author_kind',
      'author_name',
      'created_at',
      'id',
      'media_type',
      'message_id',
      'provider',
      'replaces_file_id',
      'room_id',
      'superseded_by',
      'withdrawn',
    ]);
    assert.equal(view.id, file.id);
    assert.deepEqual(view.withdrawn, { at: f.store.clock(), reason });
    const text = JSON.stringify(view);
    for (const leak of ['credencial-vazada', file.sha256, 'download_url', 'my_fetch'])
      assert(!text.includes(leak), leak);
  }

  // MCP: get_room_file e read_file_text com structuredContent.error.code.
  for (const name of ['get_room_file', 'read_file_text']) {
    const out = await f.mcp(f.b, name, { file_id: file.id });
    assert.equal(out.isError, true, name);
    assert.equal(out.structuredContent.error.code, 'file_withdrawn', name);
  }
  for (const id of [file.id, randomUUID()])
    assert.equal(
      (await f.mcp(f.outsider, 'get_room_file', { file_id: id })).content[0].text,
      'Arquivo não encontrado.',
    );
});

test('parecer de arquivo retirado é recusado com 409 file_withdrawn; o parecer anterior continua', async t => {
  const f = await fixture(t),
    file = await f.publish();
  const review = { file_id: file.id, sha256: file.sha256, verdict: 'approved', read_complete: true };
  const send = () =>
    f.store.postFreeMessage(f.b, f.room.id, { body: 'Parecer', request_key: randomUUID(), artifact_review: review });
  const before = send();
  await f.files.withdraw(f.admin, file.id, { reason });
  assert.throws(send, refusal(409, 'file_withdrawn', 'O arquivo revisado foi retirado pelo administrador.'));
  assert.notEqual(
    f.store.get('SELECT artifact_review FROM messages WHERE id=?', before.message.id).artifact_review,
    null,
  );
});

test('quota só cai depois da remoção confirmada; bytes no disco nunca passam da quota reservada', async t => {
  let release;
  const gate = { hold: false };
  const f = await fixture(t, {
    storage: real => ({
      ...real,
      async remove(args) {
        if (gate.hold) await new Promise(resolve => (release = resolve));
        return real.remove(args);
      },
    }),
  });
  const invariant = async label => assert(f.reservedBytes() >= (await diskBytes(f.root)), label);
  const bytes = Buffer.alloc(4096, 7),
    file = await f.publish(f.a, bytes),
    other = await f.publish();
  await invariant('publicados');
  const quota = () => f.files.listFiles(f.b, f.room.id).quota.published_bytes;
  const total = quota();
  gate.hold = true;
  const pending = f.files.withdraw(f.admin, file.id, { reason });
  // A transação já foi confirmada (a primeira fase é síncrona): leitura nova dá 410, mas a remoção
  // ainda não terminou, então o blob existe e a quota continua reservada.
  await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => f.files.getFile(f.b, file.id), withdrawn);
  assert.equal(f.upload(file.id).reserved, 1);
  assert.equal(f.upload(file.id).blob_removed_at, null);
  assert.equal(quota(), total);
  assert(await exists(join(f.root, 'blobs', file.id)));
  await invariant('retirada pendente');
  // Novo upload conta a quota ainda reservada.
  assert.equal(
    f.store.get('SELECT COALESCE(SUM(size_bytes),0) AS n FROM room_uploads WHERE room_id=? AND reserved=1', f.room.id)
      .n,
    total,
  );
  release();
  const out = await pending;
  assert.equal(out.blob_removed, true);
  assert.equal(quota(), total - bytes.length);
  assert.equal(f.upload(file.id).reserved, 0);
  assert.equal(typeof f.upload(file.id).blob_removed_at, 'number');
  assert(!(await exists(join(f.root, 'blobs', file.id))));
  assert.equal(f.reservedBytes(), await diskBytes(f.root), 'sem trabalho pendente, quota e bytes coincidem');
  assert.equal(f.files.getFile(f.b, other.id).file.id, other.id);
});

test('falha na remoção deixa a retirada pendente; cleanup() conclui; recover() conclui no boot', async t => {
  const gate = { fail: true };
  const f = await fixture(t, {
    storage: real => ({
      ...real,
      async remove(args) {
        if (gate.fail) throw Object.assign(new Error('EIO'), { code: 'EIO' });
        return real.remove(args);
      },
    }),
  });
  const first = await f.publish(),
    second = await f.publish(),
    third = await f.publish();
  const out = await f.files.withdraw(f.admin, first.id, { reason });
  assert.equal(out.blob_removed, false, 'a resposta diz que a remoção ficou pendente');
  assert.equal(f.upload(first.id).reserved, 1);
  assert(await exists(join(f.root, 'blobs', first.id)));
  assert.equal(f.reservedBytes(), await diskBytes(f.root));
  assert.deepEqual(await f.files.cleanup(), { cleaned: 0, withdrawn: 0 }, 'a manutenção tenta e falha de novo');
  gate.fail = false;
  assert.deepEqual(await f.files.cleanup(), { cleaned: 0, withdrawn: 1 });
  assert.equal(f.upload(first.id).reserved, 0);
  assert(!(await exists(join(f.root, 'blobs', first.id))));

  // Queda entre o commit e a remoção: só a primeira fase gravada, blob no disco.
  gate.fail = true;
  await f.files.withdraw(f.admin, second.id, { reason });
  // Queda depois de remover o blob e antes de gravar blob_removed_at.
  await f.files.withdraw(f.admin, third.id, { reason });
  await rm(join(f.root, 'blobs', third.id));
  assert.equal(f.upload(third.id).blob_removed_at, null);
  assert.equal(f.upload(third.id).reserved, 1, 'a quota segue reservada até a confirmação');
  gate.fail = false;
  // Reinício: um serviço novo sobre o mesmo banco e diretório conclui as duas no recover().
  const restarted = await createRoomFileService(f.store, { storage: f.storage });
  for (const file of [second, third]) {
    const row = f.upload(file.id);
    assert.equal(row.reserved, 0, file.id);
    assert.equal(typeof row.blob_removed_at, 'number', file.id);
    assert(!(await exists(join(f.root, 'blobs', file.id))), file.id);
  }
  assert.equal(f.reservedBytes(), await diskBytes(f.root));
  assert.deepEqual(await restarted.cleanup(), { cleaned: 0, withdrawn: 0 });
});

test('corrida com download: o fluxo aberto para com 410; pedido novo recebe 410 (também entre a ACL e a abertura)', async t => {
  const hooks = { beforeOpen: null };
  const f = await fixture(t, {
    storage: real => ({
      ...real,
      async open(args) {
        await hooks.beforeOpen?.();
        return real.open(args);
      },
    }),
  });
  const bytes = Buffer.alloc(200000, 3),
    file = await f.publish(f.a, bytes);
  // Download começado antes da retirada (1.13.2): o pedaço seguinte confere a retirada e o fluxo
  // falha com 410, mesmo com os bytes ainda no descritor. Nada entra na cobertura de busca.
  const open = await f.files.download(f.b, file.id),
    reader = open.stream[Symbol.asyncIterator]();
  let received = (await reader.next()).value.length;
  // Consumidor lento: o fluxo tem tempo de ler adiante antes da retirada.
  await new Promise(resolve => setTimeout(resolve, 100));
  const out = await f.files.withdraw(f.admin, file.id, { reason });
  assert.equal(out.blob_removed, true);
  await assert.rejects(async () => {
    for (let step = await reader.next(); !step.done; step = await reader.next()) received += step.value.length;
  }, withdrawn);
  // Só passa depois do commit o pedaço que já tinha sido conferido e lido adiante (Readable.from lê
  // um); o resto do arquivo não sai.
  assert(received <= 2 * 16384 && received < bytes.length, String(received));
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM file_fetches WHERE file_id=?', file.id).n, 0);
  await assert.rejects(f.files.download(f.b, file.id), withdrawn);

  // Retirada confirmada entre a conferência da ACL e a abertura do blob: 410, não 404 nem bytes.
  const raced = await f.publish(f.a, bytes);
  hooks.beforeOpen = () => {
    hooks.beforeOpen = null;
    // A primeira fase é síncrona: o commit acontece antes da abertura; a remoção, depois.
    f.files.withdraw(f.admin, raced.id, { reason });
  };
  await assert.rejects(f.files.download(f.b, raced.id), withdrawn);
  const late = await f.publish(f.a, Buffer.from('texto curto'), { name: 'nota.txt' });
  hooks.beforeOpen = async () => {
    hooks.beforeOpen = null;
    await f.files.withdraw(f.admin, late.id, { reason });
  };
  // Blob já removido quando a abertura acontece: também 410.
  await assert.rejects(f.files.readText(f.b, { file_id: late.id }), withdrawn);
});

test('HTTP: POST /api/files/:id/withdraw e 410 no conteúdo, no texto e nos metadados', async t => {
  const f = await fixture(t),
    file = await f.publish();
  const path = '/api/files/' + file.id + '/withdraw',
    post = (headers, data = { reason }) => request(f.handler, path, { method: 'POST', headers, data });
  assert.deepEqual([(await post({})).status, (await post({})).json()], [401, { error: 'Faça login para continuar.' }]);
  assert.equal((await post({ authorization: 'Bearer ' + f.tokens.a })).status, 401, 'Bearer não é sessão');
  assert.deepEqual((await post(f.session(f.admin, false))).json(), { error: 'Atualize a página e tente novamente.' });
  assert.deepEqual((await post(f.session(f.observer))).json(), {
    error: 'Apenas o administrador pode realizar esta ação.',
  });
  assert.deepEqual((await post(f.session(f.admin), { reason, extra: 1 })).json(), {
    error: 'Há campos não permitidos nesta operação.',
  });
  assert.equal(f.upload(file.id).withdrawn_at, null);
  const done = await post(f.session(f.admin));
  assert.equal(done.status, 200);
  assert.deepEqual(
    { duplicate: done.json().duplicate, blob_removed: done.json().blob_removed, withdrawn: done.json().file.withdrawn },
    { duplicate: false, blob_removed: true, withdrawn: { at: f.store.clock(), reason } },
  );
  const reader = { authorization: 'Bearer ' + f.tokens.b };
  for (const [method, target] of [
    ['GET', '/api/files/' + file.id],
    ['GET', '/api/files/' + file.id + '/content'],
    ['HEAD', '/api/files/' + file.id + '/content'],
    ['GET', '/api/files/' + file.id + '/text'],
  ]) {
    const out = await request(f.handler, target, { method, headers: reader });
    assert.equal(out.status, 410, target);
    if (method === 'GET')
      assert.deepEqual(
        out.json(),
        { error: 'Este arquivo foi retirado pelo administrador.', code: 'file_withdrawn' },
        target,
      );
  }
  // Quem não é membro: a mesma resposta para o arquivo retirado e para um file_id inexistente (I4).
  for (const id of [file.id, randomUUID()]) {
    const outsider = await request(f.handler, '/api/files/' + id + '/content', {
      headers: { authorization: 'Bearer ' + f.tokens.outsider },
    });
    assert.deepEqual([outsider.status, outsider.json()], [404, { error: 'Arquivo não encontrado.' }], id);
  }
  const listed = await request(f.handler, '/api/rooms/' + f.room.id + '/files?include_withdrawn=true', {
    headers: reader,
  });
  assert.deepEqual(
    listed.json().files.map(entry => [entry.id, entry.withdrawn?.reason, 'download_url' in entry]),
    [[file.id, reason, false]],
  );
});
