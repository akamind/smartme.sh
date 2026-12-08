// Diário de entregas (1.13, F1): os sete critérios de aceite do contrato de entrega confiável v1.1
// (docs/DOTS-ENTREGA-CONFIAVEL-v1.1.md), um teste nomeado por critério. As quedas do servidor são
// simuladas com store.run instrumentado e com o reinício do Store sobre o mesmo arquivo; as do
// receptor, com um diário local mínimo (tentativa, instance_id e a marca sending antes da chamada),
// o mesmo desenho do receptor da F4.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { deliveryContract } from '../src/contracts.mjs';
import { ledgerSetup as setup } from './ledger-harness.mjs';

// Receptor de mentira com diário local: claim → grava a tentativa → sending → chamada → relato. No
// reinício, tentativa sem sending é relatada not_sent; com sending, uncertain (relato já feito: 409).
function receiver(store, p, consumer, journal = {}) {
  return {
    journal,
    claim(extra = {}) {
      const instance = randomUUID(),
        out = store.claimDeliveries(p, { consumer_id: consumer.id, instance_id: instance, ...extra });
      if (out.attempt) Object.assign(journal, { attempt: out.attempt, instance, sending: false });
      return out;
    },
    send() {
      journal.sending = true;
    },
    report(outcome, extra = {}) {
      const out = store.reportDeliveryAttempt(p, {
        attempt_id: journal.attempt.id,
        instance_id: journal.instance,
        outcome,
        ...extra,
      });
      delete journal.attempt;
      return out;
    },
    // Reinício do receptor: resolve a tentativa que ficou no diário local.
    recover() {
      if (!journal.attempt) return null;
      try {
        return this.report(journal.sending ? 'uncertain' : 'not_sent', journal.sending ? {} : { error_code: 'other' });
      } catch (error) {
        if (error.code !== 'attempt_already_reported') throw error;
        delete journal.attempt;
        return 'already_reported';
      }
    },
  };
}
const items = out => out.attempt.items.map(item => item.delivery_id);

test('v1.1 critério 1: quedas antes e depois da fila, do checkpoint, da tentativa, da chamada e do ACK; reinício', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-ledger-c1-')),
    file = join(dir, 'smartme.sqlite');
  // O reinício aqui é fechar e reabrir o processo, não queda de energia: sem fsync por COMMIT.
  const openStore = () => {
    const opened = new Store(file, { clock: () => now, log: null });
    opened.db.exec('PRAGMA synchronous=OFF');
    return opened;
  };
  let now = 1800000000000,
    store = openStore();
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", now);
  const admin = () => store.principal('admin'),
    made = name => store.createPrincipal(admin(), { name }).token;
  const agentToken = made('Agente'),
    helperToken = made('Ajudante'),
    agent = () => store.authenticateToken(agentToken),
    helper = () => store.authenticateToken(helperToken);
  const room = store.createRoom(admin(), {
    title: 'Critério 1',
    objective: 'Quedas',
    room_type: 'fixed',
    participation_mode: 'open',
    limit_policy: 'time_only',
    participants: [agent().id, helper().id],
  });
  const mention = () => {
    now += 2100;
    store.postMessage(helper(), room.id, {
      body: 'Aviso ' + randomUUID(),
      request_key: randomUUID(),
      mentions: [agent().id],
      notify: 'mentioned',
    });
  };
  const restart = () => {
    store.close();
    store = openStore();
  };
  const { consumer } = store.openDeliveryConsumer(agent(), { name: 'inbox' });
  const journal = {};
  for (let i = 0; i < 3; i++) mention();
  // Queda antes do checkpoint (cursor), já com a fila gravada na transação: nada persiste.
  const run = store.run.bind(store);
  t.mock.method(store, 'run', (sql, ...args) => {
    if (sql.startsWith('UPDATE delivery_consumers SET room_after_id')) throw new Error('queda no checkpoint');
    return run(sql, ...args);
  });
  assert.throws(() => receiver(store, agent(), consumer, journal).claim(), /queda no checkpoint/);
  restart();
  assert.equal(store.get('SELECT COUNT(*) AS n FROM deliveries').n, 0);
  // Depois da fila e do checkpoint, antes da chamada: o receptor cai sem sending e relata not_sent.
  let r = receiver(store, agent(), consumer, journal);
  const first = r.claim({ max_items: 1 });
  const stable = items(first)[0];
  restart();
  r = receiver(store, agent(), consumer, journal);
  assert.equal(r.recover().deliveries[0].state, 'retry_wait');
  now += 5000;
  const again = r.claim({ max_items: 1 });
  assert.equal(items(again)[0], stable, 'o mesmo delivery_id depois do reinício');
  // Depois da chamada e antes do ACK: com sending, uncertain; nunca redespachado sozinho.
  r.send();
  restart();
  r = receiver(store, agent(), consumer, journal);
  assert.equal(r.recover().deliveries[0].state, 'uncertain');
  assert.deepEqual(
    r
      .claim({ max_items: 50 })
      .attempt.items.map(item => item.delivery_id)
      .includes(stable),
    false,
  );
  // Depois do ACK relatado e antes de limpar o diário local: o relato repetido não rebaixa nada.
  r.send();
  const accepted = journal.attempt.items.map(item => item.delivery_id);
  store.reportDeliveryAttempt(agent(), {
    attempt_id: journal.attempt.id,
    instance_id: journal.instance,
    outcome: 'accepted',
    evidence: 'local_write',
  });
  restart();
  r = receiver(store, agent(), consumer, journal);
  assert.equal(r.recover(), 'already_reported');
  for (const id of accepted) assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', id).state, 'accepted');
  // Reinício do servidor com tentativa aberta: segue em voo até o prazo e então fica uncertain.
  mention();
  const open = r.claim({ lease_ms: 10000 });
  restart();
  assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', items(open)[0]).state, 'dispatching');
  now += 10000;
  receiver(store, agent(), consumer).claim();
  assert.deepEqual(
    { ...store.get('SELECT state,state_reason FROM deliveries WHERE id=?', items(open)[0]) },
    { state: 'uncertain', state_reason: 'lease_expired' },
  );
});

test('v1.1 critério 2: ACK perdido, ACK atrasado e resposta antes do ACK; uma publicação por request_key', async t => {
  const f = setup(t);
  const consumer = f.open();
  const request = f.ask(f.helper, f.free, f.agent);
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  // ACK perdido: o prazo vence, fica uncertain e o claim não o devolve (sem retry implícito).
  const lost = f.claim(consumer, f.agent, { max_items: 1, lease_ms: 10000 });
  f.advance(10000);
  assert.deepEqual(items(f.claim(consumer, f.agent, { lease_ms: 10000 })).includes(items(lost)[0]), false);
  assert.equal(f.row(items(lost)[0]).state, 'uncertain');
  f.store.resolveDelivery(f.agent, {
    delivery_id: items(lost)[0],
    decision: 'mark_accepted',
    reason: 'Turno conferido',
  });
  assert.equal(f.row(items(lost)[0]).evidence, 'reconciled');
  // ACK atrasado: chega depois do prazo e leva a incerteza a accepted.
  const delayed = f.store.get("SELECT * FROM delivery_attempts WHERE state='open'");
  f.advance(10000);
  f.report(delayed, 'accepted', { evidence: 'runtime_ack' });
  assert.equal(
    f.store.get(
      'SELECT state_reason FROM deliveries WHERE id=(SELECT delivery_id FROM delivery_attempt_items WHERE attempt_id=?)',
      delayed.id,
    ).state_reason,
    'late_ack',
  );
  // Resposta antes do ACK: o pedido se resolve com a tentativa em voo; o ACK ainda vale.
  f.store.run('UPDATE response_requests SET dispatch_seq=dispatch_seq+1 WHERE id=?', request.id);
  const job = f.claim(consumer);
  assert.equal(job.attempt.items[0].response_request_id, request.id);
  const message = f.store.get('SELECT message_id FROM response_requests WHERE id=?', request.id).message_id,
    key = randomUUID(),
    reply = () => f.store.postMessage(f.agent, f.free.id, { body: 'Resposta', request_key: key, reply_to: message });
  reply();
  reply();
  assert.equal(
    f.store.get('SELECT COUNT(*) AS n FROM messages WHERE request_key=?', key).n,
    1,
    'uma publicação lógica',
  );
  f.report(job.attempt, 'accepted', { evidence: 'runtime_ack' });
  const view = f.store
    .adminDeliveries(f.admin, { consumer_id: consumer.id })
    .deliveries.find(d => d.id === items(job)[0]);
  assert.deepEqual([view.state, view.stage], ['accepted', 'responded']);
});

test('v1.1 critério 3: dois receptores; o claim do primeiro vence suspenso e não há segundo despacho', async t => {
  const f = setup(t);
  const consumer = f.open();
  for (let i = 0; i < 2; i++) f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const a = receiver(f.store, f.agent, consumer),
    b = receiver(f.store, f.agent, consumer);
  const first = a.claim({ max_items: 1, lease_ms: 10000 });
  a.send();
  assert.equal(b.claim().reason, 'attempt_open');
  f.advance(10001);
  const second = b.claim();
  assert.notDeepEqual(items(second), items(first));
  assert.throws(
    () =>
      f.store.reportDeliveryAttempt(f.agent, {
        attempt_id: first.attempt.id,
        instance_id: b.journal.instance,
        outcome: 'accepted',
        evidence: 'local_write',
      }),
    { status: 403, code: 'attempt_holder_mismatch' },
  );
  b.report('accepted', { evidence: 'local_write' });
  assert.equal(a.report('accepted', { evidence: 'runtime_ack' }).attempt.late, true);
  for (const d of f.rows(consumer)) {
    assert.equal(d.state, 'accepted');
    const dispatches = f.transitions(d.id).filter(tr => tr.to_state === 'dispatching');
    assert.equal(dispatches.length, 1, 'cada entrega despachada uma vez');
  }
});

test('v1.1 critério 4: pausa na espera, na revalidação antes da chamada e em voo', async t => {
  const f = setup(t);
  const consumer = f.open();
  const request = f.ask(f.helper, f.free, f.agent),
    dismissed = f.ask(f.helper, f.free, f.agent);
  f.store.deliveryStreamState(f.agent, consumer.id);
  // Na espera: fica na fila, bloqueada, sem despacho; dispensar durante a espera é descarte terminal.
  f.store.control(f.admin, f.free.id, 'pause');
  assert.equal(f.claim(consumer).reason, 'empty');
  f.store.dismissResponseRequest(f.agent, { response_request_id: dismissed.id });
  f.store.control(f.admin, f.free.id, 'resume');
  const resumed = f.claim(consumer);
  assert.deepEqual(
    resumed.attempt.items.map(item => item.response_request_id),
    [request.id],
    'retoma o mesmo pedido depois da autorização',
  );
  assert.equal(f.rows(consumer).find(d => d.response_request_id === dismissed.id).state_reason, 'request_dismissed');
  // Na revalidação antes da chamada: o receptor vê a pausa e adia (delivery_deferred, 1.13.1): a
  // tentativa conta e a entrega espera; com a sala pausada, nem o prazo vencido a leva a outro claim.
  f.store.control(f.admin, f.free.id, 'pause');
  f.report(resumed.attempt, 'not_sent', { error_code: 'delivery_deferred' });
  assert.deepEqual([f.row(items(resumed)[0]).state, f.row(items(resumed)[0]).attempts], ['retry_wait', 1]);
  f.advance(86400000);
  assert.equal(f.claim(consumer).reason, 'empty', 'nenhuma tentativa com a pausa conhecida');
  assert.equal(f.row(items(resumed)[0]).attempts, 1, 'a pausa não gasta orçamento');
  f.store.control(f.admin, f.free.id, 'resume');
  // Em voo: a pausa depois da última validação não cancela; vale o ACK ou a incerteza.
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const inFlight = f.claim(consumer, f.agent, { max_items: 50, lease_ms: 10000 });
  f.store.control(f.admin, f.free.id, 'pause');
  const [ack, ...rest] = items(inFlight);
  f.report(inFlight.attempt, 'uncertain', { accepted_ids: [ack], evidence: 'runtime_ack' });
  assert.equal(f.row(ack).state, 'accepted');
  for (const id of rest) assert.equal(f.row(id).state, 'uncertain');
  assert.equal(f.claim(consumer).reason, 'empty');
});

test('v1.1 critério 5: revogação na fila, na espera e em voo, com ACK tardio; DMs e convites revalidados', async t => {
  const f = setup(t);
  const durable = f.durableAgent('Permanente');
  f.store.setMember(f.admin, f.free.id, durable.id, 'speaker');
  const connection = f.connect(durable, [{ room_id: f.free.id, role: 'speaker' }]);
  f.store.setConnectionRoute(f.admin, {
    room_id: f.free.id,
    principal_id: durable.id,
    connection_id: connection.connection_id,
  });
  const consumer = f.open(connection);
  for (let i = 0; i < 3; i++) f.post(f.helper, f.free, { mentions: [durable.id], notify: 'mentioned' });
  const inFlight = f.claim(consumer, connection, { max_items: 1, lease_ms: 10000 });
  f.store.revokeConnection(f.admin, connection.connection_id);
  // 1.13.1: a revogação vence a tentativa aberta na hora; o item em voo fica uncertain.
  assert.deepEqual(
    f.rows(consumer).map(d => [d.state, d.state_reason]),
    [
      ['uncertain', 'connection_ended'],
      ['cancelled', 'connection_ended'],
      ['cancelled', 'connection_ended'],
    ],
  );
  // O ACK tardio da credencial revogada não entra; a incerteza fica para a reconciliação humana.
  assert.throws(() => f.report(inFlight.attempt, 'accepted', { evidence: 'runtime_ack' }, connection), { status: 401 });
  f.advance(10000);
  f.store.adminDeliveries(f.admin, {});
  assert.equal(f.row(items(inFlight)[0]).state, 'uncertain');
  f.store.resolveDelivery(f.admin, {
    delivery_id: items(inFlight)[0],
    decision: 'abandon',
    reason: 'Conexão revogada',
  });
  assert.equal(f.row(items(inFlight)[0]).state_reason, 'abandoned_by_decision');
  // DMs e convites: contato desligado perde o acesso; convite não é aceito por entrega.
  const consumer2 = f.open();
  f.dm(f.helper, f.agent);
  const target = f.room('Convite', [f.helper.id]);
  f.store.inviteToRoom(f.admin, {
    room_id: target.id,
    recipient_id: f.agent.id,
    role: 'observer',
    request_key: randomUUID(),
  });
  f.store.deliveryStreamState(f.agent, consumer2.id);
  f.store.updatePrincipal(f.admin, f.helper.id, { can_contact: false });
  const out = f.claim(consumer2);
  assert.deepEqual(
    out.attempt.items.map(item => item.event),
    ['room_invitation'],
  );
  assert.equal(f.rows(consumer2).find(d => d.event === 'direct_message').state_reason, 'access_lost');
  f.report(out.attempt, 'accepted', { evidence: 'local_write' });
  assert.equal(f.store.get('SELECT state FROM room_invitations').state, 'pending', 'entregar não aceita o convite');
});

test('v1.1 critério 6: disco cheio, registro ilegível, troca de destino e replay maior que o cache', async t => {
  const f = setup(t);
  const old = f.open();
  // Replay maior que as 500 chaves do cache antigo: 620 avisos, cada um uma vez.
  for (let i = 0; i < 620; i++) {
    // Limite de 200 publicações por hora por autor.
    if (i && i % 190 === 0) f.advance(3600000);
    f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  }
  const replay = f.open(f.agent, { start: 'cursor', after_id: 0 });
  const seen = new Set();
  for (
    let out = f.claim(replay, f.agent, { max_items: 50 });
    out.attempt;
    out = f.claim(replay, f.agent, { max_items: 50 })
  ) {
    for (const item of out.attempt.items) {
      assert(!seen.has(item.event_key), item.event_key);
      seen.add(item.event_key);
    }
    f.report(out.attempt, 'accepted', { evidence: 'local_write' });
  }
  assert.equal(seen.size, 620);
  // Disco cheio na materialização: nada gravado, o cursor parado; depois, tudo entra.
  f.post(f.helper, f.free, { body: 'x'.repeat(4000), mentions: [f.agent.id], notify: 'mentioned' });
  const cursor = f.consumerRow(old).room_after_id;
  f.store.db.exec(`PRAGMA max_page_count=${f.store.get('PRAGMA page_count').page_count}`);
  assert.throws(() => f.claim(old));
  assert.deepEqual([f.rows(old).length, f.consumerRow(old).room_after_id], [0, cursor]);
  f.store.db.exec('PRAGMA max_page_count=1073741823');
  // Cada tick materializa até 4 páginas de 50: quatro ticks alcançam a cabeça.
  for (let tick = 0; tick < 4; tick++) f.store.deliveryStreamState(f.agent, old.id);
  assert.equal(f.rows(old).length, 621);
  // Registro ilegível: failed/invalid_record, e o claim segue com os demais.
  f.store.run("UPDATE deliveries SET reference='[' WHERE id=?", f.rows(old)[0].id);
  const out = f.claim(old, f.agent, { max_items: 2 });
  assert.equal(out.attempt.items.length, 2);
  assert.deepEqual([f.rows(old)[0].state, f.rows(old)[0].state_reason], ['failed', 'invalid_record']);
  // Troca de destino: consumidor novo, sem redirecionar o antigo nem herdar o histórico.
  f.store.stopDeliveryConsumer(f.agent, { consumer_id: old.id, reason: 'replaced' });
  const next = f.open();
  assert.equal(f.claim(next).reason, 'empty');
  assert(
    f.rows(old).every(d => d.consumer_id === old.id),
    'as entregas do antigo ficam com ele',
  );
});

test('v1.1 critério 7: vista do painel separa fila, espera, tentativa, resultado técnico e resposta, sem "lido"', async t => {
  const f = setup(t);
  const consumer = f.open();
  const request = f.ask(f.helper, f.free, f.agent);
  for (let i = 0; i < 3; i++)
    f.post(f.helper, f.free, { body: 'Corpo secreto ' + i, mentions: [f.agent.id], notify: 'mentioned' });
  const { attempt } = f.claim(consumer, f.agent, { max_items: 1, lease_ms: 10000 });
  f.report(attempt, 'accepted', { evidence: 'runtime_ack', receipt: 'turn-1' });
  f.post(f.agent, f.free, {
    body: 'Resposta',
    reply_to: f.store.get('SELECT message_id FROM response_requests WHERE id=?', request.id).message_id,
  });
  f.claim(consumer, f.agent, { max_items: 1, lease_ms: 10000 });
  f.store.run("UPDATE principals SET runtime_state='busy',runtime_reported_at=? WHERE id=?", f.now(), f.agent.id);
  const view = f.store.adminDeliveries(f.admin, { consumer_id: consumer.id }),
    text = JSON.stringify(view);
  assert.deepEqual(
    view.deliveries.map(d => [d.state, d.display_state, d.stage]),
    [
      ['accepted', 'accepted', 'responded'],
      ['dispatching', 'dispatching', 'access_approved'],
      ['queued', 'waiting_runtime', 'access_approved'],
      ['queued', 'waiting_runtime', 'access_approved'],
    ],
  );
  assert.equal(typeof view.consumer.oldest_queued_at, 'number');
  for (const d of view.deliveries) {
    assert(deliveryContract.states.includes(d.state));
    assert([...deliveryContract.states, ...deliveryContract.displayStates].includes(d.display_state));
    assert(d.state_reason === null || deliveryContract.stateReasons.includes(d.state_reason));
  }
  assert.doesNotMatch(text, /"(read|lido|seen)"/i, 'nenhum estado se chama lido');
  assert.doesNotMatch(text, /Corpo secreto/, 'sem corpo de mensagem');
  assert.doesNotMatch(text, new RegExp(f.agent.token), 'sem credencial');
});
