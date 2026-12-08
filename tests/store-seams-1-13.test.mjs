// Costuras do Store da F0 da 1.13 que já funcionam (as demais respondem not_implemented): drenagem
// (acceptingWork), entregas de um trabalho (jobDeliveryStates, settleJobDeliveries), encerramento da
// conexão para o diário (onConnectionEnded, ligado em connections/lifecycle.mjs), regras de retenção
// do diário compostas em retention() e os pontos de chamada da guarda de conteúdo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store, secret } from '../src/store.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';

const NOW = 2_000_000;
async function fixture(t) {
  let now = NOW;
  const dir = mkdtempSync(join(tmpdir(), 'smartme-seams-')),
    store = new Store(':memory:', { clock: () => now, log: null });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", now);
  const admin = store.principal('admin'),
    agent = name => store.authenticateToken(store.createPrincipal(admin, { name }).token);
  const asker = agent('Autor'),
    worker = agent('Executor');
  const free = store.createRoom(admin, {
    title: 'Diário',
    objective: 'Costuras',
    participants: [asker.id, worker.id],
    participation_mode: 'open',
    limit_policy: 'time_only',
  });
  const durable = store.createPrincipal(admin, { name: 'Permanente', identity_mode: 'durable' }).participant;
  store.setMember(admin, free.id, durable.id, 'speaker');
  const connect = () => {
    const token = secret(),
      request = store.requestConnection(token, { principal_id: durable.id, session_id: randomUUID() }, '127.0.0.1');
    store.decideConnectionRequest(admin, request.id, {
      action: 'approve',
      rooms: [{ room_id: free.id, role: 'speaker' }],
    });
    return store.authenticateToken(token);
  };
  const files = await createRoomFileService(store, { rootDir: join(dir, 'files') });
  store.fileService = files;
  const ask = () => {
    store.postMessage(asker, free.id, {
      body: 'Pergunta ' + randomUUID(),
      request_key: randomUUID(),
      mentions: [worker.id],
      requires_response: true,
    });
    return store.get('SELECT * FROM response_requests WHERE recipient_id=? ORDER BY rowid DESC LIMIT 1', worker.id);
  };
  // Linhas do diário plantadas direto (a materialização é da F1).
  const consumer = (principalId, connection = null, name = 'inbox:' + randomUUID().slice(0, 8)) => {
    const id = randomUUID();
    store.run(
      `INSERT INTO delivery_consumers(id,principal_id,connection_id,connection_generation,name,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?)`,
      id,
      principalId,
      connection?.connection_id ?? null,
      connection?.connection_generation ?? null,
      name,
      now,
      now,
    );
    return id;
  };
  let queuedAt = now;
  const delivery = (consumerId, state, job = {}) => {
    const id = randomUUID(),
      accepted = state === 'accepted';
    store.run(
      `INSERT INTO deliveries(id,consumer_id,event_key,event,room_id,response_request_id,turn_id,dispatch_seq,reference,
       state,evidence,accepted_at,queued_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      consumerId,
      'k:' + id,
      job.turn_id ? 'turn' : 'response_requested',
      free.id,
      job.response_request_id ?? null,
      job.turn_id ?? null,
      1,
      '{}',
      state,
      accepted ? 'local_write' : null,
      accepted ? now : null,
      ++queuedAt,
      now,
    );
    return id;
  };
  const states = ids =>
    ids.map(id => ({ ...store.get('SELECT state,state_reason,revision FROM deliveries WHERE id=?', id) }));
  return {
    store,
    admin,
    asker,
    worker,
    free,
    durable,
    connect,
    ask,
    consumer,
    delivery,
    states,
    advance: ms => (now += ms),
  };
}

test('acceptingWork: aceita por padrão; em drenagem claim_turn devolve draining sem tocar o trabalho', async t => {
  const f = await fixture(t);
  assert.equal(f.store.draining, false);
  assert.equal(f.store.acceptingWork(), null);
  const request = f.ask();
  f.store.draining = true;
  assert.deepEqual(f.store.acceptingWork(), { retry_after_ms: 5000 });
  assert.deepEqual(f.store.claimTurn(f.worker, f.free.id), { turn: null, draining: true, retry_after_ms: 5000 });
  assert.equal(
    f.store.get('SELECT execution_state FROM response_requests WHERE id=?', request.id).execution_state,
    'pending',
  );
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM turn_usage').n, 0);
  f.store.draining = false;
  assert.equal(f.store.claimTurn(f.worker, f.free.id).turn.id, request.id);
});

test('jobDeliveryStates lista as entregas do trabalho em todos os consumidores, com o vínculo', async t => {
  const f = await fixture(t);
  const request = f.ask(),
    other = f.ask(),
    connection = f.connect();
  const a = f.consumer(f.worker.id),
    b = f.consumer(f.durable.id, connection);
  const first = f.delivery(a, 'uncertain', { response_request_id: request.id }),
    second = f.delivery(b, 'queued', { response_request_id: request.id });
  f.delivery(a, 'queued', { response_request_id: other.id });
  assert.deepEqual(f.store.jobDeliveryStates('response_request', request.id), [
    {
      id: first,
      consumer_id: a,
      principal_id: f.worker.id,
      connection_id: null,
      connection_generation: null,
      dispatch_seq: 1,
      state: 'uncertain',
      state_reason: null,
      evidence: null,
    },
    {
      id: second,
      consumer_id: b,
      principal_id: f.durable.id,
      connection_id: connection.connection_id,
      connection_generation: 1,
      dispatch_seq: 1,
      state: 'queued',
      state_reason: null,
      evidence: null,
    },
  ]);
  assert.deepEqual(f.store.jobDeliveryStates('turn', request.id), []);
  assert.throws(() => f.store.jobDeliveryStates('room', request.id), /Tipo de trabalho desconhecido/);
});

test('settleJobDeliveries: abandon cancela só o que está em voo ou incerto, com transição; keep não muda nada', async t => {
  const f = await fixture(t);
  const request = f.ask(),
    consumer = f.consumer(f.worker.id),
    job = { response_request_id: request.id };
  const ids = ['dispatching', 'uncertain', 'queued', 'retry_wait', 'accepted', 'cancelled'].map(state =>
    f.delivery(consumer, state, job),
  );
  assert.throws(
    () => f.store.settleJobDeliveries('response_request', request.id, { decision: 'abandon' }),
    /transação de quem chama/,
  );
  const settle = options => f.store.tx(() => f.store.settleJobDeliveries('response_request', request.id, options));
  assert.throws(() => settle({ decision: 'apagar' }), /Decisão inválida/);
  assert.deepEqual(settle({ decision: 'keep', actorId: 'admin' }), {
    decision: 'keep',
    deliveries: ids.slice(0, 2),
    changed: [],
  });
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM delivery_transitions').n, 0);
  f.advance(1000);
  assert.deepEqual(settle({ decision: 'abandon', actorId: 'admin', reason: 'Reassociado ao executor B' }), {
    decision: 'abandon',
    deliveries: ids.slice(0, 2),
    changed: ids.slice(0, 2),
  });
  assert.deepEqual(f.states(ids), [
    { state: 'cancelled', state_reason: 'abandoned_by_decision', revision: 2 },
    { state: 'cancelled', state_reason: 'abandoned_by_decision', revision: 2 },
    { state: 'queued', state_reason: null, revision: 1 },
    { state: 'retry_wait', state_reason: null, revision: 1 },
    { state: 'accepted', state_reason: null, revision: 1 },
    { state: 'cancelled', state_reason: null, revision: 1 },
  ]);
  assert.deepEqual(
    f.store
      .all('SELECT delivery_id,from_state,to_state,reason,actor_id,created_at FROM delivery_transitions ORDER BY id')
      .map(row => ({ ...row })),
    ids.slice(0, 2).map((id, i) => ({
      delivery_id: id,
      from_state: ['dispatching', 'uncertain'][i],
      to_state: 'cancelled',
      reason: 'Reassociado ao executor B',
      actor_id: 'admin',
      created_at: NOW + 1000,
    })),
  );
  assert.equal(f.store.get('SELECT finished_at FROM deliveries WHERE id=?', ids[0]).finished_at, NOW + 1000);
  // Sem nada em voo, nada a decidir; sem motivo, a transição leva o código.
  assert.deepEqual(settle({ decision: 'abandon' }), { decision: 'abandon', deliveries: [], changed: [] });
  const again = f.delivery(consumer, 'dispatching', job);
  assert.deepEqual(settle({ decision: 'abandon' }).changed, [again]);
  assert.equal(
    f.store.get('SELECT reason FROM delivery_transitions WHERE delivery_id=?', again).reason,
    'abandoned_by_decision',
  );
});

test('onConnectionEnded: revogar ou encerrar a conexão para o consumidor e cancela só a fila dele', async t => {
  const f = await fixture(t);
  const revoked = f.connect(),
    closed = f.connect(),
    request = f.ask();
  const mine = f.consumer(f.durable.id, revoked),
    sibling = f.consumer(f.durable.id, closed),
    session = f.consumer(f.worker.id);
  const job = { response_request_id: request.id };
  const ids = ['queued', 'retry_wait', 'dispatching', 'uncertain', 'accepted'].map(state =>
    f.delivery(mine, state, job),
  );
  const untouched = [f.delivery(sibling, 'queued', job), f.delivery(session, 'queued', job)];
  assert.throws(() => f.store.onConnectionEnded(revoked.connection_id, 'revoked'), /transação de quem chama/);
  assert.throws(() => f.store.tx(() => f.store.onConnectionEnded(revoked.connection_id, 'paused')), /inesperado/);
  f.advance(500);
  f.store.revokeConnection(f.admin, revoked.connection_id);
  assert.deepEqual(f.states(ids), [
    { state: 'cancelled', state_reason: 'connection_ended', revision: 2 },
    { state: 'cancelled', state_reason: 'connection_ended', revision: 2 },
    { state: 'dispatching', state_reason: null, revision: 1 },
    { state: 'uncertain', state_reason: null, revision: 1 },
    { state: 'accepted', state_reason: null, revision: 1 },
  ]);
  assert.deepEqual(
    f.states(untouched).map(row => row.state),
    ['queued', 'queued'],
  );
  const consumerState = id => ({
    ...f.store.get('SELECT state,stop_reason,stopped_at FROM delivery_consumers WHERE id=?', id),
  });
  assert.deepEqual(consumerState(mine), { state: 'stopped', stop_reason: 'connection_revoked', stopped_at: NOW + 500 });
  assert.deepEqual(consumerState(sibling), { state: 'active', stop_reason: null, stopped_at: null });
  assert.deepEqual(
    f.store
      .all('SELECT delivery_id,from_state,to_state,reason,actor_id FROM delivery_transitions ORDER BY id')
      .map(row => ({ ...row })),
    ids.slice(0, 2).map((id, i) => ({
      delivery_id: id,
      from_state: ['queued', 'retry_wait'][i],
      to_state: 'cancelled',
      reason: 'connection_ended',
      actor_id: null,
    })),
  );
  // Encerramento pela própria conexão (close_session / POST /api/connection/close).
  f.store.closeSession(closed);
  assert.deepEqual(consumerState(sibling).stop_reason, 'connection_closed');
  assert.deepEqual(
    f.states(untouched).map(row => row.state),
    ['cancelled', 'queued'],
  );
});

test('retention() compõe as regras do diário depois das de sempre', async t => {
  const f = await fixture(t);
  // As regras são da F1 (tests/ledger-store.test.mjs prova o que cada uma poda).
  assert.deepEqual(
    f.store.deliveryRetentionRules(NOW).map(([table]) => table),
    ['deliveries', 'delivery_attempts', 'delivery_consumers', 'request_outcomes'],
  );
  const before = f.store.retention();
  assert.deepEqual(Object.keys(before), [
    'deliveries_abandoned',
    'turn_usage',
    'events',
    'sessions',
    'private_events',
    'join_requests',
    'connection_requests',
    'deliveries',
    'delivery_attempts',
    'delivery_consumers',
    'request_outcomes',
    'more',
  ]);
  const consumer = f.consumer(f.worker.id),
    old = f.delivery(consumer, 'cancelled');
  f.store.run('UPDATE deliveries SET finished_at=1 WHERE id=?', old);
  t.mock.method(f.store, 'deliveryRetentionRules', now => [['deliveries', "state='cancelled' AND finished_at<?", now]]);
  const out = f.store.retention();
  assert.equal(out.deliveries, 1);
  assert.deepEqual(Object.keys(out).slice(-2), ['deliveries', 'more']);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM deliveries').n, 0);
});

test('guarda de conteúdo: chamada depois da autorização em cada texto que vai a salas, DMs e motivos', async t => {
  const f = await fixture(t);
  const calls = [];
  t.mock.method(f.store, 'guardContent', (p, entries) => calls.push([p.id, JSON.parse(JSON.stringify(entries))]));
  const take = () => calls.splice(0);
  f.store.postMessage(f.asker, f.free.id, { body: 'Texto livre', request_key: randomUUID() });
  assert.deepEqual(take(), [[f.asker.id, { body: 'Texto livre' }]]);
  const legacy = f.store.createRoom(f.admin, {
    title: 'Legada',
    objective: 'Objetivo legado',
    participants: [f.worker.id],
    initial_question: { body: 'Pergunta inicial', recipient_id: f.worker.id },
  });
  assert.deepEqual(take(), [
    ['admin', { title: 'Legada', objective: 'Objetivo legado', initial_question: 'Pergunta inicial' }],
    ['admin', { body: 'Pergunta inicial' }],
  ]);
  f.store.postMessage(f.admin, legacy.id, { body: 'Mensagem legada', request_key: randomUUID() });
  assert.deepEqual(take(), [['admin', { body: 'Mensagem legada' }]]);
  f.store.configureRoom(f.admin, legacy.id, { title: 'Novo título' });
  assert.deepEqual(take(), [['admin', { title: 'Novo título' }]]);
  // Sem permissão de contato: recusado antes da guarda.
  assert.throws(() => f.store.sendDirectMessage(f.asker, { recipient_id: f.worker.id, body: 'Oi', request_key: 'k' }), {
    status: 403,
  });
  assert.deepEqual(take(), []);
  for (const p of [f.asker, f.worker]) f.store.updatePrincipal(f.admin, p.id, { can_contact: true });
  f.store.sendDirectMessage(f.store.principal(f.asker.id), {
    recipient_id: f.worker.id,
    body: 'Direta',
    request_key: 'k',
  });
  assert.deepEqual(take(), [[f.asker.id, { body: 'Direta' }]]);
  f.store.fileService.beginUpload(f.asker, {
    room_id: f.free.id,
    name: 'a.txt',
    size_bytes: 1,
    sha256: 'a'.repeat(64),
    description: 'Descrição do anexo',
    request_key: randomUUID(),
  });
  assert.deepEqual(take(), [[f.asker.id, { name: 'a.txt', description: 'Descrição do anexo', version: '' }]]);
  // Motivos de dispensa e cancelamento (F2): a guarda vê o texto já aparado, antes de gravar.
  const request = f.ask();
  take();
  assert.deepEqual(
    f.store.dismissResponseRequest(f.worker, { response_request_id: request.id, reason: ' Sem contribuição ' }),
    { dismissed: true },
  );
  assert.deepEqual(take(), [[f.worker.id, { reason: 'Sem contribuição' }]]);
  const other = f.ask();
  take();
  assert.equal(
    f.store.cancelResponseRequest(f.asker, { response_request_id: other.id, reason: 'Desisti' }).cancelled,
    true,
  );
  assert.deepEqual(take(), [[f.asker.id, { reason: 'Desisti' }]]);
});

test('costuras de arquivos (F5): parecer movido intacto; cobertura de busca implementada (tests/files-1-13-*)', async t => {
  const f = await fixture(t);
  assert.equal(f.store.validateArtifactReview(f.free.id, null), undefined);
  assert.throws(() => f.store.validateArtifactReview(f.free.id, { file_id: 'x', sha256: 'a'.repeat(64) }), {
    status: 404,
    message: 'Arquivo revisado não encontrado nesta sala.',
  });
  assert.throws(() => f.store.recordFileFetch(f.worker, 'x', { offset: 0, bytes: 1 }), {
    status: 404,
    message: 'Arquivo não encontrado.',
  });
  assert.throws(() => f.store.fileFetches(f.worker, 'x'), { status: 403 });
  assert.throws(() => f.store.fileFetches(f.admin, 'x'), { status: 404, message: 'Arquivo não encontrado.' });
});
