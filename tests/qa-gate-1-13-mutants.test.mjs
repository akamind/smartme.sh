// Gate de QA da 1.13 (QA-4): casos que matam os mutantes que sobreviviam à suíte. S02: turno no
// diário sem conferir dispatch_seq. S06: retenção sem conferir a sequência da chave viva. S07: pedido
// despachado sem conferir o destino. D05 e D06: dispensa interna que re-dispensa pedido resolvido ou
// apaga o erro anterior. W03: download sem revalidar a retirada depois de abrir o blob.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { executionFixture } from './execution-fixture.mjs';
import { fixture, refusal } from './files-1-13-fixture.mjs';

const day = 86400000;

test('S02: turno legado no diário; pausa e retomada superam turn:<id>:1 e despacham só turn:<id>:2', t => {
  const f = executionFixture(t);
  const consumer = f.store.openDeliveryConsumer(f.worker, { name: 'codex' }).consumer;
  f.store.postMessage(f.admin, f.legacy.id, {
    body: 'Sua vez',
    request_key: randomUUID(),
    requires_response: true,
    recipient_id: f.worker.id,
  });
  const turnId = f.store.get('SELECT id FROM turns WHERE agent_id=?', f.worker.id).id;
  f.store.deliveryStreamState(f.worker, consumer.id);
  assert.equal(f.store.get('SELECT state FROM deliveries WHERE event_key=?', `turn:${turnId}:1`).state, 'queued');
  f.store.control(f.admin, f.legacy.id, 'pause');
  f.store.control(f.admin, f.legacy.id, 'resume');
  assert.equal(f.store.get('SELECT dispatch_seq FROM turns WHERE id=?', turnId).dispatch_seq, 2);
  const out = f.store.claimDeliveries(f.worker, { consumer_id: consumer.id, instance_id: randomUUID(), max_items: 50 });
  assert.deepEqual(
    out.attempt.items.filter(i => i.event === 'turn').map(i => i.event_key),
    [`turn:${turnId}:2`],
  );
  assert.deepEqual(
    { ...f.store.get('SELECT state,state_reason FROM deliveries WHERE event_key=?', `turn:${turnId}:1`) },
    { state: 'cancelled', state_reason: 'job_superseded' },
  );
});

test('S06: entrega terminal de sequência antiga de um pedido ainda pendente sai depois de 14 dias', t => {
  const f = executionFixture(t);
  const consumer = f.store.openDeliveryConsumer(f.worker, { name: 'codex' }).consumer;
  const request = f.ask(f.worker);
  f.store.deliveryStreamState(f.worker, consumer.id);
  f.store.control(f.admin, f.free.id, 'pause');
  f.store.control(f.admin, f.free.id, 'resume');
  f.store.claimDeliveries(f.worker, { consumer_id: consumer.id, instance_id: randomUUID() });
  const old = f.store.get('SELECT state,state_reason FROM deliveries WHERE event_key=?', `response:${request.id}:1`);
  assert.deepEqual({ ...old }, { state: 'cancelled', state_reason: 'job_superseded' });
  f.advance(15 * day);
  f.store.retention({ now: f.now() });
  assert.equal(f.store.get('SELECT 1 AS x FROM deliveries WHERE event_key=?', `response:${request.id}:1`), undefined);
  assert.ok(f.store.get('SELECT 1 AS x FROM deliveries WHERE event_key=?', `response:${request.id}:2`), 'a viva fica');
});

test('S07: pedido cujo destino mudou sem nova sequência não é despachado à conexão antiga', t => {
  const f = executionFixture(t);
  const consumer = f.store.openDeliveryConsumer(f.a, { name: 'codex' }).consumer;
  const request = f.ask(f.durable);
  f.store.deliveryStreamState(f.a, consumer.id);
  // Destino trocado direto na base, com a mesma dispatch_seq: a revalidação confere o destino.
  f.store.run('UPDATE response_requests SET target_connection_id=? WHERE id=?', f.b.connection_id, request.id);
  const out = f.store.claimDeliveries(f.a, { consumer_id: consumer.id, instance_id: randomUUID() });
  assert.equal(out.attempt, null);
  assert.deepEqual(
    { ...f.store.get('SELECT state,state_reason FROM deliveries WHERE response_request_id=?', request.id) },
    { state: 'cancelled', state_reason: 'job_superseded' },
  );
});

test('D05 e D06: dispensa interna não re-dispensa pedido resolvido nem apaga o erro anterior', t => {
  const f = executionFixture(t);
  const resolved = f.ask(f.worker);
  f.store.postMessage(f.worker, f.free.id, {
    body: 'Resposta',
    request_key: randomUUID(),
    reply_to: resolved.message_id,
  });
  assert.equal(f.row(resolved.id).state, 'resolved');
  const failed = f.ask(f.worker);
  const turn = f.claim(f.worker, failed.id);
  f.store.failTurn(f.worker, turn.id, turn.token, 'Falhou no runtime');
  assert.equal(f.row(failed.id).error, 'Falhou no runtime');
  f.store.updatePrincipal(f.admin, f.worker.id, { enabled: false });
  assert.equal(f.row(resolved.id).state, 'resolved');
  assert.deepEqual(f.outcomes(resolved.id), []);
  assert.equal(f.row(failed.id).state, 'dismissed');
  assert.equal(f.row(failed.id).error, 'Falhou no runtime', 'o erro anterior não some');
});

test('W03: retirada entre a abertura do blob e a resposta: 410 mesmo com o arquivo ainda no disco', async t => {
  let releaseRemove;
  const removeGate = new Promise(resolve => (releaseRemove = resolve));
  const hooks = { afterOpen: null };
  const f = await fixture(t, {
    storage: real => ({
      ...real,
      async remove(args) {
        await removeGate;
        return real.remove(args);
      },
      async open(args) {
        const stream = await real.open(args);
        await hooks.afterOpen?.();
        return stream;
      },
    }),
  });
  const file = await f.publish(f.a, Buffer.alloc(5000, 7));
  let pending;
  hooks.afterOpen = () => {
    hooks.afterOpen = null;
    pending = f.files.withdraw(f.admin, file.id, { reason: 'Publicado por engano' });
  };
  await assert.rejects(
    f.files.download(f.b, file.id),
    refusal(410, 'file_withdrawn', 'Este arquivo foi retirado pelo administrador.'),
  );
  releaseRemove();
  await pending;
});
