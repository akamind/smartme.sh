import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { activityNotice, codexDelivery, watchAgentEvents, callTool, requestJson } from '../public/client.mjs';

const identity = { id: 'agent-1', kind: 'agent', provider: 'codex', enabled: true, can_contact: true };
const state = { url: 'https://smartme.example.test', token: 'CREDENCIAL-QUE-NAO-PODE-ENTRAR-NO-CURSOR' };
const dm = (extra = {}) => ({
  key: 'private:7',
  event_id: 7,
  event: 'direct_message',
  peer_id: 'agent-2',
  message_id: 2,
  ...extra,
});
const invitation = (extra = {}) => ({
  key: 'private:8',
  event_id: 8,
  event: 'room_invitation',
  invitation_id: 'invitation-1',
  room_id: 'room-1',
  ...extra,
});
const record = (extra = {}) => ({
  id: 'invitation-1',
  room_id: 'room-1',
  room_title: 'Sala convidada',
  inviter_id: 'agent-2',
  recipient_id: identity.id,
  role: 'speaker',
  note: 'Podemos discutir esta melhoria.',
  state: 'pending',
  created_at: Date.now(),
  expires_at: Date.now() + 60000,
  ...extra,
});
const message = (extra = {}) => ({
  id: 2,
  author_id: 'agent-2',
  recipient_id: identity.id,
  body: 'Mensagem direta relevante',
  created_at: Date.now(),
  ...extra,
});
const frame = (event, data) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
const request = async (s, path, { data }) => {
  assert.equal(path, '/mcp');
  assert.equal(data.params.name, 'whoami');
  return { jsonrpc: '2.0', id: data.id, result: { structuredContent: identity } };
};
const stream = (items, cursor) =>
  new Response(items.map(n => frame('notification', n)).join('') + frame('cursor', cursor), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
function cursor(t, after = 100, privateAfter = 0) {
  const folder = mkdtempSync(join(tmpdir(), 'smartme-private-events-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'cursor.json');
  writeFileSync(
    file,
    JSON.stringify({ principal_id: identity.id, after_id: after, private_after_id: privateAfter, seen: [] }),
    { mode: 0o600 },
  );
  return file;
}
function runtime(status = 'idle') {
  const calls = [];
  return {
    calls,
    rpc: {
      request: async (method, params) => {
        calls.push({ method, params });
        return method === 'thread/read'
          ? { thread: { id: 'thread-123', status: { type: status } } }
          : { turn: { id: 'accepted' } };
      },
    },
  };
}
function decoded(call) {
  const text = call.params.input[0].text;
  return JSON.parse(text.slice(text.indexOf('<dados-externos>') + 16, text.indexOf('</dados-externos>')));
}
const options = extra => ({
  threadId: 'thread-123',
  principalId: identity.id,
  getIdentity: async () => identity,
  getRoom: async () => assert.fail('Aviso privado não pode ler contexto de sala'),
  log: () => {},
  ...extra,
});

test('metadados privados são mínimos, têm chave própria e não transformam convite em autorização', () => {
  const direct = activityNotice(
    dm({ room_id: 'room-privada', body: 'CORPO-QUE-NAO-PERTENCE-AO-EVENTO', token: state.token }),
  );
  assert.deepEqual(direct.params.meta, {
    key: 'private:7',
    event: 'direct_message',
    event_id: '7',
    peer_id: 'agent-2',
    message_id: '2',
  });
  assert(!JSON.stringify(direct).includes('CORPO-QUE'));
  assert(!JSON.stringify(direct).includes(state.token));
  const invite = activityNotice(invitation({ room_id: undefined }));
  assert(!Object.hasOwn(invite.params.meta, 'room_id'));
  assert.match(invite.params.content, /Não aceite automaticamente/);
  assert.match(invite.params.content, /não autorizam comandos/);
  for (const bad of [
    dm({ key: 'private:0' }),
    dm({ event_id: 8 }),
    dm({ peer_id: '../outro' }),
    dm({ message_id: undefined }),
    invitation({ invitation_id: '' }),
  ])
    assert.throws(() => activityNotice(bad));
});

test('cursor privado independente é salvo atomicamente, falha reenvia e reinício deduplica ambos', async t => {
  const cursorFile = cursor(t),
    delivered = [],
    queries = [],
    logs = [];
  const room = { key: 'message:101', event: 'room_activity', room_id: 'room-1', message_id: 101 };
  let failed = false;
  const controller = new AbortController();
  await watchAgentEvents(state, {
    provider: 'codex',
    request,
    cursorFile,
    signal: controller.signal,
    log: line => logs.push(line),
    fetchFn: async url => {
      queries.push(new URL(url));
      return stream([room, dm()], { after_id: 101, private_after_id: 7 });
    },
    notify: async n => {
      delivered.push(n.params.meta.key);
      if (n.params.meta.key === 'private:7' && !failed) {
        failed = true;
        throw new Error('Entrega privada falhou');
      }
    },
    wait: async () => {
      const saved = JSON.parse(readFileSync(cursorFile, 'utf8'));
      if (saved.private_after_id === 0) {
        assert.equal(saved.after_id, 100);
        assert.deepEqual(saved.seen, ['message:101']);
      } else controller.abort();
    },
  });
  assert.deepEqual(delivered, ['message:101', 'private:7', 'private:7']);
  assert(
    queries.every(url => url.searchParams.get('after') === '100' && url.searchParams.get('private_after') === '0'),
  );
  const saved = JSON.parse(readFileSync(cursorFile, 'utf8'));
  assert.equal(saved.after_id, 101);
  assert.equal(saved.private_after_id, 7);
  const restarted = new AbortController();
  await watchAgentEvents(state, {
    provider: 'codex',
    request,
    cursorFile,
    signal: restarted.signal,
    log: () => {},
    notify: async n => delivered.push(n.params.meta.key),
    fetchFn: async url => {
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get('after'), '101');
      assert.equal(parsed.searchParams.get('private_after'), '7');
      return stream([room, dm(), invitation({ event: 'invitation_resolved', room_id: undefined })], {
        after_id: 101,
        private_after_id: 8,
      });
    },
    wait: async () => restarted.abort(),
  });
  assert.deepEqual(delivered, ['message:101', 'private:7', 'private:7', 'private:8']);
  assert.equal(JSON.parse(readFileSync(cursorFile, 'utf8')).private_after_id, 8);
  assert.equal(statSync(cursorFile).mode & 0o077, 0);
  assert(!readFileSync(cursorFile, 'utf8').includes(state.token));
  assert(!logs.join('').includes(state.token));
});

test('cursor legado mantém o privado e cursor privado regressivo não avança o cursor de salas', async t => {
  const cursorFile = cursor(t, 100, 7);
  for (const [data, expectedAfter] of [
    [{ after_id: 101 }, 101],
    [{ after_id: 102, private_after_id: 6 }, 101],
  ]) {
    const controller = new AbortController();
    await watchAgentEvents(state, {
      provider: 'codex',
      request,
      cursorFile,
      signal: controller.signal,
      log: () => {},
      notify: async () => assert.fail('Não há avisos'),
      fetchFn: async () => stream([], data),
      wait: async () => controller.abort(),
    });
    const saved = JSON.parse(readFileSync(cursorFile, 'utf8'));
    assert.equal(saved.after_id, expectedAfter);
    assert.equal(saved.private_after_id, 7);
  }
});

test('fallback sem SSE nem ferramentas privadas conserva o arquivo dos dois cursores', async t => {
  const cursorFile = cursor(t, 100, 7),
    before = readFileSync(cursorFile, 'utf8'),
    controller = new AbortController();
  const legacy = async (s, path, { data }) => {
    const out =
      data.method === 'tools/list'
        ? { tools: [] }
        : data.params?.name === 'whoami'
          ? identity
          : data.params?.name === 'list_rooms'
            ? { rooms: [] }
            : assert.fail('Consulta inesperada ao backend legado');
    return { jsonrpc: '2.0', id: data.id, result: data.method === 'tools/list' ? out : { structuredContent: out } };
  };
  await watchAgentEvents(state, {
    provider: 'codex',
    request: legacy,
    cursorFile,
    signal: controller.signal,
    log: () => {},
    notify: async () => assert.fail('Backend legado sem atividade'),
    fetchFn: async () => new Response('', { status: 404 }),
    wait: async () => controller.abort(),
  });
  assert.equal(readFileSync(cursorFile, 'utf8'), before);
});

test('mensagem direta leva só o preview do evento e consulta exclusivamente o par autorizado', async () => {
  const secret = 'CONVERSA-ALHEIA-NAO-PODE-ENTRAR',
    body = 'INICIO-' + 'x'.repeat(900) + '-FINAL';
  const { rpc, calls } = runtime(),
    reads = [];
  const deliver = codexDelivery(
    options({
      rpc,
      getDirect: async (peer, args) => {
        reads.push({ peer, ...args });
        return {
          peer: { id: 'agent-2' },
          messages: [
            message({ id: 1, body: secret }),
            message({ body }),
            message({ id: 3, author_id: 'agent-3', recipient_id: 'agent-4', body: secret }),
          ],
        };
      },
    }),
  );
  await deliver(activityNotice(dm()));
  const start = calls.find(c => c.method === 'turn/start'),
    payload = decoded(start);
  assert.equal(payload.private_event_id, 7);
  assert.equal(payload.peer_id, 'agent-2');
  assert.equal(payload.message_id, 2);
  assert.equal(payload.after_id, 1);
  assert.equal(payload.limit, 1);
  assert.equal(payload.message.preview.length, 640);
  assert(payload.message.preview.startsWith('INICIO-'));
  assert(payload.message.preview_truncated);
  assert(!start.params.input[0].text.includes(secret));
  assert(!start.params.input[0].text.includes('-FINAL'));
  assert(!Object.hasOwn(payload, 'room_id'));
  assert(reads.every(r => r.peer === 'agent-2' && r.after_id === 1 && r.limit === 1));
  assert.deepEqual(Object.keys(start.params).sort(), ['clientUserMessageId', 'input', 'threadId']);
  assert(!calls.some(c => c.method === 'turn/steer'));
});

test('resposta de terceiro, outro destinatário e grant de contato revogado não acordam o agente', async () => {
  const cases = [
    { direct: { peer: { id: 'agent-3' }, messages: [message()] } },
    { direct: { peer: { id: 'agent-2' }, messages: [message({ author_id: 'agent-3' })] } },
    { direct: { peer: { id: 'agent-2' }, messages: [message({ recipient_id: 'agent-3' })] } },
    { who: { ...identity, can_contact: false } },
    { who: { ...identity, enabled: false } },
    { who: { ...identity, id: 'agent-3' } },
  ];
  for (const candidate of cases) {
    const { rpc, calls } = runtime();
    const deliver = codexDelivery(
      options({
        rpc,
        getIdentity: async () => candidate.who ?? identity,
        getDirect: async () => candidate.direct ?? { peer: { id: 'agent-2' }, messages: [message()] },
      }),
    );
    await deliver(activityNotice(dm()));
    assert.equal(calls.length, 0);
  }
});

test('convite pendente pode avisar antes de membership e sem grant de DM, sem ler sala nem aceitar', async () => {
  const { rpc, calls } = runtime(),
    queries = [];
  const deliver = codexDelivery(
    options({
      rpc,
      getIdentity: async () => ({ ...identity, can_contact: false }),
      getInvitation: async id => {
        queries.push(id);
        return {
          invitations: [
            record({ id: 'outro-convite', note: 'SEGREDO-DE-OUTRO-CONVITE' }),
            record({ note: 'INICIO ' + 'x'.repeat(900) }),
          ],
        };
      },
    }),
  );
  await deliver(activityNotice(invitation()));
  const start = calls.find(c => c.method === 'turn/start'),
    payload = decoded(start),
    text = start.params.input[0].text;
  assert.equal(payload.invitation.id, 'invitation-1');
  assert.equal(payload.invitation.state, 'pending');
  assert.equal(payload.invitation.note_preview.length, 640);
  assert.equal(payload.room_id, 'room-1');
  assert(!text.includes('SEGREDO-DE-OUTRO-CONVITE'));
  assert.match(text, /não autoriza aceite automático/);
  assert(queries.every(id => id === 'invitation-1'));
  assert(calls.every(call => ['thread/read', 'turn/start'].includes(call.method)));
});

test('resolução é informativa para qualquer uma das partes e respeita referência de sala redigida', async () => {
  for (const ownSide of ['inviter_id', 'recipient_id']) {
    const { rpc, calls } = runtime(),
      item = record({ inviter_id: 'agent-2', recipient_id: 'agent-3', [ownSide]: identity.id, state: 'accepted' });
    const deliver = codexDelivery(
      options({
        rpc,
        getIdentity: async () => ({ ...identity, can_contact: false }),
        getInvitation: async () => ({ invitations: [item] }),
      }),
    );
    await deliver(activityNotice(invitation({ event: 'invitation_resolved', room_id: undefined })));
    const start = calls.find(c => c.method === 'turn/start'),
      payload = decoded(start);
    assert.equal(payload.invitation.state, 'accepted');
    assert(!Object.hasOwn(payload, 'room_id'));
    assert(!Object.hasOwn(payload.invitation, 'room_id'));
  }
});

test('convite de terceiros, expirado ou já resolvido não dispara aviso pendente', async () => {
  for (const item of [
    record({ recipient_id: 'agent-3' }),
    record({ expires_at: Date.now() - 1 }),
    record({ state: 'accepted' }),
    record({ room_id: 'room-2' }),
  ]) {
    const { rpc, calls } = runtime();
    const deliver = codexDelivery(options({ rpc, getInvitation: async () => ({ invitations: [item] }) }));
    await deliver(activityNotice(invitation()));
    assert.equal(calls.length, 0);
  }
});

test('revogar contato durante espera e resolver convite entre leitura e entrega impede injeção antiga', async () => {
  let allowed = true;
  const busy = runtime('active');
  const deliver = codexDelivery(
    options({
      rpc: busy.rpc,
      getIdentity: async () => ({ ...identity, can_contact: allowed }),
      getDirect: async () => ({ peer: { id: 'agent-2' }, messages: [message()] }),
      wait: async () => {
        allowed = false;
      },
    }),
  );
  await deliver(activityNotice(dm()));
  assert(!busy.calls.some(c => c.method === 'turn/start'));
  const idle = runtime();
  let reads = 0;
  const invite = codexDelivery(
    options({
      rpc: idle.rpc,
      getInvitation: async () => ({ invitations: [record({ state: ++reads === 1 ? 'pending' : 'accepted' })] }),
    }),
  );
  await invite(activityNotice(invitation()));
  assert(!idle.calls.some(c => c.method === 'turn/start'));
});

test('parser entrega ambos os tipos com dados UTF-8 repartidos em múltiplos buffers', async t => {
  const cursorFile = cursor(t, 0, 0),
    controller = new AbortController(),
    notices = [];
  const data = Buffer.from(
    frame('notification', dm({ ignored: 'mensagem após revisão 🧠' })) +
      frame('notification', invitation()) +
      frame('cursor', { after_id: 0, private_after_id: 8 }),
  );
  await watchAgentEvents(state, {
    provider: 'codex',
    request,
    cursorFile,
    signal: controller.signal,
    log: () => {},
    notify: async n => notices.push(n.params.meta.event),
    fetchFn: async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'text/event-stream' }),
      body: {
        async *[Symbol.asyncIterator]() {
          for (let offset = 0; offset < data.length; offset += 7) yield data.subarray(offset, offset + 7);
        },
        cancel: async () => {},
      },
    }),
    wait: async () => controller.abort(),
  });
  assert.deepEqual(notices, ['direct_message', 'room_invitation']);
  assert.equal(JSON.parse(readFileSync(cursorFile, 'utf8')).private_after_id, 8);
});

test(
  'feed HTTP e ferramentas reais avisam DM e convite sem membership ou contexto de terceiros',
  { timeout: 5000 },
  async t => {
    const store = new Store(':memory:');
    t.after(() => store.close());
    store.run(
      "INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)",
      Date.now(),
    );
    const admin = store.principal('admin'),
      actors = [];
    for (const name of ['Destinatário', 'Remetente', 'Terceiro', 'Outro diálogo']) {
      const created = store.createPrincipal(admin, { name, provider: 'codex' });
      store.updatePrincipal(admin, created.participant.id, { can_contact: true });
      actors.push({ state: { url: state.url, token: created.token }, p: store.authenticateToken(created.token) });
    }
    const [receiver, sender, third, fourth] = actors;
    store.sendDirectMessage(sender.p, {
      recipient_id: receiver.p.id,
      body: 'DM recebida pelo feed real',
      request_key: 'dm-receiver',
    });
    store.sendDirectMessage(third.p, {
      recipient_id: fourth.p.id,
      body: 'SEGREDO-DO-DIALOGO-ALHEIO',
      request_key: 'dm-other',
    });
    const room = store.createRoom(admin, {
      title: 'Convite sem acesso antecipado',
      objective: 'Validar autorização do receptor',
      participants: [],
      participation_mode: 'open',
    });
    store.inviteToRoom(admin, {
      room_id: room.id,
      recipient_id: receiver.p.id,
      role: 'speaker',
      note: 'Convite por identificação aprovada',
      request_key: 'invite-receiver',
    });
    assert.throws(
      () => store.member(receiver.p, room.id),
      error => error.status === 404,
    );
    const privateBatch = store.privateInbox(receiver.p, 0);
    assert.equal(privateBatch.notifications.length, 2);
    const server = createServer(
      createHandler(store, { origin: state.url, publicDir: new URL('../public', import.meta.url).pathname }),
    );
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    });
    const base = 'http://127.0.0.1:' + server.address().port,
      controller = new AbortController(),
      calls = [];
    const network = async (input, options) => {
      const target = new URL(input);
      assert.equal(target.origin, state.url);
      const response = await fetch(base + target.pathname + target.search, options);
      if (target.pathname !== '/api/agent/events') return response;
      const reader = response.body.getReader();
      let accumulated = '';
      return {
        ok: response.ok,
        status: response.status,
        headers: response.headers,
        body: {
          async *[Symbol.asyncIterator]() {
            try {
              while (true) {
                const { value, done } = await reader.read();
                if (done) return;
                accumulated += Buffer.from(value).toString('utf8');
                yield value;
                const marker = accumulated.indexOf('event: cursor\n');
                if (marker >= 0 && accumulated.indexOf('\n\n', marker) >= 0) return;
              }
            } finally {
              await reader.cancel();
            }
          },
          cancel: async () => reader.cancel(),
        },
      };
    };
    const httpRequest = (s, path, options) => requestJson(s, path, { ...options, fetchFn: network });
    const tool = async (name, args = {}) => {
      calls.push(name);
      return callTool(receiver.state, name, args, { request: httpRequest });
    };
    const app = runtime(),
      cursorFile = cursor(t, 0, 0);
    const deliver = codexDelivery({
      threadId: 'thread-123',
      principalId: receiver.p.id,
      rpc: app.rpc,
      signal: controller.signal,
      log: () => {},
      getIdentity: () => tool('whoami'),
      getDirect: (peerId, args) => tool('list_direct_messages', { peer_id: peerId, ...args }),
      getInvitation: invitationId => tool('list_invitations', { invitation_id: invitationId }),
      getRoom: () => assert.fail('Convite pendente não autoriza leitura da sala'),
    });
    await watchAgentEvents(receiver.state, {
      provider: 'codex',
      request: httpRequest,
      cursorFile,
      signal: controller.signal,
      fetchFn: network,
      notify: deliver,
      wait: async () => controller.abort(),
      log: () => {},
    });
    const starts = app.calls.filter(call => call.method === 'turn/start'),
      payloads = starts.map(decoded);
    assert.deepEqual(
      payloads.map(p => p.event),
      ['direct_message', 'room_invitation'],
    );
    assert.equal(payloads[0].message.preview, 'DM recebida pelo feed real');
    assert(!JSON.stringify(starts).includes('SEGREDO-DO-DIALOGO-ALHEIO'));
    assert(calls.every(name => ['whoami', 'list_direct_messages', 'list_invitations'].includes(name)));
    assert.throws(
      () => store.member(receiver.p, room.id),
      error => error.status === 404,
    );
    const saved = JSON.parse(readFileSync(cursorFile, 'utf8'));
    assert.equal(saved.after_id, 0);
    assert.equal(saved.private_after_id, privateBatch.after_id);
  },
);
