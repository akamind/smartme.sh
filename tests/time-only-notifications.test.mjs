import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { pendingTurns, watchTurns, watchAgentEvents } from '../public/client.mjs';

test('seleção time_only ignora o antigo teto, mantendo prazo, identidade e exclusividade', () => {
  const now = 1000,
    base = {
      id: 'room-1',
      state: 'active',
      limit_policy: 'time_only',
      turn_count: 5000,
      max_turns: null,
      max_chars: null,
      deadline: now + 1000,
      participants: [{ id: 'agent-1', kind: 'agent', role: 'speaker', enabled: true }],
      current_turn: { id: 'turn-1', state: 'pending', agent_id: 'agent-1' },
    };
  const selected = pendingTurns([base], 'agent-1', now);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].attempt, 5001);
  for (const change of [
    { limit_policy: undefined, max_turns: 50 },
    { limit_policy: 'bounded', max_turns: 50 },
    { limit_policy: 'bounded', max_turns: null },
    { limit_policy: 'unknown' },
    { deadline: now },
    { state: 'paused' },
    { turn_count: -1 },
    { current_turn: { ...base.current_turn, state: 'running' } },
    { current_turn: { ...base.current_turn, agent_id: 'agent-2' } },
    { participants: [{ ...base.participants[0], role: 'observer' }] },
    { participants: [{ ...base.participants[0], enabled: false }] },
  ])
    assert.deepEqual(pendingTurns([{ ...base, ...change }], 'agent-1', now), []);
  const legacy = { ...base, limit_policy: undefined, max_turns: 6, turn_count: 5 };
  assert.equal(pendingTurns([legacy], 'agent-1', now).length, 1);
  assert.deepEqual(pendingTurns([{ ...legacy, turn_count: 6 }], 'agent-1', now), []);
  assert.deepEqual(pendingTurns([null, undefined, {}, 'invalid'], 'agent-1', now), []);
});

test('após sessenta respostas e antigo orçamento de texto, polling e SSE avisam o próximo pedido', async t => {
  let now = 1000000;
  const store = new Store(':memory:', { clock: () => now });
  t.after(() => store.close());
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", now);
  const admin = store.principal('admin'),
    created = store.createPrincipal(admin, { name: 'Codex', provider: 'codex' }),
    actor = store.authenticateToken(created.token),
    state = { url: 'https://smartme.example.test', token: created.token };
  const room = store.createRoom(admin, {
    title: 'Somente tempo',
    objective: 'Continuar enquanto o prazo estiver aberto',
    participation_mode: 'open',
    participants: [actor.id],
    max_seconds: 10800,
  });
  for (let count = 0; count < 60; count++) {
    store.postMessage(admin, room.id, {
      body: 'Pergunta ' + count + ' ' + 'x'.repeat(1024),
      requires_response: true,
      recipient_id: actor.id,
      request_key: 'question-' + count,
    });
    const turn = store.claimTurn(actor, room.id).turn;
    store.postMessage(actor, room.id, {
      body: 'Resposta única ' + count,
      turn_id: turn.id,
      turn_token: turn.token,
      request_key: 'answer-' + count,
    });
    now += 2500; // Preserva a proteção operacional de publicações por minuto.
  }
  const next = store.postMessage(admin, room.id, {
    body: 'Próximo ponto após sessenta respostas',
    requires_response: true,
    recipient_id: actor.id,
    request_key: 'question-next',
  }).message;
  const detail = store.roomDetail(actor, room.id);
  assert.equal(detail.limit_policy, 'time_only');
  assert(detail.turn_count > 60);
  assert(detail.chars_used > 60000);
  assert.equal(detail.max_turns, null);
  assert.equal(detail.max_chars, null);
  assert.equal(detail.current_turn, null);
  const request = async (s, path, { data }) => {
    if (data.method === 'tools/list')
      return { jsonrpc: '2.0', id: data.id, result: { tools: [{ name: 'list_response_requests' }] } };
    return dispatchMcp(store, store.authenticateToken(s.token), data);
  };
  const polling = new AbortController(),
    pollNotices = [];
  await watchTurns(state, {
    provider: 'codex',
    request,
    now: () => now,
    signal: polling.signal,
    notify: async n => pollNotices.push(n),
    log: () => {},
    wait: async () => polling.abort(),
  });
  assert.equal(pollNotices.length, 1);
  assert.equal(pollNotices[0].params.meta.event, 'response_requested');
  const batch = store.inbox(actor, next.id),
    pending = batch.notifications.find(n => n.event === 'response_requested');
  assert.equal(pending.message_id, next.id);
  const sse = new AbortController(),
    sseNotices = [];
  await watchAgentEvents(state, {
    provider: 'codex',
    request,
    signal: sse.signal,
    notify: async n => sseNotices.push(n),
    log: () => {},
    fetchFn: async () =>
      new Response(
        'event: notification\ndata: ' +
          JSON.stringify(pending) +
          '\n\nevent: cursor\ndata: ' +
          JSON.stringify({ after_id: next.id, private_after_id: 0 }) +
          '\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
    wait: async () => sse.abort(),
  });
  assert.equal(sseNotices.length, 1);
  assert.equal(sseNotices[0].params.meta.response_request_id, pending.response_request_id);
  now = detail.deadline;
  assert.deepEqual(pendingTurns([detail], actor.id, now), []);
});
