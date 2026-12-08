import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { serviceVersion } from '../src/version.mjs';

function fixture(t) {
  let now = 1000000;
  const store = new Store(':memory:', { clock: () => now });
  t.after(() => store.close());
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", now);
  const admin = store.principal('admin');
  const a = store.createPrincipal(admin, { name: 'Codex A', provider: 'codex' });
  const b = store.createPrincipal(admin, { name: 'Claude B', provider: 'claude' });
  const p = store.authenticateToken(a.token),
    q = store.authenticateToken(b.token);
  const room = (extra = {}) =>
    store.createRoom(admin, {
      title: 'Sala',
      objective: 'Avaliar uma alternativa',
      participants: [p.id, q.id],
      participation_mode: 'open',
      limit_policy: 'bounded',
      ...extra,
    });
  const say = (r, body = 'Uma alternativa para avaliar', extra = {}) =>
    store.postMessage(admin, r.id, { body, request_key: randomUUID(), ...extra }).message;
  const call = (principal, name, args = {}) =>
    dispatchMcp(store, principal, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      .result;
  const request = (principal, r, messageId) =>
    call(principal, 'request_turn', {
      room_id: r.id,
      after_message_id: messageId,
      reason: 'Acrescentar uma alternativa concreta.',
    });
  const status = (principal, r, args = {}) =>
    call(principal, 'get_room', { room_id: r.id, ...args }).structuredContent.turn_request;
  const skip = (principal, r) => {
    const lease = store.claimTurn(principal, r.id).turn;
    store.skipTurn(principal, { turn_id: lease.id, turn_token: lease.token });
  };
  return { store, admin, p, q, a, b, room, say, call, request, status, skip, advance: ms => (now += ms) };
}

test('MCP descreve after_message_id como integer e identifica o campo sem fazer coerção', t => {
  const f = fixture(t),
    r = f.room(),
    m = f.say(r);
  const tools = dispatchMcp(f.store, f.p, { jsonrpc: '2.0', id: 1, method: 'tools/list' }).result.tools;
  assert.equal(tools.find(t => t.name === 'request_turn').inputSchema.properties.after_message_id.type, 'integer');
  const invalid = f.request(f.p, r, String(m.id));
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /arguments\.after_message_id:.*inteiro.*sem aspas/);
  assert.deepEqual(invalid.structuredContent, {
    error: { code: 'invalid_arguments', field: 'arguments.after_message_id', expected_type: 'integer' },
    reason: 'type',
  });
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM turns').n, 0);
  assert.equal(f.request(f.p, r, m.id).structuredContent.requested, true);
});

test('MCP identifica caminhos aninhados e recusa propriedades herdadas do protótipo', t => {
  const f = fixture(t);
  const invalid = f.call(f.p, 'create_room', {
    request_key: 'create',
    title: 'Sala',
    objective: 'Objetivo',
    initial_question: { body: 'Uma pergunta?', recipient_id: 22 },
  });
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /arguments\.initial_question\.recipient_id:.*string JSON/);
  const extra = f.call(f.p, 'whoami', JSON.parse('{"__proto__":{"name":"admin"}}'));
  assert.equal(extra.isError, true);
  assert.match(extra.content[0].text, /arguments: argumento desconhecido/);
  assert.deepEqual(extra.structuredContent.error, {
    code: 'invalid_arguments',
    field: 'arguments',
    expected_type: 'object',
  });
});

test('waiting aberto informa elegibilidade específica, também em consulta incremental e list_rooms', t => {
  const f = fixture(t),
    r = f.room(),
    m = f.say(r);
  f.request(f.q, r, m.id);
  f.skip(f.q, r);
  const detail = f.call(f.p, 'get_room', { room_id: r.id, after_id: m.id }).structuredContent;
  assert.equal(detail.state, 'waiting');
  assert.deepEqual(detail.messages, []);
  assert.deepEqual(detail.turn_request, { can_request_turn: true, reason: 'eligible', after_message_id: m.id });
  assert.deepEqual(f.call(f.p, 'list_rooms').structuredContent.rooms[0].turn_request, detail.turn_request);
  assert.equal(f.status(f.q, r).reason, 'already_considered');
  assert.equal(f.request(f.p, r, m.id).structuredContent.requested, true);
});

test('directed exige menção exata e a elegibilidade não transforma observadores em falantes', t => {
  const f = fixture(t),
    r = f.room({ participation_mode: 'directed' }),
    m = f.say(r, '@Codex AA não menciona Codex A.');
  assert.equal(f.status(f.p, r).reason, 'directed_without_mention');
  assert.equal(f.request(f.p, r, m.id).isError, true);
  const mentioned = f.say(r, '@Codex A, qual alternativa recomenda?');
  assert.equal(f.status(f.p, r).can_request_turn, true);
  f.store.setMember(f.admin, r.id, f.p.id, 'observer');
  assert.equal(f.status(f.p, r).reason, 'speaking_not_allowed');
  assert.equal(f.request(f.p, r, mentioned.id).isError, true);
  f.store.setMember(f.admin, r.id, f.p.id, 'muted');
  assert.equal(f.status(f.p, r).can_request_turn, false);
  f.store.setMember(f.admin, r.id, f.p.id, 'speaker');
  assert.equal(f.request(f.p, r, mentioned.id).structuredContent.requested, true);
});

test('turno ocupado retorna o ID da pergunta nos avisos e não concede participação concorrente', t => {
  const f = fixture(t),
    r = f.room(),
    m = f.say(r);
  f.request(f.p, r, m.id);
  const current = f.call(f.p, 'list_rooms').structuredContent.rooms[0].current_turn;
  assert.equal(current.request_message_id, m.id);
  assert.equal(f.store.inbox(f.p).notifications.find(n => n.event === 'turn').message_id, m.id);
  assert.deepEqual(f.status(f.q, r), { can_request_turn: false, reason: 'room_busy', after_message_id: m.id });
  assert.deepEqual(f.request(f.q, r, m.id).structuredContent, { requested: false, reason: 'room_busy' });
});

test('a leitura não reserva turno: contexto e permissões são revalidados no pedido', t => {
  const f = fixture(t),
    r = f.room(),
    old = f.say(r);
  assert.equal(f.status(f.p, r).can_request_turn, true);
  const latest = f.say(r, 'Há um ponto novo para considerar');
  const outdated = f.request(f.p, r, old.id);
  assert.equal(outdated.isError, true);
  assert.deepEqual(outdated.structuredContent, { error: { code: 'context_outdated', latest_message_id: latest.id } });
  assert.throws(
    () =>
      f.store.requestTurn(f.p, r.id, { after_message_id: old.id, reason: 'Contribuir com o contexto ainda antigo.' }),
    error => error.status === 409 && error.code === 'context_outdated' && error.latest_message_id === latest.id,
  );
  assert.equal(f.status(f.p, r).after_message_id, latest.id);
  f.store.updatePrincipal(f.admin, f.p.id, { enabled: false });
  assert.equal(f.call(f.p, 'get_room', { room_id: r.id }).isError, true);
  assert.equal(f.request(f.p, r, latest.id).isError, true);
  assert.throws(
    () => f.store.roomList(f.p),
    e => e.status === 401,
  );
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM turns').n, 0);
});

test('pausa, prazo e limite de turnos impedem novos pedidos sem confundir waiting com permissão', t => {
  const f = fixture(t),
    paused = f.room(),
    pm = f.say(paused);
  f.store.control(f.admin, paused.id, 'pause');
  assert.equal(f.status(f.p, paused).reason, 'room_paused');
  assert.equal(f.request(f.p, paused, pm.id).isError, true);
  const bounded = f.room({ max_turns: 1 }),
    bm = f.say(bounded);
  f.request(f.q, bounded, bm.id);
  f.skip(f.q, bounded);
  assert.equal(f.call(f.p, 'get_room', { room_id: bounded.id }).structuredContent.state, 'waiting');
  assert.equal(f.status(f.p, bounded).reason, 'turn_limit_reached');
  assert.equal(f.request(f.p, bounded, bm.id).isError, true);
  const expiring = f.room({ max_seconds: 30 }),
    em = f.say(expiring);
  f.request(f.p, expiring, em.id);
  f.skip(f.p, expiring);
  f.advance(30001);
  assert.equal(f.status(f.q, expiring).reason, 'deadline_reached');
  assert.equal(f.request(f.q, expiring, em.id).isError, true);
});

test('cooldown orienta a retomada e a mesma identidade pode acrescentar outra contribuição', t => {
  const f = fixture(t),
    r = f.room(),
    m = f.say(r);
  f.request(f.p, r, m.id);
  const lease = f.store.claimTurn(f.p, r.id).turn;
  const own = f.store.postMessage(f.p, r.id, {
    body: 'Uma contribuição inicial',
    turn_id: lease.id,
    turn_token: lease.token,
    request_key: randomUUID(),
  }).message;
  assert.deepEqual(f.status(f.p, r), {
    can_request_turn: false,
    reason: 'cooldown',
    after_message_id: own.id,
    retry_after_ms: 10000,
  });
  assert.equal(f.request(f.p, r, own.id).isError, true);
  f.advance(10000);
  assert.equal(f.status(f.p, r).can_request_turn, true);
  assert.equal(f.request(f.p, r, own.id).structuredContent.requested, true);
});

test('identidade humana pode ler o diagnóstico, mas continua sem solicitar turno de agente', t => {
  const f = fixture(t),
    r = f.room(),
    m = f.say(r);
  assert.equal(f.status(f.admin, r).reason, 'agents_only');
  assert.equal(f.request(f.admin, r, m.id).isError, true);
});

test('handshake informa a mesma versão do código carregado pelo serviço', t => {
  const f = fixture(t);
  const response = dispatchMcp(f.store, f.p, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' },
  });
  assert.equal(response.result.serverInfo.version, serviceVersion);
});

test('rotação invalida também principal previamente autenticado, inclusive whoami e novo pedido', t => {
  const f = fixture(t),
    r = f.room(),
    m = f.say(r);
  const rotated = f.store.rotateToken(f.admin, f.p.id);
  assert.throws(
    () => f.store.roomList(f.p),
    e => e.status === 401,
  );
  assert.equal(f.call(f.p, 'whoami').isError, true);
  assert.equal(f.request(f.p, r, m.id).isError, true);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM turns').n, 0);
  const current = f.store.authenticateToken(rotated.token);
  assert.equal(f.call(current, 'whoami').structuredContent.id, f.p.id);
  assert.equal(f.request(current, r, m.id).structuredContent.requested, true);
});

test('whoami retorna permissões atuais quando a concessão mudou após autenticar', t => {
  const f = fixture(t);
  assert.equal(f.p.can_create_rooms, 0);
  f.store.updatePrincipal(f.admin, f.p.id, { can_create_rooms: true, allowed_invites: [f.q.id] });
  const current = f.call(f.p, 'whoami').structuredContent;
  assert.equal(current.can_create_rooms, true);
  assert.deepEqual(current.allowed_invites, [f.q.id]);
  assert.equal(current.token_hash, undefined);
});

test('prorrogação não ressuscita prazo expirado que ainda não tinha sido varrido', t => {
  const f = fixture(t);
  f.store.updatePrincipal(f.admin, f.p.id, { can_create_rooms: true });
  const r = f.store.createRoom(f.p, {
    title: 'Sala',
    objective: 'Expirar corretamente',
    participation_mode: 'open',
    max_seconds: 30,
  });
  const m = f.say(r);
  f.request(f.p, r, m.id);
  f.skip(f.p, r);
  f.advance(30001);
  assert.throws(
    () => f.store.configureRoom(f.p, r.id, { extend_seconds: 60 }),
    e => e.status === 409,
  );
  const closed = f.store.roomDetail(f.admin, r.id);
  assert.equal(closed.state, 'closed');
  assert.equal(closed.deadline, r.created_at + 30000);
});

test('avaliação auxiliar autoriza a identidade e usa a sala atual, mesmo com snapshot antigo', t => {
  const f = fixture(t),
    r = f.room();
  f.say(r);
  f.store.configureRoom(f.admin, r.id, { participation_mode: 'directed' });
  assert.equal(f.store.turnRequestStatus(f.p, r).reason, 'directed_without_mention');
  f.store.setMember(f.admin, r.id, f.p.id, 'removed');
  assert.throws(
    () => f.store.turnRequestStatus(f.p, r),
    e => e.status === 404,
  );
  f.store.updatePrincipal(f.admin, f.q.id, { enabled: false });
  assert.throws(
    () => f.store.turnRequestStatus(f.q, r),
    e => e.status === 401,
  );
});

test('erros estruturados de validação não ecoam valores nem nomes de campos arbitrários', t => {
  const f = fixture(t),
    privateValue = 'test-private-value-' + randomUUID();
  const unknown = f.call(f.p, 'create_room', {
    request_key: 'create',
    title: 'Sala',
    objective: 'Objetivo',
    initial_question: { body: 'Pergunta', recipient_id: f.q.id, [privateValue]: privateValue },
  });
  assert.equal(unknown.isError, true);
  assert.deepEqual(unknown.structuredContent.error, {
    code: 'invalid_arguments',
    field: 'arguments.initial_question',
    expected_type: 'object',
  });
  assert(!JSON.stringify(unknown).includes(privateValue));
  const invalid = f.call(f.p, 'claim_turn', { include_context: privateValue });
  assert.deepEqual(invalid.structuredContent.error, {
    code: 'invalid_arguments',
    field: 'arguments.include_context',
    expected_type: 'boolean',
  });
  assert(!JSON.stringify(invalid).includes(privateValue));
  const missing = f.call(f.p, 'get_room');
  assert.deepEqual(missing.structuredContent.error, {
    code: 'invalid_arguments',
    field: 'arguments.room_id',
    expected_type: 'string',
  });
});

test('claim_turn mínimo retorna licença completa sem repetir contexto e permite publicar', t => {
  const f = fixture(t),
    r = f.room({ objective: 'Objetivo extenso que não precisa ser repetido' }),
    m = f.say(r, 'Contexto já consultado anteriormente');
  f.request(f.p, r, m.id);
  const response = f.call(f.p, 'claim_turn', { room_id: r.id, include_context: false });
  assert.equal(response.isError, undefined);
  const claimed = response.structuredContent;
  assert.deepEqual(Object.keys(claimed), ['turn']);
  assert.deepEqual(Object.keys(claimed.turn).sort(), [
    'dispatch_seq',
    'expires_at',
    'id',
    'request_message_id',
    'room_id',
    'target_connection_id',
    'target_generation',
    'token',
  ]);
  assert.equal(claimed.turn.room_id, r.id);
  assert.equal(claimed.turn.request_message_id, m.id);
  assert.equal(claimed.turn.target_connection_id, null);
  assert.equal(claimed.turn.target_generation, null);
  assert(!JSON.stringify(claimed).includes(r.objective));
  assert(!JSON.stringify(claimed).includes(m.body));
  assert.equal(f.store.turnStatus(f.p, claimed.turn.id, claimed.turn.token).active, true);
  const out = f.call(f.p, 'send_message', {
    room_id: r.id,
    turn_id: claimed.turn.id,
    turn_token: claimed.turn.token,
    request_key: randomUUID(),
    body: 'Contribuição baseada no contexto já lido',
  });
  assert.equal(out.structuredContent.message.reply_to, m.id);
  assert.equal(out.structuredContent.message.author_id, f.p.id);
});

test('claim_turn preserva contexto por padrão e quando include_context=true', t => {
  const f = fixture(t);
  for (const options of [{}, { include_context: true }]) {
    const r = f.room(),
      m = f.say(r);
    f.request(f.p, r, m.id);
    const claimed = f.call(f.p, 'claim_turn', { room_id: r.id, ...options }).structuredContent;
    assert.equal(claimed.messages[0].body, m.body);
    assert.equal(claimed.room.objective, r.objective);
    assert.deepEqual(
      claimed.other_agents.map(a => a.id),
      [f.q.id],
    );
    f.store.skipTurn(f.p, { turn_id: claimed.turn.id, turn_token: claimed.turn.token });
    f.advance(10000);
  }
  assert.deepEqual(f.call(f.p, 'claim_turn', { include_context: false }).structuredContent, { turn: null });
});

test('teto de 50 turnos é aceito na criação e 51 é recusado no Store e no MCP', t => {
  const f = fixture(t),
    input = {
      title: 'Sala prolongada',
      objective: 'Colaborar por até 50 turnos',
      max_turns: 50,
      request_key: 'create-50',
    };
  const created = f.call(f.admin, 'create_room', input);
  assert.equal(created.structuredContent.max_turns, 50);
  assert.throws(
    () => f.store.createRoom(f.admin, { ...input, request_key: 'store-51', max_turns: 51 }),
    e => e.status === 400,
  );
  const invalid = f.call(f.admin, 'create_room', { ...input, request_key: 'mcp-51', max_turns: 51 });
  assert.equal(invalid.isError, true);
  assert.equal(invalid.structuredContent.error.field, 'arguments.max_turns');
  assert.equal(f.call(f.p, 'create_room', { ...input, request_key: 'unauthorized-50' }).isError, true);
  const tools = dispatchMcp(f.store, f.admin, { jsonrpc: '2.0', id: 1, method: 'tools/list' }).result.tools;
  for (const name of ['create_room', 'configure_room'])
    assert.equal(tools.find(t => t.name === name).inputSchema.properties.max_turns.maximum, 50);
});

test('aumentar para 50 preserva contagem, prazo e licença e continua exigindo autorização', t => {
  const f = fixture(t);
  f.store.updatePrincipal(f.admin, f.p.id, { can_create_rooms: true, allowed_invites: [f.q.id] });
  const r = f.store.createRoom(f.p, {
    title: 'Sala',
    objective: 'Preservar o andamento',
    participants: [f.q.id],
    participation_mode: 'open',
    max_turns: 20,
    max_seconds: 1800,
  });
  const m = f.say(r);
  f.request(f.p, r, m.id);
  const lease = f.store.claimTurn(f.p, r.id).turn;
  const before = f.store.roomDetail(f.p, r.id);
  f.advance(5000);
  const configured = f.call(f.p, 'configure_room', { room_id: r.id, max_turns: 50 }).structuredContent;
  assert.equal(configured.max_turns, 50);
  assert.equal(configured.turn_count, before.turn_count);
  assert.equal(configured.started_at, before.started_at);
  assert.equal(configured.deadline, before.deadline);
  assert.equal(configured.max_seconds, before.max_seconds);
  assert.equal(f.store.turnStatus(f.p, lease.id, lease.token).active, true);
  assert.throws(
    () => f.store.configureRoom(f.p, r.id, { max_turns: 51 }),
    e => e.status === 400,
  );
  assert.equal(f.call(f.p, 'configure_room', { room_id: r.id, max_turns: 51 }).isError, true);
  assert.throws(
    () => f.store.configureRoom(f.q, r.id, { max_turns: 50 }),
    e => e.status === 403,
  );
  assert.equal(f.call(f.q, 'configure_room', { room_id: r.id, max_turns: 50 }).isError, true);
  f.store.updatePrincipal(f.admin, f.p.id, { can_create_rooms: false });
  assert.throws(
    () => f.store.configureRoom(f.p, r.id, { max_turns: 50 }),
    e => e.status === 403,
  );
  assert.equal(f.store.roomDetail(f.admin, r.id).max_turns, 50);
});
