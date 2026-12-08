// Ponte STDIO (1.13, B07/B02; F3): com o servidor publicando license=credential em claim_turn, a
// ponte pede essa licença em todo claim_turn (nenhum token chega ao modelo); --visible-license
// desliga. Declara set_presence available no initialize e unavailable/client_exited no EOF do stdin,
// sem escrever a resposta ao cliente e sem registrar nada. Servidor antigo: nada muda.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { serve } from '../public/client.mjs';

function fixture(t, { strip = () => {}, presenceTool = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-bridge-')),
    store = new Store(':memory:', { clock: () => 1_000_000, log: null });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", 1);
  const admin = store.principal('admin'),
    agent = store.createPrincipal(admin, { name: 'Claude', provider: 'claude', session_id: randomUUID() });
  const room = store.createRoom(admin, {
    title: 'Ponte',
    objective: 'Licença',
    participation_mode: 'open',
    limit_policy: 'time_only',
    participants: [agent.participant.id],
  });
  store.postMessage(admin, room.id, {
    body: 'Pergunta ao Claude',
    request_key: randomUUID(),
    mentions: [agent.participant.id],
    requires_response: true,
  });
  const file = join(dir, 'identidade.json');
  writeFileSync(file, JSON.stringify({ url: 'https://smartme.example', token: agent.token }), { mode: 0o600 });
  const calls = [];
  // Servidor em processo; strip simula um servidor sem os campos novos, presenceTool um sem set_presence.
  const request = async (state, path, { data, signal } = {}) => {
    assert.equal(path, '/mcp');
    if (signal?.aborted) throw signal.reason;
    calls.push({ method: data.method, name: data.params?.name, args: data.params?.arguments });
    if (!presenceTool && data.params?.name === 'set_presence')
      return { jsonrpc: '2.0', id: data.id, error: { code: -32602, message: 'Unknown tool' } };
    const out = await dispatchMcp(store, store.authenticateToken(state.token), data);
    if (data.method !== 'tools/list') return out;
    // Cópia: as definições listadas são as do registro, compartilhadas com os outros testes.
    const listed = structuredClone(out);
    strip(listed.result.tools);
    return listed;
  };
  return { store, admin, agent, room, file, calls, request };
}
function stdio(t, f, options = {}) {
  const input = new PassThrough(),
    output = new PassThrough(),
    messages = [],
    waiting = [],
    logs = [];
  let buffer = '';
  output.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      messages.push(message);
      for (let i = waiting.length - 1; i >= 0; i--)
        if (waiting[i].id === message.id) waiting.splice(i, 1)[0].resolve(message);
    }
  });
  t.after(() => input.end());
  const running = serve(f.file, { input, output, request: f.request, log: line => logs.push(line), ...options });
  let id = 0;
  const send = (method, params) =>
    new Promise(resolve => {
      waiting.push({ id: ++id, resolve });
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
    });
  const tool = async (name, args) => (await send('tools/call', { name, arguments: args })).result;
  const open = async () => {
    await send('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 't', version: '1' },
    });
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return (await send('tools/list')).result.tools;
  };
  const close = async () => {
    input.end();
    await running;
  };
  return { messages, logs, send, tool, open, close };
}
const runtime = f =>
  f.store.get('SELECT runtime_state,runtime_reason FROM principals WHERE id=?', f.agent.participant.id);

test('ponte: licença por credencial no claim, envio sem token, presença no initialize e no EOF', async t => {
  const f = fixture(t),
    io = stdio(t, f);
  const tools = await io.open();
  assert(tools.find(tool => tool.name === 'claim_turn').inputSchema.properties.license);
  assert.deepEqual({ ...runtime(f) }, { runtime_state: 'available', runtime_reason: null });
  // O modelo não pede licença (ou pede token): a ponte troca por credential.
  const claimed = await io.tool('claim_turn', { room_id: f.room.id, license: 'token', include_context: false });
  const turn = claimed.structuredContent.turn;
  assert.equal(turn.token, undefined);
  assert.equal(JSON.parse(claimed.content[0].text).turn.token, undefined);
  assert.deepEqual(f.calls.find(c => c.name === 'claim_turn').args, {
    room_id: f.room.id,
    license: 'credential',
    include_context: false,
  });
  const sent = await io.tool('send_message', {
    room_id: f.room.id,
    request_key: randomUUID(),
    body: 'Resposta sem token visível',
    turn_id: turn.id,
  });
  assert.equal(sent.isError, undefined, JSON.stringify(sent));
  assert.equal(f.store.get('SELECT state FROM response_requests WHERE id=?', turn.id).state, 'resolved');
  await io.close();
  assert.deepEqual({ ...runtime(f) }, { runtime_state: 'unavailable', runtime_reason: 'client_exited' });
  // As respostas de set_presence não vão ao cliente; nada registrado; nenhum token na saída.
  assert.equal(
    io.messages.some(m => typeof m.id === 'string'),
    false,
  );
  assert.deepEqual(io.logs, []);
  assert.equal(JSON.stringify(io.messages).includes(f.agent.token), false);
  assert.deepEqual(
    f.calls.filter(c => c.name === 'set_presence').map(c => c.args),
    [{ runtime: 'available' }, { runtime: 'unavailable', reason: 'client_exited' }],
  );
});

test('--visible-license: a ponte não troca a licença e o token volta ao modelo', async t => {
  const f = fixture(t),
    io = stdio(t, f, { visibleLicense: true });
  await io.open();
  const turn = (await io.tool('claim_turn', { room_id: f.room.id, include_context: false })).structuredContent.turn;
  assert.match(turn.token, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(f.calls.find(c => c.name === 'claim_turn').args, { room_id: f.room.id, include_context: false });
  await io.close();
});

test('servidor sem license nem set_presence: argumentos intactos, sem presença e sem registro', async t => {
  const f = fixture(t, {
    presenceTool: false,
    strip: tools => {
      delete tools.find(tool => tool.name === 'claim_turn').inputSchema.properties.license;
    },
  });
  const io = stdio(t, f);
  await io.open();
  const turn = (await io.tool('claim_turn', { room_id: f.room.id, include_context: false })).structuredContent.turn;
  assert.match(turn.token, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(f.calls.find(c => c.name === 'claim_turn').args, { room_id: f.room.id, include_context: false });
  await io.close();
  // Uma tentativa no initialize; recusada, nenhuma no EOF.
  assert.deepEqual(
    f.calls.filter(c => c.name === 'set_presence').map(c => c.args),
    [{ runtime: 'available' }],
  );
  assert.deepEqual({ ...runtime(f) }, { runtime_state: 'unknown', runtime_reason: null });
  assert.deepEqual(io.logs, []);
});

test('EOF antes do initialize: nenhuma presença declarada', async t => {
  const f = fixture(t),
    io = stdio(t, f);
  await io.close();
  assert.deepEqual(f.calls, []);
});
