// Retirada durante a leitura (1.13.2): o download HTTP e a leitura de texto já abertos conferem a
// retirada a cada pedaço, junto com a ACL, e param no pedaço seguinte ao commit. A resposta HTTP sai
// truncada (menos bytes que o Content-Length), sem cobertura de busca. Quem não é membro recebe a mesma
// recusa para um file_id existente e para um inexistente (I4).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { fixture, request, refusal } from './files-1-13-fixture.mjs';

const reason = 'Conteúdo publicado por engano',
  withdrawn = refusal(410, 'file_withdrawn', 'Este arquivo foi retirado pelo administrador.');
// Armazenamento real com um gancho depois do primeiro pedaço lido do blob.
async function withHook(t) {
  const hooks = { afterFirst: null };
  const f = await fixture(t, {
    storage: real => ({
      ...real,
      async open(args) {
        const stream = await real.open(args),
          hook = hooks.afterFirst;
        if (!hook) return stream;
        hooks.afterFirst = null;
        return Readable.from(
          (async function* () {
            let first = true;
            for await (const chunk of stream) {
              yield chunk;
              if (first) await hook();
              first = false;
            }
          })(),
          { highWaterMark: 1 },
        );
      },
    }),
  });
  return { f, hooks };
}
const fetches = (f, fileId) => f.store.get('SELECT COUNT(*) AS n FROM file_fetches WHERE file_id=?', fileId).n;

test('HTTP: download aberto para no pedaço seguinte à retirada; o arquivo vizinho segue inteiro', async t => {
  const { f, hooks } = await withHook(t);
  const bytes = Buffer.alloc(300000, 5),
    file = await f.publish(f.a, bytes),
    other = await f.publish(f.a, Buffer.alloc(300000, 6));
  const headers = { authorization: 'Bearer ' + f.tokens.b };
  hooks.afterFirst = () => f.files.withdraw(f.admin, file.id, { reason });
  const cut = await request(f.handler, '/api/files/' + file.id + '/content', { headers });
  // Cabeçalhos já enviados: o status é 200 e o corpo sai truncado, longe do Content-Length.
  assert.equal(cut.status, 200);
  assert.equal(cut.headers['content-length'], bytes.length);
  assert(cut.bytes.length < bytes.length, String(cut.bytes.length));
  assert(cut.bytes.length <= 2 * 16384, String(cut.bytes.length));
  assert.notEqual(f.upload(file.id).withdrawn_at, null);
  assert.equal(fetches(f, file.id), 0);
  // Pedido novo: 410. O outro arquivo da sala não é afetado.
  const again = await request(f.handler, '/api/files/' + file.id + '/content', { headers });
  assert.deepEqual(
    [again.status, again.json()],
    [410, { error: 'Este arquivo foi retirado pelo administrador.', code: 'file_withdrawn' }],
  );
  const whole = await request(f.handler, '/api/files/' + other.id + '/content', { headers });
  assert.deepEqual([whole.status, whole.bytes.length], [200, 300000]);
});

test('read_file_text: retirada entre os blocos de uma leitura responde 410, sem cobertura de busca', async t => {
  const { f, hooks } = await withHook(t);
  const text = Buffer.from('linha de texto\n'.repeat(4000)),
    file = await f.publish(f.a, text, { name: 'notas.txt' });
  hooks.afterFirst = () => f.files.withdraw(f.admin, file.id, { reason });
  await assert.rejects(f.files.readText(f.b, { file_id: file.id, max_bytes: 16384 }), withdrawn);
  assert.equal(fetches(f, file.id), 0);
});

test('I4: sem acesso à sala, file_id existente e inexistente recebem a mesma recusa (Store, HTTP e MCP)', async t => {
  const f = await fixture(t);
  // b não participa da outra sala; o outsider não participa de nenhuma.
  const elsewhere = await f.publish(f.a, Buffer.from('Só na outra sala'), { name: 'outra.txt' }, f.other.id),
    here = await f.publish();
  const missing = { status: 404, message: 'Arquivo não encontrado.' };
  for (const [p, token, id] of [
    [f.b, f.tokens.b, elsewhere.id],
    [f.b, f.tokens.b, randomUUID()],
    [f.outsider, f.tokens.outsider, here.id],
    [f.outsider, f.tokens.outsider, randomUUID()],
  ]) {
    assert.throws(() => f.files.getFile(p, id), missing, id);
    await assert.rejects(f.files.readText(p, { file_id: id }), missing, id);
    await assert.rejects(f.files.download(p, id), missing, id);
    const headers = { authorization: 'Bearer ' + token };
    for (const [method, path] of [
      ['GET', '/api/files/' + id],
      ['GET', '/api/files/' + id + '/text'],
      ['GET', '/api/files/' + id + '/content'],
      ['HEAD', '/api/files/' + id + '/content'],
    ]) {
      const out = await request(f.handler, path, { method, headers });
      assert.equal(out.status, 404, path);
      if (method === 'GET') assert.deepEqual(out.json(), { error: 'Arquivo não encontrado.' }, path);
    }
    for (const name of ['get_room_file', 'read_file_text']) {
      const out = await f.mcp(p, name, { file_id: id });
      assert.deepEqual([out.isError, out.content[0].text], [true, 'Arquivo não encontrado.'], name);
    }
  }
  // Quem participa continua vendo o arquivo; a sala desconhecida no catálogo segue 404 de sala.
  assert.equal(f.files.getFile(f.a, elsewhere.id).file.id, elsewhere.id);
  assert.throws(() => f.files.listFiles(f.b, f.other.id), { status: 404, message: 'Sala não encontrada.' });
});
