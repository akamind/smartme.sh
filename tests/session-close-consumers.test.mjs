// F2 do gate da 1.13.2: close_session de uma identidade de sessão (disconnect do modo sob demanda e fim
// do launch) para os consumidores dela sem conexão, na mesma transação, pelo stopConsumer da 1.13.1:
// motivo connection_closed, fila cancelada (consumer_stopped) e a tentativa aberta vencida na hora, com
// os itens em voo uncertain. A desativação pelo administrador continua sem parar nada (Reativar devolve
// o mesmo token e o receptor volta ao mesmo consumidor; ver tests/ledger-1-13-1.test.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ledgerSetup as setup } from './ledger-harness.mjs';

test('close_session: os consumidores sem conexão da sessão param (connection_closed), com fila e tentativa encerradas', async t => {
  const f = setup(t);
  const closing = f.sessionAgent('Encerrada', { session_id: randomUUID() }),
    other = f.sessionAgent('Outra');
  for (const p of [closing, other]) f.store.setMember(f.admin, f.free.id, p.id, 'speaker');
  const channel = f.open(closing, { name: 'claude-channel', kind: 'claude_channel' }),
    idle = f.open(closing),
    stopped = f.open(closing),
    untouched = f.open(other);
  f.store.stopDeliveryConsumer(closing, { consumer_id: stopped.id, reason: 'user' });
  const stoppedBefore = f.consumerRow(stopped);
  for (let i = 0; i < 2; i++) f.post(f.helper, f.free, { mentions: [closing.id, other.id], notify: 'mentioned' });
  // Um item em voo e outro na fila no canal; o outro consumidor da sessão só materializa a fila.
  const { attempt } = f.claim(channel, closing, { max_items: 1, lease_ms: 600000 });
  assert.equal(f.claim(idle, closing, { max_items: 1, lease_ms: 600000 }).attempt.items.length, 1);
  f.report(
    f.store.get("SELECT * FROM delivery_attempts WHERE consumer_id=? AND state='open'", idle.id),
    'not_sent',
    {
      error_code: 'delivery_deferred',
    },
    closing,
  );
  const flying = attempt.items[0].delivery_id,
    queued = f.rows(channel).find(row => row.id !== flying).id;
  assert.deepEqual([f.row(flying).state, f.row(queued).state], ['dispatching', 'queued']);
  assert(f.rows(idle).some(row => row.state === 'retry_wait'));
  const activeBefore = f.store.deliveryStats().consumers.active;
  f.advance(1000);
  assert.deepEqual(f.store.closeSession(closing), { closed: true });
  const at = f.now();
  for (const consumer of [channel, idle])
    assert.deepEqual(
      (({ state, stop_reason: reason, stopped_at: when }) => [state, reason, when])(f.consumerRow(consumer)),
      ['stopped', 'connection_closed', at],
    );
  assert.deepEqual(f.consumerRow(stopped), stoppedBefore, 'o consumidor já parado fica como estava');
  assert.equal(f.consumerRow(untouched).state, 'active', 'consumidor de outra identidade não muda');
  assert.equal(f.store.deliveryStats().consumers.active, activeBefore - 2);
  // A tentativa aberta vence na hora: o item em voo fica uncertain, sem esperar o prazo de 10 min.
  assert.deepEqual([f.row(flying).state, f.row(flying).state_reason], ['uncertain', 'consumer_stopped']);
  assert.deepEqual(f.transitions(flying).at(-1), {
    from_state: 'dispatching',
    to_state: 'uncertain',
    reason: 'consumer_stopped',
    attempt_id: attempt.id,
    actor_id: null,
  });
  assert.equal(f.store.get('SELECT state FROM delivery_attempts WHERE id=?', attempt.id).state, 'expired');
  // A fila e a espera saem canceladas (consumer_stopped) e podem ser podadas em 24 h.
  assert.deepEqual([f.row(queued).state, f.row(queued).state_reason], ['cancelled', 'consumer_stopped']);
  assert(f.rows(idle).every(row => row.state === 'cancelled' && row.state_reason === 'consumer_stopped'));
  assert.equal(
    f.store.get(
      "SELECT COUNT(*) AS n FROM delivery_attempts WHERE state='open' AND consumer_id IN (?,?)",
      channel.id,
      idle.id,
    ).n,
    0,
  );
  assert(
    f.rows(untouched).every(row => row.state === 'queued'),
    'a fila da outra identidade fica',
  );
  // Reativada pelo administrador, a identidade não volta ao consumidor encerrado: abre outro name.
  f.store.updatePrincipal(f.admin, closing.id, { enabled: true });
  const back = f.store.authenticateToken(closing.token);
  assert.throws(() => f.claim(channel, back), { status: 409, code: 'consumer_stopped' });
  assert.throws(() => f.store.openDeliveryConsumer(back, { name: 'claude-channel', kind: 'claude_channel' }), {
    status: 409,
    code: 'consumer_stopped',
  });
});

test('close_session recusada (identidade que não é sessão) não para consumidor nenhum', async t => {
  const f = setup(t);
  const consumer = f.open(f.agent);
  assert.throws(() => f.store.closeSession(f.admin), { status: 403 });
  assert.equal(f.consumerRow(consumer).state, 'active');
  // Encerrar uma conexão durável segue pelo caminho dela (onConnectionEnded), sem tocar nos consumidores
  // da identidade de sessão.
  const durable = f.durableAgent('Permanente');
  f.store.setMember(f.admin, f.free.id, durable.id, 'speaker');
  const connection = f.connect(durable, [{ room_id: f.free.id, role: 'speaker' }]);
  const own = f.open(connection);
  f.store.closeSession(connection);
  assert.deepEqual(
    [f.consumerRow(own).state, f.consumerRow(own).stop_reason, f.consumerRow(consumer).state],
    ['stopped', 'connection_closed', 'active'],
  );
});
