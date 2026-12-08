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
  return {
    status: pending.res.statusCode,
    headers: pending.res.headers,
    text: pending.res.output,
    json: JSON.parse(pending.res.output),
  };
}
function fixture(t) {
  let now = Date.now();
  const store = new Store(':memory:', { clock: () => now }),
    streams = [];
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Admin','human','admin','admin',?)",
    now,
  );
  const admin = store.principal('admin');
  const human = (name, canContact = false) => {
    const created = store.createPrincipal(
      admin,
      { name, kind: 'human', username: name.toLowerCase().replaceAll(' ', '-') },
      'fixture-password-hash',
    );
    if (canContact) store.updatePrincipal(admin, created.participant.id, { can_contact: true });
    return store.principal(created.participant.id);
  };
  const a = human('Alice', true),
    b = human('Bruno', true),
    c = human('Carla'),
    agent = store.createPrincipal(admin, { name: 'Codex contato', provider: 'codex' });
  store.updatePrincipal(admin, agent.participant.id, { can_contact: true });
  const auth = p => {
    const s = store.addSession(p);
    return { cookie: '__Host-smartme_session=' + s.token, 'x-csrf-token': s.csrf };
  };
  const handler = createHandler(store, {
      origin: 'https://smartme.example',
      publicDir: fileURLToPath(new URL('../public', import.meta.url)),
    }),
    adminAuth = auth(admin),
    alice = auth(a),
    bruno = auth(b),
    carla = auth(c);
  const room = () =>
    store.createRoom(admin, { title: 'Sala restrita de projeto', objective: 'Conversa autorizada', participants: [] });
  const stream = async (path, headers) => {
    const pending = begin(handler, path, { headers });
    streams.push(pending.res);
    pending.req.end();
    await pending.handling;
    return pending.res;
  };
  t.after(() => {
    for (const res of streams) res.destroy();
    store.close();
  });
  return {
    store,
    handler,
    admin,
    adminAuth,
    a,
    b,
    c,
    agent,
    alice,
    bruno,
    carla,
    auth,
    room,
    stream,
    advance: ms => (now += ms),
  };
}

test('contatos/convites exigem sessão, CSRF e origem; diretório tem somente identidades concedidas', async t => {
  const f = fixture(t);
  for (const path of ['/api/direct/contacts', '/api/direct/messages?peer_id=' + f.b.id, '/api/invitations'])
    assert.equal((await request(f.handler, path)).status, 401);
  assert.equal(
    (await request(f.handler, '/api/direct/contacts', { headers: { authorization: 'Bearer ' + f.agent.token } }))
      .status,
    401,
  );
  assert.equal((await request(f.handler, '/api/direct/contacts', { headers: f.carla })).status, 403);
  assert.equal((await request(f.handler, '/api/invitations', { headers: f.carla })).status, 200);
  const data = { recipient_id: f.b.id, body: 'Mensagem autorizada', request_key: 'literal-request-key' };
  assert.equal(
    (await request(f.handler, '/api/direct/messages', { method: 'POST', headers: { cookie: f.alice.cookie }, data }))
      .status,
    403,
  );
  assert.equal(
    (
      await request(f.handler, '/api/direct/messages', {
        method: 'POST',
        headers: { ...f.alice, origin: 'https://outro.example' },
        data,
      })
    ).status,
    403,
  );
  const out = await request(f.handler, '/api/direct/contacts', { headers: f.alice });
  assert.equal(out.status, 200);
  assert(out.json.contacts.some(p => p.id === 'admin'));
  assert(out.json.contacts.some(p => p.id === f.b.id));
  assert(!out.json.contacts.some(p => p.id === f.c.id));
  assert(!out.json.contacts.some(p => p.id === f.a.id));
  for (const contact of out.json.contacts)
    assert.deepEqual(Object.keys(contact).sort(), ['id', 'kind', 'name', 'provider']);
  assert(!out.text.includes(f.agent.token));
  assert(!out.text.includes('password_hash'));
});

test('DM é idempotente por chave literal e histórico é apenas dos dois interlocutores', async t => {
  const f = fixture(t),
    data = {
      recipient_id: f.b.id,
      body: 'Conteúdo privado Alice Bruno',
      request_key: 'literal $(nao-executar) `nem-isso` \\n',
    };
  const sent = await request(f.handler, '/api/direct/messages', { method: 'POST', headers: f.alice, data });
  assert.equal(sent.status, 201);
  assert.equal(sent.json.message.author_id, f.a.id);
  assert.equal(sent.json.duplicate, false);
  const repeated = await request(f.handler, '/api/direct/messages', { method: 'POST', headers: f.alice, data });
  assert.equal(repeated.status, 201);
  assert.equal(repeated.json.duplicate, true);
  assert.equal(repeated.json.message.id, sent.json.message.id);
  assert.equal(
    (
      await request(f.handler, '/api/direct/messages', {
        method: 'POST',
        headers: f.alice,
        data: { ...data, body: 'Outro conteúdo' },
      })
    ).status,
    409,
  );
  const own = await request(
    f.handler,
    '/api/direct/messages?' + new URLSearchParams({ peer_id: f.a.id, after_id: '0', limit: '50' }),
    { headers: f.bruno },
  );
  assert.equal(own.status, 200);
  assert.equal(own.json.messages.length, 1);
  assert.equal(own.json.messages[0].body, data.body);
  assert.equal(own.json.peer.id, f.a.id);
  assert.equal(own.json.after_id, sent.json.message.id);
  const after = await request(
    f.handler,
    '/api/direct/messages?' + new URLSearchParams({ peer_id: f.a.id, after: String(own.json.after_id) }),
    { headers: f.bruno },
  );
  assert.deepEqual(after.json.messages, []);
  // Ser administrador não transforma a sessão em Alice ou Bruno.
  const unrelated = await request(f.handler, '/api/direct/messages?peer_id=' + f.b.id, { headers: f.adminAuth });
  assert.equal(unrelated.status, 200);
  assert.deepEqual(unrelated.json.messages, []);
  assert(!unrelated.text.includes(data.body));
  assert.equal(
    (
      await request(f.handler, '/api/direct/messages', {
        method: 'POST',
        headers: f.alice,
        data: { ...data, author_id: 'admin' },
      })
    ).status,
    400,
  );
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM direct_messages').n, 1);
});

test('concessão de contato não concede fala, criação nem convite; revogação interrompe DM e histórico', async t => {
  const f = fixture(t),
    r = f.room();
  assert.equal((await request(f.handler, '/api/me', { headers: f.carla })).json.principal.can_contact, false);
  const granted = await request(f.handler, '/api/participants/' + f.c.id, {
    method: 'PATCH',
    headers: f.adminAuth,
    data: { can_contact: true },
  });
  assert.equal(granted.status, 200);
  assert.equal(granted.json.can_contact, true);
  assert.equal((await request(f.handler, '/api/direct/contacts', { headers: f.carla })).status, 200);
  assert.equal(
    (
      await request(f.handler, '/api/participants/' + f.b.id, {
        method: 'PATCH',
        headers: f.carla,
        data: { can_contact: true },
      })
    ).status,
    403,
  );
  f.store.setMember(f.admin, r.id, f.c.id, 'observer');
  assert.equal(
    (
      await request(f.handler, '/api/rooms', {
        method: 'POST',
        headers: f.carla,
        data: { title: 'Indevida', objective: 'Sem concessão' },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await request(f.handler, '/api/rooms/' + r.id + '/messages', {
        method: 'POST',
        headers: f.carla,
        data: { body: 'Sem fala', request_key: 'no-speech' },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await request(f.handler, '/api/invitations', {
        method: 'POST',
        headers: f.carla,
        data: { room_id: r.id, recipient_id: f.b.id, role: 'observer', request_key: 'no-invite' },
      })
    ).status,
    403,
  );
  f.store.sendDirectMessage(f.a, { recipient_id: f.b.id, body: 'Antes da revogação', request_key: 'before-revoke' });
  f.store.updatePrincipal(f.admin, f.b.id, { can_contact: false });
  assert.equal((await request(f.handler, '/api/direct/messages?peer_id=' + f.b.id, { headers: f.alice })).status, 403);
  assert.equal(
    (
      await request(f.handler, '/api/direct/messages', {
        method: 'POST',
        headers: f.alice,
        data: { recipient_id: f.b.id, body: 'Depois', request_key: 'after-revoke' },
      })
    ).status,
    403,
  );
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM direct_messages').n, 1);
});

test('convite não concede acesso antes do aceite e humano sem contato entra somente como observador', async t => {
  const f = fixture(t),
    r = f.room(),
    data = {
      room_id: r.id,
      recipient_id: f.c.id,
      role: 'observer',
      note: 'Vamos acompanhar esta revisão?',
      request_key: 'invite-human',
    };
  assert.equal(
    (
      await request(f.handler, '/api/invitations', {
        method: 'POST',
        headers: f.adminAuth,
        data: { ...data, role: 'speaker', request_key: 'invalid-human-role' },
      })
    ).status,
    403,
  );
  const sent = await request(f.handler, '/api/invitations', { method: 'POST', headers: f.adminAuth, data });
  assert.equal(sent.status, 201);
  const invitation = sent.json.invitation;
  assert.equal(invitation.state, 'pending');
  assert.equal((await request(f.handler, '/api/rooms/' + r.id, { headers: f.carla })).status, 404);
  assert.equal(
    (await request(f.handler, '/api/invitations?invitation_id=' + invitation.id, { headers: f.carla })).json
      .invitations[0].id,
    invitation.id,
  );
  const repeated = await request(f.handler, '/api/invitations', { method: 'POST', headers: f.adminAuth, data });
  assert.equal(repeated.json.duplicate, true);
  const accepted = await request(f.handler, '/api/invitations/' + invitation.id + '/respond', {
    method: 'POST',
    headers: f.carla,
    data: { decision: 'accept', request_key: 'accept-human' },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.json.invitation.state, 'accepted');
  assert.equal(accepted.json.invitation.granted_role, 'observer');
  const visible = await request(f.handler, '/api/rooms/' + r.id, { headers: f.carla });
  assert.equal(visible.status, 200);
  assert.equal(visible.json.participants.find(p => p.id === f.c.id).role, 'observer');
  assert.equal((await request(f.handler, '/api/direct/contacts', { headers: f.carla })).status, 403);
  assert.equal(
    (
      await request(f.handler, '/api/invitations/' + invitation.id + '/respond', {
        method: 'POST',
        headers: f.carla,
        data: { decision: 'accept', request_key: 'accept-human' },
      })
    ).json.duplicate,
    true,
  );
});

test('convites permitem recusa/cancelamento próprios, escondem terceiros e preservam permissão preexistente', async t => {
  const f = fixture(t),
    r = f.room();
  const send = recipientId =>
    request(f.handler, '/api/invitations', {
      method: 'POST',
      headers: f.adminAuth,
      data: { room_id: r.id, recipient_id: recipientId, role: 'observer', request_key: 'invite-' + recipientId },
    });
  const declined = (await send(f.a.id)).json.invitation;
  assert.equal(
    (await request(f.handler, '/api/invitations?invitation_id=' + declined.id, { headers: f.bruno })).status,
    404,
  );
  assert.equal(
    (
      await request(f.handler, '/api/invitations/' + declined.id + '/respond', {
        method: 'POST',
        headers: f.bruno,
        data: { decision: 'accept', request_key: 'intruder' },
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await request(f.handler, '/api/invitations/' + declined.id + '/respond', {
        method: 'POST',
        headers: f.adminAuth,
        data: { decision: 'accept', request_key: 'wrong-actor' },
      })
    ).status,
    403,
  );
  const no = await request(f.handler, '/api/invitations/' + declined.id + '/respond', {
    method: 'POST',
    headers: f.alice,
    data: { decision: 'decline', request_key: 'decline-own' },
  });
  assert.equal(no.json.invitation.state, 'declined');
  assert.equal(f.store.get('SELECT role FROM members WHERE room_id=? AND principal_id=?', r.id, f.a.id), undefined);
  const cancelled = (await send(f.b.id)).json.invitation;
  assert.equal(
    (
      await request(f.handler, '/api/invitations/' + cancelled.id + '/respond', {
        method: 'POST',
        headers: f.adminAuth,
        data: { decision: 'cancel', request_key: 'cancel-own' },
      })
    ).json.invitation.state,
    'cancelled',
  );
  f.store.setMember(f.admin, r.id, f.agent.participant.id, 'observer');
  const agentInvite = await request(f.handler, '/api/invitations', {
    method: 'POST',
    headers: f.adminAuth,
    data: { room_id: r.id, recipient_id: f.agent.participant.id, role: 'speaker', request_key: 'no-promotion' },
  });
  const accepted = await request(f.handler, '/api/invitations/' + agentInvite.json.invitation.id + '/respond', {
    method: 'POST',
    headers: f.auth(f.store.principal(f.agent.participant.id)),
    data: { decision: 'accept', request_key: 'keep-observer' },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.json.invitation.granted_role, 'observer');
  assert.equal(accepted.json.invitation.membership_changed, false);
});

test('novas escritas revalidam sessão após upload, inclusive concessão e decisão de convite', async t => {
  const f = fixture(t),
    r = f.room(),
    invitation = f.store.inviteToRoom(f.admin, {
      room_id: r.id,
      recipient_id: f.a.id,
      role: 'observer',
      request_key: 'race-invite',
    }).invitation;
  const cases = [
    {
      actor: f.a,
      path: '/api/direct/messages',
      data: { recipient_id: f.b.id, body: 'Não pode gravar', request_key: 'race-dm' },
    },
    {
      actor: f.admin,
      path: '/api/invitations',
      data: { room_id: r.id, recipient_id: f.b.id, role: 'observer', request_key: 'race-create' },
    },
    {
      actor: f.a,
      path: '/api/invitations/' + invitation.id + '/respond',
      data: { decision: 'accept', request_key: 'race-accept' },
    },
    { actor: f.admin, path: '/api/participants/' + f.c.id, method: 'PATCH', data: { can_contact: true } },
    {
      actor: f.admin,
      path: '/api/rooms',
      data: {
        title: 'Sem sessão válida',
        objective: 'Não criar',
        participation_mode: 'open',
        limit_policy: 'time_only',
      },
    },
    {
      actor: f.admin,
      path: '/api/rooms/' + r.id,
      method: 'PATCH',
      data: { limit_policy: 'time_only', participation_mode: 'open' },
    },
  ];
  for (const item of cases) {
    const headers = f.auth(item.actor),
      pending = begin(f.handler, item.path, { method: item.method ?? 'POST', headers, data: item.data }),
      serialized = JSON.stringify(item.data);
    pending.req.write(serialized.slice(0, 3));
    f.store.run('DELETE FROM sessions WHERE hash=?', digest(headers.cookie.split('=')[1]));
    pending.req.end(serialized.slice(3));
    await pending.handling;
    await pending.finished;
    assert.equal(pending.res.statusCode, 401, item.path);
  }
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM direct_messages').n, 0);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM room_invitations').n, 1);
  assert.equal(f.store.get('SELECT state FROM room_invitations WHERE id=?', invitation.id).state, 'pending');
  assert.equal(f.store.principal(f.c.id).can_contact, 0);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM rooms').n, 1);
  assert.equal(f.store.get('SELECT limit_policy FROM rooms WHERE id=?', r.id).limit_policy, 'bounded');
});

test('permissão revogada durante corpo, campos extras e limites falham sem escrita parcial', async t => {
  const f = fixture(t),
    data = { recipient_id: f.b.id, body: 'Não deve passar', request_key: 'grant-race' };
  const pending = begin(f.handler, '/api/direct/messages', { method: 'POST', headers: f.alice, data });
  pending.req.write('{');
  f.store.updatePrincipal(f.admin, f.a.id, { can_contact: false });
  pending.req.end(JSON.stringify(data).slice(1));
  await pending.handling;
  await pending.finished;
  assert.equal(pending.res.statusCode, 403);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM direct_messages').n, 0);
  f.store.updatePrincipal(f.admin, f.a.id, { can_contact: true });
  assert.equal(
    (
      await request(f.handler, '/api/direct/messages', {
        method: 'POST',
        headers: f.alice,
        data: { ...data, recipient_id: f.c.id },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await request(f.handler, '/api/direct/messages', {
        method: 'POST',
        headers: f.alice,
        data: { ...data, body: 'x'.repeat(70000) },
      })
    ).status,
    413,
  );
  for (const query of ['after_id=-1', 'after_id=x', 'limit=0', 'limit=101'])
    assert.equal(
      (await request(f.handler, '/api/direct/messages?peer_id=' + f.b.id + '&' + query, { headers: f.alice })).status,
      400,
    );
  assert.equal(
    (
      await request(f.handler, '/api/direct/messages', {
        method: 'POST',
        headers: f.alice,
        data: { ...data, body: 'x'.repeat(4001) },
      })
    ).status,
    400,
  );
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM direct_messages').n, 0);
});

test('SSE privado usa cursor independente, metadados sem corpo e não vaza a terceiro ou feed do painel', async t => {
  const f = fixture(t),
    agent = f.store.principal(f.agent.participant.id),
    r = f.room();
  f.store.sendDirectMessage(f.a, {
    recipient_id: agent.id,
    body: 'Corpo nunca vai no SSE',
    request_key: 'private-sse',
  });
  const invite = f.store.inviteToRoom(f.admin, {
    room_id: r.id,
    recipient_id: agent.id,
    role: 'speaker',
    request_key: 'sse-invitation',
  }).invitation;
  const sse = await f.stream('/api/agent/events?after=99999&private_after=0', {
    authorization: 'Bearer ' + f.agent.token,
  });
  assert.equal(sse.statusCode, 200);
  assert(!sse.output.includes('Corpo nunca vai no SSE'));
  const notices = sse.output
    .split('\n\n')
    .filter(frame => frame.includes('event: notification'))
    .map(frame => JSON.parse(frame.split('data: ')[1]));
  assert(notices.some(n => n.event === 'direct_message' && n.peer_id === f.a.id));
  assert(notices.some(n => n.invitation_id === invite.id));
  assert(notices.every(n => n.key === 'private:' + n.event_id));
  const cursor = JSON.parse(
    sse.output
      .split('\n\n')
      .find(frame => frame.includes('event: cursor'))
      .split('data: ')[1],
  );
  assert.equal(cursor.after_id, 99999);
  assert(cursor.private_after_id > 0);
  const replay = await f.stream('/api/agent/events?after=99999&private_after=' + cursor.private_after_id, {
    authorization: 'Bearer ' + f.agent.token,
  });
  assert(!replay.output.includes('event: notification'));
  const stranger = f.store.createPrincipal(f.admin, { name: 'Outro agente' }),
    unrelated = await f.stream('/api/agent/events', { authorization: 'Bearer ' + stranger.token });
  assert(!unrelated.output.includes('direct_message'));
  assert(!unrelated.output.includes(invite.id));
  const panel = await f.stream('/api/events', f.adminAuth);
  assert(!panel.output.includes('direct_message'));
  assert(!panel.output.includes('room_invitation'));
  assert(!panel.output.includes('Corpo nunca vai no SSE'));
  assert.equal(
    (
      await request(f.handler, '/api/agent/events?private_after=-1', {
        headers: { authorization: 'Bearer ' + f.agent.token },
      })
    ).status,
    400,
  );
});

test('admin altera nickname sem trocar identidade/credencial/concessões; observador não renomeia terceiros', async t => {
  const f = fixture(t),
    id = f.agent.participant.id,
    before = f.store.principal(id);
  const renamed = await request(f.handler, '/api/participants/' + id, {
    method: 'PATCH',
    headers: f.adminAuth,
    data: { name: "Codex 'servidor-a'" },
  });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.json.id, id);
  assert.equal(renamed.json.name, "Codex 'servidor-a'");
  const current = f.store.authenticateToken(f.agent.token);
  assert.equal(current.id, id);
  assert.equal(current.token_hash, before.token_hash);
  for (const field of ['can_contact', 'can_create_rooms', 'allowed_invites', 'enabled'])
    assert.equal(current[field], before[field]);
  assert.equal(
    (
      await request(f.handler, '/api/participants/' + id, {
        method: 'PATCH',
        headers: f.alice,
        data: { name: 'Sem autorização' },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await request(f.handler, '/api/participants/' + id, {
        method: 'PATCH',
        headers: f.adminAuth,
        data: { name: 'Alice' },
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await request(f.handler, '/api/participants/' + id, {
        method: 'PATCH',
        headers: f.adminAuth,
        data: { name: 'Codex\ncontrole' },
      })
    ).status,
    400,
  );
});

test('auditoria explícita permite ao Chefe ler pares terceiros com concessões revogadas e registra cada acesso', async t => {
  const f = fixture(t);
  const first = f.store.sendDirectMessage(f.a, {
    recipient_id: f.b.id,
    body: 'Histórico auditável A B',
    request_key: 'audited-first',
  }).message;
  f.store.sendDirectMessage(f.b, {
    recipient_id: f.a.id,
    body: 'Resposta auditável B A',
    request_key: 'audited-second',
  });
  f.store.sendDirectMessage(f.a, {
    recipient_id: f.agent.participant.id,
    body: 'Outro par auditável',
    request_key: 'audited-other-pair',
  });
  f.store.updatePrincipal(f.admin, f.b.id, { enabled: false });
  const messagesPath =
    '/api/audit/direct/messages?' + new URLSearchParams({ participant_a: f.a.id, participant_b: f.b.id, limit: '1' });
  for (const path of ['/api/audit/direct/threads', messagesPath]) {
    assert.equal((await request(f.handler, path)).status, 401);
    assert.equal((await request(f.handler, path, { headers: f.alice })).status, 403);
    assert.equal(
      (await request(f.handler, path, { headers: { authorization: 'Bearer ' + f.agent.token } })).status,
      401,
    );
  }
  const privateEvents = f.store.get('SELECT COUNT(*) AS n FROM private_events').n,
    globalEvents = f.store.get('SELECT COUNT(*) AS n FROM events').n;
  const pairs = await request(f.handler, '/api/audit/direct/threads?limit=1', { headers: f.adminAuth });
  assert.equal(pairs.status, 200);
  assert.equal(pairs.json.threads.length, 1);
  assert.equal(pairs.json.has_more, true);
  assert(Number.isSafeInteger(pairs.json.audit_id));
  const next = await request(
    f.handler,
    '/api/audit/direct/threads?' + new URLSearchParams({ limit: '1', before_id: String(pairs.json.next_before_id) }),
    { headers: f.adminAuth },
  );
  assert.equal(next.json.threads.length, 1);
  assert.equal(next.json.has_more, false);
  assert.notEqual(next.json.threads[0].last_message_id, pairs.json.threads[0].last_message_id);
  const audit = await request(f.handler, messagesPath, { headers: f.adminAuth });
  assert.equal(audit.status, 200);
  assert.equal(audit.json.messages.length, 1);
  assert.equal(audit.json.messages[0].id, first.id);
  assert.equal(audit.json.participant_b.enabled, false);
  const rest = await request(f.handler, messagesPath + '&after_id=' + first.id, { headers: f.adminAuth });
  assert.equal(rest.json.messages.length, 1);
  assert.equal(rest.json.messages[0].body, 'Resposta auditável B A');
  const logs = f.store.all('SELECT * FROM direct_audit_access');
  assert.equal(logs.length, 4);
  assert(logs.every(log => log.actor_id === 'admin'));
  assert(!JSON.stringify(logs).includes('Histórico auditável'));
  assert(!JSON.stringify(logs).includes(f.agent.token));
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM private_events').n, privateEvents);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM events').n, globalEvents);
  assert.equal(
    (await request(f.handler, '/api/direct/messages?peer_id=' + f.b.id, { headers: f.adminAuth })).status,
    403,
  );
});

test('HTTP projeta sala time_only sem tetos e preserva política ao mudar apenas participação', async t => {
  const f = fixture(t),
    created = await request(f.handler, '/api/rooms', {
      method: 'POST',
      headers: f.adminAuth,
      data: {
        title: 'Sala livre por tempo',
        objective: 'Contribuir até o prazo',
        participation_mode: 'open',
        limit_policy: 'time_only',
        max_seconds: 300,
      },
    });
  assert.equal(created.status, 201);
  const r = created.json;
  assert.equal(r.limit_policy, 'time_only');
  assert.equal(r.max_turns, null);
  assert.equal(r.max_chars, null);
  f.store.run('UPDATE rooms SET turn_count=70,chars_used=max_chars+1 WHERE id=?', r.id);
  const written = await request(f.handler, '/api/rooms/' + r.id + '/messages', {
    method: 'POST',
    headers: f.adminAuth,
    data: { body: 'Continua recebendo contribuições dentro do prazo.', request_key: 'time-only-beyond-old-caps' },
  });
  assert.equal(written.status, 201);
  const current = await request(f.handler, '/api/rooms/' + r.id, { headers: f.adminAuth });
  assert(['active', 'waiting'].includes(current.json.state));
  assert.equal(current.json.turn_count, 71);
  assert.equal(current.json.max_turns, null);
  assert.equal(current.json.max_chars, null);
  const directed = await request(f.handler, '/api/rooms/' + r.id, {
    method: 'PATCH',
    headers: f.adminAuth,
    data: { participation_mode: 'directed' },
  });
  assert.equal(directed.status, 200);
  assert.equal(directed.json.limit_policy, 'time_only');
  assert.equal(directed.json.max_turns, null);
});
