import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  codexActivityObserver,
  codexDelivery,
  activityNotice,
  appServerRpc,
  callTool,
  createState,
  watchCodex,
} from '../public/client.mjs';
import { Store } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';

const threadId = 'thread-activity-123',
  turnId = 'runtime-turn-1',
  principalId = 'agent-activity-1';
const origin = { room_id: 'room-activity-1', trigger_message_ids: [12], response_request_ids: ['request-1'] };
const terminalStatuses = ['completed', 'failed', 'interrupted'];
const deferred = () => {
  let resolve;
  const promise = new Promise(done => {
    resolve = done;
  });
  return { promise, resolve };
};
const snapshot = (turns = [], status = 'active', id = threadId) => ({
  thread: { id, status: { type: status }, turns },
});
const runtimeTurn = (status = 'inProgress', id = turnId) => ({ id, status, items: [] });

function fixture(t) {
  let clock = 0,
    generation = 'generation-1',
    read = snapshot([runtimeTurn()]),
    nextId = 0,
    readHook,
    setHook;
  const calls = [],
    rpcCalls = [],
    listeners = new Set(),
    closedListeners = new Set(),
    controller = new AbortController();
  const rpc = {
    request: async (method, params) => {
      rpcCalls.push({ method, params });
      if (method === 'thread/read') return readHook ? readHook() : read;
      assert.equal(method, 'thread/turns/list');
      assert.equal(params.limit, 1);
      assert.equal(params.itemsView, 'notLoaded');
      return { data: read?.thread?.turns };
    },
    onNotification: callback => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    onClose: callback => {
      closedListeners.add(callback);
      return () => closedListeners.delete(callback);
    },
  };
  const notice = (method, status, id = turnId, target = threadId) => {
    for (const callback of listeners) callback({ method, params: { threadId: target, turn: runtimeTurn(status, id) } });
  };
  const callSmartme = async (name, args) => {
    calls.push({ name, args: structuredClone(args), at: clock });
    if (name === 'report_activity_capability') return { support: args.support };
    assert(['list_room_activity', 'set_room_activity'].includes(name));
    if (name === 'set_room_activity' && setHook) await setHook(args);
    return { room_id: args.room_id, generation, server_now: clock, activities: [], capabilities: [] };
  };
  const observer = codexActivityObserver({
    threadId,
    rpc,
    callSmartme,
    signal: controller.signal,
    now: () => clock,
    createId: () => `00000000-0000-4000-8000-${String(++nextId).padStart(12, '0')}`,
    log: () => {},
  });
  t.after(() => {
    controller.abort();
    observer.close();
  });
  return {
    observer,
    rpc,
    rpcCalls,
    calls,
    notice,
    controller,
    callSmartme,
    advance: ms => {
      clock += ms;
    },
    read: value => {
      read = value;
    },
    readHook: value => {
      readHook = value;
    },
    setHook: value => {
      setHook = value;
    },
    generation: value => {
      generation = value;
    },
    disconnect: () => {
      for (const callback of closedListeners) callback();
    },
    updates: () => calls.filter(call => call.name === 'set_room_activity'),
    capabilities: () => calls.filter(call => call.name === 'report_activity_capability').map(call => call.args.support),
  };
}

test('ACK de turn/start não declara trabalho; somente o mesmo turno inProgress observado pode iniciar atividade', async t => {
  const f = fixture(t),
    delivered = [];
  const room = {
    state: 'active',
    participation_mode: 'open',
    limit_policy: 'time_only',
    deadline: null,
    permissions: { free_sending: true, can_send_message: true },
    participants: [{ id: principalId, enabled: true, role: 'speaker' }],
    messages: [{ id: 12, body: 'Conteúdo externo que não vira comando.' }],
  };
  const main = {
    request: async (method, params) => {
      delivered.push({ method, params });
      return method === 'thread/read' ? snapshot([], 'idle') : { turn: { id: turnId, status: 'inProgress' } };
    },
  };
  const deliver = codexDelivery({
    threadId,
    principalId,
    rpc: main,
    getRoom: async () => room,
    onTurnAccepted: (id, source) => f.observer.bindTurn(id, source),
    log: () => {},
  });
  await deliver(activityNotice({ key: 'message:12', event: 'room_activity', room_id: origin.room_id, message_id: 12 }));
  await f.observer.settled();
  assert.equal(f.updates().length, 0);
  assert.deepEqual(f.capabilities(), []);
  f.read(snapshot([runtimeTurn('inProgress', 'unrelated-turn')]));
  await f.observer.poll();
  assert.equal(f.updates().length, 0, 'outro turno real não comprova a execução que recebeu este aviso');
  f.read(snapshot([runtimeTurn()]));
  await f.observer.poll();
  assert.equal(f.updates().length, 1);
  assert.equal(f.updates()[0].args.phase, 'working');
  assert.equal(f.updates()[0].args.action, 'start');
  assert.deepEqual(f.updates()[0].args.trigger_message_ids, [12]);
  assert.equal(f.updates()[0].args.seq, 1);
  assert.equal(
    delivered.filter(call => call.method === 'turn/start').length,
    1,
    'somente a entrega original chama o modelo',
  );
  assert(
    f.rpcCalls.every(
      call =>
        ['thread/read', 'thread/turns/list'].includes(call.method) &&
        call.params.threadId === threadId &&
        call.params.includeTurns !== true,
    ),
  );
  assert(!JSON.stringify(f.calls).includes(room.messages[0].body));
});

test('tarefa longa renova working a cada dez segundos sem novas chamadas ao modelo', async t => {
  const f = fixture(t);
  f.observer.bindTurn(turnId, origin);
  for (let seconds = 0; seconds <= 54; seconds += 2) {
    if (seconds) f.advance(2000);
    await f.observer.poll();
  }
  const updates = f.updates();
  assert.deepEqual(
    updates.map(call => call.at),
    [0, 10000, 20000, 30000, 40000, 50000],
  );
  assert.deepEqual(
    updates.map(call => call.args.action),
    ['start', 'renew', 'renew', 'renew', 'renew', 'renew'],
  );
  assert.deepEqual(
    updates.map(call => call.args.seq),
    [1, 2, 3, 4, 5, 6],
  );
  assert.equal(new Set(updates.map(call => call.args.activity_id)).size, 1);
  assert(updates.every(call => call.args.phase === 'working' && call.args.generation === 'generation-1'));
  assert.deepEqual(f.capabilities(), ['adapter']);
  assert.equal(f.rpcCalls.length, 56);
});

test('origens agregam referências próprias sem atribuir trabalho local a todas as salas', async t => {
  const f = fixture(t);
  await f.observer.poll();
  assert.equal(f.updates().length, 0, 'turno local observado sem origem não ganha sala');
  f.observer.bindTurn(turnId, origin);
  await f.observer.settled();
  f.observer.bindTurn(turnId, {
    room_id: origin.room_id,
    trigger_message_ids: [12, 13],
    response_request_ids: ['request-1', 'request-2'],
  });
  f.observer.bindTurn(turnId, { room_id: 'room-activity-2', trigger_message_ids: [99], response_request_ids: [] });
  await f.observer.settled();
  const room1 = f
    .updates()
    .filter(call => call.args.room_id === origin.room_id)
    .at(-1).args;
  const room2 = f.updates().find(call => call.args.room_id === 'room-activity-2').args;
  assert.deepEqual(room1.trigger_message_ids, [12, 13]);
  assert.deepEqual(room1.response_request_ids, ['request-1', 'request-2']);
  assert.deepEqual(room2.trigger_message_ids, [99]);
  assert.deepEqual(room2.response_request_ids, []);
  assert.notEqual(room1.activity_id, room2.activity_id);
  assert(f.updates().every(call => [origin.room_id, 'room-activity-2'].includes(call.args.room_id)));
});

test('fim, erro e cancelamento encerram a atividade correta sem inventar publicação', async t => {
  for (const status of terminalStatuses)
    await t.test(status, async t => {
      const f = fixture(t);
      f.observer.bindTurn(turnId, origin);
      await f.observer.poll();
      f.notice('turn/completed', status);
      await f.observer.settled();
      const updates = f.updates(),
        end = updates.at(-1).args;
      assert.equal(end.action, 'end');
      assert.equal(end.activity_id, updates[0].args.activity_id);
      assert.equal(end.seq, 2);
      if (status === 'completed')
        assert(!Object.hasOwn(end, 'outcome'), 'sucesso do runtime não comprova uma publicação smartme.sh');
      else assert.equal(end.outcome, status === 'failed' ? 'failed' : 'cancelled');
      f.advance(10000);
      await f.observer.poll();
      assert.equal(f.updates().length, 2, 'snapshot atrasado inProgress não ressuscita um turno terminado');
    });
});

test('fim atrasado de um turno não apaga a nova execução da mesma sala', async t => {
  const f = fixture(t);
  f.observer.bindTurn(turnId, origin);
  await f.observer.poll();
  const oldId = f.updates()[0].args.activity_id,
    newTurn = 'runtime-turn-2';
  f.observer.bindTurn(newTurn, { room_id: origin.room_id, trigger_message_ids: [14] });
  f.notice('turn/started', 'inProgress', newTurn);
  await f.observer.settled();
  const newId = f.updates().find(call => call.args.action === 'start' && call.args.activity_id !== oldId)
    .args.activity_id;
  f.notice('turn/completed', 'completed', turnId);
  await f.observer.settled();
  const end = f.updates().at(-1).args;
  assert.equal(end.action, 'end');
  assert.equal(end.activity_id, oldId);
  f.advance(10000);
  f.read(snapshot([runtimeTurn('inProgress', newTurn)]));
  await f.observer.poll();
  assert.equal(f.updates().at(-1).args.activity_id, newId);
  assert.equal(f.updates().at(-1).args.action, 'renew');
  assert(!f.updates().some(call => call.args.activity_id === newId && call.args.action === 'end'));
});

test('estado ausente, thread errado, socket aberto ou execução já terminal não fabricam working', async t => {
  for (const read of [
    snapshot([]),
    { thread: { id: threadId, status: { type: 'active' } } },
    snapshot([], 'notLoaded'),
    snapshot([runtimeTurn()], 'idle'),
    snapshot([runtimeTurn()], 'active', 'another-thread'),
    snapshot([runtimeTurn('completed')], 'idle'),
  ]) {
    const f = fixture(t);
    f.observer.bindTurn(turnId, origin);
    f.read(read);
    await f.observer.poll();
    assert.equal(f.updates().length, 0);
  }
  const f = fixture(t);
  f.observer.bindTurn(turnId, origin);
  f.readHook(() => {
    throw new Error('Erro privado de conexão, nunca imprimir.');
  });
  await f.observer.poll();
  assert.equal(f.updates().length, 0);
  assert.deepEqual(f.capabilities(), [], 'falha transitória não declara ausência de suporte');
});

test('notificações de outro thread são ignoradas e perda de observação deixa expirar sem falso cancelamento', async t => {
  const f = fixture(t);
  f.observer.bindTurn(turnId, origin);
  f.notice('turn/started', 'inProgress', turnId, 'another-thread');
  await f.observer.settled();
  assert.equal(f.updates().length, 0);
  await f.observer.poll();
  f.disconnect();
  await f.observer.settled();
  assert.equal(f.updates().length, 1);
  assert.deepEqual(f.capabilities(), ['adapter']);
  f.advance(40000);
  f.read(snapshot([], 'notLoaded'));
  await f.observer.poll();
  assert.equal(f.updates().length, 1);
  assert(!f.updates().some(call => call.args.action === 'end'), 'desconexão não comprova cancelamento do modelo');
});

test('generation nova cria UUID novo somente enquanto a mesma execução ainda é observada', async t => {
  const f = fixture(t);
  f.observer.bindTurn(turnId, origin);
  await f.observer.poll();
  const first = f.updates()[0].args;
  f.advance(10000);
  f.generation('generation-2');
  await f.observer.poll();
  const restart = f.updates().at(-1).args;
  assert.equal(restart.action, 'start');
  assert.equal(restart.seq, 1);
  assert.equal(restart.generation, 'generation-2');
  assert.notEqual(restart.activity_id, first.activity_id);
  f.notice('turn/completed', 'interrupted');
  await f.observer.settled();
  f.generation('generation-3');
  f.advance(10000);
  await f.observer.poll();
  assert(!f.updates().some(call => call.args.generation === 'generation-3' && call.args.action === 'start'));
});

test('erro de geração obsoleta é revalidado sem ressuscitar a execução que terminou durante a recuperação', async t => {
  const f = fixture(t);
  f.observer.bindTurn(turnId, origin);
  await f.observer.poll();
  f.advance(10000);
  f.setHook(args => {
    if (args.action === 'renew')
      throw Object.assign(new Error('generation mudou'), { code: 'activity_generation_outdated' });
  });
  await f.observer.poll();
  f.notice('turn/completed', 'completed');
  await f.observer.settled();
  f.generation('generation-2');
  f.setHook(null);
  await f.observer.poll();
  assert.equal(f.updates().filter(call => call.args.action === 'start').length, 1);
});

test('ACK perdido repete o mesmo start; cancelamento não repete start nem aguarda o próximo heartbeat', async t => {
  const f = fixture(t);
  let lostStart = true,
    lostRenew = true;
  f.setHook(args => {
    if (args.action === 'start' && lostStart) {
      lostStart = false;
      throw new Error('ACK perdido');
    }
    if (args.action === 'renew' && lostRenew) {
      lostRenew = false;
      throw new Error('ACK perdido');
    }
  });
  f.observer.bindTurn(turnId, origin);
  await f.observer.poll();
  const original = f.updates()[0].args;
  f.advance(2000);
  await f.observer.poll();
  assert.equal(f.updates().length, 1);
  f.advance(8000);
  await f.observer.poll();
  assert.deepEqual(f.updates()[1].args, original);
  f.advance(10000);
  await f.observer.poll();
  assert.equal(f.updates().at(-1).args.action, 'renew');
  f.notice('turn/completed', 'interrupted');
  await f.observer.settled();
  const end = f.updates().at(-1);
  assert.equal(end.at, 20000);
  assert.equal(end.args.action, 'end');
  assert.equal(end.args.seq, 3);
  assert.equal(end.args.outcome, 'cancelled');
});

test('turn/completed recebido durante uma leitura antiga vence o inProgress atrasado', async t => {
  const f = fixture(t);
  f.observer.bindTurn(turnId, origin);
  await f.observer.poll();
  f.advance(10000);
  f.readHook(() => {
    f.notice('turn/completed', 'failed');
    return snapshot([runtimeTurn()]);
  });
  await f.observer.poll();
  assert.deepEqual(
    f.updates().map(call => call.args.action),
    ['start', 'end'],
  );
  assert.equal(f.updates()[1].args.outcome, 'failed');
});

test('turn/started recebido durante leitura idle antiga não é cancelado pelo snapshot anterior', async t => {
  const f = fixture(t);
  f.observer.bindTurn(turnId, origin);
  f.readHook(() => {
    f.notice('turn/started', 'inProgress');
    return snapshot([], 'idle');
  });
  await f.observer.poll();
  assert.deepEqual(
    f.updates().map(call => call.args.action),
    ['start'],
  );
  f.readHook(null);
  f.advance(10000);
  await f.observer.poll();
  assert.deepEqual(
    f.updates().map(call => call.args.action),
    ['start', 'renew'],
  );
});

test('lifecycle inscrito anterior ao ACK guarda evidência sem atribuir sala antes da entrega e não hidrata thread enorme', async t => {
  const f = fixture(t),
    hugePrivateHistory = 'conteúdo privado antigo '.repeat(250000);
  f.read(snapshot([]));
  f.readHook(() => snapshot([])); // Metadados leves; histórico >4 MiB nunca é solicitado.
  f.notice('turn/started', 'inProgress');
  await f.observer.settled();
  assert.equal(f.updates().length, 0);
  f.observer.bindTurn(turnId, origin);
  await f.observer.settled();
  assert.equal(f.updates().length, 1);
  for (let i = 0; i < 4; i++) {
    f.advance(10000);
    await f.observer.poll();
  }
  assert.deepEqual(
    f.updates().map(call => call.args.action),
    ['start', 'renew', 'renew', 'renew', 'renew'],
  );
  assert(
    f.rpcCalls.every(call => call.method === 'thread/read' && call.params.includeTurns === false),
    'lifecycle válido dispensa histórico e paginação',
  );
  assert(!JSON.stringify(f.calls).includes(hugePrivateHistory.slice(0, 100)));
});

test('fallback paginado ausente mantém unknown; lifecycle posterior prova adapter sem alterar experimentalApi', async t => {
  const f = fixture(t),
    calls = [];
  f.rpc.request = async (method, params) => {
    calls.push({ method, params });
    if (method === 'thread/read') return snapshot([]);
    assert.equal(method, 'thread/turns/list');
    throw Object.assign(new Error('API não disponível'), { rpcCode: -32601 });
  };
  f.observer.bindTurn(turnId, origin);
  await f.observer.poll();
  f.advance(10000);
  await f.observer.poll();
  assert.equal(f.updates().length, 0);
  assert.deepEqual(f.capabilities(), []);
  assert.equal(
    calls.filter(call => call.method === 'thread/turns/list').length,
    1,
    'método ausente não vira requisito nem repetição contínua',
  );
  f.notice('turn/started', 'inProgress');
  await f.observer.settled();
  assert.deepEqual(f.capabilities(), ['adapter']);
  assert.equal(f.updates().length, 1);
  f.readHook(() => {
    throw new Error('Falha transitória de observação');
  });
  f.rpc.request = async (method, params) => {
    assert.equal(method, 'thread/read');
    assert.equal(params.includeTurns, false);
    throw new Error('Falha transitória');
  };
  f.advance(10000);
  await f.observer.poll();
  assert.deepEqual(f.capabilities(), ['adapter']);
  assert.equal(f.updates().length, 1);
  assert(!calls.some(call => call.method === 'initialize' || call.params.experimentalApi));
});

test('fim durante start ou renew em voo encerra a mesma atividade assim que o ACK chega', async t => {
  for (const action of ['start', 'renew'])
    await t.test(action, async t => {
      const f = fixture(t),
        entered = deferred(),
        release = deferred();
      f.observer.bindTurn(turnId, origin);
      if (action === 'renew') {
        await f.observer.poll();
        f.advance(10000);
      }
      f.setHook(async args => {
        if (args.action === action) {
          entered.resolve();
          await release.promise;
        }
      });
      const pending = f.observer.poll();
      await entered.promise;
      f.notice('turn/completed', 'interrupted');
      release.resolve();
      await pending;
      await f.observer.settled();
      const updates = f.updates(),
        end = updates.at(-1).args;
      assert.equal(end.action, 'end');
      assert.equal(end.activity_id, updates[0].args.activity_id);
      assert.equal(end.outcome, 'cancelled');
      assert.equal(end.seq, action === 'start' ? 2 : 3);
      assert.equal(updates.filter(call => call.args.action === 'start').length, 1);
    });
});

test('observador integra Store/MCP reais, mantém TTL após resposta intermediária e não altera mensagens/turnos por heartbeat', async t => {
  let now = 1000000;
  const store = new Store(':memory:', { clock: () => now });
  t.after(() => store.close());
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Chefe','human','admin',?)", now);
  const admin = store.principal('admin'),
    created = store.createPrincipal(admin, { name: 'Codex atividade real', provider: 'codex' }),
    agent = store.authenticateToken(created.token);
  const room = store.createRoom(admin, {
    title: 'Sala real QA',
    objective: 'Observar execução sem novos turnos',
    room_type: 'fixed',
    participation_mode: 'open',
    participants: [agent.id],
  });
  const asked = store.postMessage(admin, room.id, {
    body: 'Avalie esta proposta.',
    request_key: 'activity-ask',
    mentions: [agent.id],
    requires_response: true,
    notify: 'mentioned',
  });
  const source = {
    room_id: room.id,
    trigger_message_ids: [asked.message.id],
    response_request_ids: [asked.response_requests[0].id],
  };
  let runtime = snapshot([runtimeTurn()]);
  const request = async (state, path, { data }) => dispatchMcp(store, store.authenticateToken(created.token), data);
  const observer = codexActivityObserver({
    threadId,
    rpc: { request: async method => (method === 'thread/read' ? runtime : { data: runtime.thread.turns }) },
    callSmartme: (name, args) =>
      callTool({ url: 'https://smartme.example.test', token: created.token }, name, args, { request }),
    now: () => now,
    log: () => {},
  });
  t.after(() => observer.close());
  observer.bindTurn(turnId, source);
  await observer.poll();
  let signals = store.activitySignals.snapshot(admin, room.id);
  assert.equal(signals.activities.length, 1);
  assert.equal(signals.activities[0].expires_at, now + 30000);
  const activityId = signals.activities[0].activity_id,
    firstStart = signals.activities[0].started_at;
  assert.equal(store.activitySignals.capability(agent).support, 'adapter');
  store.postMessage(agent, room.id, {
    body: 'Resultado intermediário; a execução continua.',
    request_key: 'intermediate',
    reply_to: asked.message.id,
    notify: 'none',
  });
  assert.equal(
    store.get('SELECT state FROM response_requests WHERE id=?', source.response_request_ids[0]).state,
    'resolved',
  );
  const messages = store.all('SELECT * FROM messages ORDER BY id'),
    rooms = store.get('SELECT * FROM rooms WHERE id=?', room.id),
    turns = store.all('SELECT * FROM turns'),
    events = store.all('SELECT * FROM events ORDER BY id');
  for (let i = 0; i < 6; i++) {
    now += 10000;
    await observer.poll();
    signals = store.activitySignals.snapshot(admin, room.id);
    assert.equal(signals.activities[0].state, 'active');
    assert.equal(signals.activities[0].activity_id, activityId);
    assert.equal(signals.activities[0].started_at, firstStart);
    assert.equal(signals.activities[0].expires_at, now + 30000);
  }
  assert.deepEqual(store.all('SELECT * FROM messages ORDER BY id'), messages);
  assert.deepEqual(store.get('SELECT * FROM rooms WHERE id=?', room.id), rooms);
  assert.deepEqual(store.all('SELECT * FROM turns'), turns);
  assert.deepEqual(store.all('SELECT * FROM events ORDER BY id'), events);
  runtime = snapshot([runtimeTurn('interrupted')], 'idle');
  await observer.poll();
  assert.equal(store.activitySignals.snapshot(admin, room.id).activities.length, 0);
});

test('callTool preserva somente códigos seguros de atividade e não imprime o erro bruto', async () => {
  for (const code of [
    'activity_generation_outdated',
    'activity_not_found',
    'activity_ended',
    'activity_sequence_conflict',
  ]) {
    await assert.rejects(
      callTool(
        { url: 'https://smartme.example.test', token: 'unused' },
        'set_room_activity',
        {},
        {
          request: async (state, path, { data }) => ({
            jsonrpc: '2.0',
            id: data.id,
            result: {
              isError: true,
              structuredContent: { error: { code } },
              content: [{ type: 'text', text: 'não copiar segredo' }],
            },
          }),
        },
      ),
      error => error.code === code && !error.message.includes('segredo'),
    );
  }
  await assert.rejects(
    callTool(
      {},
      'set_room_activity',
      {},
      {
        request: async (state, path, { data }) => ({
          jsonrpc: '2.0',
          id: data.id,
          result: {
            isError: true,
            structuredContent: { error: { code: 'activity_generation_outdated', private: 'não copiar segredo' } },
          },
        }),
      },
    ),
    error => !error.code && !error.message.includes('segredo'),
  );
});

function serverFrame(value) {
  const payload = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(payload.length < 126 ? 2 : 4);
  header[0] = 0x81;
  if (payload.length < 126) header[1] = payload.length;
  else {
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  }
  return Buffer.concat([header, payload]);
}

test('RPC repassa lifecycle do socket e continua recusando pedidos de aprovação', { timeout: 5000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'smartme-activity-rpc-')),
    socket = join(directory, 'app.sock'),
    server = createServer(),
    received = [],
    done = deferred();
  let peer;
  t.after(() => {
    peer?.destroy();
    server.close();
    rmSync(directory, { recursive: true, force: true });
  });
  server.on('upgrade', (req, stream) => {
    peer = stream;
    const accept = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    stream.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' +
        accept +
        '\r\n\r\n',
    );
    let buffer = Buffer.alloc(0);
    stream.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        let length = buffer[1] & 127,
          offset = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        }
        if (buffer.length < offset + 4 + length) return;
        const mask = buffer.subarray(offset, offset + 4),
          payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        buffer = buffer.subarray(offset + 4 + length);
        const message = JSON.parse(payload);
        received.push(message);
        if (message.id === 99) {
          done.resolve();
          continue;
        }
        if (message.id === undefined) continue;
        stream.write(
          Buffer.concat([
            serverFrame({ id: message.id, result: { ok: true } }),
            serverFrame({ method: 'turn/started', params: { threadId, turn: runtimeTurn() } }),
            serverFrame({ id: 99, method: 'item/commandExecution/requestApproval', params: { threadId, turnId } }),
            serverFrame({ method: 'turn/completed', params: { threadId, turn: runtimeTurn('completed') } }),
          ]),
        );
      }
    });
  });
  await new Promise(resolve => server.listen(socket, resolve));
  const rpc = appServerRpc(undefined, { socket });
  t.after(() => rpc.close());
  const notices = [];
  let closed = 0;
  rpc.onNotification(() => {
    throw new Error('consumidor falhou');
  });
  rpc.onNotification(notice => notices.push(notice));
  rpc.onClose(() => closed++);
  await rpc.request('initialize', { clientInfo: { name: 'activity-test', version: '1' } });
  await done.promise;
  assert.deepEqual(
    notices.map(notice => notice.method),
    ['turn/started', 'turn/completed'],
  );
  assert.equal(received.find(message => message.id === 99).error.code, -32601);
  assert(!received.some(message => message.method === 'turn/start'));
  rpc.close();
  assert.equal(closed, 1);
});

test(
  'watchCodex usa observação separada e mantém estado/cursor sem acordar modelo por heartbeat',
  { timeout: 5000 },
  async t => {
    const directory = mkdtempSync(join(tmpdir(), 'smartme-activity-watch-')),
      file = join(directory, 'identity.json'),
      state = createState(file, { url: 'https://smartme.example.test', name: 'QA' }),
      signals = new EventEmitter();
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const cursor = file + '.events.json',
      savedCursor = JSON.stringify({
        principal_id: principalId,
        after_id: 12,
        private_after_id: 4,
        seen: ['message:12'],
      });
    writeFileSync(cursor, savedCursor, { mode: 0o600 });
    const savedState = readFileSync(file, 'utf8'),
      started = deferred(),
      ended = deferred(),
      rpcs = [],
      tools = [];
    let running = false;
    const identity = { id: principalId, kind: 'agent', provider: 'codex', enabled: true };
    const room = {
      state: 'active',
      participation_mode: 'open',
      limit_policy: 'time_only',
      deadline: null,
      permissions: { free_sending: true, can_send_message: true },
      participants: [{ id: principalId, enabled: true, role: 'speaker' }],
      messages: [{ id: 12, body: 'Aviso de QA' }],
    };
    const request = async (s, path, { data }) => {
      assert.equal(s.token, state.token);
      assert.equal(path, '/mcp');
      if (data.method === 'tools/list')
        return {
          jsonrpc: '2.0',
          id: data.id,
          result: {
            tools: ['list_room_activity', 'set_room_activity', 'report_activity_capability'].map(name => ({ name })),
          },
        };
      const { name, arguments: args } = data.params;
      tools.push({ name, args });
      let result;
      if (name === 'whoami') result = identity;
      else if (name === 'get_room') result = room;
      else if (name === 'report_activity_capability') result = { support: args.support };
      else if (['list_room_activity', 'set_room_activity'].includes(name)) {
        result = {
          room_id: args.room_id,
          generation: 'generation-1',
          server_now: Date.now(),
          activities: [],
          capabilities: [],
        };
        if (args.action === 'start') started.resolve();
        if (args.action === 'end') ended.resolve();
      } else assert.fail('ferramenta inesperada: ' + name);
      return { jsonrpc: '2.0', id: data.id, result: { structuredContent: result } };
    };
    const rpcFactory = () => {
      const callbacks = new Set(),
        calls = [],
        rpc = {
          calls,
          request: async (method, params) => {
            calls.push({ method, params });
            if (method === 'initialize') return {};
            if (method === 'thread/read') return snapshot(running ? [runtimeTurn()] : [], running ? 'active' : 'idle');
            if (method === 'thread/turns/list') return { data: running ? [runtimeTurn()] : [] };
            assert.equal(rpcs.indexOf(rpc), 0, 'o observador nunca inicia turno');
            assert.equal(method, 'turn/start');
            running = true;
            return { turn: { id: turnId, status: 'inProgress' } };
          },
          initialized() {},
          onNotification: callback => {
            callbacks.add(callback);
            return () => callbacks.delete(callback);
          },
          close() {},
          complete() {
            running = false;
            for (const callback of callbacks)
              callback({ method: 'turn/completed', params: { threadId, turn: runtimeTurn('completed') } });
          },
        };
      rpcs.push(rpc);
      return rpc;
    };
    await watchCodex(
      { 'state-file': file, 'thread-id': threadId },
      {
        signals,
        request,
        rpcFactory,
        log: () => {},
        activityWait: async (ms, signal) => {
          if (!signal.aborted) await new Promise(resolve => setTimeout(resolve, 1));
        },
        events: async (s, { notify, cursorFile }) => {
          assert.equal(cursorFile, cursor);
          await notify(
            activityNotice({ key: 'message:12', event: 'room_activity', room_id: origin.room_id, message_id: 12 }),
          );
          await started.promise;
          rpcs[0].complete();
          await ended.promise;
          signals.emit('SIGTERM');
        },
      },
    );
    assert.equal(rpcs.length, 2);
    assert.equal(rpcs[0].calls.filter(call => call.method === 'turn/start').length, 1);
    assert(
      rpcs[1].calls.every(
        call =>
          ['initialize', 'thread/read', 'thread/turns/list'].includes(call.method) && call.params.includeTurns !== true,
      ),
    );
    assert.deepEqual(
      tools.filter(call => call.name === 'set_room_activity').map(call => call.args.action),
      ['start', 'end'],
    );
    assert.equal(readFileSync(file, 'utf8'), savedState);
    assert.equal(readFileSync(cursor, 'utf8'), savedCursor);
  },
);

test('backend antigo ou falha de descoberta não interrompe a entrega já autorizada', { timeout: 5000 }, async t => {
  for (const discovery of ['missing', 'failed'])
    await t.test(discovery, async t => {
      const directory = mkdtempSync(join(tmpdir(), 'smartme-activity-legacy-')),
        file = join(directory, 'identity.json');
      createState(file, { url: 'https://smartme.example.test' });
      t.after(() => rmSync(directory, { recursive: true, force: true }));
      const calls = [];
      let connections = 0;
      const identity = { id: principalId, kind: 'agent', provider: 'codex', enabled: true },
        room = {
          state: 'active',
          participation_mode: 'open',
          limit_policy: 'time_only',
          permissions: { free_sending: true, can_send_message: true },
          participants: [{ id: principalId, enabled: true, role: 'speaker' }],
          messages: [{ id: 12, body: 'Aviso' }],
        };
      const request = async (state, path, { data }) => {
        if (data.method === 'tools/list') {
          if (discovery === 'failed') throw new Error('Rede temporária');
          return { jsonrpc: '2.0', id: data.id, result: { tools: [] } };
        }
        return {
          jsonrpc: '2.0',
          id: data.id,
          result: { structuredContent: data.params.name === 'whoami' ? identity : room },
        };
      };
      await watchCodex(
        { 'state-file': file, 'thread-id': threadId },
        {
          signals: new EventEmitter(),
          request,
          log: () => {},
          rpcFactory: () => {
            connections++;
            return {
              request: async (method, params) => {
                calls.push({ method, params });
                return method === 'initialize'
                  ? {}
                  : method === 'thread/read'
                    ? snapshot([], 'idle')
                    : { turn: { id: turnId } };
              },
              initialized() {},
              close() {},
            };
          },
          events: async (state, { notify }) =>
            notify(
              activityNotice({ key: 'message:12', event: 'room_activity', room_id: origin.room_id, message_id: 12 }),
            ),
        },
      );
      assert.equal(connections, 1);
      assert.equal(calls.filter(call => call.method === 'turn/start').length, 1);
    });
});
