// 1.40: report_delivery_attempt com not_sent_ids. Num envio sem resposta conclusiva, só o que saiu fica
// uncertain; o que o receptor sabe que não saiu volta à fila, sem decisão manual.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ledgerSetup } from './ledger-harness.mjs';
import { discoveryManifest } from '../src/discovery.mjs';

function attemptOf(t, n) {
  const f = ledgerSetup(t),
    consumer = f.open();
  for (let i = 0; i < n; i++) f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const { attempt } = f.claim(consumer, f.agent, { max_items: n });
  const ids = attempt.items.map(item => item.delivery_id);
  return { f, consumer, attempt, ids, states: () => ids.map(id => f.row(id).state) };
}

test('not_sent_ids: aceito, incerto e não enviado no mesmo relato, repetível', t => {
  const { f, consumer, attempt, ids, states } = attemptOf(t, 3);
  const args = { accepted_ids: [ids[0]], evidence: 'local_write', not_sent_ids: [ids[2]], error_code: 'timeout' };
  f.report(attempt, 'uncertain', args);
  assert.deepEqual(states(), ['accepted', 'uncertain', 'retry_wait']);
  assert.equal(f.row(ids[2]).next_attempt_at - f.now(), 5000, 'a espera de um adiamento');
  assert.equal(f.report(attempt, 'uncertain', args).duplicate, true);
  // O mesmo relato sem a lista diz outra coisa: não é repetição.
  const { not_sent_ids: _omitted, accepted_ids: _accepted, evidence: _evidence, ...rest } = args;
  assert.throws(() => f.report(attempt, 'uncertain', rest), { code: 'attempt_already_reported' });
  f.advance(5000);
  assert.deepEqual(
    f.claim(consumer).attempt.items.map(item => item.delivery_id),
    [ids[2]],
  );
});

test('not_sent_ids: relato repetido com outra divisão entre incerto e não enviado é recusado', t => {
  const { f, attempt, ids } = attemptOf(t, 2);
  f.report(attempt, 'uncertain', { not_sent_ids: [ids[1]] });
  assert.throws(() => f.report(attempt, 'uncertain', { not_sent_ids: [ids[0]] }), { code: 'attempt_already_reported' });
  assert.throws(() => f.report(attempt, 'uncertain'), { code: 'attempt_already_reported' });
  assert.equal(f.report(attempt, 'uncertain', { not_sent_ids: [ids[1]] }).duplicate, true);
});

test('not_sent_ids: com itens aceitos, a repetição que muda a divisão dos demais também é recusada', t => {
  const { f, attempt, ids, states } = attemptOf(t, 5);
  const [a, b, x, y, z] = ids;
  const args = { accepted_ids: [a, b], evidence: 'local_write', error_code: 'timeout' };
  f.report(attempt, 'uncertain', { ...args, not_sent_ids: [x, y] });
  const before = states();
  assert.equal(f.report(attempt, 'uncertain', { ...args, accepted_ids: [b, a], not_sent_ids: [y, x] }).duplicate, true);
  // Sem o código de erro, a divisão é a mesma: a repetição a partir do diário local pode não tê-lo.
  const { error_code: _code, ...bare } = args;
  assert.equal(f.report(attempt, 'uncertain', { ...bare, not_sent_ids: [x, y] }).duplicate, true);
  for (const changed of [{ not_sent_ids: [z, y] }, {}, { accepted_ids: [a], not_sent_ids: [x, y] }])
    assert.throws(() => f.report(attempt, 'uncertain', { ...args, ...changed }), { code: 'attempt_already_reported' });
  assert.deepEqual(states(), before);
});

test('not_sent_ids: o aceite tardio continua repetível', t => {
  const { f, attempt, ids, states } = attemptOf(t, 3);
  const [a, b, c] = ids;
  f.report(attempt, 'uncertain', { not_sent_ids: [c] });
  const late = { accepted_ids: [a], evidence: 'local_write', not_sent_ids: [b, c] };
  assert.notEqual(f.report(attempt, 'uncertain', late).duplicate, true);
  assert.equal(f.report(attempt, 'uncertain', late).duplicate, true);
  assert.deepEqual(states(), ['accepted', 'uncertain', 'retry_wait']);
});

test('not_sent_ids: só com uncertain, só da tentativa e nunca um item aceito', t => {
  const { f, attempt, ids, states } = attemptOf(t, 2);
  const outside = '00000000-0000-4000-8000-000000000000';
  for (const [outcome, extra] of [
    ['not_sent', { not_sent_ids: [ids[0]], error_code: 'other' }],
    ['accepted', { not_sent_ids: [ids[0]], evidence: 'local_write' }],
    ['uncertain', { not_sent_ids: [outside] }],
    ['uncertain', { not_sent_ids: [ids[0]], accepted_ids: [ids[0]], evidence: 'local_write' }],
    ['uncertain', { not_sent_ids: 'todos' }],
    ['uncertain', { not_sent_ids: ['não é uuid'] }],
  ])
    assert.throws(() => f.report(attempt, outcome, extra), { status: 400 }, JSON.stringify(extra));
  assert.deepEqual(states(), ['dispatching', 'dispatching'], 'nada gravado');
});

test('not_sent_ids: depois do prazo, o item continua incerto', t => {
  const { f, attempt, ids, states } = attemptOf(t, 2);
  f.advance(3600000);
  f.report(attempt, 'uncertain', { not_sent_ids: ids });
  assert.deepEqual(states(), ['uncertain', 'uncertain']);
});

test('not_sent_ids: o manifesto anuncia delivery.report_not_sent_ids', () => {
  assert.equal(discoveryManifest('https://smartme.example.test').delivery.report_not_sent_ids, true);
});
