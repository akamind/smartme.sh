// Cobertura de busca (1.13, B09): file_fetches guarda, por principal, o maior prefixo contíguo
// entregue por read_file_text ou pelo download completo; um salto não conta. my_fetch na vista de
// quem consulta e GET /api/files/:id/fetches para o administrador humano. Evidência de busca, não de
// leitura.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, request } from './files-1-13-fixture.mjs';

const textCursor = (file, offset) =>
  Buffer.from(JSON.stringify({ file_id: file.id, sha256: file.sha256, offset })).toString('base64url');

test('read_file_text sequencial cresce o prefixo; salto não conta; complete só no fim', async t => {
  const f = await fixture(t),
    file = await f.publish(f.a, Buffer.from('abcdefghijklmnop'), { name: 'notas.txt' });
  const mine = p => f.files.getFile(p, file.id).file.my_fetch;
  assert.deepEqual(mine(f.b), { contiguous_bytes: 0, complete: false });
  // Salto antes de qualquer prefixo: nada é registrado.
  await f.files.readText(f.b, { file_id: file.id, cursor: textCursor(file, 8), max_bytes: 4 });
  assert.deepEqual(mine(f.b), { contiguous_bytes: 0, complete: false });
  const first = await f.files.readText(f.b, { file_id: file.id, max_bytes: 4 });
  assert.deepEqual(mine(f.b), { contiguous_bytes: 4, complete: false });
  // Salto depois do prefixo (8..12 com o prefixo em 4) não conta.
  await f.files.readText(f.b, { file_id: file.id, cursor: textCursor(file, 8), max_bytes: 4 });
  assert.deepEqual(mine(f.b), { contiguous_bytes: 4, complete: false });
  // Releitura dentro do prefixo não o reduz.
  await f.files.readText(f.b, { file_id: file.id, max_bytes: 4 });
  assert.deepEqual(mine(f.b), { contiguous_bytes: 4, complete: false });
  let cursor = first.next_cursor;
  while (cursor) cursor = (await f.files.readText(f.b, { file_id: file.id, cursor, max_bytes: 4 })).next_cursor;
  assert.deepEqual(mine(f.b), { contiguous_bytes: 16, complete: true });
  // A cobertura é de quem consulta: a autora não buscou nada.
  assert.deepEqual(mine(f.a), { contiguous_bytes: 0, complete: false });
  // O fim do arquivo (EOF) e o MCP também passam pelo registro.
  const out = await f.mcp(f.a, 'read_file_text', { file_id: file.id, max_bytes: 16384 });
  assert.equal(out.structuredContent.text, 'abcdefghijklmnop');
  assert.deepEqual(mine(f.a), { contiguous_bytes: 16, complete: true });
  assert.deepEqual(
    f.files.listFiles(f.a, f.room.id).files.map(entry => entry.my_fetch),
    [{ contiguous_bytes: 16, complete: true }],
  );
});

test('download completo conta; interrompido, HEAD e arquivo vazio', async t => {
  const f = await fixture(t),
    bytes = Buffer.alloc(100000, 9),
    file = await f.publish(f.a, bytes);
  const mine = p => f.files.getFile(p, file.id).file.my_fetch;
  // Interrompido no primeiro pedaço: nada.
  const partial = await f.files.download(f.b, file.id);
  for await (const _chunk of partial.stream) break;
  assert.deepEqual(mine(f.b), { contiguous_bytes: 0, complete: false });
  const reader = { authorization: 'Bearer ' + f.tokens.b };
  assert.equal((await request(f.handler, file.download_url, { method: 'HEAD', headers: reader })).status, 200);
  assert.deepEqual(mine(f.b), { contiguous_bytes: 0, complete: false });
  const out = await request(f.handler, file.download_url, { headers: reader });
  assert.deepEqual(out.bytes, bytes);
  assert.deepEqual(mine(f.b), { contiguous_bytes: bytes.length, complete: true });

  const empty = await f.publish(f.a, Buffer.alloc(0), { name: 'vazio.txt' });
  assert.deepEqual(f.files.getFile(f.b, empty.id).file.my_fetch, { contiguous_bytes: 0, complete: false });
  assert.equal((await f.files.readText(f.b, { file_id: empty.id })).text, '');
  assert.deepEqual(f.files.getFile(f.b, empty.id).file.my_fetch, { contiguous_bytes: 0, complete: true });
});

test('recordFileFetch: intervalo conferido; o prefixo só cresce', async t => {
  const f = await fixture(t),
    file = await f.publish(f.a, Buffer.alloc(10, 1));
  for (const range of [
    { offset: -1, bytes: 1 },
    { offset: 0, bytes: 11 },
    { offset: 0.5, bytes: 1 },
    { offset: 9, bytes: 2 },
  ])
    assert.throws(() => f.store.recordFileFetch(f.b, file.id, range), {
      status: 400,
      message: 'Trecho buscado inválido.',
    });
  f.store.recordFileFetch(f.b, file.id, { offset: 0, bytes: 6 });
  f.store.recordFileFetch(f.b, file.id, { offset: 0, bytes: 2 });
  f.store.recordFileFetch(f.b, file.id, { offset: 6, bytes: 4 });
  const row = f.store.get('SELECT * FROM file_fetches WHERE file_id=? AND principal_id=?', file.id, f.b.id);
  assert.deepEqual([row.contiguous_bytes, row.complete_at !== null], [10, true]);
});

test('GET /api/files/:id/fetches: só o administrador pela sessão; continua depois da retirada', async t => {
  const f = await fixture(t),
    file = await f.publish(f.a, Buffer.from('conteúdo do relatório'), { name: 'relatorio.txt' });
  await f.files.readText(f.b, { file_id: file.id, max_bytes: 4 });
  f.advance(1000);
  await f.files.readText(f.a, { file_id: file.id });
  const path = '/api/files/' + file.id + '/fetches',
    get = headers => request(f.handler, path, { headers });
  assert.deepEqual([(await get({})).status, (await get({})).json()], [401, { error: 'Faça login para continuar.' }]);
  assert.equal((await get({ authorization: 'Bearer ' + f.tokens.a })).status, 401);
  assert.deepEqual((await get(f.session(f.observer))).json(), {
    error: 'Apenas o administrador pode realizar esta ação.',
  });
  const expected = {
    file: { id: file.id, room_id: f.room.id, size_bytes: file.size_bytes, withdrawn: false },
    fetches: [
      {
        principal_id: f.b.id,
        principal_name: 'Leitor',
        principal_kind: 'agent',
        contiguous_bytes: 4,
        complete_at: null,
        first_at: f.store.clock() - 1000,
        last_at: f.store.clock() - 1000,
        complete: false,
      },
      {
        principal_id: f.a.id,
        principal_name: 'Autora',
        principal_kind: 'agent',
        contiguous_bytes: file.size_bytes,
        complete_at: f.store.clock(),
        first_at: f.store.clock(),
        last_at: f.store.clock(),
        complete: true,
      },
    ],
  };
  const out = await get(f.session(f.admin, false));
  assert.deepEqual([out.status, out.json()], [200, expected]);
  await f.files.withdraw(f.admin, file.id, { reason: 'Retirado' });
  assert.deepEqual((await get(f.session(f.admin))).json(), {
    ...expected,
    file: { ...expected.file, withdrawn: true },
  });
  const unknown = await request(f.handler, '/api/files/inexistente-0000/fetches', { headers: f.session(f.admin) });
  assert.deepEqual([unknown.status, unknown.json()], [404, { error: 'Arquivo não encontrado.' }]);
});
