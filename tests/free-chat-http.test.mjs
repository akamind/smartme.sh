import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Store, digest } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';

class Response extends Writable {
  constructor() {
    super();
    this.headers = {};
    this.statusCode = 200;
    this.headersSent = false;
    this.output = '';
  }
  setHeader(k, v) {
    this.headers[k.toLowerCase()] = v;
  }
  writeHead(code, headers = {}) {
    this.statusCode = code;
    for (const [k, v] of Object.entries(headers)) this.setHeader(k, v);
    this.headersSent = true;
    return this;
  }
  _write(chunk, encoding, cb) {
    this.output += chunk.toString();
    cb();
  }
}
function begin(handler, path, { method = 'GET', headers = {}, data } = {}) {
  const req = new PassThrough();
  req.method = method;
  req.url = path;
  req.headers = { ...(data !== undefined ? { 'content-type': 'application/json' } : {}), ...headers };
  req.socket = { remoteAddress: '127.0.0.1' };
  const res = new Response(),
    finished = new Promise(resolve => res.once('finish', resolve)),
    handling = handler(req, res);
  return { req, res, finished, handling };
}
async function request(handler, path, options = {}) {
  const pending = begin(handler, path, options);
  pending.req.end(options.data !== undefined ? JSON.stringify(options.data) : undefined);
  await pending.handling;
  await pending.finished;
  return { status: pending.res.statusCode, json: JSON.parse(pending.res.output), text: pending.res.output };
}
function fixture(t) {
  let now = Date.now();
  const store = new Store(':memory:', { clock: () => now });
  t.after(() => store.close());
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Chefe','human','admin','admin',?)",
    now,
  );
  const admin = store.principal('admin'),
    aa = store.createPrincipal(admin, { name: 'Codex-A', provider: 'codex' }),
    bb = store.createPrincipal(admin, { name: 'Claude-B', provider: 'claude' }),
    outsider = store.createPrincipal(admin, { name: 'Fora da sala' });
  const observer = store.createPrincipal(
    admin,
    { name: 'Pessoa observadora', kind: 'human', username: 'observer' },
    'fixture-hash',
  );
  store.updatePrincipal(admin, observer.participant.id, { can_contact: true });
  const a = store.principal(aa.participant.id),
    b = store.principal(bb.participant.id),
    o = store.principal(observer.participant.id);
  const auth = p => {
    const s = store.addSession(p);
    return { cookie: '__Host-smartme_session=' + s.token, 'x-csrf-token': s.csrf };
  };
  const handler = createHandler(store, {
      origin: 'https://smartme.example',
      publicDir: fileURLToPath(new URL('../public', import.meta.url)),
    }),
    adminAuth = auth(admin),
    aAuth = auth(a),
    bAuth = auth(b),
    oAuth = auth(o);
  const room = (extra = {}) =>
    store.createRoom(admin, {
      title: 'Conversa livre',
      objective: 'Contribuições sem reserva de fala',
      participation_mode: 'open',
      limit_policy: 'time_only',
      max_seconds: 300,
      participants: [a.id, b.id, o.id],
      ...extra,
    });
  const post = (r, headers, data) =>
    request(handler, '/api/rooms/' + r.id + '/messages', { method: 'POST', headers, data });
  const detail = (r, headers = adminAuth) => request(handler, '/api/rooms/' + r.id, { headers });
  const extend = (r, headers, seconds) =>
    request(handler, '/api/rooms/' + r.id, { method: 'PATCH', headers, data: { extend_seconds: seconds } });
  return {
    store,
    admin,
    handler,
    a,
    b,
    o,
    outsider,
    adminAuth,
    aAuth,
    bAuth,
    oAuth,
    auth,
    room,
    post,
    detail,
    extend,
    advance: ms => (now += ms),
    now: () => now,
  };
}

test('dois speakers publicam em paralelo sem licença e a primeira publicação inicia o prazo', async t => {
  const f = fixture(t),
    r = f.room();
  const permissions = (await f.detail(r, f.aAuth)).json.permissions;
  assert.equal(permissions.free_sending, true);
  assert.equal(permissions.can_send_message, true);
  const [one, two] = await Promise.all([
    f.post(r, f.aAuth, { body: 'Proposta A', request_key: 'simultaneous-a' }),
    f.post(r, f.bAuth, { body: 'Alternativa B', request_key: 'simultaneous-b' }),
  ]);
  assert.equal(one.status, 201);
  assert.equal(two.status, 201);
  assert.notEqual(one.json.message.id, two.json.message.id);
  const first = (await f.detail(r)).json;
  assert.equal(first.turn_count, 2);
  assert.equal(first.started_at, f.now());
  assert.equal(first.deadline, f.now() + 300000);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM turns').n, 0);
  const body = {
    body: 'Envio repetido',
    request_key: 'literal $(sem-shell) `sem-shell` \\n',
    notify: 'room',
    mentions: [],
  };
  const [sent, repeated] = await Promise.all([f.post(r, f.aAuth, body), f.post(r, f.aAuth, body)]);
  assert.equal(sent.json.message.id, repeated.json.message.id);
  assert.equal([sent.json, repeated.json].filter(out => out.duplicate).length, 1);
  assert.equal((await f.detail(r)).json.turn_count, 3);
  assert.equal((await f.post(r, f.aAuth, { ...body, notify: 'none' })).status, 409);
});

test('pedido dirigido não bloqueia outros; reply_to resolve só o pedido do próprio autor', async t => {
  const f = fixture(t),
    r = f.room();
  const question = await f.post(r, f.adminAuth, {
    body: '@Codex-A @Claude-B, avaliem.',
    mentions: [f.a.id, f.b.id],
    requires_response: true,
    notify: 'mentioned',
    request_key: 'question-two',
  });
  assert.equal(question.status, 201);
  assert.equal(question.json.response_requests.length, 2);
  const working = f.store.claimTurn(f.a, r.id);
  assert(working.turn);
  const extra = await f.post(r, f.bAuth, {
    body: 'Outra contribuição enquanto A trabalha.',
    request_key: 'while-a-working',
  });
  assert.equal(extra.status, 201);
  assert(f.store.turnStatus(f.a, working.turn.id, working.turn.token).active);
  const reply = await f.post(r, f.aAuth, {
    body: 'Minha avaliação do pedido.',
    reply_to: question.json.message.id,
    request_key: 'reply-a',
  });
  assert.equal(reply.status, 201);
  assert.equal(reply.json.message.reply_to, question.json.message.id);
  const requests = (await f.detail(r)).json.response_requests;
  assert.equal(requests.find(item => item.recipient_id === f.a.id).state, 'resolved');
  assert.equal(requests.find(item => item.recipient_id === f.b.id).state, 'pending');
  assert.equal(f.store.turnStatus(f.a, working.turn.id, working.turn.token).active, false);
});

test('menção com ID desambigua nickname; aviso e pedido de resposta têm estados diferentes', async t => {
  const f = fixture(t),
    one = f.store.createPrincipal(f.admin, { name: 'Mesmo nickname' }),
    two = f.store.createPrincipal(f.admin, { name: 'Mesmo nickname legado' });
  // Duplicata legada: a criação já recusa nickname repetido (Onda 3), então o nome é plantado direto.
  f.store.run('UPDATE principals SET name=? WHERE id=?', 'Mesmo nickname', two.participant.id);
  const r = f.room({ participants: [one.participant.id, two.participant.id, f.o.id] });
  const notice = await f.post(r, f.adminAuth, {
    body: '@Mesmo nickname, isto é só um aviso.',
    mentions: [one.participant.id],
    requires_response: false,
    notify: 'mentioned',
    request_key: 'ambiguous-chosen',
  });
  assert.equal(notice.status, 201);
  assert.deepEqual(notice.json.message.mentions, [one.participant.id]);
  assert.deepEqual(notice.json.response_requests, []);
  assert.equal(
    (await f.post(r, f.adminAuth, { body: '@Mesmo nickname, sem escolha.', request_key: 'ambiguous-unselected' }))
      .status,
    400,
  );
  const informed = await f.post(r, f.adminAuth, {
    body: 'Aviso à pessoa observadora.',
    mentions: [f.o.id],
    notify: 'mentioned',
    request_key: 'observer-notice',
  });
  assert.equal(informed.status, 201);
  assert.equal(
    (
      await f.post(r, f.adminAuth, {
        body: 'Peço resposta de observador.',
        mentions: [f.o.id],
        requires_response: true,
        request_key: 'observer-request',
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await f.post(r, f.adminAuth, {
        body: 'Mensagem sem aviso, mas pedindo resposta.',
        mentions: [one.participant.id],
        requires_response: true,
        notify: 'none',
        request_key: 'invalid-silent-request',
      })
    ).status,
    400,
  );
  const silent = await f.post(r, f.adminAuth, {
    body: 'Registro sem notificação.',
    mentions: [one.participant.id],
    notify: 'none',
    request_key: 'silent',
  });
  assert.equal(silent.status, 201);
  assert.equal(silent.json.message.notify, 'none');
  assert(
    !f.store
      .inbox(f.store.principal(one.participant.id), silent.json.message.id - 1)
      .notifications.some(n => n.message_id === silent.json.message.id),
  );
});

test('ACL/campos novos/reply_to continuam no servidor, sem fala para observadores ou terceiros', async t => {
  const f = fixture(t),
    r = f.room(),
    other = f.room();
  const elsewhere = await f.post(other, f.adminAuth, { body: 'Outra sala.', request_key: 'other-room' });
  assert.equal((await f.detail(r, f.oAuth)).json.permissions.can_send_message, false);
  assert.equal(
    (
      await f.post(r, f.oAuth, {
        body: 'Mesmo com contato e menção não posso falar.',
        mentions: [f.a.id],
        request_key: 'observer-no-speech',
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await f.post(r, f.auth(f.store.principal(f.outsider.participant.id)), {
        body: 'Sem acesso',
        request_key: 'outsider',
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await f.post(r, f.adminAuth, {
        body: 'Menção externa.',
        mentions: [f.outsider.participant.id],
        request_key: 'outsider-mention',
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await f.post(r, f.adminAuth, {
        body: 'Resposta a outra sala.',
        reply_to: elsewhere.json.message.id,
        request_key: 'cross-room-reply',
      })
    ).status,
    404,
  );
  for (const input of [
    { mentions: 'not-an-array' },
    { mentions: Array(21).fill(f.a.id) },
    { reply_to: '1' },
    { notify: 'everything' },
    { author_id: f.a.id },
  ])
    assert.equal(
      (
        await f.post(r, f.adminAuth, {
          body: 'Não deve gravar.',
          request_key: 'invalid-' + JSON.stringify(input),
          ...input,
        })
      ).status,
      400,
    );
  assert.equal((await f.detail(r)).json.messages.length, 0);
  assert.equal(
    (
      await request(f.handler, '/api/rooms/' + r.id + '/messages', {
        method: 'POST',
        headers: { cookie: f.adminAuth.cookie },
        data: { body: 'Sem CSRF', request_key: 'no-csrf' },
      })
    ).status,
    403,
  );
});

test('upload livre revalida sessão e autorização antes de gravar', async t => {
  const f = fixture(t),
    r = f.room(),
    data = { body: 'Corpo pausado', request_key: 'body-race' },
    pending = begin(f.handler, '/api/rooms/' + r.id + '/messages', { method: 'POST', headers: f.aAuth, data });
  pending.req.write('{');
  f.store.run('DELETE FROM sessions WHERE hash=?', digest(f.aAuth.cookie.split('=')[1]));
  pending.req.end(JSON.stringify(data).slice(1));
  await pending.handling;
  await pending.finished;
  assert.equal(pending.res.statusCode, 401);
  assert.equal((await f.detail(r)).json.messages.length, 0);
  const revoked = begin(f.handler, '/api/rooms/' + r.id + '/messages', {
    method: 'POST',
    headers: f.bAuth,
    data: { ...data, request_key: 'grant-race' },
  });
  revoked.req.write('{');
  f.store.setMember(f.admin, r.id, f.b.id, 'observer');
  revoked.req.end(JSON.stringify({ ...data, request_key: 'grant-race' }).slice(1));
  await revoked.handling;
  await revoked.finished;
  assert.equal(revoked.res.statusCode, 403);
  assert.equal((await f.detail(r)).json.turn_count, 0);
});

test('Chefe estende repetidamente além de três horas mantendo início/deadline/métricas e não reabre encerrada', async t => {
  const f = fixture(t),
    r = f.room({ max_seconds: 60 });
  await f.post(r, f.adminAuth, { body: 'Primeira mensagem', request_key: 'start-deadline' });
  const before = (await f.detail(r)).json;
  f.advance(1000);
  for (const seconds of [900, 1800, 86400, 86400]) assert.equal((await f.extend(r, f.adminAuth, seconds)).status, 200);
  const extended = (await f.detail(r)).json;
  assert.equal(extended.deadline, before.deadline + (900 + 1800 + 86400 + 86400) * 1000);
  assert.equal(extended.started_at, before.started_at);
  assert.equal(extended.turn_count, before.turn_count);
  assert.equal(extended.chars_used, before.chars_used);
  assert.equal((await f.extend(r, f.oAuth, 900)).status, 403);
  assert.equal((await f.extend(r, f.adminAuth, 86401)).status, 400);
  f.advance(extended.deadline - f.now() + 1);
  const renewed = f.auth(f.admin);
  assert.equal((await f.extend(r, renewed, 900)).status, 409);
  assert.equal((await f.detail(r, renewed)).json.state, 'closed');
});

test('dirigido preserva chamada/licença exclusiva; envio livre não altera o legado', async t => {
  const f = fixture(t),
    r = f.room({ participation_mode: 'directed', limit_policy: 'bounded', max_turns: 3 });
  assert.equal((await f.detail(r)).json.permissions.free_sending, false);
  assert.equal((await f.post(r, f.aAuth, { body: 'Sem licença', request_key: 'legacy-no-lease' })).status, 409);
  const question = await f.post(r, f.adminAuth, {
    body: 'Responda uma chamada.',
    recipient_id: f.a.id,
    requires_response: true,
    request_key: 'legacy-question',
  });
  assert.equal(question.status, 201);
  const lease = f.store.claimTurn(f.a, r.id);
  assert(lease.turn);
  assert.equal(f.store.claimTurn(f.b, r.id).turn, null);
  const reply = await f.post(r, f.aAuth, {
    body: 'Resposta com licença.',
    turn_id: lease.turn.id,
    turn_token: lease.turn.token,
    request_key: 'legacy-reply',
  });
  assert.equal(reply.status, 201);
  assert.equal(reply.json.message.reply_to, question.json.message.id);
  assert.equal((await f.detail(r)).json.turn_count, 1);
  assert.equal((await f.post(r, f.bAuth, { body: 'Ainda sem licença', request_key: 'legacy-b-no-lease' })).status, 409);
});
