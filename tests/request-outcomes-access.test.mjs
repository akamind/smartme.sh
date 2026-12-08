// Integração 1.13: pedidos encerrados porque o destinatário perdeu o acesso (desativação, sessão
// encerrada, perda de fala) ou porque a sala deixou o chat livre saem dismissed/failed com o desfecho
// ao autor e o motivo do sistema. A rotação de credencial registra execution_failed nos pedidos em
// execução. O motivo do fail_turn chega ao autor e passa pela guarda de conteúdo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { executionFixture } from './execution-fixture.mjs';

const closed = (f, id) => {
  const request = f.row(id);
  return {
    state: request.state,
    execution_state: request.execution_state,
    outcome_code: request.outcome_code,
    outcome_reason: request.outcome_reason,
    lease_hash: request.lease_hash,
    lease_holder: request.lease_holder,
    outcomes: f.outcomes(id).map(out => [out.outcome, out.reason, out.actor_id]),
  };
};
const dismissed = (reason, actorId) => ({
  state: 'dismissed',
  execution_state: 'failed',
  outcome_code: 'dismissed',
  outcome_reason: reason,
  lease_hash: null,
  lease_holder: null,
  outcomes: [['dismissed', reason, actorId]],
});

test('desativar o destinatário encerra os pedidos dele com desfecho ao autor', t => {
  const f = executionFixture(t);
  const pending = f.ask(),
    running = f.ask();
  f.claim(f.worker, running.id);
  f.store.updatePrincipal(f.admin, f.worker.id, { enabled: false });
  for (const id of [pending.id, running.id])
    assert.deepEqual(closed(f, id), dismissed('Destinatário desativado.', f.admin.id));
});

test('sessão encerrada pelo próprio destinatário encerra os pedidos com desfecho', t => {
  const f = executionFixture(t);
  // O executor do fixture vira identidade de sessão (session_id), a única que encerra a si mesma.
  f.store.run('UPDATE principals SET session_id=? WHERE id=?', randomUUID(), f.worker.id);
  const request = f.ask();
  f.store.closeSession(f.worker);
  assert.deepEqual(closed(f, request.id), dismissed('Sessão do destinatário encerrada.', f.worker.id));
});

test('perda de fala encerra só os pedidos daquela sala, com desfecho', t => {
  const f = executionFixture(t);
  const request = f.ask();
  f.store.setMember(f.admin, f.free.id, f.worker.id, 'observer');
  assert.deepEqual(closed(f, request.id), dismissed('Destinatário sem permissão de fala na sala.', f.admin.id));
});

test('sala que deixa o chat livre encerra os pedidos com desfecho e mantém o error de antes', t => {
  const f = executionFixture(t);
  const request = f.ask();
  f.store.configureRoom(f.admin, f.free.id, { participation_mode: 'directed', limit_policy: 'bounded' });
  const reason = 'Sala deixou o modo livre; pedido dispensado.';
  assert.deepEqual(closed(f, request.id), dismissed(reason, f.admin.id));
  assert.equal(f.row(request.id).error, reason);
});

test('rotação de credencial registra execution_failed nos pedidos em execução, que seguem pendentes', t => {
  const f = executionFixture(t);
  const running = f.ask(),
    pending = f.ask();
  f.claim(f.worker, running.id);
  f.store.rotateToken(f.admin, f.worker.id);
  assert.equal(f.row(running.id).state, 'pending');
  assert.equal(f.row(running.id).execution_state, 'failed');
  assert.deepEqual(
    f.outcomes(running.id).map(out => [out.outcome, out.reason, out.actor_id]),
    [['execution_failed', 'Credencial alterada.', f.admin.id]],
  );
  assert.deepEqual(f.outcomes(pending.id), []);
});

test('o motivo do fail_turn passa pela guarda de conteúdo e a recusa não grava nada', t => {
  const f = executionFixture(t);
  const request = f.ask(),
    turn = f.claim(f.worker, request.id);
  // Cabeçalho montado em partes: o literal cairia na varredura de publicação (export-public.mjs).
  const pem = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ') + '\n' + 'A'.repeat(64) + '\n-----END PRIVATE KEY-----';
  assert.throws(() => f.store.failTurn(f.worker, turn.id, turn.token, `Falhou: ${pem}`), {
    status: 400,
    code: 'secret_in_content',
  });
  assert.equal(f.row(request.id).execution_state, 'running');
  assert.deepEqual(f.outcomes(request.id), []);
  f.store.failTurn(f.worker, turn.id, turn.token, 'Falhou sem segredo');
  assert.equal(f.row(request.id).error, 'Falhou sem segredo');
});
