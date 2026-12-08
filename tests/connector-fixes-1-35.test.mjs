// 1.35 (conector): (1) a recusa de argumento inválido leva um motivo fechado
// (structuredContent.reason) e o conector diz o motivo em vez de só o tipo; (2) o modo sob demanda trava a
// identidade da sessão e, na abertura seguinte, encerra e apaga a sessão deixada por um processo derrubado.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { argumentReasons } from '../src/mcp/validate.mjs';
import { callTool, requestJson, serveOnDemand, waitForPoll } from '../public/client.mjs';
import { withFileLock } from '../connector/fs-safe.mjs';
import { connectorLanguage } from '../connector/i18n.mjs';
import { sessionLockPath, sweepOrphanSessions } from '../connector/on-demand-sweep.mjs';

const origin = 'https://smartme.example.test';
function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'smartme-135-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
function agentFixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',1)");
  const admin = store.principal('admin'),
    agent = store.createPrincipal(admin, { name: 'Codex de teste', provider: 'codex' });
  const principal = store.authenticateToken(agent.token);
  const call = args =>
    dispatchMcp(store, principal, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'set_room_activity', arguments: args },
    }).result;
  const request = (s, path, options) =>
    requestJson(s, path, {
      ...options,
      fetchFn: async (_url, http) => {
        const body = dispatchMcp(store, principal, JSON.parse(http.body));
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
  return { call, request, state: { url: origin, token: agent.token } };
}
const uuid = n => `00000000-0000-4000-8000-00000000000${n}`;
const valid = { room_id: 'r1', generation: uuid(1), activity_id: uuid(2), seq: 1, action: 'start' };
// Uma chamada por motivo, todas no set_room_activity.
const cases = {
  type: { ...valid, seq: 'um' },
  required: { generation: uuid(1), activity_id: uuid(2), seq: 1, action: 'start' },
  unknown_field: { ...valid, extra: true },
  length: { ...valid, room_id: 'r'.repeat(81) },
  choice: { ...valid, action: 'pausar' },
  format: { ...valid, generation: 'com espaço' },
  range: { ...valid, seq: 0 },
  items: { ...valid, trigger_message_ids: Array.from({ length: 21 }, (_, i) => i + 1) },
};

test('servidor: cada recusa de argumento traz um motivo fechado, e error mantém as três chaves', t => {
  const f = agentFixture(t);
  assert.deepEqual(Object.keys(cases).sort(), [...argumentReasons].sort());
  for (const [reason, args] of Object.entries(cases)) {
    const result = f.call(args);
    assert.equal(result.isError, true, reason);
    assert.equal(result.structuredContent.reason, reason, reason);
    assert.deepEqual(Object.keys(result.structuredContent.error).sort(), ['code', 'expected_type', 'field'], reason);
    assert.equal(result.structuredContent.error.code, 'invalid_arguments', reason);
  }
});

test('conector: a recusa diz o motivo; motivo desconhecido ou ausente volta ao texto de antes', async t => {
  const f = agentFixture(t);
  const refusal = async args => {
    try {
      await callTool(f.state, 'set_room_activity', args, { request: f.request, retry: false });
    } catch (error) {
      return error;
    }
    assert.fail('a chamada deveria ser recusada');
  };
  const length = await refusal(cases.length);
  assert.equal(length.reason, 'length');
  assert.match(length.message, /arguments\.room_id: tamanho fora dos limites/);
  const required = await refusal(cases.required);
  assert.match(required.message, /arguments\.room_id: argumento obrigatório ausente/);
  assert.match((await refusal(cases.unknown_field)).message, /argumento que a ferramenta não aceita/);
  assert.match((await refusal(cases.choice)).message, /valor fora das opções/);
  assert.match((await refusal(cases.range)).message, /número fora do intervalo/);
  // Servidor anterior à 1.35 (sem reason) ou motivo fora da lista: a frase de antes, sem `reason`.
  for (const reason of [undefined, 'evil\u001b]52;c;x\u0007']) {
    const request = async (_state, _path, { data }) => ({
      jsonrpc: '2.0',
      id: data.id,
      result: {
        isError: true,
        content: [{ type: 'text', text: 'texto do servidor' }],
        structuredContent: {
          error: { code: 'invalid_arguments', field: 'arguments.room_id', expected_type: 'string' },
          ...(reason === undefined ? {} : { reason }),
        },
      },
    });
    let error;
    try {
      await callTool(f.state, 'set_room_activity', { room_id: 'r'.repeat(81) }, { request, retry: false });
    } catch (caught) {
      error = caught;
    }
    assert.match(error.message, /o smartme\.sh recusou o valor, embora o tipo/);
    assert.equal(error.reason, undefined);
    assert.doesNotMatch(error.message, /evil|texto do servidor/);
  }
});

// Registros desta máquina: o deste processo (vivo) e o de um dono morto (outro pid, sem hora de início).
const deadPid = () => Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).stdout);
function lockRecords(dir) {
  let own;
  withFileLock(join(dir, 'probe.lock'), () => (own = JSON.parse(readFileSync(join(dir, 'probe.lock'), 'utf8'))));
  const { start_time: _start, ...fields } = own;
  return { alive: JSON.stringify(own) + '\n', dead: JSON.stringify({ ...fields, pid: deadPid() }) + '\n' };
}
const sessionName = n => `session-0000000${n}-0000-4000-8000-000000000000.json`;
const tokenOf = n => 'TOKEN-' + n + '-'.padEnd(40, 'x');
function session(dir, n, { url = origin, lock, language } = {}) {
  const file = join(dir, sessionName(n));
  writeFileSync(file, JSON.stringify({ url, token: tokenOf(n), ...(language ? { language } : {}) }) + '\n', {
    mode: 0o600,
  });
  if (lock) writeFileSync(sessionLockPath(file), lock, { mode: 0o600 });
  return file;
}

test('varredura: só a sessão de dono morto é encerrada e apagada; viva, sem trava ou de outra origem não', async t => {
  const dir = directory(t),
    { alive, dead } = lockRecords(dir);
  const orphan = session(dir, 1, { lock: dead }),
    live = session(dir, 2, { lock: alive }),
    legacy = session(dir, 3),
    before = connectorLanguage(),
    foreign = session(dir, 4, {
      url: 'https://outro.example.test',
      lock: dead,
      language: before === 'en' ? 'pt-BR' : 'en',
    });
  const closed = [],
    reports = [];
  const cleaned = await sweepOrphanSessions({
    directory: dir,
    url: origin,
    request: async (state, path, options) => {
      assert.equal(options.method, 'POST');
      closed.push([state.token, path]);
      return { closed: true };
    },
    report: (event, fields) => reports.push([event, fields]),
  });
  assert.equal(cleaned, 2);
  assert.deepEqual(closed, [[tokenOf(1), '/api/connection/close']]);
  assert.equal(connectorLanguage(), before, 'a identidade alheia não troca a língua do processo');
  assert.deepEqual(reports, [['orphan_sessions_cleaned', { count: 2 }]]);
  for (const file of [orphan, foreign]) assert.equal(existsSync(file) || existsSync(sessionLockPath(file)), false);
  for (const file of [live, legacy]) assert.equal(existsSync(file), true);
  assert.equal(readFileSync(sessionLockPath(live), 'utf8'), alive);
  // Falha do encerramento no servidor não impede a limpeza local.
  const again = session(dir, 5, { lock: dead });
  await sweepOrphanSessions({
    directory: dir,
    url: origin,
    request: async () => {
      throw new Error('fora do ar');
    },
    report: () => {},
  });
  assert.equal(existsSync(again), false);
});

function onDemand(t, stateDir, store, admin) {
  const input = new PassThrough(),
    output = new PassThrough(),
    pending = new Map();
  let buffer = '',
    id = 0;
  output.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      pending.get(message.id)?.(message);
    }
  });
  const send = (method, params) =>
    new Promise(resolve => {
      pending.set(++id, resolve);
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
    });
  const request = async (state, path, { data, signal } = {}) => {
    if (signal?.aborted) throw signal.reason;
    if (path === '/healthz') return { features: ['session-launch'] };
    if (path === '/api/join') return store.requestJoin(state.token, data, '192.0.2.10');
    if (path === '/api/join/status') return store.joinStatus(state.token);
    if (path === '/api/connection/close') return store.closeSession(store.authenticateToken(state.token));
    return dispatchMcp(store, store.authenticateToken(state.token), data);
  };
  const running = serveOnDemand(
    { url: origin, project: dirname(stateDir), 'state-dir': stateDir },
    { input, output, request, log: () => {}, wait: (_ms, signal) => waitForPoll(5, signal) },
  );
  t.after(async () => {
    input.end();
    await running;
  });
  return {
    running,
    tool: (name, args = {}) => send('tools/call', { name, arguments: args }),
    init: async () => {
      const result = await send('initialize', { protocolVersion: '2025-06-18' });
      input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      return result;
    },
    approve: () => store.decideJoin(admin, store.listJoins(admin)[0].id, { action: 'approve' }).participant,
    stop: async () => {
      input.end();
      await running;
    },
  };
}

test('modo sob demanda: a sessão nasce travada, o disconnect solta a trava e a próxima abertura limpa a órfã', async t => {
  let dir = directory(t);
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',1)");
  const admin = store.principal('admin');
  // Diretório de estado que ainda não existe, como na primeira sessão de um perfil.
  dir = join(dir, 'clients');
  const first = onDemand(t, dir, store, admin);
  await first.init();
  await first.tool('connect');
  const files = readdirSync(dir).filter(name => name.startsWith('session-'));
  const identity = files.find(name => name.endsWith('.json'));
  assert(identity, 'a identidade da sessão foi criada');
  assert(files.includes(identity + '.session.lock'), 'a trava nasce junto com a identidade');
  const participant = first.approve();
  await first.tool('disconnect');
  assert.deepEqual(
    readdirSync(dir).filter(name => name.startsWith('session-')),
    [],
    'disconnect apaga a identidade e solta a trava',
  );
  assert.equal(store.principal(participant.id).enabled, 0);
  await first.stop();

  // Processo derrubado: a sessão aprovada fica no disco e a trava passa a ter um dono morto.
  const crashed = onDemand(t, dir, store, admin);
  await crashed.init();
  await crashed.tool('connect');
  const orphan = crashed.approve();
  const file = join(
    dir,
    readdirSync(dir).find(name => /^session-.*\.json$/.test(name)),
  );
  writeFileSync(sessionLockPath(file), lockRecords(dir).dead, { mode: 0o600 });
  const next = onDemand(t, dir, store, admin);
  await next.init();
  await next.stop();
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(sessionLockPath(file)), false);
  assert.equal(store.principal(orphan.id).enabled, 0, 'a sessão órfã foi encerrada no servidor');
});
