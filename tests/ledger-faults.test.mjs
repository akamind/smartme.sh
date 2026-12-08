// Diário de entregas (1.13) sob falha injetada e concorrência, trazidas do gate de QA (QA-4): queda
// no meio do claim e do relato desfaz tudo, disco cheio (SQLITE_FULL) não deixa nada parcial, dois
// receptores no mesmo consumidor nunca dividem itens, e o índice parcial impede uma segunda tentativa
// aberta até por SQL. Store em memória com relógio controlado (tests/ledger-harness.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ledgerSetup as setup } from './ledger-harness.mjs';
import { refusal } from './execution-fixture.mjs';

const mention = (f, extra = {}) => f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned', ...extra });
const ids = out => out.attempt.items.map(i => i.delivery_id);
const snapshot = f => ({
  deliveries: f.store.all('SELECT id,state,attempts,state_reason FROM deliveries ORDER BY rowid').map(r => ({ ...r })),
  attempts: f.store.all('SELECT id,state,outcome FROM delivery_attempts ORDER BY rowid').map(r => ({ ...r })),
  transitions: f.store.get('SELECT COUNT(*) AS n FROM delivery_transitions').n,
  cursors: f.store
    .all('SELECT room_after_id,private_after_id,outcome_after_id FROM delivery_consumers')
    .map(r => ({ ...r })),
});
function failOn(t, f, prefix, nth = 1) {
  const run = f.store.run.bind(f.store);
  let seen = 0;
  const m = t.mock.method(f.store, 'run', (sql, ...args) => {
    if (sql.trimStart().startsWith(prefix) && ++seen === nth) throw new Error('queda injetada: ' + prefix);
    return run(sql, ...args);
  });
  return () => m.mock.restore();
}

// Falha injetada no claim (materialização, cursor, tentativa e itens) e no relato.
for (const [label, prefix, nth] of [
  ['na 2ª entrega materializada', 'INSERT INTO deliveries', 2],
  ['no checkpoint do cursor', 'UPDATE delivery_consumers SET room_after_id', 1],
  ['depois da materialização, na tentativa', 'INSERT INTO delivery_attempts', 1],
  ['no 2º item da tentativa', 'INSERT INTO delivery_attempt_items', 2],
  ['no registro de last_claim_at', 'UPDATE delivery_consumers SET last_claim_at', 1],
]) {
  test(`claim: queda ${label} desfaz tudo; o claim seguinte é o mesmo de uma base sem queda`, async t => {
    const f = setup(t);
    const consumer = f.open();
    for (let i = 0; i < 3; i++) mention(f);
    const before = snapshot(f);
    const restore = failOn(t, f, prefix, nth);
    assert.throws(() => f.claim(consumer), /queda injetada/);
    restore();
    assert.equal(f.store.db.isTransaction, false);
    assert.deepEqual(snapshot(f), before, 'nada parcial: sem entrega, tentativa, transição ou cursor');
    const out = f.claim(consumer);
    assert.equal(out.attempt.items.length, 3);
    assert.ok(out.attempt.items.every(i => i.attempts === 1));
    for (const id of ids(out))
      assert.deepEqual(
        f.transitions(id).map(x => [x.from_state, x.to_state]),
        [['queued', 'dispatching']],
      );
  });
}
for (const [label, prefix] of [
  ['no 1º item movido', 'UPDATE deliveries SET state=?'],
  ['na transição do relato', 'INSERT INTO delivery_transitions'],
  ['no fechamento da tentativa', "UPDATE delivery_attempts SET state='reported'"],
]) {
  test(`relato: queda ${label} deixa a tentativa aberta e em voo; o mesmo relato repetido fecha`, async t => {
    const f = setup(t);
    const consumer = f.open();
    for (let i = 0; i < 3; i++) mention(f);
    const out = f.claim(consumer);
    const before = snapshot(f);
    const restore = failOn(t, f, prefix);
    assert.throws(
      () => f.report(out.attempt, 'accepted', { evidence: 'runtime_ack', receipt: 'r-1' }),
      /queda injetada/,
    );
    restore();
    assert.deepEqual(snapshot(f), before);
    const again = f.report(out.attempt, 'accepted', { evidence: 'runtime_ack', receipt: 'r-1' });
    assert.deepEqual(
      again.deliveries.map(d => d.state),
      ['accepted', 'accepted', 'accepted'],
    );
    assert.equal(again.duplicate, undefined);
    const dup = f.report(out.attempt, 'accepted', { evidence: 'runtime_ack', receipt: 'r-1' });
    assert.equal(dup.duplicate, true);
  });
}

// SQLITE_FULL no claim e no relato (o da materialização fica em ledger-criterios-v1-1.test.mjs).
test('disco cheio no relato: SQLITE_FULL original, nada muda, e o relato repetido depois do espaço aceita', async t => {
  const f = setup(t);
  const consumer = f.open();
  for (let i = 0; i < 50; i++) mention(f);
  const out = f.claim(consumer, f.agent, { max_items: 50 });
  assert.equal(out.attempt.items.length, 50);
  const before = snapshot(f);
  f.store.db.exec(`PRAGMA max_page_count=${f.store.get('PRAGMA page_count').page_count}`);
  const receipt = 'R'.repeat(200);
  assert.throws(
    () => f.report(out.attempt, 'accepted', { evidence: 'runtime_ack', receipt }),
    e => /full/i.test(e.message) && !/no transaction/i.test(e.message),
  );
  assert.equal(f.store.db.isTransaction, false);
  assert.deepEqual(snapshot(f), before);
  f.store.db.exec('PRAGMA max_page_count=1073741823');
  const ok = f.report(out.attempt, 'accepted', { evidence: 'runtime_ack', receipt });
  assert.equal(ok.deliveries.filter(d => d.state === 'accepted').length, 50);
});
test('disco cheio no claim (tentativa e 50 itens): nada em dispatching sem tentativa', async t => {
  const f = setup(t);
  const consumer = f.open();
  for (let i = 0; i < 50; i++) mention(f, { body: 'y'.repeat(1500) });
  // Materializa sem despachar (lista expira, não materializa; o tick do p3 materializa):
  f.store.deliveryStreamState(f.agent, consumer.id);
  const before = snapshot(f);
  assert.equal(before.deliveries.length, 50);
  f.store.db.exec(`PRAGMA max_page_count=${f.store.get('PRAGMA page_count').page_count}`);
  let threw = null;
  try {
    f.claim(consumer, f.agent, { max_items: 50 });
  } catch (error) {
    threw = error;
  }
  f.store.db.exec('PRAGMA max_page_count=1073741823');
  if (threw) {
    assert.match(threw.message, /full/i);
    assert.deepEqual(snapshot(f), before);
  } else t.diagnostic('claim coube nas páginas livres (sem SQLITE_FULL)');
  const open = f.store.get("SELECT COUNT(*) AS n FROM deliveries WHERE state='dispatching'").n,
    items = f.store.get('SELECT COUNT(*) AS n FROM delivery_attempt_items').n;
  assert.equal(open, items);
});

// Concorrência no mesmo consumidor.
test('dois receptores: B espera attempt_open; A suspenso vence; B nunca recebe itens de A; relatos tardios de A', async t => {
  const f = setup(t);
  const consumer = f.open();
  for (let i = 0; i < 4; i++) mention(f);
  const A = randomUUID(),
    B = randomUUID();
  const claimAs = (instance, extra = {}) =>
    f.store.claimDeliveries(f.agent, { consumer_id: consumer.id, instance_id: instance, lease_ms: 10000, ...extra });
  const a = claimAs(A, { max_items: 2 });
  assert.equal(a.attempt.items.length, 2);
  const waitB = claimAs(B);
  assert.deepEqual([waitB.attempt, waitB.reason, waitB.retry_after_ms], [null, 'attempt_open', 10000]);
  // B tenta relatar a tentativa de A (mesma credencial, outra instância): 403.
  assert.deepEqual(
    refusal(() =>
      f.store.reportDeliveryAttempt(f.agent, {
        attempt_id: a.attempt.id,
        instance_id: B,
        outcome: 'not_sent',
        error_code: 'other',
      }),
    ).slice(0, 1),
    [403],
  );
  f.advance(10000);
  const b = claimAs(B, { max_items: 50 });
  const aIds = new Set(ids(a));
  assert.ok(b.attempt, 'B assume o restante');
  assert.ok(
    ids(b).every(id => !aIds.has(id)),
    'nenhum item de A redespachado',
  );
  for (const id of aIds) {
    assert.deepEqual([f.row(id).state, f.row(id).state_reason], ['uncertain', 'lease_expired']);
    assert.equal(f.transitions(id).filter(x => x.to_state === 'dispatching').length, 1, 'um só despacho');
  }
  // A volta: relato not_sent tardio só registra; aceite tardio com evidência leva a accepted (late_ack).
  const lateNot = f.store.reportDeliveryAttempt(f.agent, {
    attempt_id: a.attempt.id,
    instance_id: A,
    outcome: 'not_sent',
    error_code: 'timeout',
  });
  assert.deepEqual([lateNot.attempt.state, lateNot.attempt.late], ['reported', true]);
  for (const id of aIds) assert.equal(f.row(id).state, 'uncertain');
  const lateAck = f.store.reportDeliveryAttempt(f.agent, {
    attempt_id: a.attempt.id,
    instance_id: A,
    outcome: 'accepted',
    evidence: 'runtime_ack',
  });
  assert.deepEqual(
    lateAck.deliveries.map(d => d.state),
    ['accepted', 'accepted'],
  );
  for (const id of aIds) assert.equal(f.row(id).state_reason, 'late_ack');
  // E depois disso, nenhum relato rebaixa: uncertain tardio é recusado ou duplicado, sem mudar o estado.
  try {
    f.store.reportDeliveryAttempt(f.agent, { attempt_id: a.attempt.id, instance_id: A, outcome: 'uncertain' });
  } catch (error) {
    assert.equal(error.status, 409);
  }
  for (const id of aIds) assert.equal(f.row(id).state, 'accepted');
  // B relata normalmente.
  const rb = f.store.reportDeliveryAttempt(f.agent, {
    attempt_id: b.attempt.id,
    instance_id: B,
    outcome: 'accepted',
    evidence: 'runtime_ack',
  });
  assert.ok(rb.deliveries.every(d => d.state === 'accepted'));
});
test('índice parcial: segunda tentativa aberta no mesmo consumidor é impossível mesmo por SQL', async t => {
  const f = setup(t);
  const consumer = f.open();
  mention(f);
  f.claim(consumer);
  assert.throws(
    () =>
      f.store.run(
        "INSERT INTO delivery_attempts(id,consumer_id,holder_key,instance_id,state,item_count,started_at,lease_expires_at) VALUES(?,?,?,?,'open',1,1,2)",
        randomUUID(),
        consumer.id,
        'x',
        randomUUID(),
      ),
    /UNIQUE/,
  );
});
