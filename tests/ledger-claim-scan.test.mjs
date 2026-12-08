// Diário de entregas (1.13, gate QA-7): o claim lê os candidatos em páginas de 200 e segue enquanto
// houver fila e a tentativa não estiver cheia. Mais de 200 inaplicáveis na frente (cancelados no
// caminho) não fazem o claim responder empty com aviso válido ainda na fila.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ledgerSetup as setup } from './ledger-harness.mjs';

function crowd(f, consumer, asks, mentions) {
  const requests = [];
  for (let i = 0; i < asks; i++) {
    f.advance(19000);
    requests.push(f.ask(f.helper, f.free, f.agent));
  }
  for (let i = 0; i < mentions; i++) {
    f.advance(19000);
    f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  }
  for (let i = 0; i < 12; i++) f.store.deliveryStreamState(f.agent, consumer.id);
  for (const q of requests)
    f.store.cancelResponseRequest(f.helper, { response_request_id: q.id, reason: 'Não precisa mais' });
  return requests;
}
const queued = (f, consumer) =>
  f.store.get("SELECT COUNT(*) AS n FROM deliveries WHERE consumer_id=? AND state='queued'", consumer.id).n;

test('QA claim: 210 pedidos cancelados na frente de uma menção; o primeiro claim já entrega a menção', t => {
  const f = setup(t);
  const consumer = f.open();
  crowd(f, consumer, 210, 1);
  assert.equal(queued(f, consumer), 211);
  const first = f.claim(consumer, f.agent, { max_items: 50 });
  assert.deepEqual(
    first.attempt?.items.map(i => i.event),
    ['mention'],
  );
  assert.equal(queued(f, consumer), 0, 'os 210 saem cancelados no mesmo claim');
  assert.equal(
    f.store.get(
      "SELECT COUNT(*) AS n FROM deliveries WHERE consumer_id=? AND state='cancelled' AND state_reason='request_cancelled'",
      consumer.id,
    ).n,
    210,
  );
});

test('QA claim: a leitura em páginas para na tentativa cheia e respeita max_items e a ordem', t => {
  const f = setup(t);
  const consumer = f.open();
  crowd(f, consumer, 230, 60);
  const first = f.claim(consumer, f.agent, { max_items: 50 });
  assert.equal(first.attempt.items.length, 50);
  assert.ok(first.attempt.items.every(i => i.event === 'mention'));
  const ids = first.attempt.items.map(i => i.message_id);
  assert.deepEqual(
    ids,
    [...ids].sort((a, b) => a - b),
    'ordem de chegada',
  );
  assert.equal(queued(f, consumer), 10, 'as menções seguintes esperam o próximo claim');
  f.report(first.attempt, 'accepted', { evidence: 'local_write' });
  assert.equal(f.claim(consumer, f.agent, { max_items: 50 }).attempt.items.length, 10);
});

// 1.19.1 (pendência técnica da 1.13.0): fila no teto só com inaplicáveis e a menção ainda fora
// dela. O claim cancela os inaplicáveis, abre vaga, materializa de novo e entrega a menção no mesmo
// claim, em vez de responder backlog_full com a fila vazia e deixar a menção para 60 s depois.
test('QA claim: fila no teto só com pedidos cancelados; o primeiro claim abre vaga e entrega a menção', t => {
  const f = setup(t);
  const consumer = f.open();
  crowd(f, consumer, 2000, 1);
  assert.equal(queued(f, consumer), 2000, 'a menção não coube na fila');
  const first = f.claim(consumer, f.agent, { max_items: 50 });
  assert.equal(first.reason, undefined);
  assert.deepEqual(
    first.attempt?.items.map(i => i.event),
    ['mention'],
  );
  assert.equal(first.materialized, 1);
  assert.equal(queued(f, consumer), 0);
});
