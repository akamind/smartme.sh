// 1.24: o erro que o servidor grava numa execução vem com um código estável (error_code);
// o texto de um agente (fail_turn) fica sem código, mesmo igual à frase do sistema; a volta a pending
// limpa os dois. A subida dá o código às linhas gravadas antes da coluna e não reclassifica depois.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { executionFixture } from './execution-fixture.mjs';

const codeOf = (f, id) => [f.row(id).execution_state, f.row(id).error, f.row(id).error_code];

test('licença vencida, credencial trocada e prazo vencido gravam o código; fail_turn não', t => {
  const f = executionFixture(t);
  const lapsed = f.ask();
  f.claim(f.worker, lapsed.id);
  f.advance(f.row(lapsed.id).lease_expires - f.now());
  f.store.listResponseRequests(f.worker, {});
  assert.deepEqual(codeOf(f, lapsed.id), ['failed', 'Licença expirada.', 'license_expired']);
  // O agente que grava a mesma frase num fail_turn não vira sistema.
  const agentText = f.ask(),
    turn = f.claim(f.worker, agentText.id);
  f.store.failTurn(f.worker, agentText.id, turn.token, 'Licença expirada.');
  assert.deepEqual(codeOf(f, agentText.id), ['failed', 'Licença expirada.', null]);
  // A vista leva o código a quem vê o erro (o destinatário, aqui).
  const view = f.store.listResponseRequests(f.worker, { message_id: f.row(lapsed.id).message_id }).response_requests[0];
  assert.deepEqual([view.error, view.error_code], ['Licença expirada.', 'license_expired']);
  // Reabrir limpa o erro e o código.
  f.store.reopenExecution(f.worker, { response_request_id: lapsed.id, reason: 'De novo' });
  assert.deepEqual(codeOf(f, lapsed.id), ['pending', null, null]);
  const [event] = f.events('response_request', lapsed.id);
  assert.deepEqual([event.prior_error, event.prior_error_code], ['Licença expirada.', 'license_expired']);
  // Prazo vencido.
  const due = f.store.postMessage(f.asker, f.free.id, {
    body: 'Com prazo',
    request_key: randomUUID(),
    mentions: [f.worker.id],
    requires_response: true,
    respond_within_seconds: 60,
  }).response_requests[0];
  f.advance(60_000);
  f.store.listResponseRequests(f.worker, {});
  assert.deepEqual(codeOf(f, due.id), ['failed', 'Prazo do pedido vencido.', 'request_expired']);
  // Credencial trocada com a execução em curso.
  const rotated = f.ask();
  f.claim(f.worker, rotated.id);
  f.store.rotateToken(f.admin, f.worker.id);
  assert.deepEqual(codeOf(f, rotated.id), ['failed', 'Credencial alterada.', 'credential_changed']);
});

test('a subida dá o código às linhas antigas do sistema, só no estado que o servidor grava', t => {
  const f = executionFixture(t);
  const rows = {
    lapsed: [f.ask(), "execution_state='failed'", 'License expired.'],
    rotated: [f.ask(), "execution_state='failed'", 'Credencial alterada.'],
    closed: [f.ask(), "execution_state='interrupted'", 'Conexão encerrada.'],
    expired: [f.ask(), "state='dismissed',execution_state='failed',outcome_code='expired'", 'Prazo do pedido vencido.'],
    agent: [f.ask(), "execution_state='failed'", 'Runtime caiu'],
    wrongState: [f.ask(), "execution_state='failed'", 'Conexão encerrada.'],
  };
  // Base de antes da 1.24: sem as colunas, com o texto gravado como a versão anterior gravava.
  f.store.db.exec('ALTER TABLE response_requests DROP COLUMN error_code; ALTER TABLE turns DROP COLUMN error_code');
  for (const [request, set, error] of Object.values(rows))
    f.store.run(`UPDATE response_requests SET ${set},error=? WHERE id=?`, error, request.id);
  f.store.migrate();
  const code = name => f.row(rows[name][0].id).error_code;
  assert.deepEqual(Object.keys(rows).map(code), [
    'license_expired',
    'credential_changed',
    'connection_closed',
    'request_expired',
    null,
    null,
  ]);
  // Com a coluna criada, uma nova subida não reclassifica o texto de um agente.
  f.store.run("UPDATE response_requests SET error='Licença expirada.' WHERE id=?", rows.agent[0].id);
  f.store.migrate();
  assert.equal(code('agent'), null);
});
