// Escopo de salas da conexão pelo administrador (1.13, B01.7), histórico pelo HTTP e a atribuição
// inicial no histórico (assigned em assign()). O escopo nunca passa da participação atual.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { executionFixture, refusal } from './execution-fixture.mjs';

const audit = (f, connectionId) =>
  f.store
    .all('SELECT action,room_id,actor_id FROM connection_audit WHERE connection_id=? ORDER BY id', connectionId)
    .map(row => [row.action, row.room_id, row.actor_id]);

test('administrador amplia, reduz e remove o escopo de uma conexão, com auditoria', t => {
  const f = executionFixture(t);
  const id = f.a.connection_id;
  // Sem participação na sala legada: nada a conceder.
  assert.deepEqual(
    refusal(() => f.store.setConnectionRoom(f.admin, id, { room_id: f.legacy.id, role: 'observer' })),
    [409, 'O participante precisa de acesso atual à sala.', null],
  );
  f.store.setMember(f.admin, f.legacy.id, f.durable.id, 'observer');
  assert.deepEqual(
    refusal(() => f.store.setConnectionRoom(f.admin, id, { room_id: f.legacy.id, role: 'speaker' })),
    [403, 'O escopo não pode ampliar o papel do participante.', null],
  );
  const added = f.store.setConnectionRoom(f.admin, id, { room_id: f.legacy.id, role: 'observer' });
  assert.deepEqual(
    [added.role, added.duplicate, added.rooms.map(room => [room.room_id, room.role]).sort()],
    [
      'observer',
      undefined,
      [
        [f.free.id, 'speaker'],
        [f.legacy.id, 'observer'],
      ].sort(),
    ],
  );
  assert.equal(f.store.setConnectionRoom(f.admin, id, { room_id: f.legacy.id, role: 'observer' }).duplicate, true);
  // A conexão passa a ler a sala legada, sem publicar nela.
  assert.equal(f.store.roomDetail(f.a, f.legacy.id).id, f.legacy.id);
  assert.equal(refusal(() => f.store.postMessage(f.a, f.legacy.id, { body: 'Oi', request_key: randomUUID() }))[0], 403);
  // Reduzir: sem a sala livre, a conexão não assume nem vê os pedidos dela.
  const request = f.ask(f.durable);
  const removed = f.store.setConnectionRoom(f.admin, id, { room_id: f.free.id, role: null });
  assert.deepEqual(
    removed.rooms.map(room => room.room_id),
    [f.legacy.id],
  );
  assert.equal(f.claim(f.a, request.id), null);
  assert.equal(refusal(() => f.store.roomDetail(f.a, f.free.id))[0], 404);
  assert.deepEqual(audit(f, id).slice(-2), [
    ['scope_observer', f.legacy.id, 'admin'],
    ['scope_removed', f.free.id, 'admin'],
  ]);
});

test('escopo: conexão encerrada, inexistente, sala alheia e quem não é administrador são recusados', async t => {
  const f = executionFixture(t);
  f.store.revokeConnection(f.admin, f.b.connection_id);
  assert.deepEqual(
    refusal(() => f.store.setConnectionRoom(f.admin, f.b.connection_id, { room_id: f.free.id, role: null })),
    [409, 'Conexão encerrada ou revogada.', null],
  );
  assert.deepEqual(
    refusal(() => f.store.setConnectionRoom(f.admin, 'nao-existe', { room_id: f.free.id, role: null })),
    [404, 'Conexão não encontrada.', null],
  );
  assert.deepEqual(
    refusal(() => f.store.setConnectionRoom(f.admin, f.a.connection_id, { room_id: 'nao-existe', role: null })),
    [404, 'Sala não encontrada.', null],
  );
  for (const p of [f.worker, f.a])
    assert.equal(
      refusal(() => f.store.setConnectionRoom(p, f.a.connection_id, { room_id: f.free.id, role: null }))[0],
      403,
    );
  assert.deepEqual(
    refusal(() => f.store.setConnectionRoom(f.admin, f.a.connection_id, { room_id: f.free.id })),
    [400, 'Papel de sala inválido.', null],
  );
  // Pelo HTTP do painel.
  const out = await f.http('POST', `/api/connections/${f.a.connection_id}/rooms`, {
    room_id: f.free.id,
    role: 'observer',
  });
  assert.deepEqual([out.status, out.json.role], [200, 'observer']);
  assert.equal(
    f.store.get('SELECT role FROM connection_rooms WHERE connection_id=? AND room_id=?', f.a.connection_id, f.free.id)
      .role,
    'observer',
  );
});

test('atribuição inicial grava assigned; GET /api/executions/events devolve o histórico em ordem', async t => {
  const f = executionFixture(t);
  // Sem rota: o pedido ao permanente nasce sem executor e o administrador o atribui.
  f.store.setConnectionRoute(f.admin, { room_id: f.free.id, principal_id: f.durable.id, connection_id: null });
  const request = f.ask(f.durable);
  assert.equal(request.target_connection_id, null);
  f.store.assignExecutionConnection(f.admin, { response_request_id: request.id, connection_id: f.a.connection_id });
  f.store.reassignExecution(f.admin, {
    response_request_id: request.id,
    connection_id: f.b.connection_id,
    reason: 'Troca',
  });
  const out = await f.http('GET', `/api/executions/events?job_type=response_request&job_id=${request.id}`);
  assert.equal(out.status, 200);
  assert.deepEqual(
    out.json.events.map(event => [
      event.action,
      event.from_connection_id,
      event.to_connection_id,
      event.dispatch_seq,
      event.actor_id,
    ]),
    [
      ['assigned', null, f.a.connection_id, 1, 'admin'],
      ['reassigned', f.a.connection_id, f.b.connection_id, 2, 'admin'],
    ],
  );
  assert.deepEqual(Object.keys(out.json), ['job_type', 'job_id', 'events']);
  assert.deepEqual(await f.http('GET', '/api/executions/events?job_type=outro&job_id=x'), {
    status: 400,
    json: { error: 'Tipo de execução inválido.' },
  });
  // A repetição da atribuição não duplica o histórico.
  const again = f.ask(f.durable);
  for (let i = 0; i < 2; i++)
    f.store.assignExecutionConnection(f.admin, { response_request_id: again.id, connection_id: f.a.connection_id });
  assert.equal(f.events('response_request', again.id).length, 1);
  // Pelo HTTP, a recusa com código do catálogo no corpo.
  const running = f.ask(f.durable);
  f.store.assignExecutionConnection(f.admin, { response_request_id: running.id, connection_id: f.a.connection_id });
  f.claim(f.a, running.id);
  assert.deepEqual(
    await f.http('POST', '/api/executions/reassign', {
      response_request_id: running.id,
      connection_id: f.b.connection_id,
      reason: 'Troca',
    }),
    {
      status: 409,
      json: {
        error: 'A execução está em andamento: confirme com interrupt=true para anular a licença vigente.',
        code: 'execution_running',
      },
    },
  );
});

test('escopo: a participação atual é conferida antes do atalho duplicate (I5)', async t => {
  const f = executionFixture(t);
  const id = f.a.connection_id,
    role = () => f.store.get('SELECT role FROM connection_rooms WHERE connection_id=? AND room_id=?', id, f.free.id);
  const before = audit(f, id).length;
  // Membro rebaixado a observador; connection_rooms ainda guarda speaker. Pedir speaker de novo não
  // sai pelo atalho duplicate: é a mesma recusa de quem amplia o papel.
  f.store.setMember(f.admin, f.free.id, f.durable.id, 'observer');
  assert.equal(role().role, 'speaker');
  assert.deepEqual(
    refusal(() => f.store.setConnectionRoom(f.admin, id, { room_id: f.free.id, role: 'speaker' })),
    [403, 'O escopo não pode ampliar o papel do participante.', null],
  );
  assert.deepEqual(await f.http('POST', `/api/connections/${id}/rooms`, { room_id: f.free.id, role: 'speaker' }), {
    status: 403,
    json: { error: 'O escopo não pode ampliar o papel do participante.' },
  });
  // Rebaixar o escopo ao papel atual continua valendo, e a repetição sai pelo atalho.
  const lowered = f.store.setConnectionRoom(f.admin, id, { room_id: f.free.id, role: 'observer' });
  assert.deepEqual([lowered.role, lowered.duplicate], ['observer', undefined]);
  assert.equal(f.store.setConnectionRoom(f.admin, id, { room_id: f.free.id, role: 'observer' }).duplicate, true);
  // Sem participação: nem o atalho devolve o escopo antigo; remover o escopo continua possível.
  f.store.setMember(f.admin, f.free.id, f.durable.id, 'removed');
  assert.deepEqual(
    refusal(() => f.store.setConnectionRoom(f.admin, id, { room_id: f.free.id, role: 'observer' })),
    [409, 'O participante precisa de acesso atual à sala.', null],
  );
  assert.equal(role().role, 'observer');
  assert.deepEqual(
    f.store.setConnectionRoom(f.admin, id, { room_id: f.free.id, role: null }).rooms.map(room => room.room_id),
    [],
  );
  assert.equal(f.store.setConnectionRoom(f.admin, id, { room_id: f.free.id, role: null }).duplicate, true);
  // Só as mudanças reais ficam na auditoria; recusas e repetições não gravam nada.
  assert.deepEqual(audit(f, id).slice(before), [
    ['scope_observer', f.free.id, 'admin'],
    ['scope_removed', f.free.id, 'admin'],
  ]);
});
