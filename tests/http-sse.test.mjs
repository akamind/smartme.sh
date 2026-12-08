// Escrita SSE compartilhada (src/http/sse.mjs) com Writable de highWaterMark 1: sem
// contrapressão, depois de drain, em close/erro e com prazo esgotado.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { sseFrame, sseWriter } from '../src/http/sse.mjs';

// deferred: o callback de _write fica pendente até release(); assim write() → false.
function writable({ deferred = false } = {}) {
  let pending = null;
  const res = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, callback) {
      res.output += chunk.toString();
      if (deferred) pending = callback;
      else callback();
    },
  });
  res.output = '';
  res.release = () => pending?.();
  return res;
}
function writer(res, { drainTimeoutMs = 1000 } = {}) {
  const state = { ended: false, stops: 0 };
  const send = sseWriter(res, {
    isEnded: () => state.ended,
    stop: () => {
      state.stops++;
      state.ended = true;
    },
    drainTimeoutMs,
  });
  return { send, state };
}
const listeners = res => ['drain', 'close', 'error'].map(event => res.listenerCount(event));

test('sseFrame mantém o formato: id opcional, event e data JSON', () => {
  assert.equal(sseFrame('cursor', { after_id: 3 }, 3), 'id: 3\nevent: cursor\ndata: {"after_id":3}\n\n');
  assert.equal(sseFrame('notification', { key: 'a' }), 'event: notification\ndata: {"key":"a"}\n\n');
});

test('sem contrapressão o frame é aceito na hora (true)', async () => {
  const res = writable(),
    { send, state } = writer(res);
  assert.equal(await send('a\n\n'), true);
  assert.equal(await send('b\n\n'), true);
  assert.equal(res.output, 'a\n\nb\n\n');
  assert.equal(state.stops, 0);
});

test("write() → false espera drain e resolve 'drained'; nada mais sai antes do drain", async () => {
  const res = writable({ deferred: true }),
    { send, state } = writer(res);
  let settled = false;
  const pending = send('frame\n\n').then(value => ((settled = true), value));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, 'ainda esperando o consumidor');
  assert.deepEqual(listeners(res), [1, 1, 1]);
  res.release();
  assert.equal(await pending, 'drained');
  assert.deepEqual(listeners(res), [0, 0, 0], 'a espera não deixa ouvintes pendurados');
  assert.equal(state.stops, 0);
});

test('close ou erro durante a espera resolvem false sem chamar stop', async () => {
  for (const ending of ['close', 'error']) {
    const res = writable({ deferred: true }),
      { send, state } = writer(res),
      pending = send('frame\n\n');
    await new Promise(resolve => setImmediate(resolve));
    if (ending === 'close') res.destroy();
    else res.destroy(new Error('consumidor caiu'));
    assert.equal(await pending, false, ending);
    assert.equal(state.stops, 0, ending);
    assert.equal(await send('depois\n\n'), false, ending + ': fluxo destruído não aceita mais frames');
  }
});

test('prazo de drain esgotado chama stop e resolve false', async () => {
  const res = writable({ deferred: true }),
    { send, state } = writer(res, { drainTimeoutMs: 20 });
  assert.equal(await send('frame\n\n'), false);
  assert.equal(state.stops, 1);
  assert.deepEqual(listeners(res), [0, 0, 0]);
  assert.equal(await send('depois\n\n'), false, 'fluxo encerrado não escreve');
  assert.equal(res.output, 'frame\n\n');
});

test('fluxo já encerrado (isEnded ou writableEnded) não escreve e resolve false', async () => {
  const res = writable(),
    { send, state } = writer(res);
  state.ended = true;
  assert.equal(await send('x\n\n'), false);
  const other = writable(),
    second = writer(other);
  other.end();
  assert.equal(await second.send('x\n\n'), false);
  assert.equal(res.output + other.output, '');
});

test('drain que chega com o fluxo já encerrado resolve false, não drained', async () => {
  const res = writable({ deferred: true }),
    { send, state } = writer(res),
    pending = send('frame\n\n');
  await new Promise(resolve => setImmediate(resolve));
  state.ended = true;
  res.release();
  assert.equal(await pending, false);
});
