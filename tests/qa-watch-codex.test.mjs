// QA do gate 1.9.0 (conector): watch-codex com App Server que cai no meio da sessão e volta,
// que oscila, que fica fora por muito tempo, e encerramento durante a espera.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { watchCodex, createState, appServerRpc } from '../public/client.mjs';

const ORIGIN = 'https://smartme-qa.example.test';
const frame = (event, data) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
const openStream = (text, signal) =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        signal?.addEventListener(
          'abort',
          () => {
            try {
              controller.close();
            } catch {
              // O leitor já cancelou o corpo.
            }
          },
          { once: true },
        );
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-qa-codex-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'codex.json');
  createState(file, { url: ORIGIN, name: 'QA', provider: 'codex' });
  // Erro real do conector para App Server indisponível (mesma forma usada no meio da sessão).
  let unavailable;
  try {
    appServerRpc(undefined, { socket: join(dir, 'app-server.sock') });
  } catch (error) {
    unavailable = error;
  }
  assert.equal(unavailable?.code, 'app_server_unavailable');
  const identity = { id: 'codex-1', kind: 'agent', provider: 'codex', enabled: true },
    room = {
      id: 'room-1',
      state: 'active',
      participation_mode: 'open',
      limit_policy: 'time_only',
      permissions: { free_sending: true, can_send_message: true },
      participants: [{ id: 'codex-1', enabled: true, role: 'speaker' }],
      messages: [{ id: 12, body: 'Mensagem de terceiro' }],
    };
  const tools = async (_state, _path, { data }) => {
    if (data.method === 'tools/list') return { jsonrpc: '2.0', id: data.id, result: { tools: [] } };
    const name = data.params.name;
    return { jsonrpc: '2.0', id: data.id, result: { structuredContent: name === 'whoami' ? identity : room } };
  };
  const logs = [],
    signals = new EventEmitter();
  return {
    dir,
    file,
    unavailable,
    logs,
    signals,
    states: () =>
      logs
        .filter(item => item.component === 'smartme-codex' && item.event.startsWith('app_server_'))
        .map(({ event, reason }) => [event, reason]),
    accepted: () => logs.filter(item => item.event === 'runtime_accepted').map(item => item.event_id),
    run: (dependencies, options = {}) =>
      watchCodex(
        { 'state-file': file, 'thread-id': 'thread-qa-1', ...options },
        { signals, request: tools, log: line => logs.push(JSON.parse(line)), ...dependencies },
      ),
  };
}
const workingRpc = (onStart = () => {}) => ({
  request: async (method, params) => {
    if (method === 'initialize') return {};
    if (method === 'thread/read') return { thread: { id: 'thread-qa-1', status: { type: 'idle' } } };
    assert.equal(method, 'turn/start');
    onStart(params);
    return { turn: { id: 'turn-' + params.clientUserMessageId } };
  },
  initialized() {},
  close() {},
});

test('App Server cai no meio da entrega e volta: o aviso é reentregue com o mesmo id, sem perder cursor', async t => {
  const f = fixture(t),
    starts = [],
    delays = [],
    fetches = [];
  let rpcs = 0;
  const code = await f.run({
    rpcFactory: () => {
      rpcs++;
      if (rpcs === 1)
        return {
          ...workingRpc(),
          request: async (method, params) => {
            if (method === 'turn/start') {
              starts.push({ ok: false, id: params.clientUserMessageId });
              throw f.unavailable;
            }
            return workingRpc().request(method, params);
          },
        };
      return workingRpc(params => {
        starts.push({ ok: true, id: params.clientUserMessageId });
        setImmediate(() => f.signals.emit('SIGTERM'));
      });
    },
    fetchFn: async (url, init) => {
      fetches.push(url);
      return openStream(
        frame('notification', { key: 'message:12', event: 'mention', room_id: 'room-1', message_id: 12 }) +
          frame('cursor', { after_id: 12, private_after_id: 0 }),
        init?.signal,
      );
    },
    wait: async ms => delays.push(ms),
  });
  assert.equal(code, 0);
  assert.equal(rpcs, 2);
  assert.deepEqual(delays, [2000]);
  assert.deepEqual(
    starts.map(s => s.ok),
    [false, true],
  );
  assert.equal(starts[0].id, starts[1].id, 'a reentrega usa o mesmo clientUserMessageId (idempotente no Codex)');
  assert.equal(fetches.length, 2);
  assert.deepEqual(f.states(), [
    ['app_server_unavailable', 'ENOENT'],
    ['app_server_connected', undefined],
  ]);
  assert.deepEqual(f.accepted(), ['message:12'], 'só a entrega confirmada é registrada');
  const cursor = JSON.parse(readFileSync(f.file + '.events.json', 'utf8'));
  assert.equal(cursor.after_id, 12);
  assert(!JSON.stringify(f.logs).includes(f.file), 'log sem caminho da credencial');
});

test('App Server fora por muito tempo: espera com teto de 60 s e um único log de indisponibilidade', async t => {
  const f = fixture(t),
    delays = [];
  let rpcs = 0;
  const code = await f.run({
    rpcFactory: () => {
      if (++rpcs <= 9) throw f.unavailable;
      return workingRpc();
    },
    events: async () => undefined,
    wait: async ms => delays.push(ms),
  });
  assert.equal(code, 0);
  assert.deepEqual(delays, [2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000]);
  assert.deepEqual(f.states(), [
    ['app_server_unavailable', 'ENOENT'],
    ['app_server_connected', undefined],
  ]);
});

test('App Server oscilando: cada mudança é registrada uma vez e a espera recomeça após conectar', async t => {
  const f = fixture(t),
    delays = [];
  let rpcs = 0,
    sessions = 0;
  const code = await f.run({
    rpcFactory: () => {
      rpcs++;
      if (rpcs === 1 || rpcs === 3) throw f.unavailable;
      return workingRpc();
    },
    // Sessão 1 perde o App Server no meio (erro fatal propagado pela entrega); sessão 2 termina.
    events: async () => {
      if (++sessions === 1) throw f.unavailable;
      return undefined;
    },
    wait: async ms => delays.push(ms),
  });
  assert.equal(code, 0);
  assert.equal(rpcs, 4);
  assert.deepEqual(delays, [2000, 2000, 4000]);
  assert.deepEqual(
    f.states().map(([event]) => event),
    ['app_server_unavailable', 'app_server_connected', 'app_server_unavailable', 'app_server_connected'],
  );
});

test('SIGTERM durante a espera pelo App Server encerra com 0 sem nova tentativa', async t => {
  const f = fixture(t);
  let rpcs = 0;
  const code = await f.run({
    rpcFactory: () => {
      rpcs++;
      throw f.unavailable;
    },
    events: async () => assert.fail('sem App Server não há sessão'),
    wait: async () => f.signals.emit('SIGTERM'),
  });
  assert.equal(code, 0);
  assert.equal(rpcs, 1);
  assert.equal(f.signals.listenerCount('SIGTERM'), 0, 'os sinais são liberados');
});

// Receptor real (watchCodex com o appServerRpc do artefato) num processo próprio: um quadro de texto
// cujo JSON é null lançava TypeError no listener 'data' do socket e o processo saía com 1; número e
// lista eram ignorados. O App Server de teste responde ao initialize com o quadro em teste e, logo
// depois, com a resposta válida: só um quadro ignorado deixaria a sessão seguir.
const frameProgram = `import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { watchCodex, createState } from ${JSON.stringify(new URL('../public/client.mjs', import.meta.url).href)};
const [dir, payload] = process.argv.slice(1),
  socket = join(dir, 'app.sock'),
  peers = new Set(),
  text = value => Buffer.concat([Buffer.from([0x81, Buffer.byteLength(value)]), Buffer.from(value)]);
const server = createServer().on('upgrade', (req, stream) => {
  peers.add(stream);
  stream.on('error', () => {});
  const accept = createHash('sha1')
    .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  stream.write(
    'HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n' +
      'Sec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n',
  );
  stream.once('data', () => stream.write(Buffer.concat([text(payload), text(JSON.stringify({ id: 1, result: {} }))])));
});
await new Promise(resolve => server.listen(socket, resolve));
const file = join(dir, 'codex.json'),
  logs = [],
  signals = new EventEmitter(),
  identity = { id: 'codex-1', kind: 'agent', provider: 'codex', enabled: true };
createState(file, { url: 'https://smartme-qa.example.test', name: 'QA', provider: 'codex' });
const code = await watchCodex({ 'state-file': file, 'thread-id': 'thread-qa-1', socket }, {
  signals,
  log: line => logs.push(JSON.parse(line)),
  request: async (_state, _path, { data }) => ({
    jsonrpc: '2.0',
    id: data.id,
    result: data.method === 'tools/list' ? { tools: [] } : { structuredContent: identity },
  }),
  events: async () => undefined,
  wait: async () => signals.emit('SIGTERM'),
});
for (const peer of peers) peer.destroy();
server.close();
process.stdout.write(JSON.stringify({ code, logs }));`;

test('quadro de texto JSON que não é objeto (null, número, lista) segue o caminho do JSON inválido', async t => {
  const run = payload => {
    const dir = mkdtempSync(join(tmpdir(), 'smartme-qa-frame-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const out = spawnSync(process.execPath, ['--input-type=module', '-e', frameProgram, dir, payload], {
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(out.error, undefined, payload);
    assert.equal(out.status, 0, `${payload}: ${out.stderr}`);
    const { code, logs } = JSON.parse(out.stdout);
    return {
      code,
      logs: logs.map(item => (item.socket === join(dir, 'app.sock') ? { ...item, socket: '<socket>' } : item)),
    };
  };
  // JSON inválido: o link fecha como protocol_error e o receptor espera o App Server, com um só log.
  const invalid = run('{');
  assert.deepEqual(invalid, {
    code: 0,
    logs: [
      { component: 'smartme-codex', event: 'app_server_unavailable', socket: '<socket>', reason: 'protocol_error' },
    ],
  });
  for (const payload of ['null', '7', '[]']) await t.test(payload, () => assert.deepEqual(run(payload), invalid));
});

// Recusa explícita do App Server (resposta JSON-RPC com error): o appServerRpc do artefato a entrega
// com o código app_server_rejected, que o receptor do diário usa para relatar runtime_rejected.
test('App Server que responde com error: a recusa sai com code app_server_rejected', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-qa-reject-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const socket = join(dir, 'app.sock'),
    peers = new Set(),
    text = value => Buffer.concat([Buffer.from([0x81, Buffer.byteLength(value)]), Buffer.from(value)]);
  const server = createServer().on('upgrade', (req, stream) => {
    peers.add(stream);
    stream.on('error', () => {});
    const accept = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    stream.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: ' +
        accept +
        '\r\n\r\n',
    );
    stream.once('data', () => stream.write(text(JSON.stringify({ id: 1, error: { code: -32600, message: 'não' } }))));
  });
  await new Promise(resolve => server.listen(socket, resolve));
  t.after(() => {
    for (const peer of peers) peer.destroy();
    server.close();
  });
  const rpc = appServerRpc(undefined, { socket });
  t.after(() => rpc.close());
  await assert.rejects(rpc.request('initialize', {}), {
    message: 'O App Server recusou a solicitação.',
    fatal: true,
    code: 'app_server_rejected',
  });
});
