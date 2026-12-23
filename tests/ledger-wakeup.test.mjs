// O intervalo SSE do fixture é manual e não é acionado nestes testes: só o aviso após o commit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';
import { ledgerSetup, Response } from './ledger-harness.mjs';

// Timers de mesma duração disparam na ordem em que foram criados: criada depois da mudança, esta
// espera termina sempre depois do aviso, mesmo com a máquina lenta.
const flushed = f => sleep(f.store.deliverySignals.windowMs);

const open = (f, c, response) => f.stream(f.agent.token, '?protocol=3&consumer=' + c.id, response);
const counts = stream => stream.data('delivery_ready').map(frame => frame.queued);
const mention = f => f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });

test('o fluxo 3 acorda após o commit e reúne mudanças sem transmitir conteúdo', async t => {
  const f = ledgerSetup(t),
    c = f.open(),
    stream = await open(f, c);
  mention(f);
  mention(f);
  assert.deepEqual(counts(stream), []);
  await flushed(f);
  assert.deepEqual(counts(stream), [2]);
  assert.equal(stream.frames().filter(x => x.comment === 'heartbeat').length, 1);
  assert(!stream.res.output.includes(f.free.id));
  const { attempt } = f.claim(c);
  assert.equal(attempt.items.length, 2);
});

test('o próximo lote de mesmo tamanho acorda o receptor mesmo entre dois ticks', async t => {
  const f = ledgerSetup(t),
    c = f.open(),
    stream = await open(f, c);
  mention(f);
  await flushed(f);
  const { attempt } = f.claim(c);
  f.report(attempt, 'accepted', { evidence: 'local_write' });
  mention(f);
  await flushed(f);
  assert.deepEqual(counts(stream), [1, 1]);
  assert.equal(f.claim(c).attempt.items.length, 1);
});

test('o rollback não desperta o receptor e não cancela o aviso de um commit anterior', async t => {
  const f = ledgerSetup(t),
    c = f.open(),
    stream = await open(f, c);
  const states = t.mock.method(f.store, 'deliveryStreamState');
  const undo = () =>
    assert.throws(
      () =>
        f.store.tx(() => {
          f.store.event(f.free.id, 'message');
          throw new Error('desfazer');
        }),
      /desfazer/,
    );
  undo();
  await flushed(f);
  assert.equal(states.mock.callCount(), 0);
  mention(f);
  undo();
  await flushed(f);
  assert.equal(states.mock.callCount(), 1);
  assert.deepEqual(counts(stream), [1]);
});

test('o fluxo 3 revalida acesso antes do aviso e cessa as releituras ao fechar', async t => {
  const f = ledgerSetup(t),
    c = f.open(),
    stream = await open(f, c);
  mention(f);
  f.store.setMember(f.admin, f.free.id, f.agent.id, 'removed');
  await flushed(f);
  assert.deepEqual(counts(stream), []);
  stream.res.destroy();
  await flushed(f);
  const states = t.mock.method(f.store, 'deliveryStreamState');
  f.dm(f.helper, f.agent);
  await flushed(f);
  assert.equal(states.mock.callCount(), 0);
});

test('o aviso de mensagem direta respeita o filtro do consumidor e alcança o destinatário', async t => {
  const f = ledgerSetup(t);
  const c = f.open(),
    d = f.open(f.agent, { filters: { events: ['mention'] } });
  const stream = await open(f, c),
    filtered = await open(f, d);
  f.dm(f.helper, f.agent);
  await flushed(f);
  assert.deepEqual(counts(stream), [1]);
  assert.deepEqual(counts(filtered), []);
});

test('o fluxo 3 recupera mudanças durante a contrapressão sem esperar outro intervalo', async t => {
  const f = ledgerSetup(t),
    c = f.open();
  let blocked = true;
  const response = new Response({ blockOn: chunk => blocked && chunk.includes('event: delivery_ready') });
  const stream = await open(f, c, response);
  mention(f);
  await flushed(f);
  assert.deepEqual(counts(stream), [1]);
  mention(f);
  await flushed(f);
  assert.deepEqual(counts(stream), [1]);
  blocked = false;
  response.emit('drain');
  await flushed(f);
  assert.deepEqual(counts(stream), [1, 2]);
});

test('dois fluxos do mesmo consumidor distinguem lotes mesmo quando o primeiro já gravou a fila', async t => {
  const f = ledgerSetup(t),
    c = f.open();
  mention(f);
  const { attempt } = f.claim(c);
  f.report(attempt, 'not_sent', { error_code: 'runtime_unavailable' });
  f.advance(6000);
  const a = await open(f, c),
    b = await open(f, c);
  for (let i = 0; i < 2; i++) {
    f.advance(6000);
    const request = f.ask(f.helper, f.free, f.agent);
    await flushed(f);
    const { attempt: one } = f.claim(c, f.agent, { max_items: 1 });
    assert.equal(one.items[0].response_request_id, request.id);
    f.report(one, 'accepted', { evidence: 'local_write' });
  }
  for (const stream of [a, b]) {
    assert.deepEqual(counts(stream), [0, 1, 1]);
    assert.deepEqual(
      stream.data('delivery_ready').map(frame => frame.retry_due),
      [1, 1, 1],
    );
  }
});

test('mudanças em voltas seguidas do laço, dentro da janela, custam uma releitura por fluxo', async t => {
  const f = ledgerSetup(t),
    c = f.open(),
    stream = await open(f, c),
    { windowMs } = f.store.deliverySignals;
  const states = t.mock.method(f.store, 'deliveryStreamState');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (let i = 0; i < 3; i++) {
    mention(f);
    await setImmediate();
  }
  t.mock.timers.tick(windowMs - 1);
  await setImmediate();
  assert.equal(states.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(states.mock.callCount(), 1);
  assert.deepEqual(counts(stream), [3]);
  // A mudança seguinte abre outra janela.
  mention(f);
  t.mock.timers.tick(windowMs);
  await setImmediate();
  assert.equal(states.mock.callCount(), 2);
  assert.deepEqual(counts(stream), [3, 4]);
});

test('aviso numa sala pausada não conta como pronto, e a retomada acorda o receptor', async t => {
  const f = ledgerSetup(t),
    c = f.open(),
    second = f.room('Segunda', [f.agent.id, f.helper.id]);
  // Uma retentativa futura mantém iguais a data mais antiga e a próxima espera.
  mention(f);
  f.report(f.claim(c).attempt, 'not_sent', { error_code: 'runtime_unavailable' });
  const stream = await open(f, c);
  const waiting = f.post(f.helper, second, { mentions: [f.agent.id], notify: 'mentioned' }).message;
  f.store.control(f.admin, second.id, 'pause');
  await flushed(f);
  await stream.tick();
  assert.deepEqual(counts(stream), [0]);
  assert.equal(f.claim(c).reason, 'empty');
  f.store.control(f.admin, second.id, 'resume');
  await stream.tick();
  assert.deepEqual(counts(stream), [0, 1]);
  assert.equal(f.claim(c).attempt.items[0].message_id, waiting.id);
});

test('a chave do sinal é a mesma antes e depois da gravação, com um aviso de sala pausada por último', t => {
  const f = ledgerSetup(t),
    c = f.open(),
    second = f.room('Segunda', [f.agent.id, f.helper.id]),
    state = materialize => f.store.deliveryStreamState(f.agent, c.id, { materialize });
  const ready = mention(f).message;
  f.post(f.helper, second, { mentions: [f.agent.id], notify: 'mentioned' });
  f.store.control(f.admin, second.id, 'pause');
  const before = state(false),
    after = state(true);
  assert.deepEqual([before.ready.queued, before.queued_key], [1, 'message:' + ready.id]);
  assert.deepEqual([after.ready.queued, after.queued_key], [1, before.queued_key]);
});
