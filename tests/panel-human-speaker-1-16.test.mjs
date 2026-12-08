// B18 (1.16) no painel: o Chefe dá fala a uma pessoa pela lista da sala ("Pode responder") e pede
// resposta a uma pessoa com fala; pessoa sem fala continua fora do pedido de resposta.
import test from 'node:test';
import assert from 'node:assert/strict';
import { portugueseHtml, settle } from './panel-harness.mjs';
import { adminPanel } from './panel-fixtures-1-13.mjs';

const ana = role => ({ id: 'ana', name: 'Ana', kind: 'human', role, enabled: true, provider: 'external' });

test('lista da sala: pessoa pode receber "Pode responder"; silenciar segue só para agentes', async t => {
  const p = await adminPanel(t);
  p.server.detail.participants.push(ana('observer'));
  await p.run('refresh()');
  p.run('renderMembers()');
  const html = p.$('room-member-controls').innerHTML,
    anaSelect = html.slice(html.indexOf('data-member="ana"'));
  assert.match(anaSelect.slice(0, anaSelect.indexOf('</select>')), /value="speaker"[^>]*>Pode responder/);
  assert.doesNotMatch(anaSelect.slice(0, anaSelect.indexOf('</select>')), /value="muted"/);
  // A dica do "Adicionar à sala" (index.html) diz como dar fala a uma pessoa.
  const index = portugueseHtml('index.html');
  assert.match(index, /id="add-member-hint"[^>]*>[^<]*troque a permissão dela para “Pode responder”/u);
});

test('pedido de resposta a uma pessoa com fala sai; a uma pessoa observadora é recusado no painel', async t => {
  const p = await adminPanel(t);
  p.server.detail.participants.push(ana('speaker'));
  await p.run('refresh()');
  const ask = async () => {
    p.$('message-body').value = '@Ana confere o texto?';
    await p.$('message-body').dispatch('input');
    p.$('message-ask-response').checked = true;
    await p.$('message-ask-response').dispatch('change');
    await p.$('message-form').dispatch('submit');
    await settle();
  };
  await ask();
  const [sent] = p.posts('/api/rooms/room-1/messages');
  assert.equal(sent.body.requires_response, true);
  assert.deepEqual(sent.body.mentions, ['ana']);
  p.server.detail.participants = p.server.detail.participants.map(item => (item.id === 'ana' ? ana('observer') : item));
  await p.run('refresh()');
  await ask();
  assert.equal(p.posts('/api/rooms/room-1/messages').length, 1, 'nada sai para quem só acompanha');
  assert.match(p.$('toast').textContent, /mencione somente participantes com permissão de fala/);
});
