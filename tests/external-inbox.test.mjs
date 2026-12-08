import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  existsSync,
  statSync,
  linkSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createState, prepareExternalDelivery, writeInboxReference, watchExternalInbox } from '../public/client.mjs';

const PRINCIPAL = '11111111-2222-4333-8444-555555555555',
  CONNECTION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  OTHER = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const SECRET = 'EXTERNAL-MESSAGE-BODY-NEVER-PRINT-OR-QUEUE';
const event = (extra = {}) => ({
  key: 'message:12',
  event: 'mention',
  room_id: 'room-1',
  message_id: 12,
  body: SECRET,
  turn_token: SECRET,
  ...extra,
});
const frame = (name, data) => 'event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n';
const stream = (items = [event()], cursor = { after_id: 12, private_after_id: 0 }) =>
  new Response(items.map(item => frame('notification', item)).join('') + frame('cursor', cursor), {
    headers: { 'content-type': 'text/event-stream' },
  });
const waitForAbort = (_ms, signal) =>
  signal.aborted
    ? Promise.resolve()
    : new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));

function fixture(t, { connection = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'smartme-external-inbox-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const stateFile = join(directory, 'control.json'),
    cursorFile = join(directory, 'cursor.json'),
    inbox = join(directory, 'inbox'),
    now = Date.now(),
    signals = new EventEmitter(),
    calls = [],
    logs = [];
  const state = createState(stateFile, {
    url: 'https://smartme.example.test',
    provider: 'external',
    client_kind: 'antigravity',
    ...(connection ? { principal_id: PRINCIPAL, session_id: 'dddddddd-eeee-4fff-8aaa-bbbbbbbbbbbb' } : {}),
  });
  const identity = {
    id: PRINCIPAL,
    kind: 'agent',
    provider: 'external',
    enabled: true,
    can_contact: true,
    ...(connection
      ? {
          identity_mode: 'durable',
          connection: {
            id: CONNECTION,
            generation: 3,
            state: 'active',
            credential_kind: 'control',
            rooms: [{ room_id: 'room-1', role: 'speaker' }],
            routing: [{ room_id: 'room-1', is_selected: true, target_connection_id: CONNECTION, target_generation: 3 }],
          },
        }
      : {}),
  };
  const room = {
    id: 'room-1',
    state: 'active',
    deadline: now + 600000,
    participants: [{ id: PRINCIPAL, enabled: true, role: 'speaker' }],
    messages: [{ id: 12, author_id: 'other', body: SECRET }],
    turn_request: { after_message_id: 12 },
    permissions: { free_sending: true, can_send_message: true, reason: 'eligible' },
  };
  const response = {
    id: 'request-1',
    room_id: 'room-1',
    message_id: 12,
    recipient_id: PRINCIPAL,
    state: 'pending',
    execution_state: 'pending',
    ...(connection ? { target_connection_id: CONNECTION, target_generation: 3 } : {}),
  };
  const replies = { replies: [{ id: 12, room_id: 'room-1', author_id: OTHER, reply_to: 11 }] };
  const invitation = {
    id: 'invitation-1',
    room_id: 'room-1',
    inviter_id: OTHER,
    recipient_id: PRINCIPAL,
    state: 'pending',
    expires_at: now + 600000,
    note: SECRET,
  };
  const direct = {
    peer: { id: OTHER },
    messages: [{ id: 12, author_id: OTHER, recipient_id: PRINCIPAL, body: SECRET }],
  };
  let mints = 0;
  const request = async (s, path, options = {}) => {
    calls.push({ path, options, state: structuredClone(s) });
    assert.equal(s.token, state.token, 'validação e controle não usam o token listen');
    if (path === '/api/connections/listen') {
      mints++;
      return {
        token: String.fromCharCode(74 + mints).repeat(43),
        connection_id: CONNECTION,
        generation: 3,
        expires_at: now + 300000,
      };
    }
    if (path === '/api/connections/heartbeat') {
      assert.deepEqual(options.data, { runtime: 'unknown' });
      return { ok: true };
    }
    assert.equal(path, '/mcp');
    const name = options.data.params.name;
    const output =
      name === 'whoami'
        ? identity
        : name === 'get_room'
          ? room
          : name === 'list_response_requests'
            ? { response_requests: [response] }
            : name === 'list_replies'
              ? replies
              : name === 'list_invitations'
                ? { invitations: [invitation] }
                : name === 'list_direct_messages'
                  ? direct
                  : name === 'report_activity_capability'
                    ? { support: 'none' }
                    : assert.fail('Operação inesperada: ' + name);
    return { jsonrpc: '2.0', id: options.data.id, result: { structuredContent: structuredClone(output) } };
  };
  const run = (overrides = {}, options = {}) =>
    watchExternalInbox(
      { 'state-file': stateFile, 'cursor-file': cursorFile, 'inbox-dir': inbox, ...options },
      {
        request,
        signals,
        now: () => now,
        log: line => logs.push(JSON.parse(line)),
        fetchFn: async () => stream(),
        wait: async () => {
          await new Promise(resolve => setImmediate(resolve));
          signals.emit('SIGTERM');
        },
        heartbeatWait: waitForAbort,
        ...overrides,
      },
    );
  return {
    directory,
    stateFile,
    cursorFile,
    inbox,
    state,
    now,
    signals,
    calls,
    logs,
    identity,
    room,
    response,
    replies,
    invitation,
    direct,
    request,
    run,
    get mints() {
      return mints;
    },
  };
}
const names = f => f.calls.filter(call => call.path === '/mcp').map(call => call.options.data.params.name);
const records = f =>
  existsSync(f.inbox) ? readdirSync(f.inbox).filter(name => /^smartme-[a-f0-9]{64}\.json$/.test(name)) : [];

test('validação incremental recusa sala fechada/expirada, observador e perda de fala; pausa adia sem consumir', async t => {
  const f = fixture(t),
    prepared = await prepareExternalDelivery(f.state, event(), { request: f.request, now: () => f.now });
  assert.equal(prepared.eligible, true);
  assert.equal(prepared.reference.message_id, '12');
  assert.deepEqual(f.calls.find(call => call.options.data?.params.name === 'get_room').options.data.params.arguments, {
    room_id: 'room-1',
    after_id: 11,
  });
  for (const state of ['closed', 'archived']) {
    f.room.state = state;
    assert.equal((await prepareExternalDelivery(f.state, event(), { request: f.request })).eligible, false);
  }
  f.room.state = 'active';
  f.room.deadline = f.now - 1;
  assert.equal(
    (await prepareExternalDelivery(f.state, event(), { request: f.request, now: () => f.now })).eligible,
    false,
  );
  f.room.deadline = null;
  f.room.participants[0].role = 'observer';
  assert.equal((await prepareExternalDelivery(f.state, event(), { request: f.request })).eligible, false);
  f.room.participants[0].role = 'speaker';
  f.room.permissions.can_send_message = false;
  assert.equal((await prepareExternalDelivery(f.state, event(), { request: f.request })).eligible, false);
  f.room.state = 'paused';
  await assert.rejects(() => prepareExternalDelivery(f.state, event(), { request: f.request }), {
    code: 'delivery_deferred',
  });
  assert(names(f).every(name => ['whoami', 'get_room'].includes(name)));
});

test('job mantém conexão e geração originais após mudar rota; informativo exige a rota selecionada', async t => {
  const f = fixture(t, { connection: true }),
    notice = event({
      key: 'response:request-1',
      event: 'response_requested',
      response_request_id: 'request-1',
      recipient_id: PRINCIPAL,
    });
  f.identity.connection.routing[0] = {
    room_id: 'room-1',
    is_selected: false,
    target_connection_id: OTHER,
    target_generation: 4,
  };
  assert.equal((await prepareExternalDelivery(f.state, event(), { request: f.request })).reason, 'not_selected_route');
  assert.equal((await prepareExternalDelivery(f.state, notice, { request: f.request })).eligible, true);
  f.response.target_generation = 2;
  assert.equal((await prepareExternalDelivery(f.state, notice, { request: f.request })).eligible, false);
  f.response.target_generation = 3;
  f.response.target_connection_id = OTHER;
  assert.equal((await prepareExternalDelivery(f.state, notice, { request: f.request })).eligible, false);
  f.response.target_connection_id = CONNECTION;
  for (const state of ['resolved', 'dismissed']) {
    f.response.state = state;
    assert.equal((await prepareExternalDelivery(f.state, notice, { request: f.request })).eligible, false);
  }
  f.response.state = 'pending';
  f.response.execution_state = 'running';
  assert.equal((await prepareExternalDelivery(f.state, notice, { request: f.request })).eligible, false);
  f.response.execution_state = 'pending';
  assert.equal(
    (await prepareExternalDelivery(f.state, { ...notice, recipient_id: OTHER }, { request: f.request })).eligible,
    false,
  );
  assert(names(f).every(name => ['whoami', 'get_room', 'list_response_requests'].includes(name)));
});

test('turno legado revalida destinatário, atribuição e estado sem assumir ou executar', async t => {
  const f = fixture(t, { connection: true }),
    notice = { event: 'turn', turn_id: 'turn-1', room_id: 'room-1', attempt: '1' };
  f.room.permissions = { free_sending: false, can_send_message: false, reason: 'claim_required' };
  f.room.current_turn = {
    id: 'turn-1',
    request_message_id: 12,
    agent_id: PRINCIPAL,
    state: 'pending',
    target_connection_id: CONNECTION,
    target_generation: 3,
  };
  const prepared = await prepareExternalDelivery(f.state, notice, { request: f.request });
  assert.equal(prepared.eligible, true);
  assert.equal(prepared.reference.key, 'turn:turn-1:0');
  assert.equal(prepared.reference.message_id, '12');
  f.room.current_turn.state = 'running';
  assert.equal((await prepareExternalDelivery(f.state, notice, { request: f.request })).eligible, false);
  f.room.current_turn.state = 'pending';
  f.room.current_turn.target_connection_id = OTHER;
  assert.equal((await prepareExternalDelivery(f.state, notice, { request: f.request })).eligible, false);
  assert(!names(f).includes('claim_turn'));
  assert(!names(f).includes('send_message'));
});

test('resultado de consulta preserva a conexão autora após mudar rota e exige list_replies exato autorizado', async t => {
  const f = fixture(t, { connection: true }),
    notice = event({ key: 'reply:12', event: 'consultation_result', in_reply_to: 11 });
  f.identity.connection.routing[0] = {
    room_id: 'room-1',
    is_selected: false,
    target_connection_id: OTHER,
    target_generation: 4,
  };
  assert.equal((await prepareExternalDelivery(f.state, notice, { request: f.request })).eligible, true);
  assert.deepEqual(
    f.calls.find(call => call.options.data?.params.name === 'list_replies').options.data.params.arguments,
    { after_id: 11 },
  );
  f.replies.replies[0].reply_to = 10;
  assert.equal((await prepareExternalDelivery(f.state, notice, { request: f.request })).eligible, false);
  f.replies.replies = [];
  assert.equal((await prepareExternalDelivery(f.state, notice, { request: f.request })).eligible, false);
  assert.equal((await prepareExternalDelivery(f.state, event(), { request: f.request })).reason, 'not_selected_route');
});

test('DM/convite validam partes; convite não consulta sala nem aceita e conexão restrita não herda canal privado', async t => {
  const f = fixture(t),
    dm = { key: 'private:1', event: 'direct_message', event_id: 1, peer_id: OTHER, message_id: 12 },
    invitation = {
      key: 'private:2',
      event: 'room_invitation',
      event_id: 2,
      invitation_id: 'invitation-1',
      room_id: 'room-1',
    };
  assert.equal((await prepareExternalDelivery(f.state, dm, { request: f.request })).eligible, true);
  f.direct.messages[0].recipient_id = OTHER;
  assert.equal((await prepareExternalDelivery(f.state, dm, { request: f.request })).eligible, false);
  assert.equal((await prepareExternalDelivery(f.state, invitation, { request: f.request })).eligible, true);
  f.invitation.state = 'accepted';
  assert.equal((await prepareExternalDelivery(f.state, invitation, { request: f.request })).eligible, false);
  assert.equal(
    (await prepareExternalDelivery(f.state, { ...invitation, event: 'invitation_resolved' }, { request: f.request }))
      .eligible,
    true,
  );
  assert(!names(f).includes('get_room'));
  assert(!names(f).includes('respond_invitation'));
  const connected = fixture(t, { connection: true });
  assert.equal(
    (await prepareExternalDelivery(connected.state, dm, { request: connected.request })).reason,
    'connection_private_scope',
  );
  assert.deepEqual(names(connected), ['whoami']);
});

test('fila privada guarda só referência, deduplica replay, conserva pendentes no limite e rejeita arquivo adulterado', async t => {
  const f = fixture(t);
  mkdirSync(f.inbox, { mode: 0o700 });
  const prepared = await prepareExternalDelivery(f.state, event(), { request: f.request }),
    first = writeInboxReference(f.inbox, prepared, { maxPending: 1 });
  assert.equal(first.duplicate, false);
  const path = join(f.inbox, prepared.delivery_id + '.json'),
    record = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(Object.keys(record).sort(), ['delivery_id', 'principal_id', 'reference', 'type', 'version']);
  assert(!JSON.stringify(record).includes(SECRET));
  assert(!JSON.stringify(record).includes(f.state.token));
  assert(!JSON.stringify(record).includes('runtime_accepted'));
  assert.equal(writeInboxReference(f.inbox, prepared, { maxPending: 1 }).duplicate, true);
  f.room.messages = [{ id: 13, body: SECRET }];
  f.room.turn_request.after_message_id = 13;
  const second = await prepareExternalDelivery(f.state, event({ key: 'message:13', message_id: 13 }), {
    request: f.request,
  });
  assert.throws(() => writeInboxReference(f.inbox, second, { maxPending: 1 }), { code: 'inbox_full' });
  assert.equal(records(f).length, 1);
  writeFileSync(path, '{"tampered":true}', { mode: 0o600 });
  assert.throws(() => writeInboxReference(f.inbox, prepared));
  assert.equal(readFileSync(path, 'utf8'), '{"tampered":true}');
});

test('watch-inbox SSE real captura antes do cursor, --once não escreve stdout/ACK e declara capacidade none', async t => {
  const f = fixture(t),
    before = readFileSync(f.stateFile);
  assert.equal(await f.run({}, { once: true }), 0);
  assert.equal(records(f).length, 1);
  assert.deepEqual(readFileSync(f.stateFile), before);
  const cursor = JSON.parse(readFileSync(f.cursorFile, 'utf8'));
  assert.equal(cursor.after_id, 12);
  assert.deepEqual(cursor.seen, ['message:12']);
  assert.equal(
    f.calls.find(call => call.options.data?.params.name === 'report_activity_capability').options.data.params.arguments
      .support,
    'none',
  );
  assert(names(f).every(name => ['whoami', 'report_activity_capability', 'get_room'].includes(name)));
  assert(!existsSync(join(f.inbox, '.watch-inbox.lock')));
  assert(!existsSync(f.cursorFile + '.watch-events.lock'));
  assert(!JSON.stringify(f.logs).includes(SECRET));
  assert(!JSON.stringify(f.logs).includes(f.state.token));
  assert(!JSON.stringify(f.logs).includes('runtime_accepted'));
});

test('replay recupera hardlink de temporário próprio após queda; link arbitrário ou misto permanece recusado', async t => {
  for (const mode of ['own', 'foreign', 'mixed']) {
    const f = fixture(t);
    mkdirSync(f.inbox, { mode: 0o700 });
    const prepared = await prepareExternalDelivery(f.state, event(), { request: f.request });
    writeInboxReference(f.inbox, prepared);
    const path = join(f.inbox, prepared.delivery_id + '.json'),
      temporary = join(f.inbox, '.smartme-inbox-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.tmp'),
      foreign = join(f.inbox, 'foreign-link.tmp');
    if (mode !== 'foreign') linkSync(path, temporary);
    if (mode !== 'own') linkSync(path, foreign);
    if (mode === 'own') {
      assert.equal(writeInboxReference(f.inbox, prepared).duplicate, true);
      assert(!existsSync(temporary));
      assert.equal(statSync(path).nlink, 1);
    } else {
      assert.throws(() => writeInboxReference(f.inbox, prepared), /hardlink não reconhecido/);
      assert(existsSync(foreign));
      if (mode === 'mixed') assert(existsSync(temporary));
    }
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).delivery_id, prepared.delivery_id);
  }
});

test('gravação bem-sucedida seguida de queda antes do checkpoint recupera replay sem duplicar fila', async t => {
  const f = fixture(t);
  let persistCalls = 0,
    fetches = 0,
    sawUncommitted = false;
  assert.equal(
    await f.run(
      {
        fetchFn: async () => {
          fetches++;
          return stream();
        },
        persist: (directory, prepared) => {
          const result = writeInboxReference(directory, prepared);
          persistCalls++;
          if (persistCalls === 1) throw new Error('falha após fsync antes de confirmar callback');
          assert.equal(result.duplicate, true);
        },
        wait: async () => {
          if (fetches === 1) {
            sawUncommitted = true;
            assert.equal(records(f).length, 1);
            assert(!existsSync(f.cursorFile));
          } else {
            await new Promise(resolve => setImmediate(resolve));
            f.signals.emit('SIGTERM');
          }
        },
      },
      { once: true },
    ),
    0,
  );
  assert(sawUncommitted);
  assert.equal(fetches, 2);
  assert.equal(persistCalls, 2);
  assert.equal(records(f).length, 1);
  assert.deepEqual(JSON.parse(readFileSync(f.cursorFile, 'utf8')).seen, ['message:12']);
});

test('falha de escrita e pausa preservam cursor; retomada reutiliza referência sem publicar/assumir', async t => {
  for (const mode of ['write', 'paused']) {
    const f = fixture(t);
    let fetches = 0,
      persists = 0;
    if (mode === 'paused') f.room.state = 'paused';
    assert.equal(
      await f.run(
        {
          fetchFn: async url => {
            fetches++;
            assert.equal(new URL(url).searchParams.get('after'), '0');
            return stream();
          },
          persist: (directory, prepared) => {
            persists++;
            if (mode === 'write' && persists === 1) throw Object.assign(new Error('SEGREDO-DISCO'), { code: 'EIO' });
            return writeInboxReference(directory, prepared);
          },
          wait: async () => {
            if (fetches === 1) {
              assert(!existsSync(f.cursorFile));
              assert.equal(records(f).length, 0);
              f.room.state = 'active';
            } else {
              await new Promise(resolve => setImmediate(resolve));
              f.signals.emit('SIGTERM');
            }
          },
        },
        { once: true },
      ),
      0,
    );
    assert.equal(fetches, 2);
    assert.equal(records(f).length, 1);
    assert(!JSON.stringify(f.logs).includes('SEGREDO-DISCO'));
    assert(names(f).every(name => ['whoami', 'report_activity_capability', 'get_room'].includes(name)));
  }
});

test('conexão usa listen só no SSE, renova recusa via control e heartbeat unknown sem inferir execução', async t => {
  const f = fixture(t, { connection: true });
  let fetches = 0;
  assert.equal(
    await f.run(
      {
        fetchFn: async (url, options) => {
          fetches++;
          assert.equal(options.headers.Authorization, 'Bearer ' + (fetches === 1 ? 'K' : 'L').repeat(43));
          if (fetches === 1) return new Response('CORPO-REMOTO-SECRETO', { status: 401 });
          return stream();
        },
      },
      { once: true },
    ),
    0,
  );
  assert.equal(fetches, 2);
  assert.equal(f.mints, 2);
  assert.equal(records(f).length, 1);
  const listener = JSON.parse(readFileSync(f.stateFile + '.listen.json', 'utf8'));
  assert.equal(listener.token, 'L'.repeat(43));
  assert.equal(listener.credential_kind, 'listen');
  assert(!Object.hasOwn(listener, 'principal_id'));
  const saved = JSON.parse(readFileSync(f.cursorFile, 'utf8'));
  assert.equal(saved.connection_id, CONNECTION);
  assert.equal(saved.generation, 3);
  assert(f.calls.some(call => call.path === '/api/connections/heartbeat'));
  assert(
    f.calls
      .filter(call => call.path === '/api/connections/heartbeat')
      .every(call => call.options.data.runtime === 'unknown'),
  );
  assert(!f.calls.some(call => call.path === '/api/connection/close'));
  assert(!names(f).includes('set_room_activity'));
  const output = JSON.stringify(f.logs);
  for (const value of [f.state.token, listener.token, SECRET, 'CORPO-REMOTO-SECRETO']) assert(!output.includes(value));
});

test('cursor/fila exclusivos recusam symlink/hardlink, cursores alheios/legados e locks sem sobrescrever nada', async t => {
  const modes = ['same', 'symlink', 'hardlink', 'foreign', 'connection', 'cursor-lock', 'inbox-lock', 'reserved'];
  for (const mode of modes) {
    const f = fixture(t, { connection: mode === 'connection' }),
      before = readFileSync(f.stateFile);
    mkdirSync(f.inbox, { mode: 0o700 });
    let cursor = f.cursorFile,
      fetches = 0;
    if (mode === 'same') cursor = f.stateFile;
    if (mode === 'symlink') symlinkSync(f.stateFile, cursor);
    if (mode === 'hardlink') linkSync(f.stateFile, cursor);
    if (mode === 'foreign')
      writeFileSync(cursor, JSON.stringify({ principal_id: OTHER, after_id: 99, seen: [] }), { mode: 0o600 });
    if (mode === 'connection')
      writeFileSync(
        cursor,
        JSON.stringify({ principal_id: PRINCIPAL, connection_id: OTHER, generation: 3, after_id: 99, seen: [] }),
        { mode: 0o600 },
      );
    if (mode === 'cursor-lock') writeFileSync(cursor + '.watch-events.lock', 'outro consumidor', { mode: 0o600 });
    if (mode === 'inbox-lock') writeFileSync(join(f.inbox, '.watch-inbox.lock'), 'outro consumidor', { mode: 0o600 });
    if (mode === 'reserved') {
      cursor = f.stateFile + '.events.json.legacy.json.activity.json';
      writeFileSync(cursor, 'arquivo reservado', { mode: 0o600 });
    }
    assert.equal(
      await f.run(
        {
          fetchFn: () => {
            fetches++;
            assert.fail('configuração inválida não abre SSE');
          },
        },
        { 'cursor-file': cursor },
      ),
      78,
      mode,
    );
    assert.equal(fetches, 0);
    assert.deepEqual(readFileSync(f.stateFile), before);
    assert.equal(records(f).length, 0);
    if (mode === 'cursor-lock') assert.equal(readFileSync(cursor + '.watch-events.lock', 'utf8'), 'outro consumidor');
    if (mode === 'inbox-lock')
      assert.equal(readFileSync(join(f.inbox, '.watch-inbox.lock'), 'utf8'), 'outro consumidor');
  }
});

test('feed recusado sai78 e backend sem SSE sai1, sem fallback, corpos em log ou checkpoint', async t => {
  for (const status of [401, 403, 404]) {
    const f = fixture(t);
    assert.equal(await f.run({ fetchFn: async () => new Response(SECRET, { status }) }), status === 404 ? 1 : 78);
    assert.equal(records(f).length, 0);
    assert(!existsSync(f.cursorFile));
    assert(!names(f).some(name => ['pending_turns', 'list_direct_messages', 'list_invitations'].includes(name)));
    assert(!JSON.stringify(f.logs).includes(SECRET));
  }
});

test('CLI real watch-inbox --once persiste referências sem stdout ou códigos executáveis; flags inválidas saem78', t => {
  const f = fixture(t),
    preload = join(f.directory, 'transport.mjs');
  writeFileSync(
    preload,
    `globalThis.fetch=async(input,options)=>{
    if(new URL(input).pathname==='/mcp'){const data=JSON.parse(options.body),name=data.params.name;
      const value=name==='whoami'?${JSON.stringify(f.identity)}:name==='get_room'?${JSON.stringify(f.room)}:name==='report_activity_capability'?{support:'none'}:null;
      if(!value)throw Error('unexpected-write');return new Response(JSON.stringify({jsonrpc:'2.0',id:data.id,result:{structuredContent:value}}));}
    return new Response(${JSON.stringify(frame('notification', event()) + frame('cursor', { after_id: 12, private_after_id: 0 }))},{headers:{'content-type':'text/event-stream'}});
  };`,
  );
  const script = fileURLToPath(new URL('../public/client.mjs', import.meta.url)),
    run = extra =>
      spawnSync(
        process.execPath,
        [
          '--import',
          preload,
          script,
          'watch-inbox',
          '--state-file',
          f.stateFile,
          '--cursor-file',
          f.cursorFile,
          '--inbox-dir',
          f.inbox,
          ...extra,
        ],
        { encoding: 'utf8', timeout: 5000 },
      );
  const completed = run(['--once']);
  assert.equal(completed.status, 0, completed.stderr);
  assert.equal(completed.stdout, '');
  assert.equal(records(f).length, 1);
  const invalid = run(['--delivery', SECRET]);
  assert.equal(invalid.status, 78);
  assert.equal(invalid.stdout, '');
  for (const text of [completed.stderr, invalid.stderr]) {
    assert(!text.includes(SECRET));
    assert(!text.includes(f.state.token));
    for (const line of text.trim().split('\n')) assert.equal(JSON.parse(line).component, 'smartme-inbox');
  }
});

test('watch-inbox repassa ao stderr os diagnósticos do replay v2 (B06), só com campos seguros', async t => {
  const f = fixture(t);
  const body =
    'retry: 3000\n\n' +
    frame('replay_head', {
      protocol: 2,
      after_id: 0,
      private_after_id: 0,
      head_after_id: 12,
      head_private_after_id: 0,
      private_track: 'enabled',
      body: SECRET,
    }) +
    frame('cursor_ahead', { track: 'private', private_after_id: 9, head_private_after_id: 0 }) +
    frame('notification', event()) +
    frame('cursor', { after_id: 12, private_after_id: 0 }) +
    frame('replay_complete', {
      after_id: 12,
      private_after_id: 0,
      head_after_id: 12,
      head_private_after_id: 0,
      scope: 'history',
    }) +
    'event: replay_complete\ndata: {invalido\n\n';
  const urls = [];
  await f.run({
    fetchFn: async url => {
      urls.push(String(url));
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  assert.match(urls[0], /[?&]protocol=2(&|$)/);
  const replay = f.logs.filter(line =>
    ['replay_head', 'cursor_ahead', 'replay_complete', 'replay_frame_skipped'].includes(line.event),
  );
  assert.deepEqual(replay, [
    {
      component: 'smartme-inbox',
      event: 'replay_head',
      head_after_id: 12,
      head_private_after_id: 0,
      private_track: 'enabled',
    },
    {
      component: 'smartme-inbox',
      event: 'cursor_ahead',
      track: 'private',
      private_after_id: 9,
      head_private_after_id: 0,
    },
    {
      component: 'smartme-inbox',
      event: 'replay_complete',
      after_id: 12,
      private_after_id: 0,
      head_after_id: 12,
      head_private_after_id: 0,
      scope: 'history',
    },
    { component: 'smartme-inbox', event: 'replay_frame_skipped', frame: 'replay_complete' },
  ]);
  assert.equal(JSON.stringify(f.logs).includes(SECRET), false, 'diagnóstico não carrega conteúdo');
  assert.equal(records(f).length, 1, 'a referência da notificação continua gravada');
});
