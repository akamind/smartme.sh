// 1.17: o painel aberto em inglês, com dados em inglês, não mostra português vindo do código, nem chave
// de catálogo crua, nem campo {nome} sem preencher. Complementa smartme/no-ui-text (que lê o código) com
// o que de fato vai para a tela nas vistas principais.
import test from 'node:test';
import assert from 'node:assert/strict';
import { panel, room, json, settle } from './panel-harness.mjs';

const principal = { id: 'admin', name: 'Ada', kind: 'human', role: 'admin' };
const participants = [
  { id: 'admin', name: 'Ada', kind: 'human', role: 'speaker', enabled: true, provider: 'external' },
  {
    id: 'codex',
    name: 'Codex',
    kind: 'agent',
    role: 'speaker',
    enabled: true,
    provider: 'codex',
    identity_mode: 'durable',
  },
];
const detail = room({
  title: 'Release',
  objective: 'Review the release notes',
  participants,
  turn_count: 1,
  max_turns: 4,
  messages: [
    {
      id: 1,
      author_id: 'admin',
      author_name: 'Ada',
      author_kind: 'human',
      body: 'Please check the notes.',
      created_at: Date.now() - 60000,
    },
    {
      id: 2,
      author_id: 'codex',
      author_name: 'Codex',
      author_kind: 'agent',
      body: 'Checked, all good.',
      reply_to: 1,
      created_at: Date.now(),
    },
  ],
  response_requests: [
    {
      id: 'req-1',
      message_id: 1,
      recipient_id: 'codex',
      recipient_name: 'Codex',
      status: 'pending',
      created_at: Date.now(),
    },
  ],
});
const routes = {
  'GET /api/rooms': () => json(200, { rooms: [{ ...detail, messages: undefined }] }),
  'GET /api/rooms/room-1': () => json(200, detail),
  'GET /api/participants': () => json(200, { participants }),
};

// Texto mostrado: o de cada raiz do DOM falso (inclui o HTML montado, com atributos) e dos avisos.
function shown(view) {
  const roots = [view.document.body, ...view.document.nodes.values()];
  return roots.map(node => node.innerHTML + '\n' + node.textContent).join('\n');
}
function assertEnglish(view, label) {
  const text = shown(view);
  const portuguese = text.match(/[^\n]{0,40}[ãõçáéíóúâêôàÃÕÇÁÉÍÓÚÂÊÔ][^\n]{0,40}/u);
  assert.equal(portuguese, null, label + ': português na tela: ' + portuguese?.[0]);
  const field = text.match(/\{[a-zA-Z]\w*\}/);
  assert.equal(field, null, label + ': campo sem preencher: ' + field?.[0]);
  // Palavras que só o português do catálogo usa (5+ letras): sem acento, 'Ativa' ou 'Encerrada' passariam.
  const entries = view.run('SmartmeI18n.entries()'),
    words = value => (typeof value === 'string' ? [value] : Object.values(value)).join(' ').match(/\p{L}{5,}/gu) ?? [],
    english = new Set(entries.flatMap(([, entry]) => words(entry.en)).map(word => word.toLowerCase())),
    portugueseOnly = new Set(
      entries.flatMap(([, entry]) => words(entry['pt-BR'])).filter(word => !english.has(word.toLowerCase())),
    );
  const leaked = (text.match(/\p{L}{5,}/gu) ?? []).find(word => portugueseOnly.has(word));
  assert.equal(leaked, undefined, label + ': palavra do português na tela: ' + leaked);
  const keys = entries.map(([key]) => key);
  const raw = keys.find(key => text.includes(key));
  assert.equal(raw, undefined, label + ': chave crua na tela: ' + raw);
}

test('painel em inglês: sala, estado da sala e aviso de rede sem português do código', async t => {
  const view = await panel(t, { principal, routes, lang: 'en' });
  assert.equal(view.state().selected?.id ?? view.state().selected, 'room-1');
  assertEnglish(view, 'sala');
  assert.match(shown(view), /Release/);

  await view.$('room-status').dispatch('click');
  await settle();
  assert.equal(view.$('status-dialog').open, true);
  assertEnglish(view, 'estado da sala');
  view.$('status-dialog').close();

  view.sandbox.fetchImpl = async () => {
    throw new TypeError('network down');
  };
  view.run("api('/rooms').catch(error => toastError(error.message))");
  await settle();
  assert.match(view.$('toast').textContent, /No connection to the server/);
  assertEnglish(view, 'aviso');
});

test('mesma vista em português continua com o texto de antes', async t => {
  const view = await panel(t, { principal, routes });
  await view.$('room-status').dispatch('click');
  await settle();
  assert.match(shown(view), /contribuiç|Ativa|Pode responder/);
});
