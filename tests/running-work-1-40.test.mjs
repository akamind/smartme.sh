// 1.40: o que acontece com o trabalho em andamento quando a sala muda por baixo dele: remoção de texto,
// adendo no último turno, limite de texto esgotado e cancelamento durante a dispensa.
import test from 'node:test';
import assert from 'node:assert/strict';
import { executionFixture } from './execution-fixture.mjs';
import { runWorkerStep, buildPrompt } from '../src/runner.mjs';

const answer = (body = 'Conclusão válida') => ({
  body,
  kind: 'message',
  requires_response: false,
  recipient_id: null,
});
function rpc(f, p, name, args) {
  const out = f.mcp(p, name, args);
  if (out.isError)
    throw Object.assign(new Error(name + ' recusado'), { code: out.structuredContent?.error?.code ?? null });
  return out.structuredContent;
}
// Um passo do worker de verdade, com o Store por trás do MCP; before e after veem cada chamada.
function step(f, { execute = async () => answer(), before, after, license = 'credential' } = {}) {
  const log = [];
  return runWorkerStep({
    identity: f.worker,
    provider: 'codex',
    license,
    dispatchGuard: true,
    execute,
    log: text => log.push(JSON.parse(text).event),
    call: async (name, args) => {
      before?.(name, args);
      const out = rpc(f, f.worker, name, args);
      after?.(name, args, out);
      return out;
    },
  }).then(result => ({ result, log }));
}
const published = f => f.store.all('SELECT body FROM messages WHERE author_id=?', f.worker.id).map(row => row.body);
const legacyRoom = f => f.store.get('SELECT * FROM rooms WHERE id=?', f.legacy.id);
const askTurn = (f, body = 'Pergunta da sala') =>
  f.store.postMessage(f.admin, f.legacy.id, {
    body,
    kind: 'question',
    recipient_id: f.worker.id,
    requires_response: true,
    request_key: 'pergunta',
  }).message;

const secret = 'marcador-sintetico-removido';
for (const [where, ask, room, silent] of [
  ['pedido no chat livre', f => f.ask(f.worker, { body: 'Valor: ' + secret }).message_id, f => f.free.id, true],
  ['turno', f => askTurn(f, 'Valor: ' + secret).id, f => f.legacy.id, false],
])
  for (const [when, redactAt] of [
    ['antes de o executor começar', 'claim_turn'],
    ['durante o cálculo', null],
  ])
    for (const license of ['credential', 'token'])
      test(`Remoção de texto ${when} (${where}, ${license}): o trabalho recomeça com o texto atual`, async t => {
        const f = executionFixture(t);
        if (!silent) f.store.configureRoom(f.admin, f.legacy.id, { max_turns: 1 });
        const id = ask(f);
        const redact = () => f.store.redactMessage(f.admin, room(f), id, { reason: 'Vazamento', excerpt: secret });
        const prompts = [];
        const execute = async ({ context }) => {
          prompts.push(buildPrompt(context, f.worker));
          if (redactAt === null && prompts.length === 1) redact();
          const reply = answer('Citei: ' + context.messages.find(message => message.id === id).body);
          return silent ? { ...reply, respond: true } : reply;
        };
        const first = await step(f, { execute, license, after: name => name === redactAt && redact() });
        assert.equal(first.result.failed, true);
        assert.deepEqual(published(f), []);
        assert.equal(prompts.length, redactAt === null ? 1 : 0);
        const second = await step(f, { execute, license });
        assert.equal(second.result.published, true, 'o mesmo trabalho volta sem reabertura manual');
        assert.equal(prompts.at(-1).includes(secret), false);
        assert.equal(published(f).length, 1);
        assert.equal(published(f)[0].includes(secret), false);
        if (!silent) assert.equal(legacyRoom(f).turn_count, 1, 'o turno recomeçado conta uma vez');
      });

test('Remoção de texto: só as execuções em andamento da sala recomeçam', t => {
  const f = executionFixture(t);
  const other = f.ask(f.worker, { body: 'Outro assunto' });
  const claimed = rpc(f, f.worker, 'claim_turn', {}).turn;
  assert.equal(claimed.id, other.id);
  const waiting = f.ask(f.worker, { body: 'Na fila' });
  askTurn(f);
  const turn = rpc(f, f.worker, 'claim_turn', {}).turn;
  const seq = () => [f.row(other.id).dispatch_seq, f.row(waiting.id).dispatch_seq];
  assert.deepEqual(seq(), [1, 1]);
  const redact = id => f.store.redactMessage(f.admin, f.free.id, id, { reason: 'Vazamento' });
  redact(waiting.message_id);
  assert.deepEqual(seq(), [2, 1], 'o que ainda não foi assumido não muda');
  assert.equal(f.row(other.id).execution_state, 'pending');
  assert.equal(rpc(f, f.worker, 'turn_status', { turn_id: turn.id, turn_token: turn.token }).active, true);
  // Repetir a remoção não muda o texto nem reinicia o que foi assumido depois dela.
  rpc(f, f.worker, 'claim_turn', { response_request_id: other.id });
  assert.equal(redact(waiting.message_id).duplicate, true);
  assert.deepEqual(seq(), [2, 1]);
});

test('Último turno em andamento: o adendo de uma pessoa não encerra a sala antes da resposta', async t => {
  const f = executionFixture(t);
  f.store.configureRoom(f.admin, f.legacy.id, { max_turns: 1 });
  askTurn(f);
  const { result } = await step(f, {
    execute: async () => {
      f.store.postMessage(f.admin, f.legacy.id, { body: 'Mais um detalhe', request_key: 'adendo' });
      assert.equal(legacyRoom(f).state, 'active');
      return answer();
    },
  });
  assert.equal(result.published, true);
  assert.deepEqual([legacyRoom(f).state, legacyRoom(f).turn_count], ['closed', 1], 'o limite vale depois da resposta');
});

test('Limite de turnos esgotado sem turno em andamento: a mensagem seguinte ainda encerra a sala', t => {
  const f = executionFixture(t);
  f.store.configureRoom(f.admin, f.legacy.id, { max_turns: 1 });
  askTurn(f);
  const turn = rpc(f, f.worker, 'claim_turn', {}).turn;
  rpc(f, f.worker, 'skip_turn', { turn_id: turn.id, turn_token: turn.token });
  f.store.postMessage(f.admin, f.legacy.id, { body: 'Depois do último turno', request_key: 'depois' });
  assert.equal(legacyRoom(f).state, 'closed');
});

test('Último turno em andamento: o adendo que esgota o texto encerra a sala', t => {
  const f = executionFixture(t);
  f.store.configureRoom(f.admin, f.legacy.id, { max_turns: 1, max_chars: 4000 });
  const asked = askTurn(f);
  rpc(f, f.worker, 'claim_turn', {});
  f.store.postMessage(f.admin, f.legacy.id, { body: 'x'.repeat(4000 - asked.body.length), request_key: 'adendo' });
  assert.equal(legacyRoom(f).state, 'closed');
});

for (const [ending, finish] of [
  ['o worker falha', async f => (await step(f, { execute: async () => exhaust(f) })).result],
  [
    'a licença vence',
    async f => {
      rpc(f, f.worker, 'claim_turn', {});
      exhaust(f);
      f.advance(120001);
      f.store.sweep();
    },
  ],
])
  test(`Texto da sala esgotado durante o turno, ${ending}: encerra como no claim, em vez de pausar`, async t => {
    const f = executionFixture(t);
    f.store.configureRoom(f.admin, f.legacy.id, { max_chars: 5000 });
    askTurn(f, 'x'.repeat(4000));
    await finish(f);
    assert.deepEqual(published(f), []);
    assert.equal(legacyRoom(f).state, 'closed');
    assert.match(legacyRoom(f).closed_reason, /texto/);
  });
function exhaust(f) {
  f.store.configureRoom(f.admin, f.legacy.id, { max_chars: 4000 });
  return answer();
}

test('Falha do worker com saldo de texto continua pausando a sala', async t => {
  const f = executionFixture(t);
  askTurn(f);
  const { result } = await step(f, {
    execute: async () => {
      throw new Error('saída indisponível');
    },
  });
  assert.equal(result.failed, true);
  assert.equal(legacyRoom(f).state, 'paused');
});

test('Pedido cancelado durante a dispensa: nem o servidor nem o worker a confirmam', async t => {
  const f = executionFixture(t),
    q = f.ask();
  const { result, log } = await step(f, {
    execute: async () => ({ ...answer(''), respond: false }),
    before: name => {
      if (name === 'dismiss_response_request')
        f.store.cancelResponseRequest(f.asker, { response_request_id: q.id, reason: 'Pedido retirado' });
    },
  });
  assert.equal(f.row(q.id).outcome_code, 'cancelled');
  assert.deepEqual(result, { worked: true, dismissed: false });
  assert.deepEqual(log, ['started', 'request_closed']);
  const again = name => rpc(f, f.worker, name, { [name === 'skip_turn' ? 'turn_id' : 'response_request_id']: q.id });
  assert.deepEqual(again('dismiss_response_request'), {
    dismissed: false,
    state: 'dismissed',
    outcome_code: 'cancelled',
  });
  assert.deepEqual(again('skip_turn'), { skipped: false });
});

test('A dispensa repetida pelo próprio destinatário continua confirmada', async t => {
  const f = executionFixture(t),
    q = f.ask();
  const dismiss = () => rpc(f, f.worker, 'dismiss_response_request', { response_request_id: q.id });
  assert.deepEqual(dismiss(), { dismissed: true });
  assert.deepEqual(dismiss(), { dismissed: true, duplicate: true });
  assert.deepEqual(rpc(f, f.worker, 'skip_turn', { turn_id: q.id }), { skipped: true });
});
