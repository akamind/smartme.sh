// Lote JSON-RPC (1.16): a MCP 2025-03-26 exige receber lotes, e o smartme.sh negocia essa versão.
// O /mcp aceita o lote sem MCP-Protocol-Version (a MCP manda presumir 2025-03-26) ou com 2025-03-26, e
// continua recusando nas versões seguintes, que retiraram o lote. A ponte STDIO sob demanda aceita o
// lote depois de negociar 2025-03-26. initialize não entra num lote; lote vazio ou acima de 20 é um
// pedido inválido só; lote só de notificações não tem resposta.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { serveOnDemand, waitForPoll } from '../public/client.mjs';
import { request } from './files-1-13-fixture.mjs';
import { dispatchMcpBatch, batchReplyBytes } from '../src/mcp/dispatch.mjs';

const call = (id, method, params) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
const invalid = id => ({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } });

function http(t) {
  const store = new Store(':memory:', { clock: () => 1_800_000_000_000, log: null });
  t.after(() => store.close());
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Chefe','human','admin','chefe',1)",
  );
  const { token } = store.createPrincipal(store.principal('admin'), { name: 'Agente', provider: 'codex' }),
    handler = createHandler(store, {
      origin: 'https://smartme.example',
      publicDir: fileURLToPath(new URL('../public', import.meta.url)),
    });
  const post = (data, version) =>
    request(handler, '/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        accept: 'application/json, text/event-stream',
        ...(version ? { 'mcp-protocol-version': version } : {}),
      },
      data,
    });
  return { store, post, token };
}

test('/mcp: lote na 2025-03-26 (ou sem cabeçalho), em ordem, com notificação e ferramenta', async t => {
  const f = http(t);
  for (const version of [undefined, '2025-03-26']) {
    const out = await f.post(
      [
        call(1, 'ping'),
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        call('dois', 'tools/call', { name: 'whoami', arguments: {} }),
        [call(3, 'ping')],
        call(4, 'tools/list'),
      ],
      version,
    );
    assert.equal(out.status, 200, String(version));
    const replies = out.json();
    assert.deepEqual(
      replies.map(reply => reply.id),
      [1, 'dois', null, 4],
      'a notificação não responde; o lote aninhado é inválido',
    );
    assert.deepEqual(replies[0], { jsonrpc: '2.0', id: 1, result: {} });
    assert.notEqual(replies[1].result.isError, true);
    assert.match(JSON.stringify(replies[1].result.structuredContent), /"Agente"/);
    assert.deepEqual(replies[2], invalid(null));
    assert(replies[3].result.tools.length > 0);
  }
});

test('lote: respostas somam no máximo o teto; a primeira chamada roda e as seguintes pedem reenvio', async t => {
  const f = http(t),
    p = f.store.authenticateToken(f.token);
  assert.equal(batchReplyBytes, 8 * 1024 * 1024);
  const replies = await dispatchMcpBatch(
    f.store,
    p,
    [
      call(1, 'tools/list'),
      call(2, 'ping'),
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      call('três', 'ping'),
    ],
    { replyBytes: 1 },
  );
  assert.equal(replies.length, 3);
  assert(Array.isArray(replies[0].result.tools), 'a primeira chamada sempre roda');
  for (const [reply, id] of [
    [replies[1], 2],
    [replies[2], 'três'],
  ]) {
    assert.equal(reply.id, id);
    assert.equal(reply.error.code, -32000);
    assert.match(reply.error.message, /não rodou\. Reenvie-a sozinha\./u);
  }
});

test('/mcp: initialize fora do lote, lote vazio ou grande demais, só notificações e versões sem lote', async t => {
  const f = http(t);
  const withInit = (await f.post([call(1, 'initialize', { protocolVersion: '2025-03-26' }), call(2, 'ping')])).json();
  assert.deepEqual(withInit, [invalid(1), { jsonrpc: '2.0', id: 2, result: {} }]);
  for (const batch of [[], Array.from({ length: 21 }, (_, i) => call(i + 1, 'ping'))]) {
    const out = await f.post(batch);
    assert.equal(out.status, 200);
    assert.deepEqual(out.json(), invalid(null));
  }
  assert.equal((await f.post(Array.from({ length: 20 }, (_, i) => call(i + 1, 'ping')))).json().length, 20);
  const quiet = await f.post([{ jsonrpc: '2.0', method: 'notifications/initialized' }]);
  assert.equal(quiet.status, 202);
  assert.equal(quiet.bytes.length, 0);
  for (const version of ['2025-06-18', '2025-11-25']) {
    const refused = await f.post([call(1, 'ping')], version);
    assert.equal(refused.status, 400, version);
    assert.equal(refused.json().error, 'Envie um objeto JSON.');
    assert.deepEqual((await f.post(call(1, 'ping'), version)).json(), { jsonrpc: '2.0', id: 1, result: {} });
  }
});

function bridge(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-batch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = new PassThrough(),
    output = new PassThrough(),
    lines = [],
    waiting = [];
  let buffer = '';
  output.on('data', chunk => {
    buffer += chunk.toString();
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      lines.push(JSON.parse(buffer.slice(0, end)));
      buffer = buffer.slice(end + 1);
      while (waiting.length && lines.length) waiting.shift()(lines.shift());
    }
  });
  const running = serveOnDemand(
    { url: 'https://smartme.example', project: dir, 'state-dir': join(dir, 'clients') },
    {
      input,
      output,
      log: () => {},
      wait: (_ms, signal) => waitForPoll(5, signal),
      request: async () => assert.fail('nenhuma chamada de rede'),
    },
  );
  t.after(async () => {
    input.end();
    await running;
  });
  const write = message => input.write(JSON.stringify(message) + '\n');
  const send = message => {
    write(message);
    return new Promise(resolve => (lines.length ? resolve(lines.shift()) : waiting.push(resolve)));
  };
  return { send, write, lines };
}

test('STDIO sob demanda: lote só depois de negociar 2025-03-26, initialize fora do lote', async t => {
  const h = bridge(t);
  // Antes do initialize (e em 2025-06-18) o lote continua um pedido inválido.
  assert.deepEqual(await h.send([call(1, 'ping')]), invalid(null));
  assert.equal(
    (await h.send(call(2, 'initialize', { protocolVersion: '2025-03-26' }))).result.protocolVersion,
    '2025-03-26',
  );
  const replies = await h.send([
    call(3, 'ping'),
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    call(4, 'tools/list'),
    call(5, 'initialize', { protocolVersion: '2025-03-26' }),
    call(6, 'metodo/inexistente'),
  ]);
  assert.deepEqual(
    replies.map(reply => reply.id),
    [3, 4, 5, 6],
  );
  assert.deepEqual(replies[0], { jsonrpc: '2.0', id: 3, result: {} });
  assert.deepEqual(
    replies[1].result.tools.map(tool => tool.name),
    ['connect', 'connection_status', 'disconnect'],
  );
  assert.deepEqual(replies[2], invalid(5));
  assert.equal(replies[3].error.code, -32601);
  assert.deepEqual(await h.send([]), invalid(null));
  assert.deepEqual(await h.send(Array.from({ length: 21 }, (_, i) => call(10 + i, 'ping'))), invalid(null));
  // Só notificações: nada sai; a próxima resposta é a do ping seguinte.
  h.write([{ jsonrpc: '2.0', method: 'notifications/initialized' }]);
  assert.deepEqual(await h.send(call(40, 'ping')), { jsonrpc: '2.0', id: 40, result: {} });
  assert.equal(h.lines.length, 0);
});

test('STDIO sob demanda: em 2025-06-18 o lote continua recusado', async t => {
  const h = bridge(t);
  await h.send(call(1, 'initialize', { protocolVersion: '2025-06-18' }));
  assert.deepEqual(await h.send([call(2, 'ping')]), invalid(null));
});
