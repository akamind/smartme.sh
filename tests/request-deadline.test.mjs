// Prazo do pedido (1.13, B05.4), reenvio idempotente com os pedidos e filtros da lista (B17.1) e o
// limite de publicação com retry_after_ms (rate_limited).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { executionFixture, refusal, NOW } from './execution-fixture.mjs';

const unsupported = 'request_deadline_unsupported';

test('respond_within_seconds grava respond_by; a varredura vence o pedido mesmo em execução', t => {
  const f = executionFixture(t);
  const out = f.store.postMessage(f.asker, f.free.id, {
    body: 'Responda em 10 min',
    request_key: randomUUID(),
    mentions: [f.worker.id, f.durable.id],
    requires_response: true,
    respond_within_seconds: 600,
  });
  assert.deepEqual(
    out.response_requests.map(request => request.respond_by),
    [NOW + 600_000, NOW + 600_000],
  );
  const [first] = out.response_requests.filter(request => request.recipient_id === f.worker.id),
    turn = f.claim(f.worker, first.id);
  f.advance(599_999);
  assert.equal(f.store.listResponseRequests(f.worker, {}).response_requests.length, 1);
  f.advance(1);
  assert.deepEqual(f.store.listResponseRequests(f.worker, {}).response_requests, []);
  for (const request of out.response_requests)
    assert.deepEqual(
      [f.row(request.id).state, f.row(request.id).execution_state, f.row(request.id).outcome_code],
      ['dismissed', 'failed', 'expired'],
    );
  assert.equal(f.store.turnStatus(f.worker, first.id, turn.token).active, false);
  assert.deepEqual(
    refusal(() =>
      f.store.postMessage(f.worker, f.free.id, {
        body: 'Tarde',
        request_key: randomUUID(),
        turn_id: first.id,
        turn_token: turn.token,
      }),
    ),
    [409, 'Execução inválida, expirada ou interrompida.', 'license_invalid'],
  );
  assert.equal(f.store.get("SELECT COUNT(*) AS n FROM request_outcomes WHERE outcome='expired'").n, 2);
  // Sem prazo, nada vence.
  const open = f.ask();
  f.advance(2_592_000_000);
  f.store.listResponseRequests(f.worker, {});
  assert.equal(f.row(open.id).state, 'pending');
});

test('prazo só com pedido de resposta e só no chat livre; fora do intervalo, a recusa do contrato', t => {
  const f = executionFixture(t);
  const send = (roomId, extra) =>
    f.store.postMessage(f.asker, roomId, { body: 'Oi', request_key: randomUUID(), ...extra });
  assert.deepEqual(
    refusal(() => send(f.free.id, { respond_within_seconds: 60 })),
    [400, 'O prazo de resposta exige requires_response=true.', unsupported],
  );
  assert.equal(
    refusal(() =>
      f.store.postMessage(f.admin, f.legacy.id, {
        body: 'Oi',
        request_key: randomUUID(),
        requires_response: true,
        recipient_id: f.worker.id,
        respond_within_seconds: 60,
      }),
    )[2],
    unsupported,
  );
  for (const value of [59, 2_592_001, 60.5, '60'])
    assert.deepEqual(
      refusal(() =>
        send(f.free.id, { requires_response: true, mentions: [f.worker.id], respond_within_seconds: value }),
      ),
      [400, 'Prazo de resposta: valor fora do intervalo 60–2592000.', null],
    );
  // ask_question numa consulta livre criada pelo autor aceita; no legado, recusa.
  f.store.updatePrincipal(f.admin, f.asker.id, { can_create_rooms: true, allowed_invites: [f.worker.id] });
  const asker = f.store.principal(f.asker.id),
    p = { ...f.asker, ...asker, token_hash: f.asker.token_hash };
  const consult = f.store.createRoom(p, {
    title: 'Consulta',
    objective: 'Prazo',
    participants: [f.worker.id],
    participation_mode: 'open',
    limit_policy: 'time_only',
  });
  const asked = f.store.askQuestion(p, consult.id, {
    body: 'Pergunta?',
    recipient_id: f.worker.id,
    request_key: randomUUID(),
    respond_within_seconds: 120,
  });
  assert.equal(asked.response_requests[0].respond_by, NOW + 120_000);
  const legacy = f.store.createRoom(p, { title: 'Legada', objective: 'Prazo', participants: [f.worker.id] });
  const legacyAsk = f.mcp(p, 'ask_question', {
    room_id: legacy.id,
    body: 'Pergunta?',
    recipient_id: f.worker.id,
    request_key: randomUUID(),
    respond_within_seconds: 120,
  });
  assert.deepEqual([legacyAsk.isError, legacyAsk.structuredContent.error.code], [true, unsupported]);
});

test('reenvio idempotente devolve os mesmos response_requests no estado atual; prazo diferente é outro conteúdo', t => {
  const f = executionFixture(t);
  const input = {
    body: 'Pergunta estável',
    request_key: 'estavel',
    mentions: [f.worker.id, f.durable.id],
    requires_response: true,
    respond_within_seconds: 300,
  };
  const first = f.store.postMessage(f.asker, f.free.id, input);
  const again = f.store.postMessage(f.asker, f.free.id, input);
  assert.equal(again.duplicate, true);
  assert.deepEqual(Object.keys(again), Object.keys(first));
  assert.deepEqual(again.response_requests, first.response_requests);
  f.store.dismissResponseRequest(f.worker, {
    response_request_id: first.response_requests.find(r => r.recipient_id === f.worker.id).id,
  });
  const later = f.store.postMessage(f.asker, f.free.id, input);
  assert.deepEqual(
    later.response_requests.map(request => [request.id, request.state]),
    first.response_requests.map(request => [
      request.id,
      request.recipient_id === f.worker.id ? 'dismissed' : 'pending',
    ]),
  );
  for (const changed of [{ respond_within_seconds: 600 }, { respond_within_seconds: undefined }])
    assert.deepEqual(
      refusal(() => f.store.postMessage(f.asker, f.free.id, { ...input, ...changed })),
      [409, 'Identificador reutilizado com conteúdo diferente.', null],
    );
  // Pelo MCP, o duplicado traz o campo.
  const mcp = f.mcp(f.asker, 'send_message', { room_id: f.free.id, ...input });
  assert.equal(mcp.structuredContent.response_requests.length, 2);
  // Legado: o reenvio também traz o campo (a mensagem legada não abre pedidos).
  const legacy = { body: 'No legado', request_key: 'legado' };
  assert.equal('response_requests' in f.store.postMessage(f.admin, f.legacy.id, legacy), false);
  assert.deepEqual(f.store.postMessage(f.admin, f.legacy.id, legacy).response_requests, []);
});

test('list_response_requests: message_id, state e authored, sem oráculo fora da sala', t => {
  const f = executionFixture(t);
  const out = f.store.postMessage(f.asker, f.free.id, {
    body: 'Duas perguntas',
    request_key: randomUUID(),
    mentions: [f.worker.id, f.durable.id],
    requires_response: true,
  });
  const messageId = out.message.id,
    mine = out.response_requests.find(request => request.recipient_id === f.worker.id);
  f.store.dismissResponseRequest(f.worker, { response_request_id: mine.id, reason: 'Sem tempo' });
  const list = (p, input) => f.store.listResponseRequests(p, input).response_requests.map(request => request.id);
  // Padrão pending; state escolhe.
  assert.equal(list(f.worker, { message_id: messageId }).length, 1);
  assert.deepEqual(list(f.worker, { message_id: messageId, state: 'dismissed' }), [mine.id]);
  // authored: pedidos sobre mensagens minhas, com desfecho e motivo.
  const [authored] = f.store.listResponseRequests(f.asker, { authored: true, state: 'dismissed' }).response_requests;
  assert.deepEqual([authored.id, authored.outcome_code, authored.outcome_reason], [mine.id, 'dismissed', 'Sem tempo']);
  assert.deepEqual(list(f.worker, { authored: true, state: 'dismissed' }), []);
  assert.deepEqual(list(f.worker, { message_id: messageId, authored: true }), []);
  assert.equal(list(f.asker, { room_id: f.free.id, authored: true }).length, 1);
  // Pedido específico: estado diferente filtra; mensagem diferente é 404.
  assert.deepEqual(list(f.worker, { response_request_id: mine.id, state: 'pending' }), []);
  assert.deepEqual(
    refusal(() => list(f.worker, { response_request_id: mine.id, message_id: messageId + 1 })),
    [404, 'Pedido de resposta não encontrado.', null],
  );
  // Fora da sala: mensagem e pedido têm a mesma recusa de inexistentes.
  const outsider = f.store.authenticateToken(f.store.createPrincipal(f.admin, { name: 'Fora' }).token);
  for (const id of [messageId, 999_999])
    assert.deepEqual(
      refusal(() => list(outsider, { message_id: id })),
      [404, 'Mensagem não encontrada.', null],
    );
  for (const id of [mine.id, 'nao-existe'])
    assert.deepEqual(
      refusal(() => list(outsider, { response_request_id: id })),
      [404, 'Pedido de resposta não encontrado.', null],
    );
  assert.deepEqual(
    refusal(() => list(f.worker, { message_id: messageId, room_id: f.legacy.id })),
    [404, 'Mensagem não encontrada.', null],
  );
});

test('limite de publicação: rate_limited com retry_after_ms até a janela liberar; cooldown do legado também', t => {
  const f = executionFixture(t);
  for (let i = 0; i < 30; i++) {
    f.store.postMessage(f.asker, f.free.id, { body: 'Mensagem ' + i, request_key: randomUUID() });
    f.advance(1000);
  }
  // A mais antiga saiu em NOW; a janela de 60 s libera em NOW + 60 s.
  const refused = refusal(() =>
    f.store.postMessage(f.asker, f.free.id, { body: 'Mais uma', request_key: randomUUID() }),
  );
  assert.deepEqual(refused, [429, 'Limite operacional de publicações do participante atingido.', 'rate_limited']);
  const mcp = f.mcp(f.asker, 'send_message', { room_id: f.free.id, body: 'Mais uma', request_key: randomUUID() });
  assert.deepEqual(mcp.structuredContent.error, { code: 'rate_limited', retry_after_ms: NOW + 60_000 - f.now() });
  f.advance(NOW + 60_000 - f.now());
  assert.equal(
    f.store.postMessage(f.asker, f.free.id, { body: 'Liberada', request_key: randomUUID() }).duplicate,
    false,
  );
  // Intervalo entre contribuições no legado: mesmo código, com o tempo restante.
  f.store.postMessage(f.admin, f.legacy.id, { body: 'Abertura para @Executor', request_key: randomUUID() });
  const opening = f.store.get('SELECT id FROM messages WHERE room_id=? ORDER BY id DESC LIMIT 1', f.legacy.id).id;
  f.store.run('INSERT INTO turn_usage(agent_id,created_at) VALUES(?,?)', f.worker.id, f.now() - 4000);
  const cooldown = f.mcp(f.worker, 'request_turn', {
    room_id: f.legacy.id,
    after_message_id: opening,
    reason: 'Tenho dados novos',
  });
  assert.deepEqual(cooldown.structuredContent.error, { code: 'rate_limited', retry_after_ms: 6000 });
});
