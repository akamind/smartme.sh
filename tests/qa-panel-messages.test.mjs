// QA do gate 1.9.0 (painel): mensagem editada combinada com páginas anteriores, resposta
// atrasada da página anterior e troca de sala. Usa o harness compartilhado de tests/panel-harness.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deferred, json, message, panel, room, settle } from './panel-harness.mjs';

const bodies = p => p.$('messages').children.map(node => node.querySelector('.message-body').textContent);

test('mensagem editada numa página anterior já carregada é trocada no lugar, sem duplicar nem reordenar', async t => {
  const p = await panel(t);
  p.server.detail.messages = [message(3), message(4)];
  await p.run('refresh()');
  p.server.routes['GET /api/rooms/room-1'] = call =>
    json(200, call.query.before ? room({ messages: [message(1), message(2)] }) : p.server.detail);
  await p.run("loadRoom('room-1', { before: 3 })");
  assert.deepEqual(p.messageIds(), ['1', '2', '3', '4']);
  const [one, two, three, four] = p.$('messages').children;
  // A página anterior volta com a mensagem 2 editada; a recente traz a 4 editada e uma nova 5.
  p.server.routes['GET /api/rooms/room-1'] = call =>
    json(
      200,
      call.query.before
        ? room({ messages: [message(1), message(2, { body: 'dois editada' })] })
        : room({ messages: [message(3), message(4, { body: 'quatro editada' }), message(5)] }),
    );
  await p.run("loadRoom('room-1', { before: 3 })");
  await p.run('refresh()');
  assert.deepEqual(p.messageIds(), ['1', '2', '3', '4', '5']);
  assert.deepEqual(bodies(p), ['Mensagem 1', 'dois editada', 'Mensagem 3', 'quatro editada', 'Mensagem 5']);
  const nodes = p.$('messages').children;
  assert.equal(nodes[0], one, 'nó inalterado continua o mesmo');
  assert.notEqual(nodes[1], two, 'nó editado é substituído');
  assert.equal(nodes[2], three);
  assert.notEqual(nodes[3], four);
  assert.equal(new Set(p.messageIds()).size, nodes.length, 'sem nós duplicados');
  assert.equal(p.$('messages').htmlWrites, 0);
});

test('página anterior que chega depois de uma edição mais nova não reverte o texto editado', async t => {
  const p = await panel(t);
  p.server.detail.messages = [message(3), message(4)];
  await p.run('refresh()');
  const older = deferred();
  p.server.routes['GET /api/rooms/room-1'] = call =>
    call.query.before
      ? older.promise
      : json(200, room({ messages: [message(3, { body: 'três editada' }), message(4)] }));
  const loading = p.run("loadRoom('room-1', { before: 3 })");
  await settle();
  await p.run('refresh()');
  assert.deepEqual(bodies(p), ['três editada', 'Mensagem 4']);
  // A resposta atrasada da página anterior se sobrepõe à 3 com o texto antigo.
  older.resolve(json(200, room({ messages: [message(2), message(3)], has_older: false })));
  await loading;
  assert.deepEqual(p.messageIds(), ['2', '3', '4']);
  assert.deepEqual(bodies(p), ['Mensagem 2', 'três editada', 'Mensagem 4']);
  assert.equal(p.state().hasOlder, false);
});

test('trocar de sala não arrasta mensagens nem edições da sala anterior', async t => {
  const p = await panel(t);
  p.server.detail.messages = [message(1), message(2, { body: 'editada na sala 1' })];
  await p.run('refresh()');
  p.server.routes['GET /api/rooms/room-2'] = () =>
    json(200, room({ id: 'room-2', title: 'Outra', messages: [message(2, { room_id: 'room-2', body: 'da sala 2' })] }));
  p.server.routes['GET /api/rooms/room-2/files'] = () => json(200, { files: [], next_cursor: null, quota: null });
  await p.run("loadRoom('room-2', { reset: true })");
  assert.deepEqual(p.messageIds(), ['2']);
  assert.deepEqual(bodies(p), ['da sala 2']);
  await p.run("loadRoom('room-1', { reset: true })");
  assert.deepEqual(p.messageIds(), ['1', '2']);
  assert.deepEqual(bodies(p), ['Mensagem 1', 'editada na sala 1']);
});
