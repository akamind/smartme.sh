// 1.34: pendências da aba Entregas e do diário. Contagens das últimas 24 h e aviso de escopo no cartão do
// consumidor, autor da mensagem na vista do administrador e "Ver na conversa", linha horária sem varrer
// as entregas terminais (índice parcial das abertas e terminadas na última hora) e abandono fora de removed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ledgerSetup as setup } from './ledger-harness.mjs';
import { executionFixture } from './execution-fixture.mjs';
import { createRetentionRunner } from '../src/retention-runner.mjs';
import { json, message, settle } from './panel-harness.mjs';
import { adminPanel, consumers, delivery, openDeliveries, showConsumer, card } from './panel-fixtures-1-13.mjs';

const hour = 3600000;

test('cartão do consumidor: terminadas das últimas 24 h e linha horária só com as abertas e a última hora', async t => {
  const f = setup(t);
  const consumer = f.open(),
    admin = f.store.principal('admin');
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const claimed = f.claim(consumer);
  assert.equal(claimed.attempt.items.length, 2);
  f.report(claimed.attempt, 'accepted', { evidence: 'local_write' });
  const view = () => f.store.adminDeliveries(admin, {}).consumers.find(c => c.id === consumer.id);
  assert.deepEqual(view().last_day, { accepted: 2, failed: 0, cancelled: 0 });
  assert.equal(view().scope_blocked, 0);
  const line = f.store.deliveryStats();
  assert.deepEqual(Object.keys(line.deliveries).sort(), ['dispatching', 'queued', 'retry_wait', 'uncertain']);
  assert.equal(line.finished_last_hour.accepted, 2);
  // As abertas vêm do índice parcial, sem varrer a tabela.
  const plan = f.store
    .all(
      "EXPLAIN QUERY PLAN SELECT state,COUNT(*) AS n FROM deliveries WHERE state IN ('queued','retry_wait','dispatching','uncertain') GROUP BY state",
    )
    .map(row => row.detail)
    .join(' ');
  assert.match(plan, /deliveries_open_state/);
  f.advance(2 * hour);
  assert.equal(f.store.deliveryStats().finished_last_hour.accepted, 0, 'fora da última hora');
  assert.equal(view().last_day.accepted, 2, 'ainda dentro das 24 h');
  f.advance(23 * hour);
  assert.equal(view().last_day.accepted, 0, 'fora das 24 h');
});

test('aviso de escopo e autor da mensagem na vista do administrador', async t => {
  const f = executionFixture(t);
  const consumer = f.store.openDeliveryConsumer(f.a, { name: 'codex' }).consumer;
  const request = f.ask(f.durable);
  f.store.deliveryStreamState(f.a, consumer.id);
  const blocked = async () =>
    (await f.http('GET', '/api/deliveries')).json.consumers.find(c => c.id === consumer.id).scope_blocked;
  assert.equal(await blocked(), 0);
  const scope = async role =>
    assert.equal(
      (await f.http('POST', `/api/connections/${f.a.connection_id}/rooms`, { room_id: f.free.id, role })).status,
      200,
    );
  await scope(null);
  assert.equal(await blocked(), 1, 'a sala saiu do escopo da conexão');
  await scope('speaker');
  assert.equal(await blocked(), 0, 'o escopo voltou');
  const item = (await f.http('GET', `/api/deliveries?consumer_id=${consumer.id}`)).json.deliveries.find(
      d => d.response_request_id === request.id,
    ),
    author = f.store.get(
      'SELECT p.name FROM messages m JOIN principals p ON p.id=m.author_id WHERE m.id=?',
      item.message_id,
    ).name;
  assert.equal(item.author_name, author);
  // O próprio agente não recebe o autor pela vista dele (só o administrador).
  const own = f.store.listDeliveries(f.a, { consumer_id: consumer.id }).deliveries.find(d => d.id === item.id);
  assert.equal(Object.hasOwn(own, 'author_name'), false);
});

test('poda: abandono sai em deliveries_abandoned, fora de removed', async () => {
  const lines = [];
  const store = { retention: () => ({ events: 3, deliveries_abandoned: 2, more: false }) };
  const runner = createRetentionRunner(store, { log: line => lines.push(JSON.parse(line)), pause: async () => {} });
  assert.equal(await runner.run('periodic'), 'completed');
  assert.deepEqual(lines[0].removed, { events: 3 });
  assert.equal(lines[0].deliveries_abandoned, 2);
});

test('painel: contagens das 24 h, aviso de escopo, nome inteiro do participante e "Ver na conversa"', async t => {
  const longName = 'Agente com um nome bem comprido que o select nativo corta';
  const p = await adminPanel(t, {
    'GET /api/participants': () =>
      json(200, { participants: [{ id: 'codex', name: longName, kind: 'agent', enabled: true }] }),
    'GET /api/deliveries': call =>
      call.query.consumer_id
        ? json(200, {
            deliveries: [
              delivery('d-room', { message_id: 12, author_name: 'Grok' }),
              delivery('d-dm', { event: 'direct_message', room_id: null, message_id: 5 }),
            ],
            next_cursor: null,
          })
        : json(200, {
            consumers: [{ ...consumers()[0], last_day: { accepted: 4, failed: 1, cancelled: 0 }, scope_blocked: 2 }],
          }),
  });
  p.server.detail.messages = [message(11, {}), message(12, { author_id: 'grok', author_name: 'Grok' })];
  await openDeliveries(p);
  const text = card(p, 'deliveries-consumers', 'consumerId', 'c-codex').textContent;
  assert.match(text, /Enfileiradas nas últimas 24 h: 4 aceitas · 1 falhas · 0 canceladas/);
  assert.match(text, /2 entregas esperam uma sala que saiu do escopo desta conexão/);
  // O nome longo do participante escolhido aparece inteiro abaixo da barra.
  p.$('deliveries-principal').value = 'codex';
  await p.$('deliveries-principal').dispatch('change');
  await settle();
  assert.equal(p.$('deliveries-principal-full').textContent, longName);
  assert.equal(p.$('deliveries-principal-full').hidden, false);
  await showConsumer(p, 'c-codex');
  const items = p.$('deliveries-items');
  assert.match(card(p, 'deliveries-items', 'deliveryId', 'd-room').textContent, /mensagem #12 de Grok/);
  assert.equal(items.querySelectorAll('[data-open-delivery-message]').length, 1, 'mensagem direta não tem sala');
  const target = items.querySelector('[data-open-delivery-message=d-room]');
  await items.dispatch('click', { target });
  await settle();
  assert.equal(p.$('deliveries-dialog').open, false);
  const node = p.$('messages').children.find(child => child.dataset.messageId === '12');
  assert.ok(node.classList.contains('message-target'));
});
