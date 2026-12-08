// 1.19: agente que caiu aparece offline, e identidade de sessão parada há 24 h se encerra sozinha.
// O canal de eventos aberto conta como atividade (gravada no máximo uma vez por minuto); o primeiro canal
// aberto e o último fechado avisam o painel (evento participants).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { secret } from '../src/errors.mjs';
import { createAgentStreams } from '../src/http/agent-streams.mjs';
import { panel, room, json } from './panel-harness.mjs';

// Prazo de Store.endIdleSessions (src/store/sessions.mjs, que só a fachada importa).
const sessionIdleMs = 24 * 3600 * 1000;

function fixture() {
  let now = Date.UTC(2026, 11, 3, 12);
  const store = new Store(':memory:', { clock: () => now, log: null });
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", now);
  const admin = store.principal('admin');
  const join = name => {
    const token = secret(),
      request = store.requestJoin(token, { name, provider: 'codex', session_id: randomUUID() }, '192.0.2.10');
    store.decideJoin(admin, request.id, { action: 'approve' });
    return { token, p: store.authenticateToken(token) };
  };
  return { store, admin, join, advance: ms => (now += ms), now: () => now };
}

test('identidade de sessão parada há 24 h se encerra; atividade recente, permanente e pessoa ficam', () => {
  const f = fixture(),
    idle = f.join('Codex parado'),
    listening = f.join('Codex escutando'),
    durable = f.store.createPrincipal(f.admin, { name: 'Permanente', provider: 'codex', identity_mode: 'durable' });
  f.advance(sessionIdleMs - 60000);
  f.store.touchActivity(listening.p.id, f.now());
  f.advance(60001);
  assert.equal(f.store.endIdleSessions(f.now()), 1);
  assert.throws(() => f.store.authenticateToken(idle.token), { status: 401 });
  assert.equal(f.store.authenticateToken(listening.token).id, listening.p.id);
  assert.equal(f.store.principal(durable.participant?.id ?? durable.id).enabled, 1);
  assert.equal(f.store.principal('admin').enabled, 1);
  const audit = f.store.get("SELECT * FROM admin_audit WHERE action='close_session' AND target_id=?", idle.p.id);
  assert.ok(audit, 'auditoria do encerramento');
  assert.match(String(audit.details ?? audit.detail ?? ''), /"idle":true/);
  // Nada mais a encerrar: a segunda passada não mexe em ninguém; a poda (retention) não encerra sessão.
  assert.equal(f.store.endIdleSessions(f.now()), 0);
  f.advance(sessionIdleMs);
  assert.equal(f.store.retention({ now: f.now() }).sessions_idle_ended, undefined);
  assert.equal(f.store.authenticateToken(listening.token).id, listening.p.id);
});

test('canal de eventos: sinal grava atividade no máximo uma vez por minuto; abrir e fechar avisam o painel', () => {
  let now = 1000;
  const touched = [],
    events = [];
  const streams = createAgentStreams(
    { touchActivity: (id, at) => touched.push([id, at]), event: (room, type) => events.push(type) },
    { clock: () => now },
  );
  const set = streams.open('agent-1');
  assert.deepEqual(events, ['participants'], 'primeiro canal aberto');
  set.add({});
  assert.equal(streams.open('agent-1'), set);
  assert.deepEqual(events, ['participants'], 'segundo canal não repete o aviso');
  streams.markSignal('agent-1');
  now += 30000;
  streams.markSignal('agent-1');
  now += 30000;
  streams.markSignal('agent-1');
  assert.deepEqual(touched, [
    ['agent-1', 1000],
    ['agent-1', 61000],
  ]);
  set.clear();
  streams.release('agent-1', set);
  assert.deepEqual(events, ['participants', 'participants'], 'último canal fechado');
});

test('canal de eventos: com a base já fechada (desligamento), fechar o fluxo e o sinal não gravam nada', () => {
  let now = 1000;
  const store = {
    closed: false,
    touchActivity: () => assert.fail('touchActivity com a base fechada'),
    event: () => {},
  };
  const streams = createAgentStreams(store, { clock: () => now });
  const set = streams.open('agent-1');
  store.closed = true;
  store.event = () => assert.fail('event com a base fechada');
  now += 120000;
  streams.markSignal('agent-1');
  streams.release('agent-1', set);
  assert.equal(streams.streamsOf('agent-1'), 0, 'o registro do agente sai mesmo assim');
});

test('painel: agente com o canal fechado fica offline na lista da sala; com o canal aberto, verde', async t => {
  const agent = state => ({
    id: 'codex',
    name: 'Codex',
    kind: 'agent',
    role: 'speaker',
    enabled: true,
    provider: 'codex',
    runtime: state,
  });
  let runtime = {
    mcp_last_seen_at: Date.now() - 1000,
    sse: { connected: false, connections: 0, last_signal_at: Date.now() - 5000 },
  };
  const view = await panel(t, {
    routes: {
      'GET /api/participants': () => json(200, { participants: [agent(runtime)] }),
      'GET /api/rooms/room-1': () => json(200, room()),
    },
  });
  await view.run('refresh()');
  assert.match(view.$('participant-list').innerHTML, /class="dot offline"[^>]*title="Offline · visto por último em/);
  runtime = { mcp_last_seen_at: null, sse: { connected: true, connections: 1, last_signal_at: Date.now() } };
  // Sem aviso do servidor, o refresh não relê a presença.
  const reads = () => view.calls.filter(call => call.method === 'GET' && call.path === '/api/participants').length;
  const before = reads();
  await view.run('refresh()');
  assert.equal(reads(), before);
  assert.match(view.$('participant-list').innerHTML, /dot offline/);
  // O aviso participants (canal do agente abriu) faz o próximo refresh reler.
  view.run('noteRoomEvent({ data: JSON.stringify({ type: "participants" }) })');
  await view.run('refresh()');
  assert.equal(reads(), before + 1);
  assert.doesNotMatch(view.$('participant-list').innerHTML, /dot offline/);
  assert.match(view.$('participant-list').innerHTML, /class="dot green"/);
  // Cliente só MCP: online até 10 min depois do último acesso, offline depois.
  assert.equal(
    view.run(
      'agentOnline({ mcp_last_seen_at: Date.now() - 9 * 60000, sse: { connected: false, last_signal_at: null } })',
    ),
    true,
  );
  assert.equal(
    view.run(
      'agentOnline({ mcp_last_seen_at: Date.now() - 11 * 60000, sse: { connected: false, last_signal_at: null } })',
    ),
    false,
  );
  assert.equal(view.run('agentOnline(null)'), null);
});
