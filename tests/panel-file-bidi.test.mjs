// Resíduo do SEG-2 da 1.13.2: nome e versão de arquivo gravados antes da 1.13.2 podem ter controles de
// direção do texto (U+202A a U+202E e U+2066 a U+2069). O <bdi> do parecer não basta: um U+2069 no nome
// fecha o isolamento, e um U+202E depois dele inverte o resto da frase, inclusive a leitura declarada
// verdadeira. O painel tira esses controles antes de exibir o nome ou a versão, no parecer, no catálogo,
// no cartão da mensagem, na leitura de trecho, na retirada, na cobertura de busca e no seletor do parecer.
// A ordem visual no Chrome real fica em tests/browser-review-bidi-check.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { json, message, settle } from './panel-harness.mjs';
import { adminPanel, button, rawHtml } from './panel-fixtures-1-13.mjs';

// Também os controles C0, DEL e C1 (SEG-1132B-02): ESC na versão e CSI (U+009B) no nome saem antes de
// exibir.
// eslint-disable-next-line no-control-regex
const controls = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/u;
// "leitura declarada pelo revisor" de trás para frente: com o U+202E ativo, sairia legível.
const fake = 'rosiver olep adaralced arutiel';
const hostile = {
  id: 'file-9',
  room_id: 'room-1',
  name: 'plano.md⁩‮\u009b' + fake,
  version: '2⁧‮\u001b',
  sha256: 'c'.repeat(64),
  size_bytes: 12,
  author_name: 'Codex',
  author_kind: 'agent',
  provider: 'codex',
  withdrawn: null,
};
const successor = {
  ...hostile,
  id: 'file-10',
  name: 'plano-v3.md',
  version: '3',
  replaces_file_id: 'file-9',
  sha256: 'd'.repeat(64),
};
const shown = 'plano.md' + fake;

test('parecer: nome com U+2069 e U+202E sai sem os controles, e a leitura verdadeira fica antes do nome', async t => {
  const p = await adminPanel(t);
  p.server.files = [hostile];
  p.server.detail.messages = [
    message(5, {
      artifact_review: { file_id: 'file-9', sha256: hostile.sha256, verdict: 'comment', read_complete: false },
    }),
  ];
  await p.run('refresh()');
  await p.run('loadRoomFiles(state.selected.id, { reset: true })');
  const text = p.$('messages').children[0].querySelector('.artifact-review-text'),
    isolated = text.querySelectorAll('bdi');
  assert.equal(isolated.length, 1);
  assert.equal(isolated[0].textContent, shown + ' 2');
  assert.doesNotMatch(text.textContent, controls);
  assert.equal(text.textContent, `Parecer Comentário · leitura não declarada: “${shown} 2”`);
  // A leitura declarada verdadeira é o segundo elemento da frase, fora do <bdi> e antes dele.
  const read = text.children[1];
  assert.deepEqual([read.className, read.textContent], ['artifact-review-read', 'leitura não declarada']);
  assert.equal(text.children.at(-1).tagName, 'BDI');
});

test('catálogo, mensagem, trecho, retirada, cobertura e seletor do parecer: nome e versão sem os controles', async t => {
  const p = await adminPanel(t, {
    'GET /api/files/file-9/text': () =>
      json(200, { file: hostile, text: 'plano', bytes_read: 5, truncated: false, next_cursor: null }),
    'GET /api/files/file-9/fetches': () =>
      json(200, { file: { id: 'file-9', room_id: 'room-1', size_bytes: 12, withdrawn: null }, fetches: [] }),
  });
  p.server.files = [successor, { ...hostile, superseded_by: 'file-10' }];
  p.server.detail.messages = [message(30, { files: [hostile] })];
  await p.run('refresh()');
  await p.run('loadRoomFiles(state.selected.id, { reset: true })');
  const catalog = p.$('room-files-list').innerHTML;
  assert.doesNotMatch(catalog, controls);
  assert(catalog.includes(`<strong dir="auto">${shown}</strong>`));
  assert(catalog.includes('Codex · agente Codex (declarado) · 2 · 12 B'), 'a versão na linha do autor');
  assert(catalog.includes(`Nova versão de ${shown} 2`), 'a versão anterior citada');
  const inMessage = rawHtml(p.$('messages'));
  assert(inMessage.includes(`<strong dir="auto">${shown}</strong>`));
  assert.doesNotMatch(inMessage, controls);
  // Leitura de trecho.
  await p.run("readFileText('file-9')");
  assert.equal(p.$('file-text-title').textContent, shown);
  p.$('file-text-dialog').close();
  // Retirada e cobertura de busca (Chefe).
  await p.$('room-files-list').dispatch('click', { target: button({ withdrawFile: 'file-9' }) });
  assert.equal(p.$('action-title').textContent, 'Retirar ' + shown);
  p.$('action-dialog').close();
  await p.$('room-files-list').dispatch('click', { target: button({ fileFetches: 'file-9' }) });
  await settle();
  assert.equal(p.$('file-fetches-title').textContent, 'Cobertura de busca · ' + shown);
  p.$('file-fetches-dialog').close();
  // Seletor do parecer.
  const option = p.$('review-file').options.find(item => item.value === 'file-9');
  assert.equal(option.textContent, shown);
});
