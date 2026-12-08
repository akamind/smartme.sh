// Painel 1.16: remoção de trecho pelo Chefe. Botão só para o administrador humano, trecho selecionado
// já no campo, POST com CSRF pela rota da sala e pela da auditoria de DMs, nota "Editada pelo
// administrador" por textContent e evento message_redacted que relê a sala sem páginas antigas.
import test from 'node:test';
import assert from 'node:assert/strict';
import { json, message, panel, room, settle } from './panel-harness.mjs';
import { button, control } from './panel-fixtures-1-13.mjs';

const redactButtons = p => p.$('messages').querySelectorAll('[data-redact-message]');
const note = (p, id) =>
  p
    .$('messages')
    .children.find(node => node.dataset.messageId === String(id))
    ?.querySelector('.redaction-note');

test('Remover trecho: só o administrador humano vê o botão', async t => {
  const admin = await panel(t);
  admin.server.detail.messages = [message(1), message(2)];
  await admin.run('refresh()');
  assert.deepEqual(
    redactButtons(admin).map(node => node.dataset.redactMessage),
    ['1', '2'],
  );
  for (const principal of [
    { id: 'ana', name: 'Ana', kind: 'human', role: 'observer' },
    { id: 'robo', name: 'Robô', kind: 'agent', role: 'admin' },
  ]) {
    const p = await panel(t, { principal });
    p.server.detail.messages = [message(1)];
    await p.run('refresh()');
    assert.equal(redactButtons(p).length, 0, principal.id);
  }
});

test('mensagem editada mostra a nota com o motivo como texto, sem HTML', async t => {
  const p = await panel(t, { principal: { id: 'ana', name: 'Ana', kind: 'human', role: 'observer' } });
  p.server.detail.messages = [
    message(1),
    message(2, {
      body: 'a senha é [trecho removido pelo administrador]',
      redacted_at: 1800000000500,
      redaction_reason: '<img src=x onerror=alert(1)> vazamento',
    }),
  ];
  await p.run('refresh()');
  assert.equal(note(p, 1), null);
  const shown = note(p, 2);
  assert.equal(shown.textContent, 'Editada pelo administrador: <img src=x onerror=alert(1)> vazamento.');
  assert.equal(shown.htmlWrites ?? 0, 0);
});

test('diálogo: trecho selecionado no campo, motivo e confirmação, POST com CSRF e releitura sem páginas antigas', async t => {
  const p = await panel(t, {
    routes: {
      'POST /api/rooms/room-1/messages/3/redact': () =>
        json(200, { message: { id: 3 }, duplicate: false, occurrences: 2, storage_purged: true }),
    },
  });
  const headers = [],
    original = p.sandbox.fetchImpl;
  p.sandbox.fetchImpl = (url, options = {}) => {
    headers.push({ url, headers: options.headers ?? {} });
    return original(url, options);
  };
  p.server.detail.messages = [message(3, { body: 'senha S3gr3d0 aqui' }), message(4)];
  await p.run('refresh()');
  p.server.routes['GET /api/rooms/room-1'] = call =>
    json(200, call.query.before ? room({ messages: [message(1), message(2)] }) : p.server.detail);
  await p.run("loadRoom('room-1', { before: 3 })");
  assert.deepEqual(p.messageIds(), ['1', '2', '3', '4']);
  const node = p.$('messages').children.find(item => item.dataset.messageId === '3'),
    body = node.querySelector('.message-body');
  // Seleção dentro da mensagem: vem no campo do trecho.
  p.sandbox.getSelection = () => ({
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => ({ startContainer: body, endContainer: body }),
    toString: () => '  S3gr3d0 ',
  });
  await p.$('messages').dispatch('click', { target: node.querySelector('[data-redact-message]') });
  assert.equal(p.$('action-dialog').open, true);
  assert.equal(p.$('action-title').textContent, 'Remover trecho');
  assert.equal(control(p, 'excerpt').value, 'S3gr3d0');
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.equal(p.posts('/api/rooms/room-1/messages/3/redact').length, 0, 'sem motivo e confirmação, nada sai');
  control(p, 'reason').value = 'Senha colada por engano';
  control(p, 'confirmed').checked = true;
  p.server.detail.messages = [message(3, { body: 'senha [trecho removido pelo administrador] aqui' }), message(4)];
  await p.$('action-form').dispatch('submit');
  await settle();
  const [post] = p.posts('/api/rooms/room-1/messages/3/redact');
  assert.deepEqual(post.body, { excerpt: 'S3gr3d0', reason: 'Senha colada por engano' });
  assert.equal(headers.find(item => item.url.endsWith('/redact')).headers['X-CSRF-Token'], 'csrf-token');
  assert.equal(p.$('action-dialog').open, false);
  assert.match(p.$('toast').textContent, /2 ocorrências removidas\./);
  assert.deepEqual(p.messageIds(), ['3', '4'], 'as páginas antigas saem e voltam pelo "carregar mais"');
  assert.equal(p.state().selected.has_older, false);
});

test('diálogo: trecho vazio remove a mensagem inteira; seleção fora da mensagem não entra', async t => {
  const p = await panel(t, {
    routes: {
      'POST /api/rooms/room-1/messages/1/redact': () =>
        json(200, { message: { id: 1 }, duplicate: false, occurrences: 1, storage_purged: false }),
    },
  });
  p.server.detail.messages = [message(1), message(2)];
  await p.run('refresh()');
  const [first, second] = p.$('messages').children;
  p.sandbox.getSelection = () => ({
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => ({ startContainer: second, endContainer: second }),
    toString: () => 'texto de outra mensagem',
  });
  await p.$('messages').dispatch('click', { target: first.querySelector('[data-redact-message]') });
  assert.equal(control(p, 'excerpt').value, '');
  control(p, 'reason').value = 'Mensagem inteira com segredo';
  control(p, 'confirmed').checked = true;
  await p.$('action-form').dispatch('submit');
  await settle();
  const [post] = p.posts('/api/rooms/room-1/messages/1/redact');
  assert.deepEqual(post.body, { reason: 'Mensagem inteira com segredo' });
  assert.match(
    p.$('toast').textContent,
    /Removido\. Um backup estava lendo a base: o servidor conclui a limpeza do arquivo em alguns segundos\./,
  );
});

test('evento message_redacted da sala aberta relê a sala sem as páginas antigas; de outra sala, não', async t => {
  const p = await panel(t),
    stream = p.streams.at(-1);
  p.server.detail.messages = [message(3), message(4)];
  await p.run('refresh()');
  p.server.routes['GET /api/rooms/room-1'] = call =>
    json(200, call.query.before ? room({ messages: [message(1), message(2)] }) : p.server.detail);
  await p.run("loadRoom('room-1', { before: 3 })");
  stream.listeners.get('update')({ data: JSON.stringify({ room_id: 'room-9', type: 'message_redacted' }) });
  await p.flushTimers({ only: 300 });
  assert.deepEqual(p.messageIds(), ['1', '2', '3', '4']);
  stream.listeners.get('update')({ data: JSON.stringify({ room_id: 'room-1', type: 'message_redacted' }) });
  await p.flushTimers({ only: 300 });
  assert.deepEqual(p.messageIds(), ['3', '4']);
});

test('auditoria de DMs: nota, botão por mensagem e POST pela rota da auditoria', async t => {
  const pair = {
    participant_a: { id: 'a', name: 'Autora' },
    participant_b: { id: 'b', name: 'Leitor' },
  };
  const p = await panel(t, {
    routes: {
      'GET /api/audit/direct/messages': () =>
        json(200, {
          ...pair,
          after_id: 8,
          messages: [
            { id: 7, author_id: 'a', recipient_id: 'b', body: 'oi', created_at: 1800000000000 },
            {
              id: 8,
              author_id: 'b',
              recipient_id: 'a',
              body: '[mensagem removida pelo administrador]',
              created_at: 1800000000001,
              redacted_at: 1800000000002,
              redaction_reason: 'Token <b>vazado</b>',
            },
          ],
        }),
      'POST /api/audit/direct/messages/7/redact': () =>
        json(200, { message: { id: 7 }, duplicate: false, occurrences: 1, storage_purged: true }),
    },
  });
  p.run('state.auditPair = ' + JSON.stringify(pair));
  // O DOM falso guarda innerHTML como texto, sem nós: o texto das mensagens (renderMessageText, testado à
  // parte) fica de fora, e o teste confere o HTML montado.
  p.run('renderMessageText = () => {}');
  await p.run('loadAuditMessages({ reset: true })');
  const html = p.$('audit-messages').innerHTML;
  assert.match(html, /data-redact-direct="7"/);
  assert.match(html, /Editada pelo administrador: Token &lt;b&gt;vazado&lt;\/b&gt;\./);
  await p.$('audit-messages').dispatch('click', { target: button({ redactDirect: '7' }) });
  assert.equal(p.$('action-title').textContent, 'Remover trecho');
  control(p, 'reason').value = 'Senha na DM';
  control(p, 'confirmed').checked = true;
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.deepEqual(p.posts('/api/audit/direct/messages/7/redact')[0].body, { reason: 'Senha na DM' });
});
