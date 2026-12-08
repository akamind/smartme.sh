// Painel 1.13.2 (frente Q): parecer de arquivo pelo nome e pela versão, com o identificador e o SHA-256
// em "Detalhes técnicos"; conexão ou identidade inativa sem "declaração vencida"; presença declarada no
// diálogo global de Participantes, atualizada no lugar pelo diagnóstico periódico.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, json, message, panel, settle } from './panel-harness.mjs';
import { adminPanel, connection } from './panel-fixtures-1-13.mjs';

const plan = {
  id: 'file-9',
  room_id: 'room-1',
  name: 'plano.md',
  version: 'v2',
  sha256: 'c'.repeat(64),
  size_bytes: 12,
  author_name: 'Codex',
  author_kind: 'agent',
  provider: 'codex',
  withdrawn: null,
};
const reviewOf = (fileId, extra = {}) => ({
  file_id: fileId,
  sha256: 'c'.repeat(64),
  verdict: 'changes_requested',
  read_complete: true,
  ...extra,
});
const reviewText = node => node.querySelector('.artifact-review-text').textContent;

test('parecer: nome e versão do catálogo, que chega depois; identificador e hash em Detalhes técnicos', async t => {
  const p = await panel(t);
  p.server.files = [plan];
  p.server.detail.messages = [message(5, { artifact_review: reviewOf('file-9') })];
  await p.run('refresh()');
  const list = p.$('messages'),
    first = list.children[0];
  // O catálogo da sala ainda é o de antes: o arquivo ainda não tem nome conhecido.
  assert.equal(reviewText(first), 'Parecer Mudanças pedidas · leitura declarada pelo revisor: outro arquivo da sala');
  await p.flushTimers({ only: 'raf' });
  await p.flushTimers({ only: 'raf' });
  assert.equal(list.getAttribute('aria-live'), 'polite');
  await p.run('loadRoomFiles(state.selected.id, { reset: true })');
  const node = list.children[0],
    review = node.querySelector('.artifact-review');
  assert.notEqual(node, first, 'a mensagem é refeita com o nome que chegou no catálogo');
  assert.equal(list.getAttribute('aria-live'), 'off', 'refazer o parecer não é novidade: a região viva fica muda');
  assert.equal(reviewText(node), 'Parecer Mudanças pedidas · leitura declarada pelo revisor: “plano.md v2”');
  assert.doesNotMatch(reviewText(node), /file-9|c{16}/);
  const details = review.querySelector('.artifact-review-tech');
  assert.equal(details.tagName, 'DETAILS');
  assert.equal(details.open, false, 'os detalhes técnicos começam fechados');
  assert.equal(details.querySelector('summary').textContent, 'Detalhes técnicos');
  assert.deepEqual(
    details.querySelectorAll('small').map(item => item.textContent),
    ['arquivo file-9', 'SHA-256 ' + 'c'.repeat(64)],
  );
  await p.flushTimers({ only: 'raf' });
  await p.flushTimers({ only: 'raf' });
  // Catálogo relido sem mudança de nome: o nó fica intacto e a região viva não é tocada.
  await p.run('loadRoomFiles(state.selected.id, { reset: true })');
  assert.equal(list.children[0], node);
  assert.equal(list.getAttribute('aria-live'), 'polite');
});

test('parecer: arquivo publicado numa mensagem carregada, retirado ou sem hash', async t => {
  const p = await panel(t);
  p.server.files = [];
  p.server.detail.messages = [
    message(1, { files: [{ ...plan, version: null }] }),
    message(2, { artifact_review: reviewOf('file-9', { verdict: 'approved', read_complete: false }) }),
    message(3, { artifact_review: { file_id: 'file-x', verdict: 'comment', read_complete: false } }),
    // 1.19.1: voto fora da lista (ou nome do protótipo) não vira texto cru.
    message(4, { artifact_review: { file_id: 'file-x', verdict: 'xpto', read_complete: false } }),
    message(5, { artifact_review: { file_id: 'file-x', verdict: 'constructor', read_complete: false } }),
  ];
  await p.run('refresh()');
  const [, published, unknown, odd, proto] = p.$('messages').children;
  assert.equal(reviewText(odd), 'Parecer não reconhecido · leitura não declarada: outro arquivo da sala');
  assert.equal(reviewText(proto), 'Parecer não reconhecido · leitura não declarada: outro arquivo da sala');
  assert.equal(reviewText(published), 'Parecer Aprovado · leitura não declarada: “plano.md”');
  assert.equal(reviewText(unknown), 'Parecer Comentário · leitura não declarada: outro arquivo da sala');
  assert.deepEqual(
    unknown
      .querySelector('.artifact-review-tech')
      .querySelectorAll('small')
      .map(item => item.textContent),
    ['arquivo file-x'],
  );
  // Lápide no catálogo (Mostrar retirados): o parecer diz que o arquivo foi retirado.
  p.server.files = [{ id: 'file-x', room_id: 'room-1', withdrawn: { at: Date.now(), reason: 'vazou' } }];
  await p.run('loadRoomFiles(state.selected.id, { reset: true })');
  assert.equal(reviewText(p.$('messages').children[2]), 'Parecer Comentário · leitura não declarada: arquivo retirado');
});

test('parecer: nome e versão do autor num <bdi> entre aspas, fora da leitura declarada (SEG-2)', async t => {
  const p = await panel(t);
  // Nome com U+202E e versão que imita a leitura declarada de outro revisor (parecer sem leitura).
  const hostile = { ...plan, name: 'plano.md\u202e', version: '1 · leitura declarada pelo revisor' };
  p.server.files = [hostile];
  p.server.detail.messages = [message(5, { artifact_review: reviewOf('file-9', { read_complete: false }) })];
  await p.run('refresh()');
  await p.run('loadRoomFiles(state.selected.id, { reset: true })');
  const text = p.$('messages').children[0].querySelector('.artifact-review-text'),
    isolated = text.querySelectorAll('bdi');
  assert.equal(isolated.length, 1, 'só o nome e a versão ficam isolados');
  // Os controles de direção saem antes de exibir (tests/panel-file-bidi.test.mjs); o "·" fica.
  assert.equal(isolated[0].textContent, 'plano.md 1 · leitura declarada pelo revisor');
  // A leitura declarada verdadeira fica num elemento próprio, fora do <bdi>, antes das aspas (SEG-1132B-01).
  const read = text.querySelectorAll('.artifact-review-read');
  assert.deepEqual(
    read.map(node => node.textContent),
    ['leitura não declarada'],
  );
  assert.equal(isolated[0].querySelector('.artifact-review-read'), null);
  assert.equal(
    text.childNodes.map(node => (node.tagName ? `<${node.tagName}>` : node.textContent)).join(''),
    '<SPAN> · <SPAN>: “<BDI>”',
  );
  assert.equal(
    reviewText(p.$('messages').children[0]),
    'Parecer Mudanças pedidas · leitura não declarada: “plano.md 1 · leitura declarada pelo revisor”',
  );
});

// SEG-1132B-01: aspas, "·" e uma fila de espaços largos (U+00A0, U+3000) no nome punham uma segunda
// "leitura declarada pelo revisor" no fim da primeira linha, e a leitura verdadeira ia para a linha
// seguinte. O veredito e a leitura vêm antes do nome, a leitura com estilo próprio (data-read), e o nome
// sai com os espaços colapsados e cortado em 80 caracteres só nesta frase.
test('parecer: leitura verdadeira antes do nome; nome com espaços largos colapsado e cortado (SEG-1132B-01)', async t => {
  const p = await panel(t);
  const forged = 'plano.md” · leitura declarada pelo revisor',
    files = [
      { ...plan, id: 'file-1', name: forged + '\u00a0'.repeat(110) + '.', version: null },
      { ...plan, id: 'file-2', name: forged + '\u3000'.repeat(110) + '.', version: '\u00a0\u00a02' },
      { ...plan, id: 'file-3', name: 'a'.repeat(100) + '.md', version: null },
    ];
  p.server.files = files;
  p.server.detail.messages = [
    message(1, { artifact_review: reviewOf('file-1', { read_complete: false }) }),
    message(2, { artifact_review: reviewOf('file-2', { read_complete: false }) }),
    message(3, { artifact_review: reviewOf('file-3', { verdict: 'approved' }) }),
  ];
  await p.run('refresh()');
  await p.run('loadRoomFiles(state.selected.id, { reset: true })');
  const [nbsp, ideographic, long] = p.$('messages').children.map(node => node.querySelector('.artifact-review-text'));
  for (const text of [nbsp, ideographic]) {
    assert.deepEqual(
      text.children.map(node => [node.tagName, node.className, node.textContent]),
      [
        ['SPAN', 'artifact-review-verdict', 'Parecer Mudanças pedidas'],
        ['SPAN', 'artifact-review-read', 'leitura não declarada'],
        ['BDI', 'artifact-review-file', text === nbsp ? forged + ' .' : forged + ' . 2'],
      ],
    );
    assert.equal(text.children[1].dataset.read, 'false');
    assert.doesNotMatch(text.textContent, /[\u00a0\u3000]/u);
    // A leitura verdadeira vem antes da imitada, que fica dentro das aspas do nome.
    assert(text.textContent.startsWith('Parecer Mudanças pedidas · leitura não declarada: “plano.md”'));
  }
  assert.equal(long.querySelector('bdi').textContent, 'a'.repeat(79) + '…');
  assert.equal(long.textContent, `Parecer Aprovado · leitura declarada pelo revisor: “${'a'.repeat(79)}…”`);
  assert.equal(long.children[1].dataset.read, 'true');
  // O catálogo continua com o nome inteiro.
  assert(p.$('room-files-list').innerHTML.includes('a'.repeat(100) + '.md'));
});

test('conexão revogada ou encerrada logo depois de declarar: sem "declaração vencida"', async t => {
  const justNow = { state: 'unknown', reason: null, reported_at: Date.now() - 1000, fresh: false },
    inactive = { transport: { connected: false }, runtime: justNow };
  const p = await adminPanel(t, {
    'GET /api/connections': () =>
      json(200, {
        connections: [
          connection('conn-stale', [], {
            presence: {
              transport: { connected: true },
              runtime: { state: 'unknown', reason: null, reported_at: Date.now() - 400000, fresh: false },
            },
          }),
          connection('conn-revoked', [], { state: 'revoked', presence: inactive }),
          connection('conn-closed', [], { state: 'closed', presence: inactive }),
        ],
      }),
  });
  p.run("state.connectionFocus = { id: 'codex', name: 'Codex', kind: 'agent', identity_mode: 'durable' }");
  await p.run('reloadConnectionList()');
  const rows = p
    .$('connection-list')
    .querySelectorAll('.status-row')
    .map(node => node.textContent);
  // A ativa continua com a declaração vencida de verdade.
  assert.match(
    rows[0],
    /^Ativa · codex \(declarado\) · transporte observado · estado declarado: declaração vencida \(última em /,
  );
  assert.equal(rows[1], 'Revogada · codex (declarado) · sem sinal de transporte');
  assert.equal(rows[2], 'Encerrada · codex (declarado) · sem sinal de transporte');
});

test('identidade revogada logo depois de declarar: sem linha de presença na sala', async t => {
  const p = await adminPanel(t);
  p.server.detail.participants.push({
    id: 'gone',
    name: 'Revogado',
    kind: 'agent',
    role: 'speaker',
    enabled: 0,
    provider: 'claude',
    identity_mode: 'session',
    runtime_presence: { state: 'unknown', reason: null, reported_at: Date.now() - 1000, fresh: false },
  });
  await p.run('refresh()');
  const row = p
    .$('participant-list')
    .innerHTML.split('<div class="participant-row">')
    .find(item => item.includes('<strong>Revogado</strong>'));
  assert.match(row, /Acesso revogado/);
  assert.doesNotMatch(row, /runtime-presence|declaração vencida/);
});

const people = () => [
  {
    id: 'sess-busy',
    name: 'Ocupado',
    kind: 'agent',
    role: 'agent',
    provider: 'claude',
    identity_mode: 'session',
    enabled: true,
    allowed_invites: [],
    runtime_presence: { state: 'busy', reason: 'user', reported_at: Date.now() - 1000, fresh: true },
  },
  {
    id: 'sess-stale',
    name: 'Antigo',
    kind: 'agent',
    role: 'agent',
    provider: 'claude',
    identity_mode: 'session',
    enabled: true,
    allowed_invites: [],
    runtime_presence: { state: 'unknown', reason: null, reported_at: Date.now() - 400000, fresh: false },
  },
  {
    id: 'sess-never',
    name: 'Calado',
    kind: 'agent',
    role: 'agent',
    provider: 'codex',
    identity_mode: 'session',
    enabled: true,
    allowed_invites: [],
    runtime_presence: { state: 'unknown', reason: null, reported_at: null, fresh: false },
  },
  {
    id: 'codex',
    name: 'Codex',
    kind: 'agent',
    role: 'agent',
    provider: 'codex',
    identity_mode: 'durable',
    enabled: true,
    allowed_invites: [],
    runtime_presence: null,
  },
  {
    id: 'sess-revoked',
    name: 'Revogado',
    kind: 'agent',
    role: 'agent',
    provider: 'claude',
    identity_mode: 'session',
    enabled: false,
    allowed_invites: [],
    runtime_presence: { state: 'unknown', reason: null, reported_at: Date.now() - 1000, fresh: false },
  },
  {
    id: 'pessoa',
    name: 'Pessoa',
    kind: 'human',
    role: 'observer',
    enabled: true,
    allowed_invites: [],
    runtime_presence: null,
  },
];

test('Participantes: presença declarada no diálogo global, nos três casos e sem linha para revogado', async t => {
  let listed = people();
  const p = await adminPanel(t, { 'GET /api/participants': () => json(200, { participants: listed }) });
  p.$('show-revoked').checked = true;
  await p.$('manage-participants').dispatch('click');
  await settle();
  assert.equal(p.$('participants-dialog').open, true);
  const box = p.$('global-participants'),
    card = name =>
      box.innerHTML.split('<div class="person-control">').find(item => item.includes(`<strong>${name}</strong>`));
  assert.match(
    card('Ocupado'),
    /<div data-presence="sess-busy"><small class="runtime-presence">Estado declarado pelo agente: ocupado · pedido do usuário<\/small><\/div>/,
  );
  assert.match(card('Antigo'), /Estado declarado pelo agente: declaração vencida \(última em [^)]+\)/);
  assert.match(card('Calado'), /<div data-presence="sess-never"><\/div>/, 'quem nunca declarou não ganha linha');
  assert.match(card('Codex'), /<div data-presence="codex"><\/div>/, 'identidade permanente: presença por conexão');
  assert.match(card('Revogado'), /Acesso revogado/);
  assert.doesNotMatch(card('Revogado'), /runtime-presence|declaração vencida/);
  assert.doesNotMatch(card('Pessoa'), /data-presence|runtime-presence/);
  // Diagnóstico periódico: a declaração vigente vence sem evento e a linha troca no lugar.
  const slot = new FakeElement('div'),
    writes = box.htmlWrites;
  slot.dataset.presence = 'sess-busy';
  box.append(slot);
  listed = people();
  listed[0].runtime_presence = { state: 'unknown', reason: null, reported_at: Date.now() - 200000, fresh: false };
  await p.run('refreshParticipantRuntime()');
  assert.match(
    slot.innerHTML,
    /^<small class="runtime-presence">Estado declarado pelo agente: declaração vencida \(última em [^)]+\)<\/small>$/,
  );
  assert.equal(box.htmlWrites, writes, 'o diálogo não é refeito: formulários abertos continuam');
  assert.equal(p.state().participants.find(item => item.id === 'sess-busy').runtime_presence.fresh, false);
  // Com o diálogo fechado, nada é pedido.
  const calls = p.calls.length;
  p.$('participants-dialog').close();
  await p.run('refreshParticipantRuntime()');
  assert.equal(p.calls.length, calls);
});

// 1.19.1: "Nova versão de" e "Substituído por" nos cartões de arquivo das mensagens usam o nome do
// catálogo, que pode chegar depois; o nome entra na assinatura e a mensagem é refeita quando ele chega.
test('cartão de arquivo na mensagem: "Nova versão de" ganha o nome quando o catálogo chega', async t => {
  const p = await panel(t);
  const next = { ...plan, id: 'file-10', name: 'plano2.md', version: 'v3', replaces_file_id: 'file-9' };
  p.server.files = [plan, next];
  p.server.detail.messages = [message(6, { files: [next] })];
  await p.run('refresh()');
  const list = p.$('messages');
  assert.match(list.children[0].textContent, /Nova versão de outro arquivo da sala/);
  await p.run('loadRoomFiles(state.selected.id, { reset: true })');
  assert.match(list.children[0].textContent, /Nova versão de plano\.md v2/);
});
