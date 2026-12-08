// 1.23: Remover trecho alcança o nome, a descrição e a versão de um
// arquivo publicado e a mensagem que o publicou; o conteúdo continua. Só o administrador humano.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, request } from './files-1-13-fixture.mjs';

const mark = '[trecho removido pelo administrador]';

test('remoção em arquivo: nome, descrição e mensagem de publicação; impressões trocadas; auditoria', async t => {
  const f = await fixture(t);
  const file = await f.publish(f.a, Buffer.from('relatório'), {
    name: 'senha-Xy7Q9.txt',
    description: 'contém senha-Xy7Q9',
  });
  const out = f.store.redactFile(f.admin, file.id, { reason: 'Senha no nome', excerpt: 'senha-Xy7Q9' });
  assert.equal(out.occurrences, 2);
  const row = f.store.get('SELECT * FROM room_uploads WHERE file_id=?', file.id);
  assert.equal(row.name, mark + '.txt');
  assert.equal(row.description, 'contém ' + mark);
  assert.equal(row.fingerprint, 'redacted');
  const message = f.store.get('SELECT body,redacted_at FROM messages WHERE id=?', row.message_id);
  assert.doesNotMatch(message.body, /Xy7Q9/);
  assert.ok(message.redacted_at);
  const audit = f.store.get("SELECT details FROM admin_audit WHERE action='redact_file'");
  assert.doesNotMatch(String(audit.details), /Xy7Q9/);
  // Trecho que não está no arquivo: 400, sem eco do trecho.
  assert.throws(() => f.store.redactFile(f.admin, file.id, { reason: 'x', excerpt: 'não está aqui' }), {
    status: 400,
  });
  // Só o administrador humano.
  assert.throws(() => f.store.redactFile(f.a, file.id, { reason: 'x', excerpt: 'txt' }), { status: 403 });
});

test('remoção em arquivo pelo HTTP: sessão do administrador com CSRF; Bearer recebe 401', async t => {
  const f = await fixture(t);
  const file = await f.publish(f.a, Buffer.from('dados'), { name: 'token-ABCD1234.md' });
  const bearer = await request(f.handler, `/api/files/${file.id}/redact`, {
    method: 'POST',
    data: { reason: 'x', excerpt: 'ABCD1234' },
    headers: { authorization: `Bearer ${f.tokens.a}` },
  });
  assert.equal(bearer.status, 401);
  const done = await request(f.handler, `/api/files/${file.id}/redact`, {
    method: 'POST',
    data: { reason: 'Token no nome', excerpt: 'ABCD1234' },
    headers: f.session(f.admin),
  });
  assert.equal(done.status, 200);
  assert.equal(done.json().occurrences, 1);
});

test('painel: o cartão do arquivo tem Remover trecho para o Chefe, e o diálogo exige o trecho', async t => {
  const { panel, json, settle } = await import('./panel-harness.mjs');
  const posts = [];
  const p = await panel(t, {
    routes: {
      'POST /api/files/file-1/redact': call => {
        posts.push(call.body);
        return json(200, { file_id: 'file-1', duplicate: false, occurrences: 1, storage_purged: true });
      },
    },
  });
  p.server.files = [{ id: 'file-1', room_id: 'room-1', name: 'senha-ABC.txt', sha256: 'a'.repeat(64), size_bytes: 3 }];
  await p.run('loadRoomFiles(state.selected.id, { reset: true })');
  assert.match(p.$('room-files-list').innerHTML, /data-redact-file="file-1"/);
  await p.run("redactFileAction('file-1')");
  assert.equal(p.$('action-dialog').open, true);
  const excerpt = p.$('action-fields').querySelector('[name=excerpt]');
  assert.equal(excerpt.required, true, 'trecho obrigatório no arquivo');
  assert.match(
    excerpt.closest('.action-field').querySelector('small').textContent,
    /nome, na descrição e na versão do arquivo/,
  );
  await settle();
  assert.equal(posts.length, 0, 'nada enviado sem confirmar');
});
