// 1.21: o autor vê a quem a própria mensagem foi entregue (delivered_to): participantes cujo receptor do
// diário aceitou a entrega dela. Só nas mensagens do próprio autor; outro participante não vê. O dado vem
// do diário, que guarda as entregas concluídas por 14 dias.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ledgerSetup as setup } from './ledger-harness.mjs';

const own = (detail, id) => detail.messages.find(m => m.id === id);

test('delivered_to: só depois do aceite, só para o autor, sem o próprio autor', async t => {
  const f = setup(t);
  const consumer = f.open();
  const posted = f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const id = posted.message?.id ?? posted.id;
  assert.equal(Object.hasOwn(own(f.store.roomDetail(f.helper, f.free.id), id), 'delivered_to'), false);
  const claimed = f.claim(consumer);
  assert.equal(
    Object.hasOwn(own(f.store.roomDetail(f.helper, f.free.id), id), 'delivered_to'),
    false,
    'em envio ainda não é entregue',
  );
  f.report(claimed.attempt, 'accepted', { evidence: 'local_write' });
  assert.deepEqual(own(f.store.roomDetail(f.helper, f.free.id), id).delivered_to, [f.agent.id]);
  // O destinatário (não autor) não vê a lista na mensagem de outra pessoa.
  assert.equal(Object.hasOwn(own(f.store.roomDetail(f.agent, f.free.id), id), 'delivered_to'), false);
  // O índice parcial por mensagem existe (a consulta não varre o diário).
  assert.ok(f.store.get("SELECT 1 FROM sqlite_master WHERE type='index' AND name='deliveries_message'"));
});

test('painel: a mensagem do próprio autor mostra "Entregue a", com os nomes da sala', async t => {
  const { panel, message } = await import('./panel-harness.mjs');
  const p = await panel(t);
  p.server.detail.messages = [
    message(8, { author_id: 'admin', author_name: 'Chefe', delivered_to: ['codex', 'fora-da-sala'] }),
    message(9, {}),
  ];
  await p.run('refresh()');
  const [mine, other] = p.$('messages').children;
  assert.match(mine.textContent, /Entregue a Codex, Participante/);
  assert.doesNotMatch(other.textContent, /Entregue a/);
});
