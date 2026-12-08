// Publicação: tudo o que a exportação publica (a árvore com o layout de scripts/export-public.mjs:
// código, deploy/ sem HARDENING.md, testes, public/, os documentos de docs/github/ no lugar dos
// internos, CHANGELOG.md, docs/ARQUITETURA.md, NOTICE...) passa nos padrões embutidos da exportação,
// a home do root inclusive, para o npm test falhar antes da exportação; o AGENTS.md público só
// difere do interno no trecho do host; os históricos que ficam de fora são os do índice interno; e
// os links dos documentos públicos resolvem. Roda na árvore de trabalho e na exportada.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  builtinChecks,
  historicalDocuments,
  internalPaths,
  isPublicDocument,
  kindsOf,
  listFiles,
  overlay,
  publicDocuments,
} from '../scripts/export-public.mjs';
import { realHost, rootHomePattern } from './host-marks.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
// Na árvore exportada docs/github/ já virou a raiz pública e os documentos internos saíram.
const publicLayout = !existsSync(join(root, 'docs/github'));

// [{ source, target }]: o arquivo daqui e o caminho que ele tem na árvore pública.
function publicFiles() {
  const skip = new Set(['node_modules', '.git', 'data', 'private', 'worker-state', 'run']);
  const files = readdirSync(root, { withFileTypes: true })
    .filter(entry => !skip.has(entry.name))
    .flatMap(entry =>
      entry.isDirectory() ? listFiles(join(root, entry.name)).map(file => `${entry.name}/${file}`) : [entry.name],
    );
  if (publicLayout) return files.map(file => ({ source: file, target: file }));
  const targets = new Set(Object.values(overlay));
  const kept = files
    .filter(file => !internalPaths.some(path => file === path || file.startsWith(path + '/')))
    .filter(
      file =>
        !targets.has(file) &&
        file !== 'deploy/smartme.env' &&
        file !== 'deploy/startme.env' &&
        file !== 'deploy/dots.env',
    );
  return [
    ...kept.map(file => ({ source: file, target: file })),
    ...Object.entries(overlay).map(([source, target]) => ({ source, target })),
  ];
}

// destino:linha de cada linha (ou nome) em que `matches` acusa algo; nunca o texto.
function locate(matches) {
  return publicFiles().flatMap(({ source, target }) => [
    ...(matches(target) ? [`${target}: nome`] : []),
    ...readFileSync(join(root, source), 'utf8')
      .split('\n')
      .flatMap((line, index) => (matches(line) ? [`${target}:${index + 1}`] : [])),
  ]);
}

test('nada do que a exportação publica cita o caminho da home do root', () => {
  const files = publicFiles().map(({ target }) => target);
  for (const expected of ['src/store.mjs', 'deploy/render.mjs', 'tests/publication.test.mjs', 'public/client.mjs'])
    assert(files.includes(expected), expected);
  for (const expected of ['README.md', 'INSTALL.md', 'CHANGELOG.md', 'docs/ARQUITETURA.md', 'NOTICE'])
    assert(files.includes(expected), expected);
  assert(!files.includes('deploy/HARDENING.md') && !files.includes('VALIDATION.md'));
  assert.deepEqual(
    locate(line => rootHomePattern.test(line)),
    [],
  );
  // Como na exportação: também com as sequências %XX decodificadas.
  const home = builtinChecks().filter(check => check.kind === 'caminho da home do root');
  assert.deepEqual(
    locate(line => kindsOf(home, line).size > 0),
    [],
  );
});

test('a árvore pública passa nos demais padrões embutidos da exportação', () => {
  const others = builtinChecks().filter(check => check.kind !== 'caminho da home do root');
  assert.equal(others.length, 6);
  assert.deepEqual(
    locate(line => kindsOf(others, line).size > 0),
    [],
  );
});

// 1.18: o AGENTS.md público tem par (tests/public-docs-1-18.test.mjs). O AGENTS.pt-BR.md é o interno com o
// marcador no lugar do host e a linha do outro idioma depois do título; o AGENTS.md traduz o mesmo texto.
test('AGENTS.md público só difere do interno no trecho do host', t => {
  const read = name => readFileSync(join(root, publicLayout ? name : `docs/github/${name}`), 'utf8');
  const english = read('AGENTS.md'),
    lines = read('AGENTS.pt-BR.md').split('\n');
  for (const text of [english, lines.join('\n')]) assert.doesNotMatch(text, realHost);
  assert.match(english.split('\n')[4], /^Project installed in `SMARTME_ROOT`.*`https:\/\/SEU-SMARTME`/);
  assert.deepEqual(lines.slice(1, 4), ['', '[English](AGENTS.md)', ''], 'linha do outro idioma');
  const publicLines = [...lines.slice(0, 2), ...lines.slice(4)];
  assert.match(publicLines[2], /^Projeto instalado em `SMARTME_ROOT`.*`https:\/\/SEU-SMARTME`/);
  if (publicLayout) {
    t.diagnostic('árvore pública: só existe a versão neutra');
    return;
  }
  const internalLines = readFileSync(join(root, 'AGENTS.md'), 'utf8').split('\n');
  assert.equal(publicLines.length, internalLines.length);
  assert.deepEqual(
    publicLines.flatMap((line, index) => (line === internalLines[index] ? [] : [index + 1])),
    [3],
    'só a linha do host (3) difere',
  );
  assert.match(internalLines[2], /^Projeto instalado em /);
});

test('os históricos que a exportação deixa de fora são os do índice interno', { skip: publicLayout }, () => {
  const index = readFileSync(join(root, 'docs/README.md'), 'utf8');
  const folder = index.slice(index.indexOf('## Pasta `docs/`'));
  const historical = [
    ...folder.matchAll(/^\| \[([\w.-]+\.md)\]\([\w.-]+\.md\) \| [^|]+ \| (histórico|proposta)/gm),
  ].map(([, name]) => `docs/${name}`);
  assert.deepEqual(historical.sort(), [...historicalDocuments].sort());
});

test('links relativos dos documentos públicos apontam para arquivos que existem na árvore pública', () => {
  const files = publicFiles();
  const tree = new Set(files.map(({ target }) => target));
  const exists = path => tree.has(path) || [...tree].some(file => file.startsWith(path.replace(/\/$/, '') + '/'));
  const broken = [];
  // Também a versão .en de um documento servido (isPublicDocument: public/llms.en.txt, SKILL.en.md).
  for (const { source, target } of files.filter(({ target }) => isPublicDocument(target))) {
    const text = readFileSync(join(root, source), 'utf8');
    for (const [, href] of text.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(href)) continue; // URL externa ou âncora local
      const path = posix.normalize(posix.join(posix.dirname(target), decodeURI(href.split('#')[0])));
      if (!exists(path)) broken.push(`${target} → ${href}`);
    }
  }
  assert(tree.has('README.md') && tree.has('LICENSE') && tree.has('NOTICE'));
  assert.equal(files.filter(({ target }) => publicDocuments.includes(target)).length, publicDocuments.length);
  assert.deepEqual(broken, []);
});
