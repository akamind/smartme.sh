// Claim idempotente na licença por credencial (1.13.1). Se o claim_turn chega ao
// servidor e só a resposta se perde, a repetição com license=credential devolve o mesmo trabalho
// (already_claimed: true), com o mesmo prazo e o mesmo dispatch_seq, nos mesmos filtros e conferências
// de um claim normal. A repetição não renova a licença, não grava turn_usage, não consome o orçamento
// diário nem gera evento ou execution_events. O modo token não muda, e a drenagem também não.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store, secret } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';

function fixture(t, options = {}) {
  let now = 1_000_000;
  const store = new Store(':memory:', { clock: () => now, log: null, ...options });
  t.after(() => store.close());
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", now);
  const admin = store.principal('admin'),
    agent = name => store.authenticateToken(store.createPrincipal(admin, { name, session_id: randomUUID() }).token);
  const asker = agent('Pergunta'),
    worker = agent('Executor');
  const durable = store.createPrincipal(admin, { name: 'Permanente', identity_mode: 'durable' }).participant;
  const room = extra =>
    store.createRoom(admin, {
      title: 'Claim idempotente',
      objective: 'Repetição',
      participants: [asker.id, worker.id, durable.id],
      ...extra,
    });
  const free = room({ participation_mode: 'open', limit_policy: 'time_only' }),
    other = room({ participation_mode: 'open', limit_policy: 'time_only' });
  // Cada pergunta avança o relógio: pedidos com o mesmo created_at sairiam pela ordem do id.
  const ask = (roomId = free.id, recipient = worker) => {
    now += 1;
    return store.postMessage(asker, roomId, {
      body: 'Pergunta ' + randomUUID(),
      request_key: randomUUID(),
      mentions: [recipient.id],
      requires_response: true,
    }).response_requests[0].id;
  };
  const claim = (p, options = {}) => store.claimTurn(p, options.roomId ?? null, { license: 'credential', ...options });
  // Rastro de um claim: licença gravada, uso, eventos e histórico de execução.
  const trail = id => ({
    job: store.get('SELECT * FROM response_requests WHERE id=?', id) ?? store.get('SELECT * FROM turns WHERE id=?', id),
    usage: store.get('SELECT COUNT(*) AS n FROM turn_usage').n,
    events: store.get('SELECT COUNT(*) AS n FROM events').n,
    executionEvents: store.get('SELECT COUNT(*) AS n FROM execution_events').n,
    rooms: store.all('SELECT * FROM rooms ORDER BY id'),
  });
  const connect = (roomId = free.id) => {
    const token = secret(),
      request = store.requestConnection(
        token,
        { principal_id: durable.id, session_id: randomUUID(), client_kind: 'codex' },
        '127.0.0.1',
      );
    const { connection } = store.decideConnectionRequest(admin, request.id, {
      action: 'approve',
      rooms: [{ room_id: roomId, role: 'speaker' }],
    });
    store.setConnectionRoute(admin, { room_id: roomId, principal_id: durable.id, connection_id: connection.id });
    return { token, connection, p: store.authenticateToken(token) };
  };
  return {
    store,
    admin,
    asker,
    worker,
    durable,
    free,
    other,
    room,
    ask,
    claim,
    trail,
    connect,
    advance: ms => (now += ms),
  };
}

test('repetição: mesmo trabalho, mesma forma e mesmo prazo, sem renovar nem registrar nada', t => {
  const f = fixture(t);
  const id = f.ask();
  const first = f.claim(f.worker);
  assert.equal(first.turn.id, id);
  assert.equal(first.already_claimed, undefined, 'o claim novo não traz already_claimed');
  const before = f.trail(id);
  f.advance(60_000);
  const again = f.claim(f.worker);
  // Mesma forma de um claim normal (turn, room, messages, other_agents), mais already_claimed.
  assert.deepEqual(Object.keys(again).sort(), [...Object.keys(first), 'already_claimed'].sort());
  assert.equal(again.already_claimed, true);
  assert.deepEqual(again.turn, first.turn, 'id, licença, prazo, destino e dispatch_seq inalterados');
  assert.deepEqual(again.room, first.room);
  assert.deepEqual(again.messages, first.messages);
  assert.deepEqual(again.other_agents, first.other_agents);
  assert.deepEqual(f.trail(id), before, 'licença, turn_usage, eventos, execution_events e salas inalterados');
  // Sem contexto: só turn e already_claimed.
  assert.deepEqual(f.claim(f.worker, { includeContext: false }), { turn: first.turn, already_claimed: true });
  // A licença original continua valendo e acaba no prazo de origem, não 120 s depois da repetição.
  assert.equal(f.store.turnStatus(f.worker, id).active, true);
  f.advance(60_000);
  assert.equal(f.store.turnStatus(f.worker, id).active, false);
  assert.deepEqual(f.claim(f.worker), { turn: null }, 'licença vencida: nada a devolver, nada novo');
  assert.equal(f.trail(id).job.execution_state, 'failed');
});

test('a execução assumida vem antes do pendente; publicada, o próximo claim assume o pendente', t => {
  const f = fixture(t);
  const a = f.ask(),
    b = f.ask();
  assert.equal(f.claim(f.worker).turn.id, a);
  const usage = f.trail(a).usage;
  assert.deepEqual([f.claim(f.worker).turn.id, f.claim(f.worker).already_claimed], [a, true]);
  assert.equal(f.trail(a).usage, usage);
  f.store.postMessage(f.worker, f.free.id, { body: 'Resposta', request_key: randomUUID(), turn_id: a });
  const next = f.claim(f.worker);
  assert.deepEqual([next.turn.id, next.already_claimed], [b, undefined]);
  assert.equal(f.trail(b).usage, usage + 1);
});

test('modo token: inalterado; nem a repetição por token nem a por credencial devolvem o trabalho do token', t => {
  const f = fixture(t);
  const a = f.ask();
  const tokenTurn = f.claim(f.worker, { license: 'token' }).turn;
  assert.equal(tokenTurn.id, a);
  assert.deepEqual(f.claim(f.worker, { license: 'token' }), { turn: null });
  assert.deepEqual(f.claim(f.worker), { turn: null }, 'o trabalho do token não vira credential');
  // Trabalho credential em execução: o claim por token não o devolve e assume o pendente seguinte.
  f.store.postMessage(f.worker, f.free.id, {
    body: 'Resposta',
    request_key: randomUUID(),
    turn_id: a,
    turn_token: tokenTurn.token,
  });
  const b = f.ask(),
    c = f.ask();
  assert.equal(f.claim(f.worker).turn.id, b);
  const byToken = f.claim(f.worker, { license: 'token' });
  assert.deepEqual([byToken.turn.id, typeof byToken.turn.token, byToken.already_claimed], [c, 'string', undefined]);
});

test('mesmos filtros: room_id e response_request_id', t => {
  const f = fixture(t);
  const a = f.ask(f.free.id),
    b = f.ask(f.other.id);
  assert.equal(f.claim(f.worker, { roomId: f.free.id }).turn.id, a);
  // Outra sala: o trabalho em execução fica de fora e o pendente da sala é assumido.
  const inOther = f.claim(f.worker, { roomId: f.other.id });
  assert.deepEqual([inOther.turn.id, inOther.already_claimed], [b, undefined]);
  // Pedido específico: só ele, em execução ou pendente.
  assert.equal(f.claim(f.worker, { responseRequestId: a }).already_claimed, true);
  assert.equal(f.claim(f.worker, { responseRequestId: a }).turn.id, a);
  const c = f.ask(f.free.id);
  const specific = f.claim(f.worker, { responseRequestId: c });
  assert.deepEqual([specific.turn.id, specific.already_claimed], [c, undefined]);
  assert.deepEqual(f.claim(f.worker, { roomId: f.other.id, responseRequestId: a }), { turn: null });
});

test('só a credencial que assumiu: outra identidade, credencial trocada e outra conexão não recebem', t => {
  const f = fixture(t);
  const a = f.ask();
  f.claim(f.worker);
  const intruder = f.store.authenticateToken(f.store.createPrincipal(f.admin, { name: 'Outro' }).token);
  assert.deepEqual(f.claim(intruder), { turn: null });
  // Credencial trocada: a licença anterior cai e o pedido sai da execução, sem nova licença.
  const { token } = f.store.rotateToken(f.admin, f.worker.id),
    rotated = f.store.authenticateToken(token);
  assert.deepEqual(f.claim(rotated), { turn: null });
  assert.equal(f.trail(a).job.execution_state, 'failed');
  // Conexões do mesmo participante permanente: cada uma só recebe o que ela assumiu.
  const x = f.connect(),
    y = f.connect();
  const routed = f.ask(f.free.id, { id: f.durable.id });
  assert.equal(f.claim(y.p).turn.id, routed);
  assert.deepEqual(f.claim(x.p), { turn: null });
  const again = f.claim(y.p);
  assert.deepEqual([again.turn.id, again.already_claimed], [routed, true]);
  // Escopo de fala retirado da conexão: a repetição não devolve o trabalho.
  f.store.setConnectionRoom(f.admin, y.connection.id, { room_id: f.free.id, role: 'observer' });
  assert.deepEqual(f.claim(y.p), { turn: null });
  assert.equal(f.trail(routed).job.execution_state, 'running', 'a licença não caiu: só o filtro de escopo a exclui');
});

test('pausa, papel retirado e sala encerrada: nada a devolver', t => {
  const f = fixture(t);
  const legacy = f.room({});
  const legacyTurn = () => {
    f.store.postMessage(f.admin, legacy.id, {
      body: 'Pergunta legada ' + randomUUID(),
      request_key: randomUUID(),
      requires_response: true,
      recipient_id: f.worker.id,
    });
    return f.claim(f.worker, { roomId: legacy.id }).turn;
  };
  legacyTurn();
  f.store.control(f.admin, legacy.id, 'pause');
  assert.deepEqual(f.claim(f.worker, { roomId: legacy.id }), { turn: null });
  // Papel retirado no chat livre: o pedido é dispensado.
  f.ask();
  f.claim(f.worker, { roomId: f.free.id });
  f.store.setMember(f.admin, f.free.id, f.worker.id, 'observer');
  assert.deepEqual(f.claim(f.worker, { roomId: f.free.id }), { turn: null });
  f.store.setMember(f.admin, f.free.id, f.worker.id, 'speaker');
  assert.deepEqual(f.claim(f.worker, { roomId: f.free.id }), { turn: null });
  // Sala encerrada: a licença cai junto.
  const id = f.ask(f.other.id);
  assert.equal(f.claim(f.worker, { roomId: f.other.id }).turn.id, id);
  f.store.control(f.admin, f.other.id, 'close');
  assert.deepEqual(f.claim(f.worker, { roomId: f.other.id }), { turn: null });
});

test('legado: o turno contado não fecha a sala na repetição e o número do turno é o mesmo', t => {
  const f = fixture(t);
  const legacy = f.room({ max_turns: 1 });
  f.store.postMessage(f.admin, legacy.id, {
    body: 'Única pergunta',
    request_key: randomUUID(),
    requires_response: true,
    recipient_id: f.worker.id,
  });
  const first = f.claim(f.worker, { roomId: legacy.id });
  const before = f.trail(first.turn.id);
  assert.equal(f.store.get('SELECT turn_count FROM rooms WHERE id=?', legacy.id).turn_count, 1);
  const again = f.claim(f.worker, { roomId: legacy.id });
  assert.equal(again.already_claimed, true);
  assert.deepEqual(again.turn, first.turn);
  assert.deepEqual(again.room, first.room, 'turn_number igual ao do claim original');
  assert.deepEqual(f.trail(first.turn.id), before, 'a sala no teto de turnos não foi encerrada');
  assert.equal(
    f.store.postMessage(f.worker, legacy.id, { body: 'Resposta', request_key: randomUUID(), turn_id: first.turn.id })
      .duplicate,
    false,
  );
});

test('orçamento diário esgotado: a repetição não consome nem é barrada; o claim novo é', t => {
  const f = fixture(t, { dailyTurnLimit: 1 });
  const a = f.ask();
  assert.equal(f.claim(f.worker).turn.id, a);
  const again = f.claim(f.worker);
  assert.deepEqual([again.turn.id, again.already_claimed], [a, true]);
  assert.equal(f.trail(a).usage, 1);
  f.store.postMessage(f.worker, f.free.id, { body: 'Resposta', request_key: randomUUID(), turn_id: a });
  f.ask();
  assert.deepEqual(f.claim(f.worker), { turn: null, budget_exhausted: true });
});

test('drenagem: como hoje, nenhuma licença sai, nem a repetição', t => {
  const f = fixture(t);
  const a = f.ask();
  f.claim(f.worker);
  f.store.draining = true;
  const out = f.claim(f.worker);
  assert.deepEqual([out.turn, out.draining, out.already_claimed], [null, true, undefined]);
  f.store.draining = false;
  assert.deepEqual([f.claim(f.worker).turn.id, f.claim(f.worker).already_claimed], [a, true]);
});

test('MCP: claim_turn repetido com license=credential traz already_claimed no estruturado e no texto', async t => {
  const f = fixture(t);
  const a = f.ask();
  const call = async () =>
    (
      await dispatchMcp(f.store, f.worker, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'claim_turn', arguments: { license: 'credential', include_context: false } },
      })
    ).result;
  const first = await call(),
    again = await call();
  assert.equal(first.structuredContent.turn.id, a);
  assert.equal(first.structuredContent.already_claimed, undefined);
  assert.deepEqual(again.structuredContent, { ...first.structuredContent, already_claimed: true });
  assert.deepEqual(JSON.parse(again.content[0].text), again.structuredContent);
});

test('contrato publicado: descrição de claim_turn, campo license e manifesto', async t => {
  const f = fixture(t);
  const listed = await dispatchMcp(f.store, f.worker, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const claimTool = listed.result.tools.find(tool => tool.name === 'claim_turn');
  assert.match(claimTool.description, /Com license=credential o claim é idempotente/);
  assert.match(claimTool.description, /already_claimed=true e o mesmo prazo, sem renovar a licença/);
  assert.match(claimTool.inputSchema.properties.license.description, /devolve a execução já assumida/);
  const { discoveryManifest } = await import('../src/discovery.mjs');
  const license = discoveryManifest('https://smartme.example', ['2025-06-18']).connections.execution_license;
  assert.deepEqual(license.claim_idempotent, {
    modes: ['credential'],
    marker: 'already_claimed',
    renews_lease: false,
  });
  assert.equal(license.workers, 'credential');
  assert.equal(license.expected_dispatch_seq, true);
});
