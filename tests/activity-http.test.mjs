import test from 'node:test';
import assert from 'node:assert/strict';
import timers from 'node:timers';
import { PassThrough, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { Store, digest } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { createHandler } from '../src/http.mjs';

class Response extends Writable {
  constructor() {
    super();
    this.headers = {};
    this.statusCode = 200;
    this.headersSent = false;
    this.output = '';
  }
  setHeader(key, value) {
    this.headers[key.toLowerCase()] = value;
  }
  writeHead(status, headers = {}) {
    this.statusCode = status;
    for (const [key, value] of Object.entries(headers)) this.setHeader(key, value);
    this.headersSent = true;
    return this;
  }
  _write(chunk, encoding, callback) {
    this.output += chunk.toString();
    callback();
  }
}
function begin(handler, path, { method = 'GET', headers = {}, data } = {}) {
  const req = new PassThrough();
  req.method = method;
  req.url = path;
  req.headers = { ...(data === undefined ? {} : { 'content-type': 'application/json' }), ...headers };
  req.socket = { remoteAddress: '127.0.0.1' };
  const res = new Response(),
    finished = new Promise(resolve => res.once('finish', resolve)),
    handling = handler(req, res);
  return { req, res, finished, handling };
}
async function request(handler, path, options = {}) {
  const pending = begin(handler, path, options);
  pending.req.end(options.data === undefined ? undefined : JSON.stringify(options.data));
  await pending.handling;
  await pending.finished;
  return { status: pending.res.statusCode, json: JSON.parse(pending.res.output), text: pending.res.output };
}
function frames(text) {
  return text
    .split('\n\n')
    .filter(frame => frame.includes('data: '))
    .map(frame => ({
      event: frame.match(/^event: (.+)$/m)?.[1],
      id: frame.match(/^id: (.+)$/m)?.[1],
      data: JSON.parse(frame.match(/^data: (.+)$/m)[1]),
    }));
}
// Um mock dos temporizadores por teste, compartilhado pelas fixtures dele: dois t.mock.method do
// mesmo global são restaurados na ordem errada e deixariam setInterval trocado para os arquivos
// seguintes (o npm test roda todos no mesmo processo).
const manualIntervals = new WeakMap();
function intervalsFor(t) {
  let intervals = manualIntervals.get(t);
  if (intervals) return intervals;
  intervals = new Set();
  t.mock.method(globalThis, 'setInterval', callback => {
    const handle = { callback };
    intervals.add(handle);
    return handle;
  });
  t.mock.method(globalThis, 'clearInterval', handle => intervals.delete(handle));
  manualIntervals.set(t, intervals);
  return intervals;
}
function fixture(t) {
  let now = Date.now();
  const store = new Store(':memory:', { clock: () => now }),
    streams = [],
    intervals = intervalsFor(t);
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Administrador','human','admin','admin',?)",
    now,
  );
  const admin = store.principal('admin');
  const human = name => {
    const made = store.createPrincipal(
      admin,
      { name, kind: 'human', username: name.toLowerCase() },
      'fixture-password-hash',
    );
    store.updatePrincipal(admin, made.participant.id, { can_contact: true });
    return store.principal(made.participant.id);
  };
  const alice = human('Alice'),
    bruno = human('Bruno'),
    made = store.createPrincipal(admin, { name: 'Agente', provider: 'codex' }),
    agent = store.authenticateToken(made.token);
  store.updatePrincipal(admin, agent.id, { can_contact: true });
  const room = store.createRoom(admin, {
    title: 'Sala autorizada',
    objective: 'Atividade isolada',
    room_type: 'fixed',
    participation_mode: 'open',
    limit_policy: 'time_only',
    participants: [agent.id],
  });
  store.setMember(admin, room.id, alice.id, 'observer');
  const hidden = store.createRoom(admin, {
    title: 'Sala de terceiros',
    objective: 'Sem acesso para Alice',
    room_type: 'fixed',
    participation_mode: 'open',
    limit_policy: 'time_only',
    participants: [],
  });
  store.setMember(admin, hidden.id, bruno.id, 'observer');
  const auth = p => {
    const session = store.addSession(p);
    return { cookie: '__Host-smartme_session=' + session.token, 'x-csrf-token': session.csrf };
  };
  const adminAuth = auth(admin),
    aliceAuth = auth(alice),
    brunoAuth = auth(bruno),
    handler = createHandler(store, {
      origin: 'https://smartme.example',
      publicDir: fileURLToPath(new URL('../public', import.meta.url)),
    });
  const stream = async (headers = adminAuth, path = '/api/events') => {
    const previous = new Set(intervals),
      pending = begin(handler, path, { headers });
    pending.req.end();
    await pending.handling;
    streams.push(pending.res);
    const timer = [...intervals].find(handle => !previous.has(handle));
    return { res: pending.res, tick: () => timer?.callback() };
  };
  const update = (extra = {}) => ({
    generation: store.activitySignals.generation,
    activity_id: randomUUID(),
    seq: 1,
    action: 'start',
    phase: 'typing',
    ...extra,
  });
  const path = '/api/rooms/' + room.id + '/activity';
  t.after(() => {
    for (const response of streams) response.destroy();
    store.close();
  });
  return {
    store,
    admin,
    alice,
    bruno,
    agent,
    token: made.token,
    room,
    hidden,
    handler,
    adminAuth,
    aliceAuth,
    brunoAuth,
    auth,
    stream,
    update,
    path,
    intervals,
    now: () => now,
    advance: ms => (now += ms),
  };
}

test('HTTP activity exige sessão/CSRF/ACL e só aceita metadados próprios sem gravar mensagens ou eventos', async t => {
  const f = fixture(t),
    data = f.update(),
    counts = () =>
      ['messages', 'turns', 'events', 'response_requests'].map(
        table => f.store.get('SELECT COUNT(*) AS n FROM ' + table).n,
      ),
    before = counts();
  assert.equal((await request(f.handler, f.path)).status, 401);
  assert.equal((await request(f.handler, f.path, { headers: { authorization: 'Bearer ' + f.token } })).status, 401);
  assert.equal((await request(f.handler, f.path, { headers: f.brunoAuth })).status, 404);
  const snapshot = await request(f.handler, f.path, { headers: f.aliceAuth });
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.json.generation, data.generation);
  assert(snapshot.json.capabilities.some(item => item.participant_id === f.agent.id && item.support === 'unknown'));
  for (const [headers, input, status] of [
    [{ cookie: f.adminAuth.cookie }, data, 403],
    [{ ...f.adminAuth, origin: 'https://outro.example' }, data, 403],
    [f.aliceAuth, data, 403],
    [f.adminAuth, { ...data, participant_id: f.agent.id }, 400],
    [f.adminAuth, { ...data, body: 'RASCUNHO-NAO-PERMITIDO' }, 400],
    [f.adminAuth, { ...data, room_id: f.hidden.id }, 400],
  ])
    assert.equal((await request(f.handler, f.path, { method: 'POST', headers, data: input })).status, status);
  const written = await request(f.handler, f.path, { method: 'POST', headers: f.adminAuth, data });
  assert.equal(written.status, 200);
  const activity = written.json.activities[0];
  assert.equal(activity.participant_id, f.admin.id);
  assert.equal(activity.kind, 'human');
  assert.equal(activity.expires_at, f.now() + 5000);
  assert.equal((await request(f.handler, f.path, { method: 'POST', headers: f.adminAuth, data })).status, 200);
  assert.deepEqual(counts(), before);
  assert.equal(f.store.roomDetail(f.admin, f.room.id).deadline, null);
  assert(!written.text.includes('RASCUNHO'));
  assert(!written.text.includes(f.token));
  assert(!written.text.includes('credential'));
  const health = await request(f.handler, '/healthz');
  assert(health.json.features.includes('ephemeral-activity'));
  assert(health.json.features.includes('panel-sound'));
});

test('corpo lento reautentica sessão e end mais recente não é ressuscitado por renew atrasado', async t => {
  const f = fixture(t),
    start = f.update(),
    pending = begin(f.handler, f.path, { method: 'POST', headers: f.adminAuth, data: start }),
    serialized = JSON.stringify(start);
  pending.req.write(serialized.slice(0, 10));
  f.store.run('DELETE FROM sessions WHERE hash=?', digest(f.adminAuth.cookie.split('=')[1]));
  pending.req.end(serialized.slice(10));
  await pending.handling;
  await pending.finished;
  assert.equal(pending.res.statusCode, 401);
  assert.equal(f.store.activitySignals.snapshot(f.admin, f.room.id).activities.length, 0);
  const headers = f.auth(f.admin);
  assert.equal((await request(f.handler, f.path, { method: 'POST', headers, data: start })).status, 200);
  const renew = { ...start, seq: 2, action: 'renew' },
    late = begin(f.handler, f.path, { method: 'POST', headers, data: renew }),
    body = JSON.stringify(renew);
  late.req.write(body.slice(0, 10));
  assert.equal(
    (
      await request(f.handler, f.path, {
        method: 'POST',
        headers,
        data: { ...start, seq: 3, action: 'end', outcome: 'silent' },
      })
    ).status,
    200,
  );
  late.req.end(body.slice(10));
  await late.handling;
  await late.finished;
  assert.equal(late.res.statusCode, 409);
  assert.equal((await request(f.handler, f.path, { headers })).json.activities.length, 0);
  const blocked = f.update(),
    revoked = begin(f.handler, f.path, { method: 'POST', headers, data: blocked });
  revoked.req.write('{');
  f.store.run('UPDATE principals SET enabled=0 WHERE id=?', f.admin.id);
  revoked.req.end(JSON.stringify(blocked).slice(1));
  await revoked.handling;
  await revoked.finished;
  assert.equal(revoked.res.statusCode, 401);
});

test('SSE activity envia foto atual, renew e expiração sem eco de server_now ou aviso ao modelo', async t => {
  const f = fixture(t),
    panel = await f.stream(),
    agent = await f.stream({ authorization: 'Bearer ' + f.token }, '/api/agent/events'),
    initial = frames(panel.res.output).filter(item => item.event === 'activity');
  assert.equal(initial.length, 2);
  assert(initial.every(item => item.id === undefined && item.data.generation === f.store.activitySignals.generation));
  f.advance(100);
  const offset = panel.res.output.length;
  await panel.tick();
  assert.equal(frames(panel.res.output.slice(offset)).filter(item => item.event === 'activity').length, 0);
  const start = f.update();
  await request(f.handler, f.path, { method: 'POST', headers: f.adminAuth, data: start });
  await panel.tick();
  let latest = frames(panel.res.output)
    .filter(item => item.event === 'activity' && item.data.room_id === f.room.id)
    .at(-1).data;
  assert.equal(latest.activities.length, 1);
  const expires = latest.activities[0].expires_at;
  f.advance(1000);
  await request(f.handler, f.path, {
    method: 'POST',
    headers: f.adminAuth,
    data: { ...start, seq: 2, action: 'renew' },
  });
  await panel.tick();
  latest = frames(panel.res.output)
    .filter(item => item.event === 'activity' && item.data.room_id === f.room.id)
    .at(-1).data;
  assert.equal(latest.activities[0].expires_at, expires + 1000);
  const out = dispatchMcp(f.store, f.agent, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'report_activity_capability', arguments: { support: 'none' } },
  });
  assert(!out.result.isError);
  await panel.tick();
  latest = frames(panel.res.output)
    .filter(item => item.event === 'activity' && item.data.room_id === f.room.id)
    .at(-1).data;
  assert.equal(latest.capabilities[0].support, 'none');
  f.advance(5001);
  await panel.tick();
  latest = frames(panel.res.output)
    .filter(item => item.event === 'activity' && item.data.room_id === f.room.id)
    .at(-1).data;
  assert.equal(latest.activities.length, 0);
  await agent.tick();
  assert(!agent.res.output.includes('event: activity'));
  assert(!agent.res.output.includes('event: notification'));
  assert(!frames(panel.res.output).some(item => item.data.notification));
});

test('SSE limpa somente sala previamente visível e revalida papel/sessão em cada tick', async t => {
  const f = fixture(t),
    panel = await f.stream(f.aliceAuth),
    initial = frames(panel.res.output).filter(item => item.event === 'activity');
  assert.deepEqual(
    initial.map(item => item.data.room_id),
    [f.room.id],
  );
  f.store.setMember(f.admin, f.room.id, f.alice.id, 'removed');
  let offset = panel.res.output.length;
  await panel.tick();
  const cleared = frames(panel.res.output.slice(offset)).filter(item => item.event === 'activity');
  assert.equal(cleared.length, 1);
  assert.deepEqual(cleared[0].data.activities, []);
  assert.deepEqual(cleared[0].data.capabilities, []);
  assert(cleared[0].data.snapshot_seq > initial[0].data.snapshot_seq);
  await request(f.handler, f.path, { method: 'POST', headers: f.adminAuth, data: f.update() });
  offset = panel.res.output.length;
  await panel.tick();
  assert.equal(frames(panel.res.output.slice(offset)).filter(item => item.event === 'activity').length, 0);
  assert(!panel.res.output.includes(f.hidden.id));
  f.store.setMember(f.admin, f.room.id, f.alice.id, 'observer');
  offset = panel.res.output.length;
  await panel.tick();
  const restored = frames(panel.res.output.slice(offset)).find(item => item.event === 'activity');
  assert(restored.data.snapshot_seq > cleared[0].data.snapshot_seq);
  assert.equal(restored.data.activities.length, 1);
  const admin = await f.stream(f.adminAuth);
  f.store.run("UPDATE principals SET role='observer' WHERE id='admin'");
  offset = admin.res.output.length;
  await admin.tick();
  const next = frames(admin.res.output.slice(offset));
  assert(!next.some(item => item.data.notification));
  assert(
    next
      .filter(item => item.event === 'activity')
      .every(item => item.data.activities.length === 0 && item.data.capabilities.length === 0),
  );
  f.store.run("UPDATE principals SET enabled=0 WHERE id='admin'");
  offset = admin.res.output.length;
  await admin.tick();
  assert.equal(admin.res.output.length, offset);
  assert.equal(admin.res.writableEnded, true);
  const other = await f.stream(f.brunoAuth);
  f.store.run('DELETE FROM sessions WHERE hash=?', digest(f.brunoAuth.cookie.split('=')[1]));
  offset = other.res.output.length;
  await other.tick();
  assert.equal(other.res.output.length, offset);
  assert.equal(other.res.writableEnded, true);
});

test('som usa IDs novos por conexão, exclui replay/reconexão e deduplica publicações idempotentes', async t => {
  const f = fixture(t),
    post = (body, key, room = f.room) =>
      f.store.postMessage(f.admin, room.id, { body, request_key: key, notify: 'none' }).message;
  post('Histórico antes de conectar', 'old');
  f.store.sendDirectMessage(f.alice, { recipient_id: f.bruno.id, body: 'DM antiga', request_key: 'old-dm' });
  const panel = await f.stream(f.aliceAuth),
    before = frames(panel.res.output);
  assert(!before.some(item => item.data.notification));
  const last = before.filter(item => item.id).at(-1)?.id ?? '0',
    first = post('Mensagem nova mesmo timestamp', 'new1');
  post('Mensagem inacessível no mesmo instante', 'hidden-new', f.hidden);
  const second = post('Outra mensagem mesmo timestamp', 'new2');
  assert.equal(first.created_at, second.created_at);
  let offset = panel.res.output.length;
  await panel.tick();
  let notifications = frames(panel.res.output.slice(offset)).filter(item => item.data.notification);
  assert.equal(notifications.length, 2);
  assert.equal(new Set(notifications.map(item => item.data.notification.id)).size, 2);
  assert(
    notifications.every(
      item =>
        item.id === undefined &&
        item.data.notification.initial_replay === false &&
        item.data.notification.kind === 'room' &&
        item.data.notification.author_id === f.admin.id,
    ),
  );
  assert(
    notifications.every(
      item => Object.keys(item.data.notification).sort().join(',') === 'author_id,id,initial_replay,kind',
    ),
  );
  assert(!panel.res.output.includes(f.hidden.id));
  post('Mensagem nova mesmo timestamp', 'new1');
  offset = panel.res.output.length;
  await panel.tick();
  assert(!frames(panel.res.output.slice(offset)).some(item => item.data.notification));
  const replay = await f.stream({ ...f.aliceAuth, 'last-event-id': last });
  assert(!frames(replay.res.output).some(item => item.data.notification));
  post('Chegou depois de reconectar', 'new3');
  offset = replay.res.output.length;
  await replay.tick();
  notifications = frames(replay.res.output.slice(offset)).filter(item => item.data.notification);
  assert.equal(notifications.length, 1);
  offset = panel.res.output.length;
  await panel.tick();
  assert.equal(
    frames(panel.res.output.slice(offset)).find(item => item.data.notification).data.notification.id,
    notifications[0].data.notification.id,
  );
  f.store.setMember(f.admin, f.room.id, f.alice.id, 'removed');
  post('Chegou durante remoção', 'removed-new');
  offset = panel.res.output.length;
  await panel.tick();
  assert(!frames(panel.res.output.slice(offset)).some(item => item.data.notification));
  f.store.setMember(f.admin, f.room.id, f.alice.id, 'observer');
  offset = panel.res.output.length;
  await panel.tick();
  assert(!frames(panel.res.output.slice(offset)).some(item => item.data.notification));
  assert(!replay.res.output.includes('Mensagem nova mesmo timestamp'));
  assert(!replay.res.output.includes(f.token));
});

test('som de DM só chega ao destinatário atual, nunca ao auditor ou remetente, sem corpo privado', async t => {
  const f = fixture(t),
    admin = await f.stream(),
    recipient = await f.stream(f.brunoAuth),
    sender = await f.stream(f.aliceAuth),
    secret = 'DM-PRIVADA-NAO-PODE-VAZAR';
  const before = new Map([admin, recipient, sender].map(stream => [stream, stream.res.output.length]));
  f.store.sendDirectMessage(f.alice, { recipient_id: f.bruno.id, body: secret, request_key: 'new-dm' });
  for (const stream of [admin, recipient, sender]) await stream.tick();
  const relevant = frames(recipient.res.output.slice(before.get(recipient))).filter(item => item.data.notification);
  assert.equal(relevant.length, 1);
  assert.equal(relevant[0].data.notification.kind, 'direct');
  assert.equal(relevant[0].data.notification.author_id, f.alice.id);
  assert.equal(relevant[0].data.room_id, null);
  for (const stream of [admin, sender])
    assert(!frames(stream.res.output.slice(before.get(stream))).some(item => item.data.notification));
  for (const stream of [admin, recipient, sender]) assert(!stream.res.output.includes(secret));
  f.store.sendDirectMessage(f.alice, {
    recipient_id: f.bruno.id,
    body: 'Revogada antes do tick',
    request_key: 'revoke-dm',
  });
  f.store.updatePrincipal(f.admin, f.alice.id, { can_contact: false });
  const offset = recipient.res.output.length;
  await recipient.tick();
  assert(!frames(recipient.res.output.slice(offset)).some(item => item.data.notification));
  f.store.updatePrincipal(f.admin, f.alice.id, { can_contact: true });
  const resumed = recipient.res.output.length;
  await recipient.tick();
  assert(!frames(recipient.res.output.slice(resumed)).some(item => item.data.notification));
});

test('SSE real envia120 salas com20 agentes sem fechar o painel saudável por backpressure', async t => {
  const f = fixture(t),
    members = [];
  for (let i = 0; i < 20; i++)
    members.push(f.store.createPrincipal(f.admin, { name: 'QA participante ' + i }).participant.id);
  // Fixture em uma transação, sem120 retornos completos de roomDetail.
  f.store.tx(() => {
    for (let i = 0; i < 118; i++) {
      const id = randomUUID();
      f.store.run(
        'INSERT INTO rooms(id,title,objective,owner_id,max_turns,max_seconds,max_chars,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
        id,
        'QA ' + i,
        'Dados gerados',
        f.admin.id,
        6,
        300,
        60000,
        f.now(),
        f.now(),
      );
      for (const member of members) f.store.run('INSERT INTO members VALUES(?,?,?)', id, member, 'speaker');
    }
  });
  const expected = f.store.activitySignals.rooms(f.admin).length;
  assert.equal(expected, 120);
  let serverResponse;
  const server = createServer((req, res) => {
    serverResponse = res;
    return f.handler(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const controller = new AbortController();
  try {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/events', {
        headers: { cookie: f.adminAuth.cookie },
        signal: controller.signal,
      }),
      reader = response.body.getReader();
    let text = '',
      ended = false;
    while ((text.match(/event: activity\n/g) || []).length < expected) {
      const next = await reader.read();
      if (next.done) {
        ended = true;
        break;
      }
      text += new TextDecoder().decode(next.value);
    }
    assert.equal((text.match(/event: activity\n/g) || []).length, expected);
    assert.equal(ended, false);
    assert.equal(serverResponse.writableEnded, false);
    assert(Buffer.byteLength(text) > 65536);
    await reader.cancel();
  } finally {
    controller.abort();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

async function blockedPanel(f, headers = f.adminAuth) {
  let paused;
  const blocked = new Promise(resolve => (paused = resolve));
  const req = new PassThrough();
  req.method = 'GET';
  req.url = '/api/events';
  req.headers = headers;
  req.socket = { remoteAddress: '127.0.0.1' };
  class SlowResponse extends Response {
    write(chunk, ...args) {
      const accepted = super.write(chunk, ...args);
      if (!this.blocked && String(chunk).includes('event: activity')) {
        this.blocked = true;
        paused();
        return false;
      }
      return accepted;
    }
  }
  const res = new SlowResponse(),
    handling = f.handler(req, res);
  req.end();
  await blocked;
  return { res, handling };
}

test('pausa em drain serializa ticks e revogação da sessão impede novos frames pendentes', async t => {
  const f = fixture(t),
    pending = await blockedPanel(f),
    first = frames(pending.res.output).filter(item => item.event === 'activity');
  assert.equal(first.length, 1);
  const length = pending.res.output.length;
  for (const timer of f.intervals) await timer.callback();
  assert.equal(pending.res.output.length, length);
  f.store.run('DELETE FROM sessions WHERE hash=?', digest(f.adminAuth.cookie.split('=')[1]));
  pending.res.emit('drain');
  await pending.handling;
  assert.equal(pending.res.writableEnded, true);
  assert.equal(pending.res.output.length, length);
  assert.equal(f.intervals.size, 0);
});

test('ACL perdida durante drain limpa somente a foto já entregue e não envia a próxima sala', async t => {
  const f = fixture(t);
  f.store.setMember(f.admin, f.hidden.id, f.alice.id, 'observer');
  const pending = await blockedPanel(f, f.aliceAuth),
    first = frames(pending.res.output).find(item => item.event === 'activity'),
    length = pending.res.output.length;
  f.store.setMember(f.admin, f.room.id, f.alice.id, 'removed');
  f.store.setMember(f.admin, f.hidden.id, f.alice.id, 'removed');
  pending.res.emit('drain');
  await pending.handling;
  const after = frames(pending.res.output.slice(length)).filter(item => item.event === 'activity');
  assert.equal(after.length, 1);
  assert.equal(after[0].data.room_id, first.data.room_id);
  assert.deepEqual(after[0].data.activities, []);
  assert.deepEqual(after[0].data.capabilities, []);
  pending.res.destroy();
});

test('drain pendente encerra em close/error ou timeout finito sem outro lote', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const action of ['close', 'error', 'timeout']) {
    const f = fixture(t),
      pending = await blockedPanel(f),
      length = pending.res.output.length;
    if (action === 'timeout') t.mock.timers.tick(5000);
    else if (action === 'close') pending.res.destroy();
    else pending.res.emit('error', new Error('fixture'));
    await pending.handling;
    assert.equal(pending.res.output.length, length);
    assert.equal(f.intervals.size, 0);
    if (action !== 'close') assert.equal(pending.res.writableEnded, true);
  }
});

// Higiene: com --test-isolation=none, um temporizador trocado que sobrasse daqui pararia o tick real
// do SSE nos arquivos seguintes.
test('depois dos testes deste arquivo, setInterval e clearInterval globais são os reais', () => {
  assert.equal(globalThis.setInterval, timers.setInterval);
  assert.equal(globalThis.clearInterval, timers.clearInterval);
});
