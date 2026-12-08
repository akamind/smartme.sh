// Resposta só por reply_to, sem turn_id, ao pedido de outra conexão (1.13.2): a recusa leva o código
// license_invalid, com o status e a mensagem de antes, como o envio com turn_id. Se o administrador
// tirou o trabalho desta conexão (reassociação), a tentativa também fica em execution_events
// (late_result_refused), gravada numa transação própria; nenhuma mensagem é publicada.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { executionFixture, refusal } from './execution-fixture.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';

const otherConnection = 'Este pedido pertence a outra conexão ou aguarda atribuição do administrador.';
const reassign = (f, request, connection, extra = {}) =>
  f.store.reassignExecution(f.admin, {
    response_request_id: request.id,
    connection_id: connection.connection_id,
    reason: 'A parou',
    ...extra,
  });
const late = (f, jobId) =>
  f
    .events('response_request', jobId)
    .filter(event => event.action === 'late_result_refused')
    .map(event => [event.reason, event.from_connection_id, event.to_connection_id, event.actor_id]);
const reply = (f, p, request, body = 'Resposta só por reply_to') =>
  f.store.postMessage(p, f.free.id, { body, request_key: randomUUID(), reply_to: request.message_id });
const count = (f, body) => f.store.get('SELECT COUNT(*) AS n FROM messages WHERE body=?', body).n;

test('reply_to sem turn_id ao pedido de outra conexão: 409 license_invalid, sem registro sem reassociação', t => {
  const f = executionFixture(t);
  const request = f.ask(f.durable);
  assert.equal(request.target_connection_id, f.a.connection_id);
  assert.deepEqual(
    refusal(() => reply(f, f.b, request, 'Resposta de B')),
    [409, otherConnection, 'license_invalid'],
  );
  // B nunca teve o trabalho: não é resultado tardio.
  assert.deepEqual(late(f, request.id), []);
  assert.equal(count(f, 'Resposta de B'), 0);
  // Pelo MCP, a mesma recusa com o código no structuredContent.
  const out = f.mcp(f.b, 'send_message', {
    room_id: f.free.id,
    body: 'Resposta de B',
    request_key: randomUUID(),
    reply_to: request.message_id,
  });
  assert.deepEqual(
    [out.isError, out.content[0].text, out.structuredContent?.error?.code],
    [true, otherConnection, 'license_invalid'],
  );
  // A conexão do trabalho responde só por reply_to e resolve o pedido.
  const answered = reply(f, f.a, request, 'Resposta de A');
  assert.equal(answered.message.reply_to, request.message_id);
  assert.equal(f.row(request.id).state, 'resolved');
});

test('reply_to sem turn_id da conexão de quem o trabalho foi tirado: 409 license_invalid e late_result_refused', t => {
  const f = executionFixture(t);
  // Pendente, reassociado para B: a resposta só por reply_to de A é resultado tardio.
  const pending = f.ask(f.durable);
  reassign(f, pending, f.b);
  assert.deepEqual(
    refusal(() => reply(f, f.a, pending, 'Tardia de A')),
    [409, otherConnection, 'license_invalid'],
  );
  assert.deepEqual(late(f, pending.id), [['send_message', f.a.connection_id, f.b.connection_id, f.durable.id]]);
  assert.equal(count(f, 'Tardia de A'), 0);
  assert.equal(f.row(pending.id).state, 'pending');
  // Em execução, tirado com interrupt: a mesma recusa e mais um registro; depois que B conclui, a
  // recusa continua, sem outra linha (uma por despacho e operação).
  const running = f.ask(f.durable);
  f.claim(f.a, running.id);
  reassign(f, running, f.b, { interrupt: true });
  assert.deepEqual(
    refusal(() => reply(f, f.a, running, 'Tardia de A')),
    [409, otherConnection, 'license_invalid'],
  );
  const fresh = f.claim(f.b, running.id);
  f.store.postMessage(f.b, f.free.id, {
    body: 'Resposta de B',
    request_key: randomUUID(),
    turn_id: running.id,
    turn_token: fresh.token,
  });
  assert.equal(f.row(running.id).state, 'resolved');
  assert.deepEqual(
    refusal(() => reply(f, f.a, running, 'Tardia de A')),
    [409, otherConnection, 'license_invalid'],
  );
  assert.deepEqual(
    late(f, running.id).map(([operation, from, to]) => [operation, from, to]),
    [['send_message', f.a.connection_id, f.b.connection_id]],
  );
  assert.equal(count(f, 'Tardia de A'), 0);
  // Mensagem sem pedido de execução continua livre para A, e a resposta de B não é tocada.
  const ordinary = f.store.postMessage(f.asker, f.free.id, { body: 'Comentário', request_key: randomUUID() });
  assert.equal(
    f.store.postMessage(f.a, f.free.id, {
      body: 'Contribuição de A',
      request_key: randomUUID(),
      reply_to: ordinary.message.id,
    }).message.reply_to,
    ordinary.message.id,
  );
  assert.equal(late(f, running.id).length, 1);
  // Reassociado de volta para A: A responde só por reply_to, sem recusa nem registro.
  const back = f.ask(f.durable);
  reassign(f, back, f.b);
  reassign(f, back, f.a);
  assert.equal(reply(f, f.a, back, 'A de novo').message.reply_to, back.message_id);
  assert.deepEqual(late(f, back.id), []);
});

test('publish_room_file só com reply_to depois da reassociação: 409 license_invalid e late_result_refused', async t => {
  const f = executionFixture(t);
  const directory = await mkdtemp(join(tmpdir(), 'smartme-late-reply-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = await createRoomFileService(f.store, { rootDir: join(directory, 'files') });
  f.store.fileService = files;
  const request = f.ask(f.durable);
  reassign(f, request, f.b);
  const bytes = Buffer.from('Entrega tardia ' + randomUUID());
  const upload = files.beginUpload(f.a, {
    room_id: f.free.id,
    name: 'tardia.md',
    size_bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    request_key: randomUUID(),
  }).upload;
  await files.receive(f.a, upload.id, [bytes]);
  await assert.rejects(
    files.publish(f.a, { upload_id: upload.id, request_key: randomUUID(), reply_to: request.message_id }),
    error => {
      assert.deepEqual([error.status, error.message, error.code], [409, otherConnection, 'license_invalid']);
      return true;
    },
  );
  assert.deepEqual(late(f, request.id), [['publish_room_file', f.a.connection_id, f.b.connection_id, f.durable.id]]);
  assert.equal(f.store.get('SELECT state FROM room_uploads WHERE id=?', upload.id).state, 'ready');
});
