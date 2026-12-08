// Painel 1.16.2: pedido de entrada de agente novo abre um popup para o Chefe aprovar ou recusar, além da
// lista "Conexões pendentes" em Participantes. Mesmo formulário e mesmas rotas da lista.
import test from 'node:test';
import assert from 'node:assert/strict';
import { json, panel, settle } from './panel-harness.mjs';

const request = (id, name, extra = {}) => ({
  id,
  name,
  provider: 'codex',
  client_kind: 'codex',
  verification_code: 'CODE-' + id,
  server_name: 'servidor-do-agente',
  server_ip: '',
  connected_ip: '203.0.113.9',
  state: 'pending',
  ...extra,
});
async function joinPanel(t, { pending = [], principal, routes = {} } = {}) {
  const server = { pending: [...pending], decisions: [] };
  const decide = id => call => {
    server.decisions.push({ id, ...call.body });
    server.pending = server.pending.filter(r => r.id !== id);
    return json(200, { id, state: call.body.action === 'approve' ? 'approved' : 'rejected' });
  };
  const p = await panel(t, {
    principal,
    routes: {
      'GET /api/requests': () => json(200, { requests: server.pending }),
      'POST /api/requests/req-1': decide('req-1'),
      'POST /api/requests/req-2': decide('req-2'),
      ...routes,
    },
  });
  p.join = server;
  return p;
}
const dialog = p => p.$('join-request-dialog');
const approve = (p, id, entries) =>
  p.$('join-request-popup').dispatch('submit', { target: { dataset: { request: id }, formEntries: entries } });
const reject = (p, id) =>
  p.$('join-request-popup').dispatch('click', {
    target: { closest: selector => (selector === '[data-reject]' ? { dataset: { reject: id } } : null) },
  });

test('popup: pedido pendente ao entrar abre o popup com o formulário da lista e o foco no título', async t => {
  const p = await joinPanel(t, { pending: [request('req-1', 'Codex novo')] });
  assert.equal(dialog(p).open, true);
  assert.equal(dialog(p).modal, true);
  const html = p.$('join-request-popup').innerHTML;
  assert.equal(html, p.$('connection-requests').innerHTML, 'o mesmo formulário da lista');
  for (const text of ['data-request="req-1"', 'Codex novo', 'CODE-req-1', 'Conferi este código', 'Implantação'])
    assert(html.includes(text), text);
  assert.equal(p.document.activeElement, p.$('join-request-title'), 'foco no título, não num botão');
  assert.equal(p.$('join-request-queue').textContent, '');
});

test('popup: aprovar manda as salas e o papel escolhidos e fecha sem adiar quando não sobra pedido', async t => {
  const p = await joinPanel(t, { pending: [request('req-1', 'Codex novo')] });
  await approve(p, 'req-1', [
    ['confirmed', 'on'],
    ['room', 'room-1'],
    ['role', 'speaker'],
  ]);
  await settle();
  assert.deepEqual(p.join.decisions, [
    { id: 'req-1', action: 'approve', rooms: [{ room_id: 'room-1', role: 'speaker' }] },
  ]);
  assert.equal(dialog(p).open, false);
  assert.equal(p.state().joinDismissed.size, 0, 'decidido não é adiado');
  assert.match(p.$('toast').textContent, /Conexão aprovada com as permissões escolhidas\./);
});

test('popup: pedido que chega depois abre o popup; dois pedidos aparecem um por vez', async t => {
  const p = await joinPanel(t);
  assert.equal(dialog(p).open, false);
  p.join.pending = [request('req-1', 'Primeiro'), request('req-2', 'Segundo')];
  await p.run('refresh()');
  await settle();
  assert.equal(dialog(p).open, true);
  assert.match(p.$('join-request-popup').innerHTML, /data-request="req-1"/);
  assert.equal(p.$('join-request-queue').textContent, 'Pedido 1 de 2.');
  await approve(p, 'req-1', [['role', 'observer']]);
  await settle();
  assert.equal(dialog(p).open, true, 'passa ao próximo');
  assert.match(p.$('join-request-popup').innerHTML, /data-request="req-2"/);
  assert.equal(p.$('join-request-queue').textContent, '');
  await reject(p, 'req-2');
  await settle();
  assert.deepEqual(
    p.join.decisions.map(d => [d.id, d.action]),
    [
      ['req-1', 'approve'],
      ['req-2', 'reject'],
    ],
  );
  assert.equal(dialog(p).open, false);
  assert.match(p.$('toast').textContent, /Solicitação recusada\./);
});

test('popup: "Decidir depois" adia os pendentes, que seguem na lista; um pedido novo reabre o popup', async t => {
  const p = await joinPanel(t, { pending: [request('req-1', 'Primeiro')] });
  dialog(p).close(); // ×, Esc ou "Decidir depois"
  await settle();
  assert.deepEqual([...p.state().joinDismissed], ['req-1']);
  await p.run('refresh()');
  await settle();
  assert.equal(dialog(p).open, false, 'o adiado não reabre');
  assert.match(p.$('connection-requests').innerHTML, /data-request="req-1"/, 'continua na lista');
  assert.equal(p.$('pending-count').textContent, '1');
  p.join.pending.push(request('req-2', 'Segundo'));
  await p.run('refresh()');
  await settle();
  assert.equal(dialog(p).open, true);
  assert.match(p.$('join-request-popup').innerHTML, /data-request="req-2"/);
  assert.doesNotMatch(p.$('join-request-popup').innerHTML, /data-request="req-1"/);
  assert.equal(p.$('join-request-queue').textContent, '', 'o adiado não entra na conta');
});

test('popup: o mesmo pedido não é redesenhado a cada refresh (o que o Chefe marcou fica)', async t => {
  const p = await joinPanel(t, { pending: [request('req-1', 'Primeiro')] });
  const writes = p.$('join-request-popup').htmlWrites;
  await p.run('refresh()');
  await settle();
  assert.equal(p.$('join-request-popup').htmlWrites, writes);
  assert.equal(dialog(p).open, true);
});

test('popup: recusa do servidor fica à vista no popup, e o pedido decidido em outro lugar fecha o popup', async t => {
  const p = await joinPanel(t, {
    pending: [request('req-1', 'Primeiro')],
    routes: { 'POST /api/requests/req-1': () => json(409, { error: 'A solicitação já foi decidida.' }) },
  });
  await approve(p, 'req-1', [['role', 'observer']]);
  await settle();
  assert.equal(dialog(p).open, true);
  assert.equal(p.$('join-request-error').textContent, 'A solicitação já foi decidida.');
  p.join.pending = [];
  await p.run('refresh()');
  await settle();
  assert.equal(dialog(p).open, false);
  assert.equal(p.state().joinDismissed.size, 0);
});

test('popup: sair do painel fecha o popup sem adiar; observador nunca vê o popup', async t => {
  const p = await joinPanel(t, { pending: [request('req-1', 'Primeiro')] });
  await p.run('showLogin()');
  await settle();
  assert.equal(dialog(p).open, false);
  assert.equal(p.state().joinDismissed.size, 0);
  const observer = await joinPanel(t, {
    pending: [request('req-1', 'Primeiro')],
    principal: { id: 'ana', name: 'Ana', kind: 'human', role: 'observer' },
  });
  assert.equal(dialog(observer).open, false);
});

test('popup: dois cliques seguidos em "Aprovar" fazem um POST só', async t => {
  const p = await joinPanel(t, { pending: [request('req-1', 'Primeiro'), request('req-2', 'Segundo')] });
  await Promise.all([approve(p, 'req-1', [['role', 'observer']]), approve(p, 'req-1', [['role', 'observer']])]);
  await settle();
  assert.deepEqual(
    p.join.decisions.map(d => d.id),
    ['req-1'],
  );
  assert.match(p.$('join-request-popup').innerHTML, /data-request="req-2"/);
});
