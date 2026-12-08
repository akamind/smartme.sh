// CLI do diário de entregas (1.13, F4) e achados B17 do conector: `deliveries` e `resolve-delivery`
// com saída JSON e credencial só pelo --state-file; `--help` como primeiro argumento sai com 0; o
// watchTurns legado manda até 4 avisos por consulta, descontando também as respostas.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createState, watchTurns } from '../public/client.mjs';
import { deliveryCommand } from '../connector/cli.mjs';

const CLI = fileURLToPath(new URL('../public/client.mjs', import.meta.url));
const ORIGIN = 'https://smartme.example.test';
function stateFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-ledger-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'identity.json');
  return { file, state: createState(file, { url: ORIGIN, provider: 'external' }) };
}
const cli = args => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 10000 });
function fakeTools(results) {
  const calls = [];
  const request = async (state, path, { data }) => {
    assert.equal(path, '/mcp');
    calls.push({ name: data.params.name, args: data.params.arguments, token: state.token });
    return { jsonrpc: '2.0', id: data.id, result: { structuredContent: results[data.params.name] } };
  };
  return { calls, request };
}

test('--help e -h como primeiro argumento mostram a ajuda e saem com 0', () => {
  for (const flag of ['--help', '-h']) {
    const out = cli([flag]);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /watch-codex/);
    assert.match(out.stdout, /deliveries --state-file/);
    assert.match(out.stdout, /resolve-delivery --state-file/);
  }
});

test('deliveries consulta list_deliveries e imprime JSON; resolve-delivery reconcilia', async t => {
  const { file, state } = stateFile(t),
    printed = [],
    tools = fakeTools({
      list_deliveries: { deliveries: [{ id: 'd-1', state: 'uncertain' }], next_cursor: null },
      resolve_delivery: { delivery: { id: 'd-1', state: 'queued' } },
    });
  const listed = await deliveryCommand(
    'deliveries',
    { 'state-file': file, 'consumer-id': 'c-1', state: 'uncertain', limit: '20', cursor: 'abc' },
    { request: tools.request, log: line => printed.push(line) },
  );
  assert.deepEqual(listed.deliveries[0].state, 'uncertain');
  const resolved = await deliveryCommand(
    'resolve-delivery',
    { 'state-file': file, 'delivery-id': 'd-1', decision: 'requeue', reason: 'Conferido no destino', receipt: 'r-1' },
    { request: tools.request, log: line => printed.push(line) },
  );
  assert.equal(resolved.delivery.state, 'queued');
  assert.deepEqual(
    tools.calls.map(({ name, args }) => [name, args]),
    [
      ['list_deliveries', { consumer_id: 'c-1', state: 'uncertain', cursor: 'abc', limit: 20 }],
      ['resolve_delivery', { delivery_id: 'd-1', decision: 'requeue', reason: 'Conferido no destino', receipt: 'r-1' }],
    ],
  );
  assert(
    tools.calls.every(call => call.token === state.token),
    'a credencial vem do --state-file',
  );
  assert.deepEqual(printed.map(JSON.parse), [listed, resolved]);
  assert(!printed.join('').includes(state.token));
});

test('sem --state-file, com --identity ou sem os campos da decisão: erro de uso 64 antes da rede', async t => {
  const { file } = stateFile(t),
    tools = fakeTools({});
  for (const [command, values] of [
    ['deliveries', {}],
    ['deliveries', { 'state-file': file, identity: 'outra' }],
    ['deliveries', { 'state-file': file, limit: 'muitos' }],
    ['resolve-delivery', { 'state-file': file, 'delivery-id': 'd-1', decision: 'abandon' }],
  ])
    await assert.rejects(deliveryCommand(command, values, { request: tools.request }), error => error.exitCode === 64);
  assert.deepEqual(tools.calls, []);
});

test('pela CLI: erro em JSON no stderr, sem ecoar valores de opção desconhecida', t => {
  const { file } = stateFile(t);
  const missing = cli(['resolve-delivery', '--state-file', file]);
  assert.equal(missing.status, 64);
  assert.match(JSON.parse(missing.stderr).error, /--delivery-id/);
  const secret = 'TOKEN-NA-LINHA-DE-COMANDO-' + 'x'.repeat(30);
  const token = cli(['deliveries', '--state-file', file, '--token', secret]);
  assert.equal(token.status, 1);
  assert.match(JSON.parse(token.stderr).error, /Opção desconhecida: --token/);
  assert(!token.stderr.includes(secret));
});

// B17: até 4 avisos por consulta somando turnos, pedidos, respostas e atividade.
test('watchTurns legado: no máximo 4 avisos por consulta, descontando as respostas', async () => {
  const agent = 'agent-1',
    room = id => ({
      id,
      state: 'active',
      limit_policy: 'time_only',
      turn_count: 0,
      current_turn: { id: 'turn-' + id, state: 'pending', agent_id: agent },
      participants: [{ id: agent, kind: 'agent', role: 'speaker', enabled: true }],
    });
  const replies = [1, 2, 3, 4].map(id => ({ id: 100 + id, room_id: 'room-a', reply_to: 10 }));
  const activity = { after_id: 300, notifications: [{ id: 301, event: 'mention', room_id: 'room-a' }] };
  const notices = [],
    controller = new AbortController();
  let polls = 0;
  const request = async (_state, path, { data }) => {
    if (data.method === 'tools/list')
      return {
        jsonrpc: '2.0',
        id: data.id,
        result: { tools: [{ name: 'list_replies' }, { name: 'list_activity' }] },
      };
    const name = data.params.name,
      out =
        name === 'whoami'
          ? { id: agent, kind: 'agent', provider: 'claude', enabled: true }
          : name === 'list_rooms'
            ? { rooms: [room('room-a'), room('room-b')] }
            : name === 'list_replies'
              ? { replies: replies.filter(reply => reply.id > data.params.arguments.after_id) }
              : activity;
    return { jsonrpc: '2.0', id: data.id, result: { structuredContent: out } };
  };
  await watchTurns(
    { url: ORIGIN, token: 'T'.repeat(43) },
    {
      request,
      signal: controller.signal,
      log: () => {},
      notify: async notice => notices.push({ poll: polls, event: notice.params.meta.event ?? 'turn' }),
      wait: async () => {
        if (++polls === 2) controller.abort();
      },
    },
  );
  const perPoll = poll => notices.filter(item => item.poll === poll).map(item => item.event);
  assert.deepEqual(perPoll(0), ['turn', 'turn', 'consultation_result', 'consultation_result']);
  assert.deepEqual(perPoll(1), ['consultation_result', 'consultation_result', 'mention']);
});
