import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function fixture(t, { legacy = false } = {}) {
  let now = 1000000;
  const directory = await mkdtemp(join(tmpdir(), 'smartme-files-mcp-')),
    store = new Store(':memory:', { clock: () => now });
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Chefe','human','admin',?)", now);
  const admin = store.principal('admin'),
    aa = store.createPrincipal(admin, { name: 'Codex arquivos' }),
    bb = store.createPrincipal(admin, { name: 'Claude revisão' }),
    cc = store.createPrincipal(admin, { name: 'Terceiro' });
  const p = store.authenticateToken(aa.token),
    q = store.authenticateToken(bb.token),
    outsider = store.authenticateToken(cc.token);
  const room = store.createRoom(admin, {
    title: 'Arquivos MCP',
    objective: 'Trocar uma entrega verificável',
    participants: [p.id, q.id],
    participation_mode: legacy ? 'directed' : 'open',
    limit_policy: legacy ? 'bounded' : 'time_only',
    max_seconds: 60,
  });
  const files = await createRoomFileService(store, { rootDir: directory });
  store.fileService = files;
  const call = (who, name, args = {}) =>
    dispatchMcp(store, who, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const output = result => {
    assert.notEqual(result.result.isError, true, result.result.content[0]?.text);
    return result.result.structuredContent;
  };
  const prepare = async (who = p, bytes = Buffer.from('Entrega do projeto\n'), extra = {}) => {
    const begin = call(who, 'begin_file_upload', {
      room_id: room.id,
      name: 'entrega.md',
      size_bytes: bytes.length,
      sha256: hash(bytes),
      request_key: randomUUID(),
      ...extra,
    });
    assert.equal(begin instanceof Promise, false);
    const upload = output(begin).upload;
    await files.receive(who, upload.id, [bytes]);
    return upload;
  };
  return { store, files, admin, p, q, outsider, room, call, output, prepare, advance: ms => (now += ms) };
}

test('MCP preserva tools síncronos e publica um arquivo idempotente com o mesmo DTO no retry', async t => {
  const f = await fixture(t),
    bytes = Buffer.from('ação e revisão\n'),
    upload = await f.prepare(f.p, bytes);
  for (const name of ['whoami', 'list_rooms', 'get_file_upload']) {
    const args = name === 'get_file_upload' ? { upload_id: upload.id } : {};
    assert.equal(f.call(f.p, name, args) instanceof Promise, false);
  }
  assert.equal(f.output(f.call(f.p, 'get_file_upload', { upload_id: upload.id })).upload.state, 'ready');
  assert.equal(f.call(f.q, 'get_room_file', { file_id: upload.file_id }).result.isError, true);
  const args = {
    upload_id: upload.id,
    request_key: 'stable-file-publication',
    body: 'Segue a entrega.',
    notify: 'none',
  };
  const pending = f.call(f.p, 'publish_room_file', args);
  assert(pending instanceof Promise);
  const first = f.output(await pending),
    again = f.output(await f.call(f.p, 'publish_room_file', args));
  assert.equal(again.duplicate, true);
  assert.deepEqual(again.file, first.file);
  assert.deepEqual(again.message, first.message);
  assert.deepEqual(first.message.mentions, []);
  assert.equal(Object.hasOwn(first.message, 'fingerprint'), false);
  assert.equal(first.file.sha256, hash(bytes));
  assert.equal(first.file.size_bytes, bytes.length);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM messages').n, 1);
  const metadata = f.output(f.call(f.q, 'get_room_file', { file_id: upload.file_id }));
  assert.deepEqual(metadata.file, first.file);
  assert.equal(f.output(f.call(f.q, 'list_room_files', { room_id: f.room.id })).files.length, 1);
  const detail = f.call(f.q, 'get_room', { room_id: f.room.id });
  assert.equal(detail instanceof Promise, false);
  assert.equal(f.output(detail).messages[0].files[0].id, upload.file_id);
  const conflict = await f.call(f.p, 'publish_room_file', { ...args, body: 'Conteúdo divergente' });
  assert.equal(conflict.result.isError, true);
});

test('leitura MCP é UTF-8 limitada e revalida ACL; observador lê sem ganhar permissão de enviar', async t => {
  const f = await fixture(t),
    text = 'ação 🧩 '.repeat(3000),
    upload = await f.prepare(f.p, Buffer.from(text));
  await f.call(f.p, 'publish_room_file', { upload_id: upload.id, request_key: 'text-publication' });
  f.store.setMember(f.admin, f.room.id, f.q.id, 'observer');
  let cursor,
    joined = '';
  do {
    const pending = f.call(f.q, 'read_file_text', {
      file_id: upload.file_id,
      max_bytes: 4096,
      ...(cursor ? { cursor } : {}),
    });
    assert(pending instanceof Promise);
    const part = f.output(await pending);
    assert(part.bytes_read <= 4096);
    joined += part.text;
    cursor = part.next_cursor;
  } while (cursor);
  assert.equal(joined, text);
  const invalid = f.call(f.q, 'read_file_text', { file_id: upload.file_id, max_bytes: 16385 });
  assert.deepEqual(invalid.result.structuredContent.error, {
    code: 'invalid_arguments',
    field: 'arguments.max_bytes',
    expected_type: 'integer',
  });
  const forbidden = f.call(f.q, 'begin_file_upload', {
    room_id: f.room.id,
    name: 'leitor.txt',
    size_bytes: 1,
    sha256: hash('x'),
    request_key: 'observer',
  });
  assert.equal(forbidden.result.isError, true);
  assert.equal((await f.call(f.outsider, 'read_file_text', { file_id: upload.file_id })).result.isError, true);
  f.store.setMember(f.admin, f.room.id, f.q.id, 'removed');
  assert.equal((await f.call(f.q, 'read_file_text', { file_id: upload.file_id })).result.isError, true);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM room_uploads').n, 1);
});

test('publicação MCP legada exige a licença e preserva retry mesmo depois de consumi-la', async t => {
  const f = await fixture(t, { legacy: true }),
    upload = await f.prepare();
  f.store.postMessage(f.admin, f.room.id, {
    body: 'Revise e entregue o arquivo.',
    recipient_id: f.p.id,
    requires_response: true,
    request_key: 'legacy-question',
  });
  const args = { upload_id: upload.id, request_key: 'legacy-publication' };
  assert.equal((await f.call(f.p, 'publish_room_file', args)).result.isError, true);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM messages').n, 1);
  const claim = f.output(f.call(f.p, 'claim_turn', { room_id: f.room.id }));
  const leased = { ...args, turn_id: claim.turn.id, turn_token: claim.turn.token };
  const first = f.output(await f.call(f.p, 'publish_room_file', leased)),
    again = f.output(await f.call(f.p, 'publish_room_file', leased));
  assert.deepEqual(again.message, first.message);
  assert.equal(again.duplicate, true);
  assert.equal(first.message.reply_to, claim.turn.request_message_id);
  assert.equal(f.store.roomDetail(f.p, f.room.id).turn_count, 1);
  assert.equal(f.store.turnStatus(f.p, claim.turn.id, claim.turn.token).active, false);
});

test('resultado MCP assíncrono não entrega texto se a credencial ou membership mudou antes de concluir', async t => {
  for (const scenario of ['credential', 'membership'])
    await t.test(scenario, async sub => {
      const f = await fixture(sub),
        upload = await f.prepare();
      f.output(await f.call(f.p, 'publish_room_file', { upload_id: upload.id, request_key: 'async-read' }));
      const read = f.files.readText.bind(f.files);
      f.files.readText = async (who, input) => {
        const out = await read(who, input);
        if (scenario === 'credential') f.store.rotateToken(f.admin, f.q.id);
        else f.store.setMember(f.admin, f.room.id, f.q.id, 'removed');
        return out;
      };
      const denied = await f.call(f.q, 'read_file_text', { file_id: upload.file_id });
      assert.equal(denied.result.isError, true);
      assert.equal(denied.result.structuredContent, undefined);
      assert(!JSON.stringify(denied).includes('Entrega do projeto'));
    });
});

test('blob apagado do disco: read_file_text devolve isError "Arquivo não encontrado." em vez de lançar', async t => {
  const f = await fixture(t),
    upload = await f.prepare();
  f.output(await f.call(f.p, 'publish_room_file', { upload_id: upload.id, request_key: 'missing-blob' }));
  await f.files.storage.remove({ fileId: upload.file_id });
  const out = await f.call(f.q, 'read_file_text', { file_id: upload.file_id });
  assert.deepEqual(out.result, { isError: true, content: [{ type: 'text', text: 'Arquivo não encontrado.' }] });
});

test('publicação após bytes duráveis revalida identidade e deadline dentro da transação', async t => {
  for (const scenario of ['revoked', 'legacy-deadline'])
    await t.test(scenario, async sub => {
      const f = await fixture(sub, { legacy: scenario === 'legacy-deadline' }),
        who = scenario === 'legacy-deadline' ? f.admin : f.p;
      const upload = await f.prepare(who);
      if (scenario === 'legacy-deadline') {
        f.store.postMessage(f.admin, f.room.id, {
          body: 'Pergunta anterior',
          recipient_id: f.p.id,
          requires_response: true,
          request_key: 'start',
        });
        f.store.claimTurn(f.p, f.room.id);
      }
      const commit = f.files.storage.commit.bind(f.files.storage);
      f.files.storage.commit = async args => {
        const out = await commit(args);
        if (scenario === 'revoked') f.store.rotateToken(f.admin, f.p.id);
        else f.advance(60001);
        return out;
      };
      const denied = await f.call(who, 'publish_room_file', {
        upload_id: upload.id,
        request_key: 'revoked-or-expired',
      });
      assert.equal(denied.result.isError, true);
      assert.equal(f.store.get("SELECT COUNT(*) AS n FROM room_uploads WHERE state='published'").n, 0);
      assert.equal(f.store.get('SELECT COUNT(*) AS n FROM messages').n, scenario === 'legacy-deadline' ? 1 : 0);
    });
});

test('arquivo, mensagem e resolução do pedido fazem rollback juntos e podem ser retomados', async t => {
  const f = await fixture(t),
    upload = await f.prepare();
  const asked = f.store.postMessage(f.admin, f.room.id, {
    body: 'Revisem a proposta',
    mentions: [f.p.id, f.q.id],
    requires_response: true,
    notify: 'mentioned',
    request_key: 'two-reviewers',
  });
  const p = f.store.claimTurn(f.p, f.room.id).turn,
    q = f.store.claimTurn(f.q, f.room.id).turn;
  const args = { upload_id: upload.id, request_key: 'atomic-publication', turn_id: p.id, turn_token: p.token };
  f.store.db.exec(
    "CREATE TRIGGER fail_file_publication BEFORE UPDATE OF state ON room_uploads WHEN NEW.state='published' BEGIN SELECT RAISE(ABORT,'test publication rollback'); END;",
  );
  await assert.rejects(f.call(f.p, 'publish_room_file', args), /test publication rollback/);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM messages').n, 1);
  assert.equal(f.store.get("SELECT COUNT(*) AS n FROM room_uploads WHERE state='published'").n, 0);
  assert.equal(f.store.turnStatus(f.p, p.id, p.token).active, true);
  f.store.db.exec('DROP TRIGGER fail_file_publication;');
  const published = f.output(await f.call(f.p, 'publish_room_file', args));
  assert.equal(published.message.reply_to, asked.message.id);
  assert.equal(f.store.turnStatus(f.p, p.id, p.token).active, false);
  assert.equal(f.store.turnStatus(f.q, q.id, q.token).active, true);
  assert.equal(f.store.roomDetail(f.p, f.room.id).turn_count, 2);
  const requests = f.store.roomDetail(f.q, f.room.id).response_requests;
  assert.equal(requests.find(request => request.recipient_id === f.p.id).state, 'resolved');
  assert.equal(requests.find(request => request.recipient_id === f.q.id).state, 'pending');
});

// Onda 3: a tentativa recusada não vincula a chave ao upload. O retry com a renovação da mesma
// pergunta continua idempotente; com a licença de outra pergunta, a publicação responde a ela.
test('retry da publicação recusada não fica preso à primeira licença; renovação equivalente segue idempotente', async t => {
  for (const scenario of ['different-question', 'renewed-same-question'])
    await t.test(scenario, async sub => {
      const f = await fixture(sub, { legacy: true });
      f.store.configureRoom(f.admin, f.room.id, { max_seconds: 600 });
      const upload = await f.prepare(),
        asked = f.store.postMessage(f.admin, f.room.id, {
          body: 'Primeira pergunta',
          recipient_id: f.p.id,
          requires_response: true,
          request_key: 'original-question',
        }).message;
      const original = f.store.claimTurn(f.p, f.room.id).turn,
        commit = f.files.storage.commit.bind(f.files.storage);
      f.files.storage.commit = async input => {
        const out = await commit(input);
        f.advance(120001);
        return out;
      };
      const args = {
        upload_id: upload.id,
        request_key: 'logical-publication',
        turn_id: original.id,
        turn_token: original.token,
      };
      assert.equal((await f.call(f.p, 'publish_room_file', args)).result.isError, true);
      assert.equal(f.store.get('SELECT state FROM room_uploads WHERE id=?', upload.id).state, 'ready');
      f.files.storage.commit = commit;
      f.store.sweep();
      f.store.control(f.admin, f.room.id, 'resume');
      const renewed = f.store.claimTurn(f.p, f.room.id).turn;
      assert.notEqual(renewed.token, original.token);
      if (scenario === 'different-question') {
        f.store.postMessage(f.p, f.room.id, {
          body: 'Resposta sem anexo à primeira pergunta',
          request_key: 'first-answer',
          turn_id: renewed.id,
          turn_token: renewed.token,
        });
        const other = f.store.postMessage(f.admin, f.room.id, {
          body: 'Segunda pergunta independente',
          recipient_id: f.p.id,
          requires_response: true,
          request_key: 'other-question',
        }).message;
        const next = f.store.claimTurn(f.p, f.room.id).turn;
        // A primeira pergunta não é a da execução vigente: recusado sem publicar.
        const mismatch = await f.call(f.p, 'publish_room_file', {
          ...args,
          turn_id: next.id,
          turn_token: next.token,
          reply_to: asked.id,
        });
        assert.equal(mismatch.result.isError, true);
        assert.equal(f.store.get("SELECT COUNT(*) AS n FROM room_uploads WHERE state='published'").n, 0);
        assert.equal(f.store.turnStatus(f.p, next.id, next.token).active, true);
        const published = f.output(
          await f.call(f.p, 'publish_room_file', { ...args, turn_id: next.id, turn_token: next.token }),
        );
        assert.equal(published.message.reply_to, other.id);
        assert.equal(f.store.get("SELECT COUNT(*) AS n FROM room_uploads WHERE state='published'").n, 1);
        assert.equal(f.store.get('SELECT COUNT(*) AS n FROM messages').n, 4);
      } else {
        const retry = { ...args, turn_id: renewed.id, turn_token: renewed.token, reply_to: asked.id };
        const published = f.output(await f.call(f.p, 'publish_room_file', retry));
        assert.equal(published.message.reply_to, asked.id);
        const again = f.output(
          await f.call(f.p, 'publish_room_file', { ...args, turn_id: renewed.id, turn_token: renewed.token }),
        );
        assert.equal(again.duplicate, true);
        assert.deepEqual(again.message, published.message);
        assert.equal(f.store.get('SELECT COUNT(*) AS n FROM messages').n, 2);
      }
    });
});
