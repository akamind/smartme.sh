// 1.36: o site do GitHub Pages em duas línguas (docs/github/site/index.html e pt-BR/index.html), com o estilo
// compartilhado em site.css, e o início rápido com SMARTME_LANG. As duas páginas andam juntas: mesmas seções,
// mesmo diagrama, os mesmos links (o português aponta para a versão .pt-BR.md quando ela existe) e o mesmo bloco de
// comandos, salvo comentários e o valor de SMARTME_LANG.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { overlay, isDocument, isPublicDocument } from '../scripts/export-public.mjs';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
// Na árvore pública (scripts/export-public.mjs) docs/github/* vai para a raiz pelo overlay; o teste roda
// nos dois layouts, como tests/public-docs-1-18.test.mjs.
const publicLayout = !existsSync(new URL('docs/github', root));
const at = source => (publicLayout ? overlay[source] : source);
const pages = { en: at('docs/github/site/index.html'), 'pt-BR': at('docs/github/site/pt-BR/index.html') };
const html = Object.fromEntries(Object.entries(pages).map(([language, path]) => [language, read(path)]));
const sourceOf = Object.fromEntries(Object.entries(overlay).map(([source, target]) => [target, source]));
const blob = 'https://github.com/akamind/smartme.sh/blob/main/';
const all = (text, pattern) => [...text.matchAll(pattern)].map(match => match[1]);
const slug = heading =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s/g, '-');

// Caminho publicado: destino do overlay, ou arquivo do repositório que a exportação leva (não documento interno).
const published = path =>
  path in sourceOf || (existsSync(new URL(path, root)) && (!isDocument(path) || isPublicDocument(path)));

test('as duas páginas declaram a língua e apontam uma para a outra', () => {
  assert.match(html.en, /^<!doctype html>\n<html lang="en">/);
  assert.match(html['pt-BR'], /^<!doctype html>\n<html lang="pt-BR">/);
  const alternates = text => all(text, /<link rel="alternate" (hreflang="[^"]+" href="[^"]+")/g).sort();
  assert.deepEqual(alternates(html.en), alternates(html['pt-BR']));
  assert.equal(alternates(html.en).length, 3);
  assert.match(html.en, /<a href="pt-BR\/" hreflang="pt-BR" lang="pt-BR">Português<\/a>/);
  assert.match(html['pt-BR'], /<a href="\.\.\/" hreflang="en" lang="en">English<\/a>/);
});

test('o estilo é um arquivo só, da própria origem, e as páginas não carregam nada de fora', () => {
  assert(existsSync(new URL(at('docs/github/site/site.css'), root)));
  assert.equal(overlay['docs/github/site/site.css'], 'site/site.css');
  assert.equal(overlay['docs/github/site/pt-BR/index.html'], 'site/pt-BR/index.html');
  for (const [language, text] of Object.entries(html)) {
    const sheets = all(text, /<link rel="stylesheet" href="([^"]+)"/g);
    assert.deepEqual(sheets, [language === 'en' ? 'site.css' : '../site.css'], language);
    assert.doesNotMatch(text, /<style|<script|<img|<iframe|\ssrc=/i, language);
  }
});

test('mesmas seções, mesmo diagrama e mesmos links internos', () => {
  const sections = text => all(text, /<section id="([^"]+)"/g);
  assert.deepEqual(sections(html['pt-BR']), sections(html.en));
  assert.deepEqual(all(html['pt-BR'], /href="(#[^"]+)"/g), all(html.en, /href="(#[^"]+)"/g));
  for (const element of ['<rect', '<text', '<line', '<tspan'])
    assert.equal(html['pt-BR'].split(element).length, html.en.split(element).length, element);
});

test('cada link para o repositório existe na exportação, e o português usa a versão .pt-BR.md', () => {
  const links = text => all(text, /href="(https:\/\/github\.com\/akamind\/smartme\.sh\/blob\/main\/[^"]+)"/g);
  const english = links(html.en);
  const portuguese = links(html['pt-BR']);
  assert(english.length >= 10);
  const expected = english.map(link => {
    const [path, anchor] = link.slice(blob.length).split('#');
    const paired = path.replace(/\.md$/, '.pt-BR.md');
    const target = path !== paired && published(paired) ? paired : path;
    return blob + target + (anchor && target !== path ? '#' + slug('Início rápido') : anchor ? '#' + anchor : '');
  });
  assert.deepEqual(portuguese, expected);
  for (const link of [...english, ...portuguese]) {
    const [path, anchor] = link.slice(blob.length).split('#');
    assert(published(path), `${path} não vai para o repositório público`);
    if (anchor) {
      const source = read(publicLayout ? path : (sourceOf[path] ?? path));
      const anchors = all(source, /^#{1,6} (.+)$/gm).map(slug);
      assert(anchors.includes(anchor), `âncora #${anchor} inexistente em ${path}`);
    }
  }
});

test('início rápido: os mesmos comandos, com SMARTME_LANG na língua de cada página e de cada README', () => {
  const commands = text => {
    const block = text.match(/<pre><code>([\s\S]*?)<\/code><\/pre>/)[1];
    return block.split('\n').map(line => line.replace(/\s+#.*$/, '').trimEnd());
  };
  const neutral = lines => lines.map(line => line.replace(/^export SMARTME_LANG=\S+$/, 'export SMARTME_LANG=?'));
  assert.deepEqual(neutral(commands(html['pt-BR'])), neutral(commands(html.en)));
  assert(commands(html.en).includes('export SMARTME_LANG=en'));
  assert(commands(html['pt-BR']).includes('export SMARTME_LANG=pt-BR'));
  assert.match(read(at('docs/github/README.md')), /^export SMARTME_LANG=en\s/m);
  assert.match(read(at('docs/github/README.pt-BR.md')), /^export SMARTME_LANG=pt-BR\s/m);
});
