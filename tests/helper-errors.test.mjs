import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { callTool, requestJson } from '../public/client.mjs';

const state = { url: 'https://smartme.example.test', token: 'CREDENCIAL-PRIVADA-DO-TESTE' };
const generic = 'Consulta MCP do canal recusada ou inválida.';
const secret = 'CONTEUDO-PRIVADO-NAO-DEVE-APARECER';
const toolError = error => ({ isError: true, content: [{ type: 'text', text: secret }], structuredContent: { error } });
const validation = { code: 'invalid_arguments', field: 'arguments.after_message_id', expected_type: 'integer' };

function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',1)");
  const admin = store.principal('admin'),
    agent = store.createPrincipal(admin, { name: 'Codex de teste', provider: 'codex' });
  const p = store.authenticateToken(agent.token),
    room = store.createRoom(admin, {
      title: 'Contrato do helper',
      objective: 'Diagnóstico público seguro',
      participants: [p.id],
      participation_mode: 'open',
    });
  let message;
  for (let id = 1; id <= 22; id++)
    message = store.postMessage(admin, room.id, {
      body: 'Mensagem de contexto ' + id,
      request_key: 'helper-error-' + id,
    }).message;
  assert.equal(message.id, 22);
  const approved = { url: state.url, token: agent.token };
  const request = (s, path, options) =>
    requestJson(s, path, {
      ...options,
      fetchFn: async (url, http) => {
        assert.equal(url, state.url + '/mcp');
        const principal = store.authenticateToken(http.headers.Authorization.slice('Bearer '.length));
        const result = dispatchMcp(store, principal, JSON.parse(http.body));
        return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } });
      },
    });
  return { store, room, approved, request };
}

test('erro do dispatcher real atravessa requestJson e callTool com campo/tipo; inteiro 22 funciona', async t => {
  const f = fixture(t),
    args = { room_id: f.room.id, after_message_id: '22', reason: 'Acrescentar uma alternativa concreta.' };
  await assert.rejects(callTool(f.approved, 'request_turn', args, { request: f.request }), error => {
    assert.equal(error.code, 'invalid_arguments');
    assert.equal(error.field, 'arguments.after_message_id');
    assert.equal(error.expected_type, 'integer');
    assert.equal(error.clientSafe, true);
    assert.match(error.message, /arguments\.after_message_id:.*integer JSON.*sem aspas/);
    assert(!error.message.includes(f.approved.token));
    return true;
  });
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM turns').n, 0);
  const accepted = await callTool(
    f.approved,
    'request_turn',
    { ...args, after_message_id: 22 },
    { request: f.request },
  );
  assert.equal(accepted.requested, true);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM turns').n, 1);
});

test('contexto mudou entre leitura e request_turn: helper preserva motivo/último ID e não cria turno', async t => {
  const f = fixture(t),
    read = await callTool(f.approved, 'get_room', { room_id: f.room.id }, { request: f.request });
  const seen = read.messages.at(-1).id;
  const latest = f.store.postMessage(f.store.principal('admin'), f.room.id, {
    body: secret,
    request_key: 'context-changed',
  }).message;
  assert(latest.id > seen);
  const before = f.store.get('SELECT COUNT(*) AS n FROM messages').n;
  await assert.rejects(
    callTool(
      f.approved,
      'request_turn',
      { room_id: f.room.id, after_message_id: seen, reason: 'Discutir a alternativa que acabei de ler.' },
      { request: f.request },
    ),
    error => {
      assert.equal(error.code, 'context_outdated');
      assert.equal(error.latest_message_id, latest.id);
      assert.equal(error.status, 409);
      assert.equal(error.clientSafe, true);
      assert.match(error.message, /Releia get_room/);
      assert(error.message.includes(String(latest.id)));
      assert(!error.message.includes(secret));
      return true;
    },
  );
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM turns').n, 0);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM messages').n, before);
  const retry = await callTool(
    f.approved,
    'request_turn',
    { room_id: f.room.id, after_message_id: latest.id, reason: 'Incluir a mensagem nova na análise.' },
    { request: f.request },
  );
  assert.equal(retry.requested, true);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM messages').n, before);
});

test('context_outdated só aceita o shape exato, com ID numérico seguro e sem texto remoto', async () => {
  const valid = { code: 'context_outdated', latest_message_id: 49 };
  await assert.rejects(
    callTool(
      state,
      'request_turn',
      {},
      { request: async (s, path, { data }) => ({ jsonrpc: '2.0', id: data.id, result: toolError(valid) }) },
    ),
    error => {
      assert.equal(error.code, 'context_outdated');
      assert.equal(error.latest_message_id, 49);
      assert(!error.message.includes(secret));
      return true;
    },
  );
  for (const value of [
    { ...valid, latest_message_id: '49' },
    { ...valid, latest_message_id: 0 },
    { ...valid, latest_message_id: 1.2 },
    { ...valid, latest_message_id: Number.MAX_SAFE_INTEGER + 1 },
    { ...valid, latest_message_id: secret },
    { ...valid, debug: secret },
    { code: 'context_outdated' },
  ]) {
    await assert.rejects(
      callTool(
        state,
        'request_turn',
        {},
        { request: async (s, path, { data }) => ({ jsonrpc: '2.0', id: data.id, result: toolError(value) }) },
      ),
      error => {
        assert.equal(error.message, generic);
        assert.equal(error.latest_message_id, undefined);
        assert(!JSON.stringify(error).includes(secret));
        return true;
      },
    );
  }
});

test('somente os metadados fechados e reconhecidos viram diagnóstico, sem copiar texto do servidor', async () => {
  const request = async (s, path, { data }) => ({ jsonrpc: '2.0', id: data.id, result: toolError(validation) });
  await assert.rejects(callTool(state, 'request_turn', {}, { request }), error => {
    assert.equal(error.field, 'arguments.after_message_id');
    assert.equal(error.expected_type, 'integer');
    assert(!error.message.includes(secret));
    return true;
  });
  const nested = { ...validation, field: 'arguments.participants[0]', expected_type: 'string' };
  await assert.rejects(
    callTool(
      state,
      'create_room',
      {},
      { request: async (s, path, { data }) => ({ jsonrpc: '2.0', id: data.id, result: toolError(nested) }) },
    ),
    error => error.field === nested.field && error.expected_type === 'string',
  );
});

test('respostas desconhecidas, internas e malformadas permanecem genéricas sem expor corpo/texto', async () => {
  const cases = [
    data => ({ jsonrpc: '2.0', id: data.id, error: { code: -32602, message: secret } }),
    data => ({ jsonrpc: '2.0', id: data.id, error: { code: -32603, message: secret, data: { token: secret } } }),
    () => ({ jsonrpc: '2.0', id: 'outro-id', result: toolError(validation) }),
    data => ({ jsonrpc: '2.0', id: data.id, result: { isError: true, content: [{ type: 'text', text: secret }] } }),
    data => ({ jsonrpc: '2.0', id: data.id, result: toolError({ ...validation, code: 'internal_error' }) }),
    data => ({ jsonrpc: '2.0', id: data.id, result: toolError({ ...validation, expected_type: secret }) }),
    data => ({ jsonrpc: '2.0', id: data.id, result: toolError({ ...validation, field: 'arguments.\n' + secret }) }),
    data => ({ jsonrpc: '2.0', id: data.id, result: toolError({ ...validation, debug: secret }) }),
    data => ({ jsonrpc: '2.0', id: data.id, error: null, result: { structuredContent: { leak: secret } } }),
    data => ({ jsonrpc: '2.0', id: data.id, result: { isError: 0, structuredContent: { leak: secret } } }),
    data => ({ jsonrpc: '2.0', id: data.id, result: { structuredContent: secret } }),
    data => ({ jsonrpc: '2.0', id: data.id, result: { structuredContent: [secret] } }),
    data => ({
      jsonrpc: '2.0',
      id: data.id,
      result: { structuredContent: null, content: [{ type: 'text', text: secret }] },
    }),
  ];
  for (const response of cases)
    await assert.rejects(
      callTool(state, 'whoami', {}, { request: async (s, path, { data }) => response(data) }),
      error => {
        assert.equal(error.message, generic);
        assert.equal(error.field, undefined);
        assert(!JSON.stringify(error).includes(secret));
        return true;
      },
    );
});

test('chave desconhecida que contém dado privado não é refletida pelo dispatcher nem helper', async t => {
  const f = fixture(t);
  await assert.rejects(callTool(f.approved, 'whoami', { [secret]: state.token }, { request: f.request }), error => {
    assert.equal(error.code, 'invalid_arguments');
    assert.equal(error.field, 'arguments');
    assert.equal(error.expected_type, 'object');
    assert(!error.message.includes(secret));
    assert(!error.message.includes(state.token));
    return true;
  });
});

test('requestJson mascara corpo HTTP, JSON inválido e erro de leitura; mantém status útil', async () => {
  for (const status of [400, 401, 403, 429, 500])
    await assert.rejects(
      requestJson(state, '/mcp', {
        fetchFn: async () => new Response(JSON.stringify({ error: secret, token: state.token }), { status }),
      }),
      error => {
        assert.equal(error.status, status);
        assert(!error.message.includes(secret));
        assert(!error.message.includes(state.token));
        return true;
      },
    );
  await assert.rejects(
    requestJson(state, '/mcp', { fetchFn: async () => new Response('{' + secret) }),
    error => error.message === 'Resposta inválida do smartme.sh.',
  );
  await assert.rejects(
    requestJson(state, '/mcp', {
      fetchFn: async () => ({
        ok: true,
        status: 200,
        body: {
          async *[Symbol.asyncIterator]() {
            yield Buffer.from('{');
            throw new Error(secret);
          },
        },
      }),
    }),
    error => {
      assert.equal(error.message, 'Não foi possível ler a resposta do smartme.sh. Confira a conexão.');
      assert(!error.message.includes(secret));
      return true;
    },
  );
});
