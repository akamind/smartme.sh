// Diário de entregas (1.13, gate M2): a criação de consumidores e o que cada um importa têm teto.
// (a) open_delivery_consumer: no máximo 64 criações por vínculo em 24 h, parados inclusive
// (rate_limited com retry_after_ms). (b) start=cursor não importa mais que as 2000 entradas mais
// recentes de cada trilha (o teto da fila); abaixo da marca de retenção privada não há o que importar
// e o claim avisa cursor_behind. (c) a fila cancelada na parada (consumer_stopped) de um consumidor
// parado sai em 24 h. Cada limite está na seção delivery do manifesto.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ledgerSetup as setup } from './ledger-harness.mjs';
import { deliveryContract } from '../src/contracts.mjs';

const day = 86400000,
  hour = 3600000;
const manifest = async f => (await f.request('/.well-known/smartme.json')).json.delivery;
const openStop = (f, name, extra = {}) => {
  const consumer = f.store.openDeliveryConsumer(f.agent, { name, ...extra }).consumer;
  f.store.stopDeliveryConsumer(f.agent, { consumer_id: consumer.id, reason: 'user' });
  return consumer;
};

test('criação de consumidores: 64 por vínculo em 24 h, parados inclusive; rate_limited com retry_after_ms', async t => {
  const f = setup(t);
  const start = f.now();
  for (let i = 0; i < 64; i++) {
    openStop(f, 'h' + i);
    f.advance(60000);
  }
  const refused = () => f.store.openDeliveryConsumer(f.agent, { name: 'h64' });
  // A mais antiga das 64 sai da janela em start + 24 h.
  assert.throws(refused, error => {
    assert.equal(error.status, 429);
    assert.equal(error.code, 'rate_limited');
    assert.equal(error.retry_after_ms, start + day - f.now());
    assert.match(error.message, /64 consumidores criados em 24 h/);
    return true;
  });
  // Pelo MCP: o código e a espera estruturados.
  const mcp = await f.request('/mcp', {
    method: 'POST',
    headers: { ...f.bearer(f.agent.token), accept: 'application/json, text/event-stream' },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'open_delivery_consumer', arguments: { name: 'h64' } },
    },
  });
  assert.equal(mcp.json.result.isError, true);
  assert.deepEqual(mcp.json.result.structuredContent.error, {
    code: 'rate_limited',
    retry_after_ms: start + day - f.now(),
  });
  // Retomar um consumidor ativo pelo name não cria nem conta; outro vínculo tem a própria janela.
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM delivery_consumers WHERE principal_id=?', f.agent.id).n, 64);
  assert.equal(f.store.openDeliveryConsumer(f.helper, { name: 'h0' }).created, true);
  f.advance(start + day - f.now() + 1);
  const opened = f.store.openDeliveryConsumer(f.agent, { name: 'h64' });
  assert.equal(opened.created, true);
  assert.equal(f.store.openDeliveryConsumer(f.agent, { name: 'h64' }).created, false, 'retomada não conta');
  assert.deepEqual((await manifest(f)).consumer_creation, { max: 64, window_ms: day });
});

test('start=cursor importa no máximo as 2000 mensagens mais recentes; o já visto segue cancelado', async t => {
  const f = setup(t);
  const cap = deliveryContract.limits.cursorImport;
  assert.equal((await manifest(f)).cursor_import_max, 2000);
  const seen = f.ask(f.helper, f.free, f.agent);
  const seenMessage = f.store.get('SELECT message_id FROM response_requests WHERE id=?', seen.id).message_id;
  const later = f.ask(f.helper, f.free, f.agent);
  const posts = [];
  for (let i = 0; i < cap + 20; i++) {
    f.advance(19000);
    posts.push(f.post(f.helper, f.free, { body: 'Atividade ' + i }).message.id);
  }
  const consumer = f.open(f.agent, { start: 'cursor', after_id: seenMessage });
  // O piso deixa de fora as mensagens antes das 2000 mais recentes da sala.
  const floor = posts.at(-cap) - 1;
  assert.equal(consumer.after_id, floor);
  // O receptor antigo já tinha passado pelo primeiro pedido: cancelado, sem reenvio. O segundo, que
  // ele não tinha visto (depois do after_id, antes do piso), vem do estado atual e é avisado.
  assert.deepEqual(
    [f.byKey(consumer, `response:${seen.id}:1`).state, f.byKey(consumer, `response:${seen.id}:1`).state_reason],
    ['cancelled', 'legacy_seen_unverified'],
  );
  for (let i = 0; i < 20; i++) f.store.deliveryStreamState(f.agent, consumer.id);
  const rows = f.rows(consumer);
  assert.equal(f.byKey(consumer, `response:${later.id}:1`).state, 'queued');
  assert.ok(rows.filter(d => d.message_id !== null && d.event === 'room_activity').length <= cap);
  assert.ok(rows.every(d => d.event !== 'room_activity' || d.message_id > floor));
  // after_id acima do piso vale como antes.
  const recent = f.open(f.agent, { start: 'cursor', after_id: posts.at(-3) });
  assert.equal(recent.after_id, posts.at(-3));
});

test('start=cursor na trilha privada: no máximo os 2000 eventos mais recentes; abaixo da marca, cursor_behind', t => {
  const f = setup(t);
  const cap = deliveryContract.limits.cursorImport;
  const first = f.dm(f.helper, f.agent);
  f.advance(91 * day);
  f.store.retention();
  const mark = f.store.get("SELECT max_deleted_id FROM retention_marks WHERE name='private_events'").max_deleted_id;
  assert.ok(mark >= first);
  // Abaixo da marca não há o que importar: o cursor informado fica e o claim avisa o receptor.
  const below = f.open(f.agent, { start: 'cursor', after_id: 0, private_after_id: 0 });
  assert.equal(below.private_after_id, 0);
  assert.equal(f.claim(below).cursor_behind.max_pruned_id, mark);
  f.store.stopDeliveryConsumer(f.agent, { consumer_id: below.id, reason: 'user' });
  const events = [];
  for (let i = 0; i < cap + 10; i++) {
    f.advance(17000);
    events.push(f.dm(f.helper, f.agent));
  }
  const capped = f.open(f.agent, { start: 'cursor', after_id: 0, private_after_id: 0 });
  assert.equal(capped.private_after_id, events.at(-cap) - 1);
  const recent = f.open(f.agent, { start: 'cursor', after_id: 0, private_after_id: events.at(-3) });
  assert.equal(recent.private_after_id, events.at(-3));
});

test('poda: a fila cancelada na parada sai em 24 h; o resto do consumidor parado segue os 14 dias', async t => {
  const f = setup(t);
  assert.equal((await manifest(f)).stopped_queue_retention_hours, 24);
  const consumer = f.open();
  for (let i = 0; i < 3; i++) f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const out = f.claim(consumer, f.agent, { max_items: 1 });
  f.report(out.attempt, 'accepted', { evidence: 'local_write' });
  f.store.stopDeliveryConsumer(f.agent, { consumer_id: consumer.id, reason: 'user' });
  const states = () =>
    f
      .rows(consumer)
      .map(d => [d.state, d.state_reason])
      .sort((a, b) => String(a).localeCompare(String(b)));
  assert.deepEqual(states(), [
    ['accepted', null],
    ['cancelled', 'consumer_stopped'],
    ['cancelled', 'consumer_stopped'],
  ]);
  f.advance(23 * hour);
  assert.equal(f.store.retention({ now: f.now() }).deliveries, 0);
  f.advance(hour + 1);
  assert.equal(f.store.retention({ now: f.now() }).deliveries, 2);
  assert.deepEqual(states(), [['accepted', null]]);
  assert.equal(
    f.store.get('SELECT COUNT(*) AS n FROM delivery_transitions WHERE delivery_id NOT IN (SELECT id FROM deliveries)')
      .n,
    0,
    'transições vão junto',
  );
  // Consumidor ativo: a fila não é podada (não há consumer_stopped nele).
  const active = f.open();
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  f.store.deliveryStreamState(f.agent, active.id);
  f.advance(2 * day);
  f.store.retention({ now: f.now() });
  assert.equal(f.rows(active)[0].state, 'queued');
  f.advance(12 * day);
  assert.equal(f.store.retention({ now: f.now() }).deliveries, 1, 'o aceito sai nos 14 dias');
});
