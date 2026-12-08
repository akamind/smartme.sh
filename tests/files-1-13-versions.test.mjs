// Versões, tipo declarado, proveniência e filtros do catálogo (1.13, B09): replaces_file_id só na
// mesma sala, publicado, não retirado e sem versão vigente (cadeia linear, conferida na reserva e na
// publicação); superseded_by na vista; pareceres presos ao arquivo e ao SHA de origem.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { fileContract } from '../src/contracts.mjs';
import { digest } from '../src/store.mjs';
import { fixture, request, refusal, hash } from './files-1-13-fixture.mjs';

const invalid = refusal(
  409,
  'replaces_file_invalid',
  'A nova versão precisa substituir um arquivo publicado desta sala, não retirado e ainda sem outra versão vigente.',
);
const bytes = () => Buffer.from('versão ' + randomUUID());

test('nova versão: vista com replaces_file_id e superseded_by; o parecer fica no arquivo e no SHA de origem', async t => {
  const f = await fixture(t),
    v1 = await f.publish();
  assert.deepEqual(
    [v1.replaces_file_id, v1.superseded_by, v1.media_type, v1.author_kind, v1.provider, v1.withdrawn],
    [null, null, null, 'agent', 'codex', null],
  );
  const review = { file_id: v1.id, sha256: v1.sha256, verdict: 'approved', read_complete: true };
  f.store.postFreeMessage(f.b, f.room.id, {
    body: 'Parecer da v1',
    request_key: randomUUID(),
    artifact_review: review,
  });
  const upload = await f.ready(f.b, bytes(), { replaces_file_id: v1.id, media_type: 'text/markdown' });
  assert.deepEqual([upload.replaces_file_id, upload.media_type], [v1.id, 'text/markdown']);
  const v2 = await f.publishUpload(f.b, upload);
  assert.deepEqual([v2.replaces_file_id, v2.superseded_by, v2.media_type], [v1.id, null, 'text/markdown']);
  assert.equal(f.files.getFile(f.a, v1.id).file.superseded_by, v2.id);
  // Outra pessoa da sala pode publicar a versão; o autor de cada uma fica na vista.
  assert.deepEqual([v2.author_id, f.files.getFile(f.a, v1.id).file.author_id], [f.b.id, f.a.id]);
  // O parecer continua valendo para a v1 com o SHA dela; o SHA da v2 não serve para a v1.
  f.store.postFreeMessage(f.b, f.room.id, { body: 'Ainda a v1', request_key: randomUUID(), artifact_review: review });
  assert.throws(
    () =>
      f.store.postFreeMessage(f.b, f.room.id, {
        body: 'Mistura',
        request_key: randomUUID(),
        artifact_review: { ...review, sha256: v2.sha256 },
      }),
    { status: 409, message: 'O SHA-256 informado não corresponde ao arquivo publicado.' },
  );
  // Cadeia linear: a v1 já tem versão vigente; a próxima substitui a v2.
  assert.throws(() => f.begin(f.a, bytes(), { replaces_file_id: v1.id }), invalid);
  const v3 = await f.publish(f.a, bytes(), { replaces_file_id: v2.id });
  assert.deepEqual(
    [v1.id, v2.id, v3.id].map(id => f.files.getFile(f.b, id).file.superseded_by),
    [v2.id, v3.id, null],
  );
});

test('replaces_file_id recusado sem oráculo: outra sala, inexistente, retirado ou não publicado', async t => {
  const f = await fixture(t),
    elsewhere = await f.publish(f.a, bytes(), {}, f.other.id),
    gone = await f.publish(),
    pending = f.begin(f.a, bytes());
  await f.files.withdraw(f.admin, gone.id, { reason: 'Retirado' });
  for (const target of [elsewhere.id, randomUUID(), gone.id, pending.file_id])
    assert.throws(() => f.begin(f.a, bytes(), { replaces_file_id: target }), invalid, target);
  // Na outra sala o mesmo arquivo é válido: a recusa é da cadeia entre salas, não do ID.
  assert.equal(f.begin(f.a, bytes(), { replaces_file_id: elsewhere.id }, f.other.id).replaces_file_id, elsewhere.id);
  for (const value of ['', '   ', 'x'.repeat(81)])
    assert.throws(() => f.begin(f.a, bytes(), { replaces_file_id: value }), {
      status: 400,
      message: 'Arquivo substituído: informe entre 1 e 80 caracteres.',
    });
  assert.equal(
    f.store.get('SELECT COUNT(*) AS n FROM room_uploads WHERE replaces_file_id IS NOT NULL AND room_id=?', f.room.id).n,
    0,
    'nenhuma recusa reserva upload',
  );
});

test('publicação revalida a versão: alvo retirado ou já substituído entre a reserva e a publicação', async t => {
  const f = await fixture(t),
    v1 = await f.publish();
  const first = await f.ready(f.a, bytes(), { replaces_file_id: v1.id }),
    second = await f.ready(f.b, bytes(), { replaces_file_id: v1.id });
  await f.publishUpload(f.a, first);
  await assert.rejects(f.publishUpload(f.b, second), invalid);
  assert.equal(f.store.get('SELECT state FROM room_uploads WHERE id=?', second.id).state, 'ready');
  await assert.rejects(access(join(f.root, 'blobs', second.file_id)), { code: 'ENOENT' }, 'o blob não é promovido');

  const v2 = f.files.getFile(f.b, v1.id).file.superseded_by;
  const late = await f.ready(f.b, bytes(), { replaces_file_id: v2 });
  await f.files.withdraw(f.admin, v2, { reason: 'Versão com erro' });
  await assert.rejects(f.publishUpload(f.b, late), invalid);
  // Retirar a v2 devolve a v1 como vigente: ela pode ganhar outra versão.
  assert.equal(f.files.getFile(f.b, v1.id).file.superseded_by, null);
  const v3 = await f.publish(f.a, bytes(), { replaces_file_id: v1.id });
  assert.equal(f.files.getFile(f.b, v1.id).file.superseded_by, v3.id);
});

test('idempotência da reserva inclui versão e tipo; sem eles a impressão digital é a de antes', async t => {
  const f = await fixture(t),
    v1 = await f.publish(),
    content = bytes();
  const base = { room_id: f.room.id, name: 'nova.md', size_bytes: content.length, sha256: hash(content) },
    key = randomUUID(),
    declared = { replaces_file_id: v1.id, media_type: 'text/plain' };
  assert.equal(f.files.beginUpload(f.a, { ...base, request_key: key, ...declared }).duplicate, false);
  assert.equal(f.files.beginUpload(f.a, { ...base, request_key: key, ...declared }).duplicate, true);
  for (const extra of [
    { media_type: 'text/plain' },
    { replaces_file_id: v1.id },
    {},
    { ...declared, media_type: 'text/csv' },
  ])
    assert.throws(() => f.files.beginUpload(f.a, { ...base, request_key: key, ...extra }), {
      status: 409,
      message: 'Identificador reutilizado com outro arquivo ou conexão.',
    });
  // Upload sem os campos da 1.13: a impressão digital da 1.12 (reenvio depois da atualização).
  const plain = f.files.beginUpload(f.a, { ...base, request_key: randomUUID() }).upload;
  assert.equal(
    f.store.get('SELECT fingerprint FROM room_uploads WHERE id=?', plain.id).fingerprint,
    digest(JSON.stringify([f.room.id, 'nova.md', content.length, base.sha256, '', ''])),
  );
});

test('media_type: lista fechada, informativo; o download continua application/octet-stream', async t => {
  const f = await fixture(t);
  for (const value of ['text/html', 'application/javascript', 'TEXT/PLAIN', ''])
    assert.throws(() => f.begin(f.a, bytes(), { media_type: value }), {
      status: 400,
      message: 'Tipo de conteúdo inválido.',
    });
  const schema = await f.mcp(f.a, 'begin_file_upload', {
    room_id: f.room.id,
    name: 'a.html',
    size_bytes: 1,
    sha256: 'a'.repeat(64),
    request_key: randomUUID(),
    media_type: 'text/html',
  });
  assert.equal(schema.isError, true);
  // Uma reserva por tipo; cada uma vence antes da próxima (limite de dois uploads ativos).
  for (const type of fileContract.mediaTypes) {
    assert.equal(f.begin(f.b, bytes(), { media_type: type }).media_type, type);
    f.advance(16 * 60000);
  }
  const file = await f.publish(f.a, Buffer.from('<script>alert(1)</script>'), { media_type: 'text/markdown' });
  assert.equal(file.media_type, 'text/markdown');
  const out = await request(f.handler, file.download_url, { headers: { authorization: 'Bearer ' + f.tokens.b } });
  assert.equal(out.status, 200);
  assert.equal(out.headers['content-type'], 'application/octet-stream');
  assert.equal(out.headers['x-content-type-options'], 'nosniff');
  assert.match(out.headers['content-disposition'], /^attachment;/);
});

test('catálogo: author_id, include_superseded e include_withdrawn; padrões preservam a lista de antes', async t => {
  const f = await fixture(t),
    v1 = await f.publish(f.a),
    v2 = await f.publish(f.b, bytes(), { replaces_file_id: v1.id }),
    solo = await f.publish(f.b),
    gone = await f.publish(f.a);
  await f.files.withdraw(f.admin, gone.id, { reason: 'Retirado' });
  const ids = input => f.files.listFiles(f.b, f.room.id, input).files.map(file => file.id);
  assert.deepEqual(ids({}), [solo.id, v2.id, v1.id]);
  assert.deepEqual(ids({ include_superseded: true, include_withdrawn: false }), [solo.id, v2.id, v1.id]);
  assert.deepEqual(ids({ include_superseded: false }), [solo.id, v2.id]);
  assert.deepEqual(ids({ include_withdrawn: true }), [gone.id, solo.id, v2.id, v1.id]);
  assert.deepEqual(ids({ author_id: f.a.id }), [v1.id]);
  assert.deepEqual(ids({ author_id: f.a.id, include_withdrawn: true, include_superseded: false }), [gone.id]);
  assert.deepEqual(ids({ author_id: randomUUID() }), []);
  assert.deepEqual(ids({ author_id: '  ' + f.b.id + '  ' }), [solo.id, v2.id], 'o autor é aparado como os demais IDs');
  for (const [input, message] of [
    [{ include_withdrawn: 'true' }, 'Informe verdadeiro ou falso.'],
    [{ include_superseded: 1 }, 'Informe verdadeiro ou falso.'],
    [{ author_id: '' }, 'Autor: informe entre 1 e 80 caracteres.'],
    [{ author_id: 'x'.repeat(81) }, 'Autor: informe entre 1 e 80 caracteres.'],
  ])
    assert.throws(() => f.files.listFiles(f.b, f.room.id, input), { status: 400, message }, JSON.stringify(input));
  // Retirar a versão nova devolve a anterior ao catálogo sem substituídas.
  await f.files.withdraw(f.admin, v2.id, { reason: 'Versão com erro' });
  assert.deepEqual(ids({ include_superseded: false }), [solo.id, v1.id]);

  const query = async search =>
    request(f.handler, '/api/rooms/' + f.room.id + '/files?' + search, {
      headers: { authorization: 'Bearer ' + f.tokens.b },
    });
  assert.deepEqual(
    (await query('include_withdrawn=true&author_id=' + f.a.id)).json().files.map(file => file.id),
    [gone.id, v1.id],
  );
  assert.deepEqual(
    (await query('include_superseded=false')).json().files.map(file => file.id),
    [solo.id, v1.id],
  );
  const bad = await query('include_withdrawn=sim');
  assert.deepEqual([bad.status, bad.json()], [400, { error: 'Informe verdadeiro ou falso.' }]);
  // MCP: os mesmos filtros pelo schema.
  const mcp = await f.mcp(f.b, 'list_room_files', { room_id: f.room.id, include_withdrawn: true, author_id: f.a.id });
  assert.deepEqual(
    mcp.structuredContent.files.map(file => file.id),
    [gone.id, v1.id],
  );
});

test('cursor do catálogo filtrado leva os filtros; o do catálogo padrão é o de antes', async t => {
  const f = await fixture(t),
    published = [];
  for (let i = 0; i < 5; i++) published.push((await f.publish(i % 2 ? f.b : f.a)).id);
  const expected = published.filter((_, i) => i % 2 === 0).reverse();
  const filtered = { author_id: f.a.id };
  const first = f.files.listFiles(f.b, f.room.id, { ...filtered, limit: 2 });
  assert.deepEqual(
    first.files.map(file => file.id),
    expected.slice(0, 2),
  );
  const decoded = JSON.parse(Buffer.from(first.next_cursor, 'base64url').toString());
  assert.deepEqual(decoded.filters, [f.a.id, true, false]);
  const rest = f.files.listFiles(f.b, f.room.id, { ...filtered, cursor: first.next_cursor });
  assert.deepEqual(
    rest.files.map(file => file.id),
    expected.slice(2),
  );
  for (const input of [{}, { author_id: f.b.id }, { ...filtered, include_withdrawn: true }])
    assert.throws(() => f.files.listFiles(f.b, f.room.id, { ...input, cursor: first.next_cursor }), {
      status: 400,
      message: 'Cursor pertence a outro catálogo ou versão.',
    });
  const plain = f.files.listFiles(f.b, f.room.id, { limit: 2 });
  assert.deepEqual(Object.keys(JSON.parse(Buffer.from(plain.next_cursor, 'base64url').toString())), [
    'v',
    'room_id',
    'high_watermark',
    'last_message_id',
  ]);
  assert.throws(() => f.files.listFiles(f.b, f.room.id, { ...filtered, cursor: plain.next_cursor }), {
    status: 400,
    message: 'Cursor pertence a outro catálogo ou versão.',
  });
});
