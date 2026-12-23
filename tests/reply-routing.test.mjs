import test from 'node:test';
import assert from 'node:assert/strict';
import { ledgerSetup } from './ledger-harness.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { ledgerNotice, prepareExternalDelivery } from '../connector/notices.mjs';

const events = (f, consumer, p) => f.claim(consumer, p).attempt?.items.map(i => [i.event, i.message_id]) ?? [];

test('Resposta direta segue a conexão autora ainda autorizada mesmo após trocar a rota', t => {
  const f = ledgerSetup(t);
  const d = f.durableAgent('Permanente');
  f.store.setMember(f.admin, f.free.id, d.id, 'speaker');
  const scope = [{ room_id: f.free.id, role: 'speaker' }];
  const orig = f.connect(d, scope),
    other = f.connect(d, scope);
  const route = x =>
    f.store.setConnectionRoute(f.admin, {
      room_id: f.free.id,
      principal_id: d.id,
      connection_id: x.connection_id,
    });
  route(orig);
  const c1 = f.open(orig),
    c2 = f.open(other);
  const m = f.post(orig, f.free).message.id;
  route(other);
  const reply = f.post(f.helper, f.free, { reply_to: m }).message.id;
  const activity = p => f.store.activity(p, m).notifications;
  assert.deepEqual(activity(orig), [{ id: reply, room_id: f.free.id, event: 'mention', in_reply_to: m }]);
  assert.deepEqual(activity(other), []);
  assert.deepEqual(events(f, c2, other), [], 'a rota nova não herda resposta alheia');
  assert.deepEqual(events(f, c1, orig), [['mention', reply]], 'faltou a menção à autora');
});

test('Resposta com menção explícita é nova chamada: só a conexão da rota recebe', t => {
  const f = ledgerSetup(t);
  const d = f.durableAgent('Permanente');
  f.store.setMember(f.admin, f.free.id, d.id, 'speaker');
  const scope = [{ room_id: f.free.id, role: 'speaker' }];
  const orig = f.connect(d, scope),
    other = f.connect(d, scope);
  const route = x =>
    f.store.setConnectionRoute(f.admin, {
      room_id: f.free.id,
      principal_id: d.id,
      connection_id: x?.connection_id ?? null,
    });
  route(orig);
  const c1 = f.open(orig),
    c2 = f.open(other);
  const m = f.post(orig, f.free).message.id;
  route(other);
  const reply = f.post(f.helper, f.free, { reply_to: m, mentions: [d.id] }).message.id;
  assert.deepEqual(events(f, c2, other), [['mention', reply]]);
  assert.deepEqual(events(f, c1, orig), [], 'a autora fora da rota não recebe a mesma chamada');
  // Sem rota na sala não há quem atenda a nova chamada: a menção não pode tirar o aviso da autora.
  route(null);
  const unrouted = f.post(f.helper, f.free, { reply_to: m, mentions: [d.id] }).message.id;
  assert.deepEqual(events(f, c1, orig), [['mention', unrouted]]);
});

test('Mudar a sala para bounded preserva o silêncio de uma resposta já enviada com notify=none', t => {
  const f = ledgerSetup(t);
  const c = f.open();
  const q = f.post(f.agent, f.free, { requires_response: true, mentions: [f.helper.id] }).message;
  f.post(f.helper, f.free, { reply_to: q.id, notify: 'none' });
  assert.equal(f.store.replies(f.agent, 0).replies.length, 0);
  f.store.configureRoom(f.admin, f.free.id, { limit_policy: 'bounded' });
  assert.deepEqual(
    { listadas: f.store.replies(f.agent, 0).replies.length, avisos: events(f, c, f.agent) },
    { listadas: 0, avisos: [] },
  );
});

test('Mudar o modo da sala preserva o reenvio idêntico de uma pergunta por mentions', t => {
  const f = ledgerSetup(t);
  const draft = {
    request_key: 'reenvio-entre-modos',
    body: 'Veja o plano',
    requires_response: true,
    mentions: [f.helper.id],
  };
  const q = f.post(f.agent, f.free, draft).message;
  const timed = { ...draft, request_key: 'com-prazo', respond_within_seconds: 60 };
  const original = f.post(f.agent, f.free, timed);
  f.store.configureRoom(f.admin, f.free.id, { limit_policy: 'bounded' });
  const repeated = f.post(f.agent, f.free, draft);
  assert.equal(repeated.duplicate, true);
  const retry = f.post(f.agent, f.free, timed);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.response_requests[0].id, original.response_requests[0].id);
  assert.equal(retry.response_requests[0].state, 'dismissed');
  assert.throws(() => f.post(f.agent, f.free, { ...timed, respond_within_seconds: 61 }), { status: 409 });
  assert.equal(repeated.message.id, q.id);
  assert.throws(() => f.post(f.agent, f.free, { ...draft, body: 'Mudou o texto' }), { status: 409 });
});

test('encaminhar uma pergunta ainda devolve à origem o resultado da etapa', t => {
  const f = ledgerSetup(t);
  const third = f.sessionAgent('Consultor');
  f.store.setMember(f.admin, f.free.id, third.id, 'speaker');
  const c = f.open(f.agent, { filters: { events: ['consultation_result', 'request_outcome'] } });
  const q = f.post(f.agent, f.free, { mentions: [f.helper.id], requires_response: true }).message;
  const m = f.post(f.helper, f.free, {
    reply_to: q.id,
    mentions: [third.id],
    requires_response: true,
    notify: 'room',
  }).message;
  const state = f.store.get('SELECT state,reply_message_id FROM response_requests WHERE message_id=?', q.id);
  assert.equal(state.state, 'resolved');
  assert.equal(state.reply_message_id, m.id);
  assert.deepEqual(events(f, c, f.agent), [['consultation_result', m.id]]);
});

test('notify=mentioned inclui o autor implícito de uma pergunta assim como o de uma mensagem', t => {
  const f = ledgerSetup(t);
  const c = f.open();
  const q = f.post(f.agent, f.free, { mentions: [f.helper.id], requires_response: true }).message;
  const m = f.post(f.helper, f.free, { reply_to: q.id, notify: 'mentioned' }).message;
  assert.deepEqual(events(f, c, f.agent), [['consultation_result', m.id]]);
});

test('pergunta devolvida ao mesmo autor produz uma única chamada e não um aviso duplicado', t => {
  const f = ledgerSetup(t),
    c = f.open();
  const q = f.post(f.agent, f.free, { mentions: [f.helper.id], requires_response: true }).message;
  const m = f.post(f.helper, f.free, { reply_to: q.id, mentions: [f.agent.id], requires_response: true }).message;
  assert.deepEqual(events(f, c, f.agent), [['response_requested', m.id]]);
});

test('mudança para o modo dirigido mantém menções estáveis e silêncio de mensagens comuns', t => {
  const f = ledgerSetup(t),
    c = f.open();
  f.post(f.helper, f.free, { body: '@Agente, apenas registro', notify: 'none' });
  const m = f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' }).message;
  f.store.configureRoom(f.admin, f.free.id, { participation_mode: 'directed' });
  assert.deepEqual(events(f, c, f.agent), [['mention', m.id]]);
});

test('envio anterior à retirada da sala não habilita reenvio após a retirada', t => {
  const f = ledgerSetup(t);
  const draft = { body: 'Uma pergunta', request_key: 'repetir', mentions: [f.helper.id], requires_response: true };
  f.post(f.agent, f.free, draft);
  f.store.configureRoom(f.admin, f.free.id, { limit_policy: 'bounded' });
  f.store.setMember(f.admin, f.free.id, f.agent.id, 'removed');
  assert.throws(() => f.post(f.agent, f.free, draft), { status: 404 });
});

test('Conversão para permanente: a resposta a uma mensagem anterior segue a rota, sem conexão autora', t => {
  const f = ledgerSetup(t);
  const s = f.sessionAgent('Convertida');
  f.store.setMember(f.admin, f.free.id, s.id, 'speaker');
  const old = f.post(s, f.free).message.id,
    question = f.post(s, f.free, { mentions: [f.helper.id], requires_response: true }).message.id;
  f.store.updatePrincipal(f.admin, s.id, { identity_mode: 'durable' });
  const scope = [{ room_id: f.free.id, role: 'speaker' }];
  const routed = f.connect({ id: s.id }, scope),
    other = f.connect({ id: s.id }, scope);
  f.store.setConnectionRoute(f.admin, {
    room_id: f.free.id,
    principal_id: s.id,
    connection_id: routed.connection_id,
  });
  const c1 = f.open(routed),
    c2 = f.open(other);
  const inRoom = f.post(f.helper, f.free, { reply_to: old }).message.id,
    mentioned = f.post(f.helper, f.free, { reply_to: old, notify: 'mentioned' }).message.id;
  // in_reply_to prova ao receptor que a resposta foi dirigida a esta conexão, mesmo se a rota mudar.
  assert.deepEqual(f.store.activity(routed, question).notifications, [
    { id: inRoom, room_id: f.free.id, event: 'mention', in_reply_to: old },
    { id: mentioned, room_id: f.free.id, event: 'mention', in_reply_to: old },
  ]);
  assert.deepEqual(events(f, c1, routed), [
    ['mention', inRoom],
    ['mention', mentioned],
  ]);
  assert.deepEqual(events(f, c2, other), [], 'a conexão fora da rota não recebe');
  // Uma pergunta anterior à conversão também: sem conexão autora, não há consultation_result.
  const answer = f.post(f.helper, f.free, { reply_to: question, notify: 'mentioned' }).message.id;
  assert.deepEqual(f.store.activity(routed, mentioned).notifications, [
    { id: answer, room_id: f.free.id, event: 'mention', in_reply_to: question },
  ]);
});

for (const [how, detach] of [
  ['encerrada', (f, c) => f.store.revokeConnection(f.admin, c.connection_id)],
  [
    'sem a sala no escopo',
    (f, c) => f.store.setConnectionRoom(f.admin, c.connection_id, { room_id: f.free.id, role: null }),
  ],
])
  test('Conexão autora ' + how + ': a resposta sem menção passa à rota, e só a ela', t => {
    const f = ledgerSetup(t);
    const d = f.durableAgent('Permanente');
    f.store.setMember(f.admin, f.free.id, d.id, 'speaker');
    const scope = [{ room_id: f.free.id, role: 'speaker' }];
    const author = f.connect(d, scope),
      routed = f.connect(d, scope),
      other = f.connect(d, scope);
    f.store.setConnectionRoute(f.admin, {
      room_id: f.free.id,
      principal_id: d.id,
      connection_id: routed.connection_id,
    });
    const message = f.post(author, f.free).message.id,
      question = f.post(author, f.free, { mentions: [f.helper.id], requires_response: true }).message.id;
    const c1 = f.open(routed),
      c2 = f.open(other);
    // Com a autora ainda na sala, a resposta é dela: a rota não recebe nada.
    f.post(f.helper, f.free, { reply_to: message });
    assert.deepEqual(events(f, c1, routed), []);
    detach(f, author);
    const replies = [
      { reply_to: message },
      { reply_to: message, notify: 'mentioned' },
      { reply_to: question, notify: 'mentioned' },
    ].map(draft => f.post(f.helper, f.free, draft).message.id);
    f.post(f.helper, f.free, { reply_to: message, notify: 'none' });
    assert.deepEqual(
      events(f, c1, routed),
      replies.map(id => ['mention', id]),
    );
    assert.deepEqual(events(f, c2, other), [], 'a conexão fora da rota não recebe');
    assert.deepEqual(f.store.replies(routed, 0).replies, [], 'a consulta continua da conexão autora');
  });

test('quem pergunta recebe a resposta que consulta um terceiro, venha ou não do destinatário do pedido', t => {
  const f = ledgerSetup(t);
  const third = f.sessionAgent('Terceiro'),
    fourth = f.sessionAgent('Quarto');
  for (const x of [third, fourth]) f.store.setMember(f.admin, f.free.id, x.id, 'speaker');
  const c = f.open();
  const q = f.post(f.agent, f.free, { mentions: [f.helper.id], requires_response: true }).message;
  const ask = { reply_to: q.id, notify: 'mentioned', mentions: [fourth.id], requires_response: true };
  const outsider = f.post(third, f.free, ask).message.id;
  const answer = f.post(f.helper, f.free, { reply_to: q.id, notify: 'mentioned' }).message.id;
  const followUp = f.post(f.helper, f.free, ask).message.id;
  assert.deepEqual(events(f, c, f.agent), [
    ['consultation_result', outsider],
    ['consultation_result', answer],
    ['consultation_result', followUp],
  ]);
});

test('sala por turnos: a resposta que passa a pergunta adiante não vira resultado para quem perguntou', t => {
  const f = ledgerSetup(t);
  const third = f.sessionAgent('Terceiro');
  const room = f.room('Por turnos', [f.agent.id, f.helper.id, third.id], {
    limit_policy: 'bounded',
    participation_mode: 'directed',
    room_type: 'temporary',
  });
  f.post(f.admin, room, { requires_response: true, recipient_id: f.agent.id });
  const pass = (from, to) => {
    const { turn } = f.store.claimTurn(from, room.id, {});
    return f.post(from, room, {
      turn_id: turn.id,
      turn_token: turn.token,
      kind: 'question',
      requires_response: true,
      recipient_id: to.id,
    }).message;
  };
  const q = pass(f.agent, f.helper),
    forwarded = pass(f.helper, third);
  assert.equal(forwarded.reply_to, q.id);
  assert.deepEqual(f.store.replies(f.agent, 0).replies, []);
});

// Duas conexões da mesma identidade na sala, com a rota em `a`. O destino de uma resposta é decidido
// quando ela é escrita: a ordem em que as conexões leem e as trocas posteriores não o mudam.
function twoConnections(t) {
  const f = ledgerSetup(t);
  const d = f.durableAgent('Permanente');
  f.store.setMember(f.admin, f.free.id, d.id, 'speaker');
  const scope = [{ room_id: f.free.id, role: 'speaker' }];
  const a = f.connect(d, scope),
    b = f.connect(d, scope);
  const route = x =>
    f.store.setConnectionRoute(f.admin, {
      room_id: f.free.id,
      principal_id: d.id,
      connection_id: x?.connection_id ?? null,
    });
  route(a);
  const reply = draft => f.post(f.helper, f.free, draft).message.id;
  // Assume o que houver e relata o aceite, como um receptor de verdade.
  const take = (consumer, p) => {
    const { attempt } = f.claim(consumer, p);
    if (!attempt) return [];
    f.report(attempt, 'accepted', { evidence: 'local_write' }, p);
    return attempt.items.map(i => [i.event, i.message_id]);
  };
  return { ...f, d, a, b, route, reply, take };
}
const eligible = async (f, p, item) =>
  (
    await prepareExternalDelivery({}, ledgerNotice(item, f.store.whoami(p)), {
      request: async (_state, _path, { data }) => dispatchMcp(f.store, p, data),
      principalId: p.id,
      now: f.now,
    })
  ).eligible;

test('Resposta com menção: quem lê primeiro não muda o destino depois da troca de rota', async t => {
  const f = twoConnections(t);
  const ca = f.open(f.a),
    cb = f.open(f.b);
  const m = f.post(f.a, f.free).message.id;
  // B avança o cursor com a rota ainda em A; a rota muda antes de A ler.
  const first = f.reply({ reply_to: m, mentions: [f.d.id], notify: 'mentioned' });
  assert.deepEqual(f.take(cb, f.b), []);
  f.route(f.b);
  const { attempt } = f.claim(ca, f.a);
  assert.deepEqual(
    attempt?.items.map(i => i.message_id),
    [first],
    'a menção não se perde',
  );
  assert.equal(await eligible(f, f.a, attempt.items[0]), true, 'o receptor de A aceita o aviso fora da rota atual');
  f.report(attempt, 'accepted', { evidence: 'local_write' }, f.a);
  assert.deepEqual(f.take(cb, f.b), []);
  // Já aceita por B, a menção não volta a ser oferecida a A, que ainda não tinha lido.
  const second = f.reply({ reply_to: m, mentions: [f.d.id], notify: 'mentioned' });
  assert.deepEqual(f.take(cb, f.b), [['mention', second]]);
  f.route(f.a);
  assert.deepEqual(f.take(ca, f.a), []);
});

for (const question of [false, true])
  test(
    'Encerrar a conexão autora não repete na rota nova a resposta que ela já aceitou: ' +
      (question ? 'pergunta' : 'mensagem'),
    t => {
      const f = twoConnections(t);
      const ca = f.open(f.a),
        cb = f.open(f.b);
      const m = f.post(f.a, f.free, question ? { mentions: [f.helper.id], requires_response: true } : {}).message.id;
      const old = f.reply({ reply_to: m });
      assert.deepEqual(f.take(ca, f.a), [[question ? 'consultation_result' : 'mention', old]]);
      f.route(f.b);
      f.store.revokeConnection(f.admin, f.a.connection_id);
      const next = f.reply({ reply_to: m });
      assert.deepEqual(f.take(cb, f.b), [['mention', next]], 'só a resposta escrita depois do encerramento');
    },
  );

test('A autora que volta ao escopo não recebe de novo a resposta que já foi para a rota', t => {
  const f = twoConnections(t);
  const question = f.post(f.a, f.free, { mentions: [f.helper.id], requires_response: true }).message.id;
  const ca = f.open(f.a),
    cb = f.open(f.b);
  f.route(f.b);
  f.store.setConnectionRoom(f.admin, f.a.connection_id, { room_id: f.free.id, role: null });
  const answer = f.reply({ reply_to: question });
  f.store.setConnectionRoom(f.admin, f.a.connection_id, { room_id: f.free.id, role: 'speaker' });
  assert.deepEqual(f.take(ca, f.a), []);
  assert.deepEqual(f.store.replies(f.a, 0).replies, []);
  assert.deepEqual(f.take(cb, f.b), [['mention', answer]]);
});

test('Resposta com menção sem rota na sala fica com a autora, mesmo se uma rota surgir antes da leitura', t => {
  const f = twoConnections(t);
  const ca = f.open(f.a),
    cb = f.open(f.b);
  const m = f.post(f.a, f.free).message.id;
  f.route(null);
  const answer = f.reply({ reply_to: m, mentions: [f.d.id], notify: 'mentioned' });
  f.store.deliveryStreamState(f.a, ca.id);
  f.route(f.b);
  assert.deepEqual(f.take(cb, f.b), []);
  assert.deepEqual(f.take(ca, f.a), [['mention', answer]]);
});

test('Respostas gravadas antes da 1.40, sem destino, seguem a regra anterior', t => {
  const f = twoConnections(t);
  const ca = f.open(f.a),
    cb = f.open(f.b);
  const m = f.post(f.a, f.free).message.id;
  f.route(f.b);
  const plain = f.reply({ reply_to: m }),
    called = f.reply({ reply_to: m, mentions: [f.d.id] });
  f.store.run('DELETE FROM reply_targets');
  assert.deepEqual(f.take(ca, f.a), [['mention', plain]], 'sem menção, a conexão autora');
  assert.deepEqual(f.take(cb, f.b), [['mention', called]], 'com menção, a rota');
  // Encerrada a autora, a resposta antiga continua dela: a rota não a recria.
  const late = f.reply({ reply_to: m });
  f.store.run('DELETE FROM reply_targets');
  f.store.revokeConnection(f.admin, f.a.connection_id);
  assert.deepEqual(f.take(cb, f.b), [], 'resposta ' + late + ' recriada na rota');
});

test('Sem autora nem rota na publicação, a resposta espera a rota que vier', t => {
  const f = twoConnections(t);
  const m = f.post(f.a, f.free).message.id;
  const cb = f.open(f.b);
  f.route(null);
  f.store.revokeConnection(f.admin, f.a.connection_id);
  const answer = f.reply({ reply_to: m });
  f.route(f.b);
  assert.deepEqual(f.take(cb, f.b), [['mention', answer]]);
});

// Encerrada, a conexão de destino não recebe mais nada. O aviso só passa à rota quando o diário de
// entregas prova que não chegou a ela; na dúvida, fica como está, para não se repetir.
const uncertain = (f, consumer) => f.claim(consumer, f.a);
const later = (f, consumer) => {
  const { attempt } = f.claim(consumer, f.a);
  f.report(attempt, 'not_sent', { error_code: 'runtime_unavailable' }, f.a);
};
for (const [name, received, before] of [
  ['o consumidor não chegou à mensagem', true, () => {}],
  ['a entrega estava na fila', true, (f, c) => f.store.deliveryStreamState(f.a, c.id)],
  ['a entrega esperava nova tentativa', true, later],
  ['o aviso foi aceito', false, (f, c) => f.take(c, f.a)],
  ['o envio ficou incerto', false, uncertain],
  ['outro consumidor da conexão aceitou', false, f => f.take(f.open(f.a, { name: 'outro', start: 'cursor' }), f.a)],
  [
    'o consumidor já estava parado',
    false,
    (f, c) => f.store.stopDeliveryConsumer(f.a, { consumer_id: c.id, reason: 'user' }),
  ],
  ['o filtro do consumidor excluía o aviso', false, null],
])
  for (const routed of ['antes', 'depois'])
    test(`Conexão encerrada, rota trocada ${routed}: ${name}`, async t => {
      const f = twoConnections(t);
      const ca = f.open(f.a, before ? {} : { filters: { events: ['response_requested'] } }),
        cb = f.open(f.b);
      const m = f.post(f.a, f.free).message.id;
      const answer = f.reply({ reply_to: m, mentions: [f.d.id], notify: 'mentioned' });
      if (before) before(f, ca);
      else f.store.deliveryStreamState(f.a, ca.id);
      if (routed === 'antes') f.route(f.b);
      f.store.revokeConnection(f.admin, f.a.connection_id);
      if (routed === 'depois') f.route(f.b);
      const { attempt } = f.claim(cb, f.b);
      assert.deepEqual(attempt?.items.map(i => [i.event, i.message_id]) ?? [], received ? [['mention', answer]] : []);
      if (received) assert.equal(await eligible(f, f.b, attempt.items[0]), true);
    });

test('Conexão encerrada que nunca usou o diário: sem prova, o aviso não passa à rota', t => {
  const f = twoConnections(t);
  const cb = f.open(f.b);
  const m = f.post(f.a, f.free).message.id;
  f.reply({ reply_to: m, mentions: [f.d.id], notify: 'mentioned' });
  f.store.revokeConnection(f.admin, f.a.connection_id);
  f.route(f.b);
  assert.deepEqual(f.take(cb, f.b), []);
});

for (const routed of ['antes', 'depois'])
  test(`O aviso que passa à rota, trocada ${routed}, tem um destino só: outra troca não o repete`, t => {
    const f = twoConnections(t);
    const third = f.connect(f.d, [{ room_id: f.free.id, role: 'speaker' }]);
    f.open(f.a);
    const cb = f.open(f.b),
      cc = f.open(third);
    const m = f.post(f.a, f.free).message.id;
    const answer = f.reply({ reply_to: m, mentions: [f.d.id], notify: 'mentioned' });
    if (routed === 'antes') f.route(f.b);
    f.store.revokeConnection(f.admin, f.a.connection_id);
    if (routed === 'depois') f.route(f.b);
    assert.deepEqual(f.take(cb, f.b), [['mention', answer]]);
    f.route(third);
    assert.deepEqual(f.take(cc, third), []);
  });

// Ninguém podia receber na publicação. A primeira conexão que voltar a poder fica com o aviso, na mesma
// transação que lhe devolve a sala: trocar a rota depois não o leva a outra nem o repete.
for (const lost of ['observer', null])
  for (const called of [false, true])
    for (const readFirst of [false, true])
      test(`Rota que recupera a fala (${lost ?? 'fora do escopo'}, ${called ? 'com' : 'sem'} menção, lida ${readFirst ? 'antes' : 'depois'} da troca): um aviso, nela`, t => {
        const f = twoConnections(t);
        const third = f.connect(f.d, [{ room_id: f.free.id, role: 'speaker' }]);
        const cb = f.open(f.b),
          cc = f.open(third);
        const room = (p, role) => f.store.setConnectionRoom(f.admin, p.connection_id, { room_id: f.free.id, role });
        const m = f.post(f.a, f.free).message.id;
        f.route(f.b);
        room(f.a, null);
        room(f.b, lost);
        const answer = f.reply({ reply_to: m, notify: 'mentioned', ...(called ? { mentions: [f.d.id] } : {}) });
        room(f.b, 'speaker');
        const got = readFirst ? f.take(cb, f.b) : [];
        f.route(third);
        assert.deepEqual(f.take(cc, third), []);
        assert.deepEqual([...got, ...f.take(cb, f.b)], [['mention', answer]]);
      });

for (const question of [false, true])
  test(`Autora que volta antes de haver rota recebe a resposta, uma vez só: ${question ? 'pergunta' : 'mensagem'}`, t => {
    const f = twoConnections(t);
    const ca = f.open(f.a),
      cb = f.open(f.b);
    const room = role => f.store.setConnectionRoom(f.admin, f.a.connection_id, { room_id: f.free.id, role });
    const m = f.post(f.a, f.free, question ? { mentions: [f.helper.id], requires_response: true } : {}).message.id;
    f.route(null);
    room(null);
    const first = f.reply({ reply_to: m, notify: 'mentioned' }),
      second = f.reply({ reply_to: m, notify: 'room' });
    assert.deepEqual(f.store.replies(f.a, 0).replies, []);
    room('speaker');
    const event = question ? 'consultation_result' : 'mention';
    const expected = [
      [event, first],
      [event, second],
    ];
    assert.deepEqual(f.take(ca, f.a), expected);
    f.route(f.b);
    assert.deepEqual(f.take(cb, f.b), []);
    f.route(f.a);
    assert.deepEqual(f.take(ca, f.a), []);
  });

test('Autora que muda de papel na sala não toma a menção que espera uma rota', t => {
  const f = twoConnections(t);
  const third = f.connect(f.d, [{ room_id: f.free.id, role: 'speaker' }]);
  const ca = f.open(f.a),
    cb = f.open(f.b);
  f.open(third);
  const room = role => f.store.setConnectionRoom(f.admin, f.a.connection_id, { room_id: f.free.id, role });
  const m = f.post(f.a, f.free).message.id;
  f.route(third);
  const answer = f.reply({ reply_to: m, mentions: [f.d.id], notify: 'mentioned' });
  assert.deepEqual(f.take(ca, f.a), []);
  f.store.revokeConnection(f.admin, third.connection_id);
  room('observer');
  room('speaker');
  f.route(f.b);
  assert.deepEqual(f.take(ca, f.a), []);
  assert.deepEqual(f.take(cb, f.b), [['mention', answer]]);
});

test('Resposta que perde o destino espera a rota: a autora, já de volta, não a lê como resultado', t => {
  const f = twoConnections(t);
  const third = f.connect(f.d, [{ room_id: f.free.id, role: 'speaker' }]);
  const ca = f.open(f.a),
    cb = f.open(f.b);
  f.open(third);
  const room = role => f.store.setConnectionRoom(f.admin, f.a.connection_id, { room_id: f.free.id, role });
  const m = f.post(f.a, f.free, { mentions: [f.helper.id], requires_response: true }).message.id;
  f.route(third);
  room(null);
  const answer = f.reply({ reply_to: m, notify: 'mentioned' });
  room('speaker');
  f.store.revokeConnection(f.admin, third.connection_id);
  assert.deepEqual(f.take(ca, f.a), []);
  f.route(f.b);
  assert.deepEqual([...f.take(ca, f.a), ...f.take(cb, f.b)], [['mention', answer]]);
});

test('Resposta a uma pergunta que chega à autora como rota sai como menção, não some', t => {
  const f = twoConnections(t);
  const third = f.connect(f.d, [{ room_id: f.free.id, role: 'speaker' }]);
  const ca = f.open(f.a);
  f.open(third);
  const room = role => f.store.setConnectionRoom(f.admin, f.a.connection_id, { room_id: f.free.id, role });
  const m = f.post(f.a, f.free, { mentions: [f.helper.id], requires_response: true }).message.id;
  f.route(third);
  room(null);
  const answer = f.reply({ reply_to: m, notify: 'mentioned' });
  room('speaker');
  f.route(f.a);
  f.store.revokeConnection(f.admin, third.connection_id);
  assert.deepEqual(f.take(ca, f.a), [['mention', answer]]);
});

test('Sala por turnos: o destino da resposta com menção também é decidido na publicação', t => {
  const f = ledgerSetup(t);
  const d = f.durableAgent('Permanente');
  const room = f.room('Por turnos', [d.id, f.helper.id], {
    limit_policy: 'bounded',
    participation_mode: 'directed',
    room_type: 'temporary',
  });
  const scope = [{ room_id: room.id, role: 'speaker' }];
  const a = f.connect(d, scope),
    b = f.connect(d, scope);
  const route = x =>
    f.store.setConnectionRoute(f.admin, { room_id: room.id, principal_id: d.id, connection_id: x.connection_id });
  route(a);
  const ca = f.open(a),
    cb = f.open(b);
  f.post(f.admin, room, { requires_response: true, recipient_id: d.id });
  const say = (from, draft) => {
    const { turn } = f.store.claimTurn(from, room.id, {});
    return f.post(from, room, { turn_id: turn.id, turn_token: turn.token, ...draft }).message;
  };
  const question = say(a, { kind: 'question', requires_response: true, recipient_id: f.helper.id }),
    answer = say(f.helper, { body: '@Permanente segue a resposta' });
  assert.equal(answer.reply_to, question.id);
  route(b);
  assert.deepEqual(events(f, cb, b), [], 'a rota nova não herda o que já tinha destino');
  assert.deepEqual(events(f, ca, a), [['consultation_result', answer.id]]);
});
