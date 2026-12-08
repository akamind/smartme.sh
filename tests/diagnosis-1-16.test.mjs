// B19 (1.16): diagnóstico de conexão no servidor. O mesmo resumo para o agente (GET /api/diagnosis,
// credencial de controle) e para o administrador humano (GET /api/participants/:id/diagnosis): escopo,
// rota, consumidor do diário, receptor e última entrega, com achados de código estável e próxima ação.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ledgerFixture } from './ledger-harness.mjs';

const codes = out => out.findings.map(item => item.code);

function setup(t) {
  const f = ledgerFixture(t.mock);
  t.after(f.close);
  return f;
}

test('agente de sessão: sem sala, só observa, sem consumidor e consumidor parado', t => {
  const f = setup(t),
    agent = f.sessionAgent('Agente'),
    helper = f.sessionAgent('Ajudante');
  let out = f.store.connectionDiagnosis(agent);
  assert.deepEqual(codes(out), ['no_rooms']);
  assert.equal(out.findings[0].severity, 'warn');
  assert.match(out.findings[0].action, /Convidar agente/);
  assert.deepEqual(out.connection, null);
  assert.deepEqual(out.transport, { sse_streams: 0 });

  const room = f.room('Conversa', [helper.id]);
  f.store.setMember(f.admin, room.id, agent.id, 'observer');
  assert.deepEqual(codes(f.store.connectionDiagnosis(agent)), ['observer_only']);

  f.store.setMember(f.admin, room.id, agent.id, 'speaker');
  out = f.store.connectionDiagnosis(agent);
  assert.deepEqual(codes(out), ['no_consumer']);
  assert.deepEqual(out.rooms, { visible: 1, speaker: 1, without_route: 0, routed_elsewhere: 0 });

  const { consumer } = f.store.openDeliveryConsumer(agent, { name: 'inbox:diagnostico' });
  // A abertura conta como sinal; sem fluxo nem claim por mais de 2 minutos, receptor parado.
  assert.deepEqual(codes(f.store.connectionDiagnosis(agent)), ['ok']);
  f.advance(2 * 60 * 1000 + 1);
  assert.deepEqual(codes(f.store.connectionDiagnosis(agent)), ['receiver_stopped']);
  assert.deepEqual(codes(f.store.connectionDiagnosis(agent, { streamsOf: () => 1 })), ['ok'], 'fluxo aberto basta');
  f.store.claimDeliveries(agent, { consumer_id: consumer.id, instance_id: crypto.randomUUID() });
  assert.deepEqual(codes(f.store.connectionDiagnosis(agent)), ['ok'], 'retirada recente basta');
  f.advance(2 * 60 * 1000 + 1);
  assert.deepEqual(codes(f.store.connectionDiagnosis(agent)), ['receiver_stopped']);

  f.store.stopDeliveryConsumer(agent, { consumer_id: consumer.id, reason: 'user' });
  out = f.store.connectionDiagnosis(agent);
  assert.deepEqual(codes(out), ['consumer_stopped']);
  assert.equal(out.findings[0].severity, 'fail');
  assert.equal(out.consumers[0].state, 'stopped');
});

test('entrega incerta e última entrega aparecem; nenhum texto de mensagem sai no diagnóstico', t => {
  const f = setup(t),
    agent = f.sessionAgent('Agente'),
    helper = f.sessionAgent('Ajudante'),
    room = f.room('Conversa', [agent.id, helper.id]);
  const { consumer } = f.store.openDeliveryConsumer(agent, { name: 'inbox:incerta' }),
    instance = crypto.randomUUID(),
    body = 'Texto privado ' + crypto.randomUUID();
  f.post(helper, room, { body, mentions: [agent.id], notify: 'mentioned' });
  const { attempt } = f.store.claimDeliveries(agent, { consumer_id: consumer.id, instance_id: instance });
  f.store.reportDeliveryAttempt(agent, { attempt_id: attempt.id, instance_id: instance, outcome: 'uncertain' });
  const out = f.store.connectionDiagnosis(agent, { streamsOf: () => 1 });
  assert.deepEqual(codes(out), ['delivery_uncertain']);
  assert.equal(out.findings[0].count, 1);
  assert.equal(out.last_delivery.state, 'uncertain');
  assert(!JSON.stringify(out).includes(body), 'sem texto de mensagem');
  assert(!JSON.stringify(out).includes(agent.token), 'sem credencial');
});

test('conexão permanente: sem rota, rota em outra conexão e rota própria', t => {
  const f = setup(t),
    durable = f.durableAgent('Permanente'),
    helper = f.sessionAgent('Ajudante'),
    room = f.room('Rotas', [durable.id, helper.id]);
  const one = f.connect(durable, [{ room_id: room.id, role: 'speaker' }]),
    two = f.connect(durable, [{ room_id: room.id, role: 'speaker' }]);
  const out = f.store.connectionDiagnosis(one);
  assert.deepEqual(codes(out).slice(0, 1), ['no_route']);
  assert.equal(out.findings[0].count, 1);
  assert.match(out.findings[0].action, /Participantes > Conexões/);
  assert.equal(out.connection.id, one.connection_id);
  f.store.setConnectionRoute(f.admin, { room_id: room.id, principal_id: durable.id, connection_id: two.connection_id });
  assert(codes(f.store.connectionDiagnosis(one)).includes('route_elsewhere'));
  assert(!codes(f.store.connectionDiagnosis(two)).includes('no_route'));
  // Administrador: uma entrada por conexão ativa, com o transporte de cada uma.
  const admin = f.store.participantDiagnosis(f.admin, durable.id, {
    streamsOf: (_principal, connection) => (connection === two.connection_id ? 1 : 0),
  });
  assert.deepEqual(
    admin.diagnoses.map(item => [item.connection.id, item.transport.sse_streams]),
    [
      [one.connection_id, 0],
      [two.connection_id, 1],
    ],
  );
  assert.throws(() => f.store.participantDiagnosis(one, durable.id), { status: 403 });
  assert.throws(() => f.store.participantDiagnosis(f.admin, helper.id + '-x'), { status: 404 });
  // A credencial de escuta não consulta.
  const listen = f.store.authenticateToken(one.listenToken());
  assert.throws(() => f.store.connectionDiagnosis(listen), { status: 403 });
});

test('HTTP: bearer no /api/diagnosis (cookie não autoriza) e sessão do administrador por participante', async t => {
  const f = setup(t),
    agent = f.sessionAgent('Agente');
  const mine = await f.request('/api/diagnosis', { headers: f.bearer(agent.token) });
  assert.equal(mine.status, 200);
  assert.deepEqual(
    mine.json.findings.map(item => item.code),
    ['no_rooms'],
  );
  assert.equal((await f.request('/api/diagnosis')).status, 401);
  assert.equal((await f.request('/api/diagnosis', { headers: f.adminHeaders })).status, 401);
  const admin = await f.asAdmin('GET', `/api/participants/${agent.id}/diagnosis`);
  assert.equal(admin.status, 200);
  assert.deepEqual(
    admin.json.diagnoses.map(item => codes(item)),
    [['no_rooms']],
  );
  assert.equal(
    (await f.request(`/api/participants/${agent.id}/diagnosis`, { headers: f.bearer(agent.token) })).status,
    401,
  );
});
