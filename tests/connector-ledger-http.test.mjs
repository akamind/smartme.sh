// Repetição limitada no conector (1.13, B03.13, F4): callTool repete só falha de conexão, 429, 502 e
// 503 (e rate_limited ou draining no MCP), só em ferramentas de leitura, idempotentes ou com
// request_key, até 3 vezes, respeitando Retry-After e retry_after_ms, sem registrar argumentos.
// claim_turn (1.13.1): com license=credential repete como as idempotentes; sem ela, só em 429 e 503.
// requestJson recusa fluxo de eventos fora do /mcp sem ler o corpo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { callTool, requestJson } from '../public/client.mjs';
import { errorCodes } from '../src/contracts.mjs';

const state = { url: 'https://smartme.example.test', token: 'T'.repeat(43) };
const SECRET = 'ARGUMENTO-SECRETO-QUE-NAO-VAI-AO-LOG';
const ok = (data, out = { ok: true }) => ({ jsonrpc: '2.0', id: data.id, result: { structuredContent: out } });
const mcpError = (data, error) => ({
  jsonrpc: '2.0',
  id: data.id,
  result: { isError: true, content: [{ type: 'text', text: 'recusado' }], structuredContent: { error } },
});
// fetch simulado: cada resposta da lista atende uma chamada, na ordem.
function scripted(responses) {
  const calls = [];
  const fetchFn = async (_url, options) => {
    const data = JSON.parse(options.body);
    calls.push(data.params?.name);
    const next = responses.shift();
    if (next === 'offline') throw new TypeError('fetch failed');
    if (typeof next === 'function') return next(data, options);
    return next;
  };
  return { calls, request: (s, path, options) => requestJson(s, path, { ...options, fetchFn }) };
}
const status = (code, headers = {}) => new Response('{"error":"CORPO"}', { status: code, headers });
const json = (data, out) => Response.json(ok(data, out));
async function call(name, args, responses, extra = {}) {
  const fake = scripted(responses),
    waits = [],
    logs = [];
  const run = callTool(state, name, args, {
    request: fake.request,
    wait: async ms => waits.push(ms),
    log: line => logs.push(JSON.parse(line)),
    ...extra,
  });
  return { run, fake, waits, logs };
}

test('429 com Retry-After em segundos e 503 com data HTTP: espera pedida e repete', async () => {
  const later = new Date(Date.now() + 4000).toUTCString();
  const { run, fake, waits, logs } = await call('whoami', {}, [
    status(429, { 'Retry-After': '2' }),
    status(503, { 'Retry-After': later }),
    data => json(data, { id: 'agent-1' }),
  ]);
  assert.deepEqual(await run, { id: 'agent-1' });
  assert.deepEqual(fake.calls, ['whoami', 'whoami', 'whoami']);
  assert.equal(waits[0], 2000);
  assert(waits[1] > 1000 && waits[1] <= 4000, 'data HTTP vira espera relativa');
  assert.deepEqual(
    logs.map(({ tool, attempt, status: code }) => [tool, attempt, code]),
    [
      ['whoami', 1, 429],
      ['whoami', 2, 503],
    ],
  );
});

test('502 e falha de conexão usam backoff crescente; após 3 repetições o erro volta', async () => {
  const { run, fake, waits } = await call('get_room', { room_id: 'r' }, ['offline', status(502), 'offline', 'offline']);
  await assert.rejects(run, error => error.retryable === true && /conectar/.test(error.message));
  assert.deepEqual(fake.calls.length, 4);
  assert.deepEqual(waits, [500, 1000, 2000]);
});

test('ferramenta com request_key repete; sem a chave, ou não idempotente, não repete', async () => {
  const keyed = await call('send_message', { room_id: 'r', body: 'oi', request_key: 'k-1' }, [
    status(503),
    data => json(data),
  ]);
  assert.deepEqual(await keyed.run, { ok: true });
  assert.equal(keyed.fake.calls.length, 2);
  for (const [name, args] of [
    ['send_message', { room_id: 'r', body: 'oi' }],
    ['request_turn', { room_id: 'r' }],
    ['claim_deliveries', { consumer_id: 'c', instance_id: 'i' }],
    ['set_room_activity', {}],
  ]) {
    const { run, fake, waits } = await call(name, args, [status(503), data => json(data)]);
    await assert.rejects(run, error => error.status === 503);
    assert.equal(fake.calls.length, 1, name);
    assert.deepEqual(waits, []);
  }
});

test('claim_turn com license=credential repete como as idempotentes: conexão, 429, 502 e 503', async () => {
  const credential = { room_id: 'r', license: 'credential' };
  const recovered = await call('claim_turn', credential, [
    'offline',
    status(502),
    status(503),
    data => json(data, { turn: null }),
  ]);
  assert.deepEqual(await recovered.run, { turn: null });
  assert.equal(recovered.fake.calls.length, 4);
  assert.deepEqual(recovered.waits, [500, 1000, 2000]);
  const exhausted = await call('claim_turn', credential, ['offline', 'offline', 'offline', 'offline']);
  await assert.rejects(exhausted.run, /conectar/);
  assert.equal(exhausted.fake.calls.length, 4);
});

test('claim_turn sem license=credential: só 429 e 503; falha de conexão e 502 não repetem', async () => {
  for (const args of [{ room_id: 'r' }, { room_id: 'r', license: 'token' }]) {
    for (const failure of ['offline', status(502)]) {
      const { run, fake, waits } = await call('claim_turn', args, [failure, data => json(data)]);
      await assert.rejects(run);
      assert.equal(fake.calls.length, 1, JSON.stringify(args));
      assert.deepEqual(waits, []);
    }
    const refused = await call('claim_turn', args, [
      status(429, { 'Retry-After': '1' }),
      status(503),
      data => Response.json(mcpError(data, { code: 'draining', retry_after_ms: 5000 })),
      data => json(data, { turn: null }),
    ]);
    assert.deepEqual(await refused.run, { turn: null });
    assert.equal(refused.fake.calls.length, 4);
    assert.deepEqual(refused.waits, [1000, 1000, 5000]);
    // Depois da recusa, a resposta perdida não repete.
    const mixed = await call('claim_turn', args, [status(503), 'offline', data => json(data)]);
    await assert.rejects(mixed.run, /conectar/);
    assert.equal(mixed.fake.calls.length, 2);
  }
});

test('rate_limited e draining do MCP repetem com retry_after_ms; acima de 30 s, o erro volta com o código', async () => {
  const limited = await call('report_delivery_attempt', { attempt_id: 'a' }, [
    data => Response.json(mcpError(data, { code: 'rate_limited', retry_after_ms: 1500 })),
    data => Response.json(mcpError(data, { code: 'draining', retry_after_ms: 5000 })),
    data => json(data),
  ]);
  assert.deepEqual(await limited.run, { ok: true });
  assert.deepEqual(limited.waits, [1500, 5000]);
  assert.deepEqual(
    limited.logs.map(item => item.code),
    ['rate_limited', 'draining'],
  );
  const long = await call('list_deliveries', {}, [
    data => Response.json(mcpError(data, { code: 'rate_limited', retry_after_ms: 45000 })),
  ]);
  await assert.rejects(long.run, error => {
    assert.deepEqual(
      { code: error.code, status: error.status, retry_after_ms: error.retry_after_ms },
      { code: 'rate_limited', status: 429, retry_after_ms: 45000 },
    );
    return true;
  });
  assert.deepEqual(long.waits, []);
});

test('códigos do catálogo chegam em error.code sem status de credencial; código desconhecido segue inválido', async () => {
  for (const code of [
    'attempt_already_reported',
    'attempt_holder_mismatch',
    'consumer_not_found',
    'delivery_not_resolvable',
  ]) {
    const { run } = await call('report_delivery_attempt', {}, [data => Response.json(mcpError(data, { code }))]);
    await assert.rejects(run, error => {
      assert.equal(error.code, code);
      assert.equal(error.status, undefined, 'recusa de item não é recusa de credencial');
      assert.equal(error.message, 'O smartme.sh recusou a operação (' + code + ').');
      return true;
    });
  }
  for (const error of [
    { code: 'codigo_novo' },
    { code: 'consumer_not_found', extra: 1 },
    { code: 'rate_limited', retry_after_ms: -1 },
  ]) {
    const { run } = await call('whoami', {}, [data => Response.json(mcpError(data, error))]);
    await assert.rejects(run, /Consulta MCP do canal recusada ou inválida/);
  }
});

// Paridade com o catálogo do servidor (1.13.1, QA-1131-01): todo código que o servidor manda em
// structuredContent.error.code chega ao chamador do conector em error.code. not_implemented é a costura
// da F0, que a integração elimina.
test('todo código do catálogo do servidor, salvo not_implemented, chega em error.code', async () => {
  const codes = Object.keys(errorCodes).filter(code => code !== 'not_implemented');
  assert(codes.includes('requeue_limit_reached'));
  for (const code of codes) {
    const { run } = await call('resolve_delivery', {}, [data => Response.json(mcpError(data, { code }))], {
      retry: false,
    });
    await assert.rejects(run, error => {
      assert.equal(error.code, code, code);
      assert.equal(error.message, 'O smartme.sh recusou a operação (' + code + ').', code);
      return true;
    });
  }
});

test('o log de repetição nunca leva argumentos nem corpo; retry=false desliga', async () => {
  const { run, logs } = await call('send_message', { room_id: 'r', body: SECRET, request_key: SECRET }, [
    status(503),
    data => json(data),
  ]);
  await run;
  assert.equal(logs.length, 1);
  assert(!JSON.stringify(logs).includes(SECRET));
  assert(!JSON.stringify(logs).includes('CORPO'));
  assert.deepEqual(Object.keys(logs[0]).sort(), ['attempt', 'component', 'event', 'status', 'tool', 'wait_ms']);
  const off = await call('whoami', {}, [status(503)], { retry: false });
  await assert.rejects(off.run, error => error.status === 503);
  assert.deepEqual(off.waits, []);
});

test('sinal abortado durante a espera devolve o erro sem nova chamada', async () => {
  const controller = new AbortController(),
    fake = scripted([status(503), data => json(data)]);
  await assert.rejects(
    callTool(
      state,
      'whoami',
      {},
      {
        request: fake.request,
        signal: controller.signal,
        wait: async () => controller.abort(),
      },
    ),
    error => error.status === 503,
  );
  assert.equal(fake.calls.length, 1);
});

test('requestJson recusa fluxo de eventos fora do /mcp sem ler o corpo', async () => {
  let cancelled = false;
  const body = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(
    requestJson(state, '/.well-known/smartme.json', {
      fetchFn: async () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }),
    }),
    /Resposta inválida do smartme.sh/,
  );
  assert(cancelled);
});

// 1.29: prazo por tentativa. Tentativa sem resposta: só termina quando o sinal dela vence.
const hang = (_data, options) =>
  new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));

test('1.29: com attemptTimeoutMs, a tentativa sem resposta vence o prazo dela e a repetição seguinte atende', async () => {
  const { run, fake, waits, logs } = await call(
    'report_delivery_attempt',
    { attempt_id: 'a' },
    [hang, data => json(data, { reported: true })],
    {
      signal: AbortSignal.timeout(5000),
      attemptTimeoutMs: 50,
    },
  );
  assert.deepEqual(await run, { reported: true });
  assert.deepEqual(fake.calls, ['report_delivery_attempt', 'report_delivery_attempt']);
  assert.deepEqual(waits, [500]);
  assert.deepEqual(
    logs.map(({ tool, attempt }) => [tool, attempt]),
    [['report_delivery_attempt', 1]],
  );
});

test('1.29: sem attemptTimeoutMs o sinal é o prazo único e não há repetição; com ele, o sinal de quem chamou ainda manda', async () => {
  const single = await call('report_delivery_attempt', { attempt_id: 'a' }, [hang, data => json(data)], {
    signal: AbortSignal.timeout(50),
  });
  await assert.rejects(single.run, error => error.name === 'TimeoutError');
  assert.equal(single.fake.calls.length, 1);
  const outer = new AbortController();
  const capped = await call('report_delivery_attempt', { attempt_id: 'a' }, [hang, hang, hang, hang], {
    signal: outer.signal,
    attemptTimeoutMs: 40,
    wait: async ms => {
      if (ms >= 1000) outer.abort(new Error('prazo total'));
    },
  });
  await assert.rejects(capped.run, error => error.code === 'attempt_timeout' && error.retryable === true);
  assert.equal(capped.fake.calls.length, 2, 'o sinal de quem chamou vencido encerra as repetições');
});
