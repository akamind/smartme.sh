// Controles de direção do texto no nome e na versão de arquivo (1.13.2, SEG-2): U+202A a U+202E e
// U+2066 a U+2069 são recusados no Store (HTTP e MCP) e no schema MCP, antes da reserva da cota. O nome
// e a versão aparecem no catálogo, no parecer e nas mensagens; um RLO neles inverteria o texto que vem
// depois. Escrita da direita para a esquerda, sem esses controles, continua aceita.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { formats, inputs } from '../src/contracts.mjs';
import { digest } from '../src/errors.mjs';
import { fixture, hash, request } from './files-1-13-fixture.mjs';

const controls = ['\u202a', '\u202b', '\u202c', '\u202d', '\u202e', '\u2066', '\u2067', '\u2068', '\u2069'];
const message =
  'O nome e a versão do arquivo não aceitam controles de direção do texto (U+202A a U+202E e U+2066 a U+2069).';
const bytes = Buffer.from('Conteúdo do plano');

test('Store: controle de direção no nome ou na versão recebe 400, sem upload reservado', async t => {
  const f = await fixture(t);
  for (const char of controls) {
    assert.throws(() => f.begin(f.a, bytes, { name: 'plano.md' + char }), { status: 400, message });
    assert.throws(() => f.begin(f.a, bytes, { version: '1' + char + ' · leitura' }), { status: 400, message });
  }
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM room_uploads').n, 0);
  assert.equal(f.reservedBytes(), 0);
  // Hebraico e árabe, sem controles, passam no nome e na versão.
  const file = await f.publish(f.a, bytes, { name: 'תוכנית.md', version: 'نسخة ٢' });
  assert.deepEqual([file.name, file.version], ['תוכנית.md', 'نسخة ٢']);
});

test('HTTP e MCP: a mesma recusa; o schema publica o formato da versão', async t => {
  const f = await fixture(t);
  const args = extra => ({
    room_id: f.room.id,
    name: 'plano.md',
    size_bytes: bytes.length,
    sha256: hash(bytes),
    request_key: randomUUID(),
    ...extra,
  });
  const http = await request(f.handler, '/api/files/uploads', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + f.tokens.a },
    data: args({ name: 'plano.md\u202e' }),
  });
  assert.deepEqual([http.status, http.json().error], [400, message]);
  for (const [field, value, format] of [
    ['name', 'plano.md\u202e', 'nome de arquivo sem barras nem controles'],
    ['version', '1\u2067', 'versão sem controles'],
  ]) {
    const out = await f.mcp(f.a, 'begin_file_upload', args({ [field]: value }));
    assert.equal(out.isError, true, field);
    assert.equal(out.content[0].text, `arguments.${field}: formato inválido; esperado ${format}.`);
  }
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM room_uploads').n, 0);
  // O pattern publicado recusa os mesmos controles e aceita a escrita da direita para a esquerda.
  const fields = inputs.beginFileUpload.fields;
  assert.equal(fields.version.format, formats.fileVersion);
  const name = new RegExp(formats.fileName.pattern, 'u'),
    version = new RegExp(formats.fileVersion.pattern, 'u');
  for (const char of controls) {
    assert.equal(name.test('plano' + char + '.md'), false, JSON.stringify(char));
    assert.equal(version.test('1' + char), false, JSON.stringify(char));
  }
  assert(name.test('תוכנית.md') && version.test('نسخة ٢') && version.test(''));
});

// Resíduo do SEG-2: um upload gravado antes da 1.13.2 pode ter os controles no nome ou na versão. O
// reenvio com a mesma request_key e os mesmos dados é a mesma operação e continua duplicate: a recusa
// vem depois da busca de idempotência. Chave nova com os controles continua recusada, sem reserva.
test('reenvio de upload gravado antes da 1.13.2 com controle de direção continua duplicate (Store e HTTP)', async t => {
  const f = await fixture(t);
  const name = 'plano.md⁩‮txt.exe',
    version = '2⁧',
    key = randomUUID(),
    args = {
      room_id: f.room.id,
      name,
      size_bytes: bytes.length,
      sha256: hash(bytes),
      version,
      request_key: key,
    };
  const first = f.begin(f.a, bytes, { name: 'plano.md', version: '2', request_key: key });
  // Como a 1.13.1 gravava: o nome e a versão com os controles e a impressão digital deles.
  f.store.run(
    'UPDATE room_uploads SET name=?,version=?,fingerprint=? WHERE id=?',
    name,
    version,
    digest(JSON.stringify([f.room.id, name, bytes.length, hash(bytes), '', version])),
    first.id,
  );
  const again = f.files.beginUpload(f.a, args);
  assert.deepEqual([again.duplicate, again.upload.id, again.upload.name], [true, first.id, name]);
  const http = await request(f.handler, '/api/files/uploads', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + f.tokens.a },
    data: args,
  });
  assert.deepEqual([http.status, http.json().duplicate, http.json().upload.id], [201, true, first.id]);
  // A mesma chave com outro arquivo continua 409, e uma chave nova com os controles, 400 sem reserva.
  assert.throws(() => f.files.beginUpload(f.a, { ...args, size_bytes: bytes.length + 1 }), { status: 409 });
  const reserved = f.reservedBytes();
  assert.throws(() => f.begin(f.a, bytes, { name }), { status: 400, message });
  assert.throws(() => f.begin(f.a, bytes, { version }), { status: 400, message });
  assert.equal(f.reservedBytes(), reserved);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM room_uploads').n, 1);
  // Pelo MCP, o pattern publicado em begin_file_upload recusa antes de chegar ao serviço.
  const mcp = await f.mcp(f.a, 'begin_file_upload', args);
  assert.deepEqual([mcp.isError, mcp.structuredContent?.duplicate], [true, undefined]);
});

// SEG-1132B-02: controles C0, DEL e C1 (U+0080 a U+009F). O nome já recusava C0 e DEL antes da
// idempotência; C1 no nome e qualquer controle na versão passavam e saíam crus no JSON do terminal.
// Upload novo: 400 sem reserva, no Store, no HTTP e no MCP. O reenvio de um upload gravado antes, com os
// mesmos dados, continua duplicate pelo HTTP (a recusa vem depois da busca de idempotência).
const controlMessage =
  'O nome e a versão do arquivo não aceitam caracteres de controle (U+0000 a U+001F e U+007F a U+009F).';
test('controles C0, DEL e C1 no nome ou na versão: 400 sem reserva; o reenvio anterior continua duplicate', async t => {
  const f = await fixture(t);
  for (const char of ['\u0080', '\u0085', '\u009b', '\u009d', '\u009f'])
    assert.throws(() => f.begin(f.a, bytes, { name: 'plano' + char + '.md' }), {
      status: 400,
      message: controlMessage,
    });
  for (const char of ['\u0000', '\u0009', '\u001b', '\u007f', '\u0085', '\u009b'])
    assert.throws(() => f.begin(f.a, bytes, { version: '1' + char + '2' }), { status: 400, message: controlMessage });
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM room_uploads').n, 0);
  assert.equal(f.reservedBytes(), 0);
  // Nas pontas, \t a \r são aparados; NBSP e escrita da direita para a esquerda continuam aceitos.
  const file = await f.publish(f.a, bytes, { name: 'plano final.md', version: '\t2\u00a0beta\n' });
  assert.deepEqual([file.name, file.version], ['plano final.md', '2\u00a0beta']);
  const args = extra => ({
    room_id: f.room.id,
    name: 'plano.md',
    size_bytes: bytes.length,
    sha256: hash(bytes),
    request_key: randomUUID(),
    ...extra,
  });
  const http = await request(f.handler, '/api/files/uploads', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + f.tokens.a },
    data: args({ version: '1\u009b' }),
  });
  assert.deepEqual([http.status, http.json().error], [400, controlMessage]);
  for (const [field, value, format] of [
    ['name', 'plano\u009b.md', 'nome de arquivo sem barras nem controles'],
    ['version', '1\u001b[2J', 'versão sem controles'],
  ]) {
    const out = await f.mcp(f.a, 'begin_file_upload', args({ [field]: value }));
    assert.equal(out.isError, true, field);
    assert.equal(out.content[0].text, `arguments.${field}: formato inválido; esperado ${format}.`);
  }
  // Como a 1.13.1 gravava: C1 no nome e ESC na versão, com a impressão digital deles.
  const name = 'plano\u009b.md',
    version = '2\u001b',
    key = randomUUID();
  const first = f.begin(f.a, bytes, { name: 'plano.md', version: '2', request_key: key });
  f.store.run(
    'UPDATE room_uploads SET name=?,version=?,fingerprint=? WHERE id=?',
    name,
    version,
    digest(JSON.stringify([f.room.id, name, bytes.length, hash(bytes), '', version])),
    first.id,
  );
  const again = await request(f.handler, '/api/files/uploads', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + f.tokens.a },
    data: args({ name, version, request_key: key }),
  });
  assert.deepEqual([again.status, again.json().duplicate, again.json().upload.id], [201, true, first.id]);
});
