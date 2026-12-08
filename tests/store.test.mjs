import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
const seed = () => {
  let now = 1000000;
  const store = new Store(':memory:', { clock: () => now });
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Admin','human','admin','admin',?)",
    now,
  );
  const admin = store.principal('admin');
  const c = store.createPrincipal(admin, { name: 'Claude', provider: 'claude' }),
    x = store.createPrincipal(admin, { name: 'Codex', provider: 'codex' });
  const claude = store.authenticateToken(c.token),
    codex = store.authenticateToken(x.token);
  const room = (extra = {}) =>
    store.createRoom(admin, {
      title: 'Discussão',
      objective: 'Comparar duas soluções',
      participants: [claude.id, codex.id],
      ...extra,
    });
  return {
    store,
    admin,
    claude,
    codex,
    c,
    x,
    room,
    advance: ms => {
      now += ms;
    },
  };
};
const ask = (f, r, agent, key = 'ask-1') =>
  f.store.postMessage(f.admin, r.id, {
    body: 'Qual solução você sugere?',
    requires_response: true,
    recipient_id: agent.id,
    request_key: key,
    kind: 'question',
  });
const reply = (f, r, p, context, extra = {}) =>
  f.store.postMessage(p, r.id, {
    body: 'Uma resposta nova.',
    request_key: context.turn.id,
    turn_id: context.turn.id,
    turn_token: context.turn.token,
    ...extra,
  });
function fixture(t) {
  const f = seed();
  t.after(() => f.store.close());
  return f;
}
const denies = (fn, status) => assert.throws(fn, e => e.status === status);

test('credenciais distintas identificam cada agente e não são retornadas na consulta', t => {
  const f = fixture(t);
  assert.notEqual(f.c.token, f.x.token);
  assert.equal(f.store.authenticateToken(f.c.token).id, f.claude.id);
  const out = dispatchMcp(f.store, f.claude, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'whoami', arguments: {} },
  });
  assert.equal(out.result.structuredContent.token_hash, undefined);
  assert(!JSON.stringify(out).includes(f.c.token));
  denies(() => f.store.authenticateToken('x'.repeat(43)), 401);
});
test('salas privadas são invisíveis para quem não é membro', t => {
  const f = fixture(t);
  const r = f.store.createRoom(f.admin, { title: 'Privada', objective: 'Privada', participants: [f.claude.id] });
  assert.equal(f.store.roomList(f.codex).length, 0);
  denies(() => f.store.roomDetail(f.codex, r.id), 404);
  assert.equal(f.store.roomList(f.claude).length, 1);
});
test('autor e resposta ao pedido são derivados da credencial e do turno', t => {
  const f = fixture(t),
    r = f.room();
  const question = ask(f, r, f.claude);
  const context = f.store.claimTurn(f.claude);
  const out = reply(f, r, f.claude, context);
  assert.equal(out.message.author_id, f.claude.id);
  assert.equal(out.message.reply_to, question.message.id);
});
test('um agente não publica sem turno nem assume turno de outro agente', t => {
  const f = fixture(t),
    r = f.room();
  ask(f, r, f.claude);
  assert.equal(f.store.claimTurn(f.codex).turn, null);
  denies(() => f.store.postMessage(f.codex, r.id, { body: 'Intrusão', request_key: 'intrusao' }), 409);
});
test('um único turno pode ser assumido em cada sala', t => {
  const f = fixture(t),
    r = f.room();
  ask(f, r, f.claude);
  assert(f.store.claimTurn(f.claude).turn);
  assert.equal(f.store.claimTurn(f.claude).turn, null);
  denies(() => ask(f, r, f.codex, 'ask-2'), 409);
});
test('repetir envio não cria mensagem duplicada nem novo turno', t => {
  const f = fixture(t),
    r = f.room();
  ask(f, r, f.claude);
  const c = f.store.claimTurn(f.claude);
  const first = reply(f, r, f.claude, c, { kind: 'question', requires_response: true, recipient_id: f.codex.id });
  const again = reply(f, r, f.claude, c, { kind: 'question', requires_response: true, recipient_id: f.codex.id });
  assert.equal(first.message.id, again.message.id);
  assert(again.duplicate);
  assert.equal(f.store.all('SELECT * FROM messages').length, 2);
  assert.equal(f.store.all("SELECT * FROM turns WHERE state='pending'").length, 1);
});
test('uma segunda resposta com nova chave para o mesmo turno é recusada', t => {
  const f = fixture(t),
    r = f.room();
  ask(f, r, f.claude);
  const c = f.store.claimTurn(f.claude);
  reply(f, r, f.claude, c);
  denies(() => reply(f, r, f.claude, c, { request_key: 'second-response' }), 409);
});
test('agradecimento ou conclusão sem pergunta não aciona outro agente', t => {
  const f = fixture(t),
    r = f.room();
  ask(f, r, f.claude);
  const c = f.store.claimTurn(f.claude);
  reply(f, r, f.claude, c, { body: 'Conclusão: opção A.', kind: 'conclusion' });
  assert.equal(f.store.claimTurn(f.codex).turn, null);
  const room = f.store.roomDetail(f.admin, r.id);
  assert.equal(room.state, 'waiting');
  assert.equal(room.summary, 'Conclusão: opção A.');
});
test('limite de turnos encerra um pingue-pongue mesmo com novas perguntas', t => {
  const f = fixture(t),
    r = f.room({ max_turns: 3 });
  ask(f, r, f.claude);
  let agent = f.claude,
    other = f.codex;
  for (let i = 0; i < 3; i++) {
    const context = f.store.claimTurn(agent);
    assert(context.turn);
    reply(f, r, agent, context, {
      body: `Pergunta nova ${i}`,
      kind: 'question',
      requires_response: true,
      recipient_id: other.id,
    });
    [agent, other] = [other, agent];
  }
  assert.equal(f.store.roomDetail(f.admin, r.id).state, 'closed');
  assert.equal(f.store.claimTurn(agent).turn, null);
  assert.equal(f.store.get('SELECT turn_count FROM rooms WHERE id=?', r.id).turn_count, 3);
});
test('pausa revoga imediatamente a licença da resposta em andamento', t => {
  const f = fixture(t),
    r = f.room();
  ask(f, r, f.claude);
  const c = f.store.claimTurn(f.claude);
  f.store.control(f.admin, r.id, 'pause');
  assert.equal(f.store.turnStatus(f.claude, c.turn.id, c.turn.token).active, false);
  denies(() => reply(f, r, f.claude, c), 409);
});
test('retomar gera uma nova licença e a antiga continua inválida', t => {
  const f = fixture(t),
    r = f.room();
  ask(f, r, f.claude);
  const old = f.store.claimTurn(f.claude);
  f.store.control(f.admin, r.id, 'pause');
  f.store.control(f.admin, r.id, 'resume');
  const current = f.store.claimTurn(f.claude);
  assert.equal(old.turn.id, current.turn.id);
  assert.notEqual(old.turn.token, current.turn.token);
  denies(() => reply(f, r, f.claude, old), 409);
  reply(f, r, f.claude, current);
});
test('encerrar bloqueia todos os próximos turnos e publicações', t => {
  const f = fixture(t),
    r = f.room();
  ask(f, r, f.claude);
  const c = f.store.claimTurn(f.claude);
  f.store.control(f.admin, r.id, 'close');
  denies(() => reply(f, r, f.claude, c), 409);
  assert.equal(f.store.claimTurn(f.codex).turn, null);
  denies(() => f.store.control(f.admin, r.id, 'resume'), 409);
});
test('prazo começa no primeiro turno e é mantido durante a pausa', t => {
  const f = fixture(t),
    r = f.room({ max_seconds: 60 });
  f.advance(1000000);
  assert.equal(f.store.roomDetail(f.admin, r.id).state, 'active');
  ask(f, r, f.claude);
  f.store.claimTurn(f.claude);
  f.store.control(f.admin, r.id, 'pause');
  f.advance(60001);
  assert.equal(f.store.roomDetail(f.admin, r.id).state, 'closed');
});
test('licença expirada pausa a sala sem repetir automaticamente a execução', t => {
  const f = fixture(t),
    r = f.room();
  ask(f, r, f.claude);
  const c = f.store.claimTurn(f.claude);
  f.advance(120001);
  assert.equal(f.store.turnStatus(f.claude, c.turn.id, c.turn.token).active, false);
  assert.equal(f.store.roomDetail(f.admin, r.id).state, 'paused');
  assert.equal(f.store.claimTurn(f.claude).turn, null);
});
test('revogar credencial bloqueia leitura, publicação e sessão corrente', t => {
  const f = fixture(t),
    r = f.room();
  ask(f, r, f.claude);
  const c = f.store.claimTurn(f.claude);
  f.store.updatePrincipal(f.admin, f.claude.id, { enabled: false });
  denies(() => f.store.authenticateToken(f.c.token), 401);
  denies(() => f.store.roomDetail(f.claude, r.id), 401);
  denies(() => reply(f, r, f.claude, c), 401);
  assert.equal(f.store.roomDetail(f.admin, r.id).state, 'paused');
});
test('rotação de token invalida o anterior e interrompe o turno', t => {
  const f = fixture(t),
    r = f.room();
  ask(f, r, f.claude);
  f.store.claimTurn(f.claude);
  const out = f.store.rotateToken(f.admin, f.claude.id);
  denies(() => f.store.authenticateToken(f.c.token), 401);
  assert.equal(f.store.authenticateToken(out.token).id, f.claude.id);
  assert.equal(f.store.roomDetail(f.admin, r.id).state, 'paused');
});
test('silenciar permite leitura mas bloqueia fala e interrompe execução', t => {
  const f = fixture(t),
    r = f.room();
  ask(f, r, f.claude);
  const c = f.store.claimTurn(f.claude);
  f.store.setMember(f.admin, r.id, f.claude.id, 'muted');
  assert(f.store.roomDetail(f.claude, r.id));
  denies(() => reply(f, r, f.claude, c), 403);
  assert.equal(f.store.claimTurn(f.claude).turn, null);
});
test('remoção da sala bloqueia também leitura e eventos', t => {
  const f = fixture(t),
    r = f.room();
  assert(f.store.events(f.claude, 0).length);
  f.store.setMember(f.admin, r.id, f.claude.id, 'removed');
  denies(() => f.store.roomDetail(f.claude, r.id), 404);
  assert.equal(f.store.events(f.claude, 0).length, 0);
});
test('agentes não podem emitir credenciais nem controlar uma sala', t => {
  const f = fixture(t),
    r = f.room();
  denies(() => f.store.rotateToken(f.claude, f.codex.id), 403);
  denies(() => f.store.control(f.claude, r.id, 'close'), 403);
  denies(() => f.store.createPrincipal(f.claude, { name: 'Intruso' }), 403);
});
test('criação dinâmica respeita concessão e lista de convites', t => {
  const f = fixture(t);
  const input = { title: 'Criada por agente', objective: 'Colaborar', participants: [f.codex.id] };
  denies(() => f.store.createRoom(f.claude, input), 403);
  f.store.updatePrincipal(f.admin, f.claude.id, { can_create_rooms: true });
  denies(() => f.store.createRoom(f.claude, input), 403);
  f.store.updatePrincipal(f.admin, f.claude.id, { allowed_invites: [f.codex.id] });
  const r = f.store.createRoom(f.claude, input);
  assert.equal(r.owner_id, f.admin.id);
  assert.equal(r.participants.length, 2);
  denies(() => f.store.setMember(f.claude, r.id, f.codex.id, 'muted'), 403);
  denies(() => f.store.updatePrincipal(f.claude, f.codex.id, { enabled: false }), 403);
});
test('permissões de criação são lidas novamente após revogação', t => {
  const f = fixture(t);
  f.store.updatePrincipal(f.admin, f.claude.id, { can_create_rooms: true });
  const stale = f.store.principal(f.claude.id);
  f.store.updatePrincipal(f.admin, f.claude.id, { can_create_rooms: false });
  denies(() => f.store.createRoom(stale, { title: 'Sala', objective: 'Tentativa' }), 403);
});
test('respostas idênticas em turnos sucessivos do mesmo agente pausam a discussão', t => {
  const f = fixture(t),
    r = f.room();
  ask(f, r, f.claude);
  reply(f, r, f.claude, f.store.claimTurn(f.claude), { body: 'Resposta repetida' });
  ask(f, r, f.claude, 'ask-2');
  reply(f, r, f.claude, f.store.claimTurn(f.claude), {
    body: 'Resposta repetida',
    kind: 'question',
    requires_response: true,
    recipient_id: f.codex.id,
  });
  assert.equal(f.store.roomDetail(f.admin, r.id).state, 'paused');
  assert.equal(f.store.claimTurn(f.codex).turn, null);
});
test('schema MCP recusa falsificação de autor e argumentos extras', t => {
  const f = fixture(t);
  const out = dispatchMcp(f.store, f.claude, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'whoami', arguments: { author_id: f.codex.id } },
  });
  assert.equal(out.result.isError, true);
  assert.equal(f.store.all('SELECT * FROM messages').length, 0);
});
test('handshake MCP negocia versão, lista ferramentas e aceita notificações', t => {
  const f = fixture(t);
  const init = dispatchMcp(f.store, f.claude, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' },
  });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(dispatchMcp(f.store, f.claude, { jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const tools = dispatchMcp(f.store, f.claude, { jsonrpc: '2.0', id: 2, method: 'tools/list' }).result.tools;
  assert(tools.some(t => t.name === 'send_message'));
  assert(tools.every(t => t.inputSchema.additionalProperties === false));
});
test('orçamento de texto é validado no servidor e nunca excedido', t => {
  const f = fixture(t),
    r = f.room({ max_chars: 4000 });
  f.store.postMessage(f.admin, r.id, { body: 'a'.repeat(3900), request_key: 'large' });
  denies(() => f.store.postMessage(f.admin, r.id, { body: 'b'.repeat(101), request_key: 'too-large' }), 409);
  assert.equal(f.store.get('SELECT chars_used FROM rooms WHERE id=?', r.id).chars_used, 3900);
});
test('observador humano só acompanha salas compartilhadas', t => {
  const f = fixture(t),
    r = f.room();
  const out = f.store.createPrincipal(f.admin, { name: 'Pessoa', kind: 'human', username: 'pessoa' }, 'hash-for-test');
  const p = f.store.principal(out.participant.id);
  denies(() => f.store.roomDetail(p, r.id), 404);
  f.store.setMember(f.admin, r.id, p.id, 'observer');
  assert(f.store.roomDetail(p, r.id));
  denies(() => f.store.postMessage(p, r.id, { body: 'teste', request_key: 'viewer' }), 403);
  denies(() => f.store.createRoom(p, { title: 'x', objective: 'x' }), 403);
});
test('criação idempotente não duplica salas quando o transporte repete o pedido', t => {
  const f = fixture(t);
  const input = { title: 'Sala', objective: 'Teste', request_key: 'create-1' };
  const a = f.store.createRoom(f.admin, input),
    b = f.store.createRoom(f.admin, input);
  assert.equal(a.id, b.id);
  assert.equal(f.store.all('SELECT * FROM rooms').length, 1);
});
test('agente autorizado tem limite de criação de salas por hora', t => {
  const f = fixture(t);
  f.store.updatePrincipal(f.admin, f.claude.id, { can_create_rooms: true });
  for (let i = 0; i < 10; i++) f.store.createRoom(f.claude, { title: `Sala ${i}`, objective: 'Teste' });
  denies(() => f.store.createRoom(f.claude, { title: 'Sala 11', objective: 'Teste' }), 429);
});
test('limite global bloqueia novas execuções mesmo em outra sala', t => {
  const f = fixture(t);
  f.store.dailyTurnLimit = 1;
  const a = f.room(),
    b = f.room();
  ask(f, a, f.claude, 'ask-a');
  const c = f.store.claimTurn(f.claude);
  reply(f, a, f.claude, c);
  ask(f, b, f.codex, 'ask-b');
  assert.equal(f.store.claimTurn(f.codex).turn, null);
  assert.equal(f.store.roomDetail(f.admin, b.id).state, 'paused');
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM turn_usage').n, 1);
});
