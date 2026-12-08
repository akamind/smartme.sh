// Captura dos protocolos 1 e 2 do SSE de agentes (GET /api/agent/events) num cenário determinístico,
// para provar que a 1.13 (protocolo 3, diário de entregas) não muda um byte deles. r113-f0.json foi
// gravado com este mesmo cenário na tag r113-f0 (antes da F1):
//   o roteiro de gravação chama capture(mock) com o mock de node:test e grava o JSON (2 espaços).
// O teste (tests/ledger-v1-v2-inalterados.test.mjs) só compara; nunca grava.
import { randomUUID } from 'node:crypto';
import { ledgerFixture, normalized } from '../../ledger-harness.mjs';

export async function capture(mock) {
  const f = ledgerFixture(mock);
  try {
    return await scenario(f);
  } finally {
    await f.close();
  }
}

async function scenario(f) {
  const { store, admin } = f;
  const agent = f.sessionAgent('Agente'),
    helper = f.sessionAgent('Ajudante'),
    alice = f.human('Alice');
  const free = f.room('Conversa', [agent.id, helper.id]),
    directed = store.createRoom(admin, {
      title: 'Dirigida',
      objective: 'Turno legado',
      room_type: 'fixed',
      participants: [agent.id],
    }),
    invited = f.room('Convite', [helper.id]);
  f.post(admin, free, { body: 'Olá a todos' });
  const question = f.post(agent, free, { body: 'Pergunta', mentions: [helper.id], requires_response: true }).message;
  f.post(admin, free, { body: 'Resposta', reply_to: question.id });
  f.ask(admin, free, agent);
  f.post(admin, free, { body: 'Silêncio', notify: 'none' });
  f.post(helper, free, { body: 'Menção', mentions: [agent.id], notify: 'mentioned' });
  f.post(admin, directed, { body: 'Sua vez', kind: 'question', requires_response: true, recipient_id: agent.id });
  f.dm(alice, agent);
  f.dm(alice, agent);
  store.inviteToRoom(admin, {
    room_id: invited.id,
    recipient_id: agent.id,
    role: 'observer',
    request_key: randomUUID(),
  });

  // Permanente com rota na sala livre: control (protocolo 2) e listen (protocolo 1).
  const durable = f.durableAgent('Permanente');
  store.setMember(admin, free.id, durable.id, 'speaker');
  const connection = f.connect(durable, [{ room_id: free.id, role: 'speaker' }]);
  store.setConnectionRoute(admin, {
    room_id: free.id,
    principal_id: durable.id,
    connection_id: connection.connection_id,
  });

  const queries = {
    p1_default: [agent.token, ''],
    p1_explicit: [agent.token, '?protocol=1'],
    p2: [agent.token, '?protocol=2'],
    p2_cursor: [agent.token, '?protocol=2&after=3&private_after=1'],
    p2_future: [agent.token, '?protocol=2&after=999&private_after=999'],
    p1_cursor_header: [agent.token, '?after=2'],
    durable_p2: [connection.token, '?protocol=2'],
    durable_listen_p1: [connection.listenToken(), ''],
  };
  const streams = {};
  for (const [name, [token, query]] of Object.entries(queries)) streams[name] = await f.open(token, query);
  const tickAll = async () => {
    for (const stream of Object.values(streams)) if (!stream.res.writableEnded) await stream.tick();
  };
  f.post(admin, free, { body: 'Depois', mentions: [durable.id], notify: 'mentioned' });
  await tickAll();
  await tickAll();
  // Pausa e retomada: o pedido some e volta; o turno legado fica interrompido.
  store.control(admin, free.id, 'pause');
  await tickAll();
  store.control(admin, free.id, 'resume');
  f.post(helper, free, { body: 'Na volta' });
  await tickAll();
  // Desativar o agente de sessão e revogar a conexão, direto pelo Store (o quadro sai no tick).
  store.updatePrincipal(admin, agent.id, { enabled: false });
  store.revokeConnection(admin, connection.connection_id);
  await tickAll();

  const out = {};
  for (const [name, stream] of Object.entries(streams))
    out[name] = {
      status: stream.res.statusCode,
      ended: stream.res.writableEnded,
      output: normalized(stream.res.output),
    };
  // Recusas antes do fluxo: protocolo desconhecido (depois da autenticação) e credencial ausente.
  const helperRefusals = {};
  for (const query of ['?protocol=4', '?protocol=0', '?protocol=2.0', '?protocol=', '?protocol=%202']) {
    const stream = await f.open(helper.token, query);
    helperRefusals[query] = { status: stream.res.statusCode, output: stream.res.output };
  }
  helperRefusals.no_token = await f
    .open(null, '?protocol=2')
    .then(s => ({ status: s.res.statusCode, output: s.res.output }));
  out.refusals = helperRefusals;
  return out;
}
