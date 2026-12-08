// Diário de entregas (1.13): a vista da entrega (list_deliveries e GET /api/deliveries) traz as
// referências do aviso, message_id, response_request_id e turn_id, nulas quando não se aplicam.
// Contrato do painel (frente C): autor e destinatário saem daí.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ledgerSetup as setup } from './ledger-harness.mjs';
import { executionFixture } from './execution-fixture.mjs';

const refs = d => [d.event, d.message_id, d.response_request_id, d.turn_id];

test('vista da entrega: referências do pedido, da menção e da DM, nulas quando não se aplicam', async t => {
  const f = setup(t);
  const consumer = f.open();
  const request = f.ask(f.helper, f.free, f.agent);
  const mention = f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  f.dm(f.helper, f.agent);
  const dm = f.store.get('SELECT MAX(id) AS id FROM direct_messages').id;
  f.store.deliveryStreamState(f.agent, consumer.id);
  const askMessage = f.store.get('SELECT message_id FROM response_requests WHERE id=?', request.id).message_id;
  const expected = [
    ['response_requested', askMessage, request.id, null],
    ['mention', mention.message.id, null, null],
    ['direct_message', dm, null, null],
  ];
  const sort = list => list.sort((a, b) => a[0].localeCompare(b[0]));
  const agent = f.store.listDeliveries(f.agent, { consumer_id: consumer.id }).deliveries;
  assert.deepEqual(sort(agent.map(refs)), sort(expected.map(row => [...row])));
  for (const d of agent) assert.ok(['message_id', 'response_request_id', 'turn_id'].every(key => key in d));
  const admin = await f.asAdmin('GET', `/api/deliveries?consumer_id=${consumer.id}`);
  assert.equal(admin.status, 200);
  assert.deepEqual(sort(admin.json.deliveries.map(refs)), sort(expected.map(row => [...row])));
});

test('vista da entrega: turno traz turn_id e a mensagem do pedido', t => {
  const f = executionFixture(t);
  const consumer = f.store.openDeliveryConsumer(f.worker, { name: 'codex' }).consumer;
  const sent = f.store.postMessage(f.admin, f.legacy.id, {
    body: 'Sua vez',
    request_key: randomUUID(),
    requires_response: true,
    recipient_id: f.worker.id,
  });
  const turn = f.store.get('SELECT id,request_message_id FROM turns WHERE agent_id=?', f.worker.id);
  f.store.deliveryStreamState(f.worker, consumer.id);
  const view = f.store.listDeliveries(f.worker, { consumer_id: consumer.id }).deliveries.find(d => d.event === 'turn');
  assert.deepEqual(refs(view), ['turn', turn.request_message_id, null, turn.id]);
  assert.equal(view.message_id, sent.message.id);
});
