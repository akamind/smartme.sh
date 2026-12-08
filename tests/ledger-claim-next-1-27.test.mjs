// 1.27 (B30, passo 1): report_delivery_attempt com claim_next relata e assume a próxima tentativa numa
// só transação (um COMMIT por entrega em vez de dois). O relato repetido depois de uma resposta perdida
// recebe de novo a tentativa que o primeiro assumiu; a recusa do claim não desfaz o relato.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ledgerSetup as setup } from './ledger-harness.mjs';
import { discoveryManifest } from '../src/discovery.mjs';

function mentions(f, n) {
  for (let i = 0; i < n; i++) f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
}
// Conta as transações de escrita (BEGIN IMMEDIATE) abertas durante fn.
function writes(f, fn) {
  const exec = f.store.db.exec.bind(f.store.db);
  let begun = 0;
  f.store.db.exec = sql => {
    if (/^BEGIN IMMEDIATE/.test(sql)) begun++;
    return exec(sql);
  };
  try {
    return { out: fn(), begun };
  } finally {
    f.store.db.exec = exec;
  }
}
const openAttempts = (f, consumer) =>
  f.store.get("SELECT COUNT(*) AS n FROM delivery_attempts WHERE consumer_id=? AND state='open'", consumer.id).n;

test('claim_next: o relato assume a próxima tentativa na mesma transação', t => {
  const f = setup(t);
  const consumer = f.open();
  mentions(f, 3);
  const first = f.claim(consumer, f.agent, { max_items: 1 }).attempt;
  const { out, begun } = writes(f, () =>
    f.report(first, 'accepted', { evidence: 'local_write', claim_next: { max_items: 1, lease_ms: 60000 } }),
  );
  assert.equal(begun, 1, 'relato e claim num só BEGIN/COMMIT');
  assert.equal(out.attempt.id, first.id);
  assert.equal(out.attempt.state, 'reported');
  assert.equal(f.row(first.items[0].delivery_id).state, 'accepted');
  const next = out.next.attempt;
  assert.notEqual(next.id, first.id);
  assert.equal(next.items.length, 1);
  assert.notEqual(next.items[0].delivery_id, first.items[0].delivery_id);
  assert.equal(next.resumed, undefined, 'tentativa nova não é retomada');
  assert.equal(next.lease_expires_at - f.now(), 60000, 'lease_ms do claim_next');
  assert.equal(f.row(next.items[0].delivery_id).state, 'dispatching');
  assert.deepEqual(out.next.backlog.queued, 1);
  // Sem claim_next, a resposta é a de antes (sem next).
  const plain = f.report(next, 'accepted', { evidence: 'local_write' });
  assert.equal('next' in plain, false);
  assert.equal('next_refused' in plain, false);
});

test('claim_next: o relato repetido (resposta perdida) devolve a mesma tentativa, sem abrir outra', t => {
  const f = setup(t);
  const consumer = f.open();
  mentions(f, 3);
  const first = f.claim(consumer, f.agent, { max_items: 1 }).attempt;
  const args = { evidence: 'local_write', claim_next: { max_items: 1 } };
  const lost = f.report(first, 'accepted', args);
  const again = f.report(first, 'accepted', args);
  assert.equal(again.duplicate, true);
  assert.equal(again.next.attempt.id, lost.next.attempt.id);
  assert.equal(again.next.attempt.resumed, true);
  assert.deepEqual(again.next.attempt.items, lost.next.attempt.items);
  assert.equal(openAttempts(f, consumer), 1);
  // O claim separado continua a recusar a tentativa aberta (sem retomada fora do claim_next).
  const separate = f.claim(consumer, f.agent, { max_items: 1 });
  assert.equal(separate.attempt, null);
  assert.equal(separate.reason, 'attempt_open');
});

test('claim_next: tentativa aberta de outra instância não é retomada', t => {
  const f = setup(t);
  const consumer = f.open();
  mentions(f, 3);
  const first = f.claim(consumer, f.agent, { max_items: 1, lease_ms: 10000 }).attempt;
  // A instância 1 some; o prazo vence e outra instância (outro processo) assume a fila.
  f.advance(11000);
  const other = '00000000-0000-4000-8000-000000000002',
    second = f.store.claimDeliveries(f.agent, { consumer_id: consumer.id, instance_id: other, max_items: 1 }).attempt;
  assert.ok(second);
  // A instância 1 volta e relata atrasada, com claim_next: a tentativa aberta é da instância 2.
  const late = f.report(first, 'accepted', { evidence: 'local_write', claim_next: { max_items: 1 } });
  assert.equal(late.next.attempt, null);
  assert.equal(late.next.reason, 'attempt_open');
  assert.equal(openAttempts(f, consumer), 1);
  assert.equal(f.store.get('SELECT instance_id FROM delivery_attempts WHERE id=?', second.id).instance_id, other);
});

test('claim_next: fila vazia responde como o claim (empty), com o relato gravado', t => {
  const f = setup(t);
  const consumer = f.open();
  mentions(f, 1);
  const first = f.claim(consumer, f.agent, { max_items: 1 }).attempt;
  const out = f.report(first, 'accepted', { evidence: 'local_write', claim_next: {} });
  assert.equal(out.attempt.state, 'reported');
  assert.equal(out.next.attempt, null);
  assert.equal(out.next.reason, 'empty');
});

test('claim_next: consumidor parado recusa só o claim; o relato tardio vale e next_refused traz o código', t => {
  const f = setup(t);
  const consumer = f.open();
  mentions(f, 2);
  const first = f.claim(consumer, f.agent, { max_items: 1 }).attempt;
  f.store.stopDeliveryConsumer(f.agent, { consumer_id: consumer.id, reason: 'user' });
  const out = f.report(first, 'accepted', { evidence: 'local_write', claim_next: { max_items: 1 } });
  assert.equal(out.attempt.id, first.id);
  assert.equal(out.next, null);
  assert.equal(out.next_refused, 'consumer_stopped');
  assert.equal(f.row(first.items[0].delivery_id).state, 'accepted', 'o aceite tardio com evidência vale');
});

test('claim_next: forma recusada antes de gravar', t => {
  const f = setup(t);
  const consumer = f.open();
  mentions(f, 1);
  const first = f.claim(consumer, f.agent, { max_items: 1 }).attempt;
  for (const claimNext of [{ consumer_id: consumer.id }, [], 'sim', { max_items: 0 }, { lease_ms: 999 }])
    assert.throws(() => f.report(first, 'accepted', { evidence: 'local_write', claim_next: claimNext }), {
      status: 400,
    });
  assert.equal(f.row(first.items[0].delivery_id).state, 'dispatching', 'nada gravado');
});

test('claim_next: o manifesto anuncia delivery.report_claim_next', () => {
  const manifest = discoveryManifest('https://smartme.example.test');
  assert.equal(manifest.delivery.report_claim_next, true);
});
