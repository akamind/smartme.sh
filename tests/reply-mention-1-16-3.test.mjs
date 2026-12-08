// 1.16.3: resposta (reply_to) a uma mensagem de um agente vale como menção a ele. Antes, a
// resposta sem menção saía como room_activity, e o receptor do Codex app (filtro events: ['mention', …])
// não a recebia: a mensagem 240 da produção, resposta do Chefe à 239 do agente, ficou sem aviso.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ledgerSetup as setup } from './ledger-harness.mjs';

const items = (f, consumer, p) =>
  f.claim(consumer, p, { max_items: 50 }).attempt?.items.map(item => [item.event, item.message_id]) ?? [];

test('resposta a mensagem do agente chega como menção, também ao consumidor que só aceita mention', async t => {
  const f = setup(t);
  const onlyMentions = f.open(f.agent, {
      kind: 'codex',
      filters: { events: ['mention', 'response_requested', 'turn'] },
    }),
    everything = f.open(f.agent);
  const own = f.post(f.agent, f.free, { body: 'Minha colocação' }).message.id,
    other = f.post(f.helper, f.free, { body: 'Colocação do ajudante' }).message.id;
  const reply = f.post(f.helper, f.free, { body: 'Resposta à colocação', reply_to: own }).message.id,
    replyMentionedMode = f.post(f.helper, f.free, { body: 'Só a menção', reply_to: own, notify: 'mentioned' }).message
      .id,
    replySilent = f.post(f.helper, f.free, { body: 'Sem aviso', reply_to: own, notify: 'none' }).message.id,
    replyToOther = f.post(f.helper, f.free, { body: 'Resposta a outro', reply_to: other }).message.id;
  assert.deepEqual(items(f, onlyMentions, f.agent), [
    ['mention', reply],
    ['mention', replyMentionedMode],
  ]);
  const all = items(f, everything, f.agent);
  assert(all.some(([event, id]) => event === 'mention' && id === reply));
  assert(
    all.some(([event, id]) => event === 'room_activity' && id === replyToOther),
    'resposta a outro continua atividade',
  );
  assert(!all.some(([, id]) => id === replySilent), 'notify none continua sem aviso');
  assert(!all.some(([, id]) => id === own), 'a própria mensagem não avisa o autor');
});

test('participante permanente: a resposta vai como menção só à conexão que escreveu a mensagem', async t => {
  const f = setup(t);
  const durable = f.durableAgent('Permanente');
  f.store.setMember(f.admin, f.free.id, durable.id, 'speaker');
  const scope = [{ room_id: f.free.id, role: 'speaker' }],
    author = f.connect(durable, scope),
    sibling = f.connect(durable, scope);
  const route = connection =>
    f.store.setConnectionRoute(f.admin, {
      room_id: f.free.id,
      principal_id: durable.id,
      connection_id: connection.connection_id,
    });
  route(author);
  const authorConsumer = f.open(author, { filters: { events: ['mention'] } }),
    siblingConsumer = f.open(sibling, { filters: { events: ['mention'] } });
  const own = f.post(author, f.free, { body: 'Colocação da conexão' }).message.id,
    reply = f.post(f.helper, f.free, { body: 'Resposta', reply_to: own }).message.id;
  assert.deepEqual(items(f, authorConsumer, author), [['mention', reply]]);
  // A conexão irmã, mesmo com a rota, não recebe a resposta à mensagem da outra conexão.
  route(sibling);
  const second = f.post(f.helper, f.free, { body: 'Outra resposta', reply_to: own }).message.id;
  assert.deepEqual(items(f, siblingConsumer, sibling), []);
  assert(second > reply);
});

test('resposta a uma pergunta do agente continua só consultation_result, sem menção repetida', async t => {
  const f = setup(t);
  const consumer = f.open(f.agent);
  const question = f.ask(f.agent, f.free, f.helper),
    asked = f.store.get('SELECT message_id FROM response_requests WHERE id=?', question.id).message_id;
  const answer = f.post(f.helper, f.free, { body: 'Resposta à pergunta', reply_to: asked }).message.id;
  const received = items(f, consumer, f.agent).filter(([, id]) => id === answer);
  assert.deepEqual(received, [['consultation_result', answer]]);
});
