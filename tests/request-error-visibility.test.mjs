// L1 (gate da 1.13): o erro da execução de um pedido de resposta (response_requests.error) aparece
// só ao destinatário, ao autor da mensagem e ao administrador humano, em toda vista do pedido (lista,
// sala, lista de salas, MCP). O texto gravado antes da 1.13, sem desfecho de mesmo texto em
// request_outcomes, fica oculto para todos: ele não passou pela guarda de conteúdo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { executionFixture } from './execution-fixture.mjs';

function viewers(f) {
  const made = f.store.createPrincipal(f.admin, { name: 'Terceiro' });
  f.store.setMember(f.admin, f.free.id, made.participant.id, 'speaker');
  const third = f.store.authenticateToken(made.token);
  return { author: f.asker, recipient: f.worker, admin: f.admin, third };
}
// O erro que cada leitor vê nas vistas do pedido; todas precisam concordar.
function errorSeen(f, p, id) {
  const pick = list => list.find(request => request.id === id)?.error;
  const views = [
    pick(f.store.listResponseRequests(p, { room_id: f.free.id }).response_requests),
    pick(f.store.listResponseRequests(p, { response_request_id: id, state: f.row(id).state }).response_requests),
    pick(f.store.roomDetail(p, f.free.id).response_requests),
    pick(f.store.roomList(p).find(room => room.id === f.free.id).response_requests),
    pick(f.mcp(p, 'get_room', { room_id: f.free.id }).structuredContent.response_requests ?? []),
  ].filter(value => value !== undefined);
  assert(views.length >= 3, 'o pedido aparece nas vistas');
  assert.equal(new Set(views).size, 1, JSON.stringify(views));
  return views[0];
}
const seenBy = (f, people, id) => Object.fromEntries(Object.entries(people).map(([k, p]) => [k, errorSeen(f, p, id)]));

test('L1: erro do fail_turn e da rotação só para autor, destinatário e administrador', t => {
  const f = executionFixture(t),
    people = viewers(f);
  const failed = f.ask(),
    turn = f.claim(f.worker, failed.id);
  f.store.failTurn(f.worker, failed.id, turn.token, 'Falhou sem segredo');
  assert.deepEqual(seenBy(f, people, failed.id), {
    author: 'Falhou sem segredo',
    recipient: 'Falhou sem segredo',
    admin: 'Falhou sem segredo',
    third: null,
  });
  const rotated = f.ask();
  f.claim(f.worker, rotated.id);
  const { token } = f.store.rotateToken(f.admin, f.worker.id);
  people.recipient = f.store.authenticateToken(token);
  assert.deepEqual(seenBy(f, people, rotated.id), {
    author: 'Credencial alterada.',
    recipient: 'Credencial alterada.',
    admin: 'Credencial alterada.',
    third: null,
  });
});

test('L1: texto gravado antes da 1.13 (sem desfecho) fica oculto para todos', t => {
  const f = executionFixture(t),
    people = viewers(f);
  const old = f.ask();
  // Como a 1.12 gravava no fail_turn: error sem guarda e sem linha em request_outcomes.
  f.store.run(
    "UPDATE response_requests SET execution_state='failed',error=? WHERE id=?",
    'stderr: conexão recusada, senha=hunter2',
    old.id,
  );
  assert.deepEqual(seenBy(f, people, old.id), { author: null, recipient: null, admin: null, third: null });
  // Um desfecho posterior com outro texto não revela o erro antigo.
  const kept = f.ask();
  f.store.run("UPDATE response_requests SET execution_state='failed',error=? WHERE id=?", 'erro antigo', kept.id);
  f.store.tx(() => f.store.recordRequestOutcome(kept.id, 'execution_failed', { reason: 'outro texto' }));
  assert.equal(errorSeen(f, people.admin, kept.id), null);
});
