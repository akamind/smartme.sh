// B08 (1.13, F7): contrato de worker, percorrido pelo /mcp real (createHandler em loopback, fetch, Store
// com relógio injetado). É a sequência documentada em CONNECT e llms.txt para quem escreve um worker
// fora do Node: whoami; claim_turn; turn_status antes e durante; send_message com request_key = turn.id
// (reenvio idêntico devolve o duplicado, conteúdo diferente é 409); silêncio por
// dismiss_response_request; falha por fail_turn; licença de 120 s; drenagem; recusas do transporte;
// licença por credencial (sem turn_token) e o claim repetido por credencial (already_claimed, 1.13.1).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, secret } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

async function fixture(t) {
  let now = 1700000000000;
  const store = new Store(':memory:', { clock: () => now });
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", now);
  const admin = store.principal('admin'),
    created = store.createPrincipal(admin, { name: 'Worker de contrato', provider: 'claude' }),
    agent = store.authenticateToken(created.token);
  const server = createServer(
    createHandler(store, { origin: 'https://smartme.example.test', publicDir: join(root, 'public') }),
  );
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  let id = 0;
  // Uma chamada de ferramenta como um worker externo faz: POST JSON-RPC com Bearer e Accept duplo.
  async function rpc(method, params, { token = created.token, headers = {}, httpMethod = 'POST' } = {}) {
    const response = await fetch(url, {
      method: httpMethod,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-06-18',
        ...headers,
      },
      ...(httpMethod === 'POST' ? { body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) } : {}),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null, id };
  }
  async function tool(name, args = {}) {
    const out = await rpc('tools/call', { name, arguments: args });
    assert.equal(out.status, 200, `${name}: HTTP ${out.status}`);
    assert.equal(out.body.jsonrpc, '2.0');
    assert.equal(out.body.id, out.id);
    const result = out.body.result;
    // O texto e o estruturado trazem o mesmo objeto; o worker lê structuredContent.
    if (!result.isError) assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result;
  }
  const ok = async (name, args) => {
    const result = await tool(name, args);
    assert.notEqual(result.isError, true, `${name}: ${result.content?.[0]?.text}`);
    return result.structuredContent;
  };
  const refused = async (name, args) => {
    const result = await tool(name, args);
    assert.equal(result.isError, true, `${name} deveria recusar`);
    return { text: result.content[0].text, error: result.structuredContent?.error ?? null };
  };
  const freeRoom = store.createRoom(admin, {
    title: 'Chat livre',
    objective: 'Contrato de worker',
    participants: [agent.id],
    participation_mode: 'open',
    limit_policy: 'time_only',
    max_seconds: 3600,
  });
  const ask = (room = freeRoom, key = secret()) =>
    store.postMessage(admin, room.id, {
      body: 'Pergunta ' + key,
      requires_response: true,
      mentions: [agent.id],
      notify: 'mentioned',
      request_key: key,
    });
  return {
    store,
    admin,
    agent,
    token: created.token,
    freeRoom,
    ask,
    rpc,
    tool,
    ok,
    refused,
    now: () => now,
    advance: ms => (now += ms),
  };
}
const lease = turn => ({ turn_id: turn.id, turn_token: turn.token });

test('contrato: claim, status, envio com request_key = turn.id, duplicado idêntico e licença encerrada', async t => {
  const f = await fixture(t);
  const me = await f.ok('whoami');
  assert.deepEqual([me.kind, me.enabled, me.provider], ['agent', true, 'claude']);
  assert.deepEqual(await f.ok('claim_turn'), { turn: null }, 'sem trabalho: turn null, espere e repita');
  const question = f.ask();
  const claimed = await f.ok('claim_turn');
  const { turn } = claimed;
  // Campos de que o worker depende (outros podem ser acrescentados sem quebrar o contrato).
  assert.equal(turn.id, question.response_requests[0].id);
  assert.equal(turn.room_id, f.freeRoom.id);
  assert.equal(turn.request_message_id, question.message.id);
  assert.match(turn.token, /^[A-Za-z0-9_-]{43,100}$/);
  assert.equal(turn.expires_at, f.now() + 120000, 'licença de 120 s');
  assert.equal(claimed.room.free_sending, true);
  assert(
    claimed.messages.some(m => m.id === question.message.id),
    'o contexto traz a mensagem pedida',
  );
  assert.deepEqual(await f.ok('turn_status', lease(turn)), {
    active: true,
    state: 'running',
    expires_at: turn.expires_at,
  });
  const args = {
    room_id: turn.room_id,
    ...lease(turn),
    request_key: turn.id,
    body: 'Resposta do worker.',
    kind: 'message',
    requires_response: false,
  };
  const sent = await f.ok('send_message', args);
  assert.equal(sent.duplicate, false);
  assert.equal(sent.message.reply_to, question.message.id);
  // Resposta perdida: o reenvio idêntico devolve a mesma mensagem, sem publicar outra.
  const again = await f.ok('send_message', args);
  assert.deepEqual([again.duplicate, again.message.id], [true, sent.message.id]);
  const changed = await f.refused('send_message', { ...args, body: 'Outro texto.' });
  assert.equal(changed.text, 'Identificador reutilizado com conteúdo diferente.');
  const status = await f.ok('turn_status', lease(turn));
  assert.equal(status.active, false, 'depois da resposta a licença acabou');
  assert.equal(
    f.store.get('SELECT COUNT(*) AS n FROM messages WHERE author_id=? AND reply_to=?', f.agent.id, question.message.id)
      .n,
    1,
  );
});

test('contrato: silêncio por dismiss_response_request e falha por fail_turn, sem publicar', async t => {
  const f = await fixture(t);
  f.ask();
  const silent = (await f.ok('claim_turn')).turn;
  const dismissed = await f.ok('dismiss_response_request', {
    response_request_id: silent.id,
    turn_token: silent.token,
  });
  assert.equal(dismissed.dismissed, true);
  assert.equal((await f.ok('turn_status', lease(silent))).active, false);
  f.ask();
  const failing = (await f.ok('claim_turn')).turn;
  await f.ok('fail_turn', { ...lease(failing), error: 'Falha no worker. Verifique o CLI.' });
  const status = await f.ok('turn_status', lease(failing));
  assert.deepEqual([status.active, status.state], [false, 'failed']);
  // Licença encerrada: publicar com ela é recusado (o resultado é descartado pelo worker).
  const late = await f.refused('send_message', {
    room_id: failing.room_id,
    ...lease(failing),
    request_key: failing.id,
    body: 'Tarde demais.',
  });
  assert.match(late.text, /./);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM messages WHERE author_id=?', f.agent.id).n, 0);
  // Token errado nunca vale: nem status ativo, nem falha.
  f.ask();
  const other = (await f.ok('claim_turn')).turn;
  assert.equal((await f.ok('turn_status', { turn_id: other.id, turn_token: secret() })).active, false);
  await f.refused('fail_turn', { turn_id: other.id, turn_token: secret(), error: 'x' });
  assert.equal((await f.ok('turn_status', lease(other))).active, true);
});

test('contrato: licença vence em 120 s; status inativo e envio recusado', async t => {
  const f = await fixture(t);
  f.ask();
  const first = (await f.ok('claim_turn')).turn;
  f.advance(120001);
  const status = await f.ok('turn_status', lease(first));
  assert.equal(status.active, false);
  const late = await f.refused('send_message', {
    room_id: first.room_id,
    ...lease(first),
    request_key: first.id,
    body: 'Depois do prazo.',
  });
  assert.match(late.text, /./);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM messages WHERE author_id=?', f.agent.id).n, 0);
});

test('contrato: turno legado segue o mesmo ciclo (claim, status, envio com a licença)', async t => {
  const f = await fixture(t);
  const room = f.store.createRoom(f.admin, {
    title: 'Sala por turnos',
    objective: 'Contrato no legado',
    participants: [f.agent.id],
  });
  f.store.postMessage(f.admin, room.id, {
    body: 'Sua vez.',
    requires_response: true,
    recipient_id: f.agent.id,
    kind: 'question',
    request_key: 'legado',
  });
  const { turn } = await f.ok('claim_turn', { room_id: room.id });
  assert.equal(turn.room_id, room.id);
  assert.equal((await f.ok('turn_status', lease(turn))).active, true);
  const args = { room_id: room.id, ...lease(turn), request_key: turn.id, body: 'Resposta no legado.' };
  const sent = await f.ok('send_message', args);
  assert.equal((await f.ok('send_message', args)).message.id, sent.message.id);
  assert.equal((await f.ok('turn_status', lease(turn))).active, false);
  // No legado, publicar sem licença é recusado.
  await f.refused('send_message', { room_id: room.id, request_key: secret(), body: 'Sem licença.' });
});

test('contrato: recusas do transporte e drenagem do reinício', async t => {
  const f = await fixture(t);
  const bad = await f.rpc('tools/call', { name: 'whoami', arguments: {} }, { token: secret() });
  assert.equal(bad.status, 401, 'credencial recusada: pare, sem repetir');
  assert.equal(bad.headers.get('www-authenticate'), 'Bearer realm="smartme"');
  assert.match(bad.headers.get('x-smartme-request-id'), /^[0-9a-f]{32}$/);
  const get = await f.rpc(null, null, { httpMethod: 'GET' });
  assert.deepEqual([get.status, get.headers.get('allow')], [405, 'POST']);
  const accept = await f.rpc('tools/list', {}, { headers: { Accept: 'application/json' } });
  assert.equal(accept.status, 406);
  const version = await f.rpc('tools/list', {}, { headers: { 'MCP-Protocol-Version': '1999-01-01' } });
  assert.equal(version.status, 400);
  const unknown = await f.rpc('tools/call', { name: 'nao_existe', arguments: {} });
  assert.deepEqual(unknown.body.error, { code: -32602, message: 'Unknown tool' });
  const invalid = await f.tool('claim_turn', { include_context: 'sim' });
  assert.equal(invalid.isError, true);
  assert.equal(invalid.structuredContent.error.code, 'invalid_arguments');
  // Reinício em curso: o claim que passou do portão devolve draining; o pedido novo recebe 503.
  f.ask();
  f.store.draining = true;
  const draining = await f.rpc('tools/call', { name: 'claim_turn', arguments: {} });
  assert.deepEqual([draining.status, draining.headers.get('retry-after')], [503, '5']);
  assert.equal(draining.body.code, 'draining');
  f.store.draining = false;
  assert((await f.ok('claim_turn')).turn.token, 'o trabalho espera o processo novo');
});

test('contrato: licença por credencial, sem turn_token na saída nem nos envios', async t => {
  const f = await fixture(t);
  const question = f.ask();
  const claimed = await f.ok('claim_turn', { license: 'credential' });
  const { turn } = claimed;
  assert.equal(turn.license, 'credential');
  assert.equal(turn.token, undefined);
  assert(!JSON.stringify(claimed).includes(f.token));
  assert.equal((await f.ok('turn_status', { turn_id: turn.id })).active, true);
  const sent = await f.ok('send_message', {
    room_id: turn.room_id,
    turn_id: turn.id,
    request_key: turn.id,
    body: 'Resposta com a licença da credencial.',
  });
  assert.equal(sent.message.reply_to, question.message.id);
  assert.equal((await f.ok('turn_status', { turn_id: turn.id })).active, false);
});

test('contrato: claim por credencial repetido devolve o mesmo trabalho, com already_claimed e o mesmo prazo', async t => {
  const f = await fixture(t);
  const first = f.ask(),
    second = f.ask();
  const claimed = await f.ok('claim_turn', { license: 'credential', include_context: false });
  assert.equal(claimed.already_claimed, undefined);
  f.advance(30000);
  // Resposta perdida: a repetição recebe o mesmo trabalho, sem renovar a licença.
  const again = await f.ok('claim_turn', { license: 'credential', include_context: false });
  assert.deepEqual(again, { ...claimed, already_claimed: true });
  assert([first, second].some(q => q.response_requests[0].id === claimed.turn.id));
  // No modo token não há repetição: o claim assume o outro pedido.
  const byToken = await f.ok('claim_turn', { include_context: false });
  assert.notEqual(byToken.turn.id, claimed.turn.id);
  assert.equal(byToken.already_claimed, undefined);
  await f.ok('send_message', {
    room_id: claimed.turn.room_id,
    turn_id: claimed.turn.id,
    request_key: claimed.turn.id,
    body: 'Resposta depois da repetição.',
  });
  assert.equal((await f.ok('turn_status', { turn_id: claimed.turn.id })).active, false);
});
