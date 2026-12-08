// 1.17: painel e /connect bilíngues. O catálogo (SmartmeI18n.messages, public/i18n.js) tem as duas
// línguas lado a lado; aqui se confere que elas andam juntas: toda chave com en e pt-BR, mesmos campos
// {nome}, nenhuma marcação, toda chave usada existe na página que a usa e toda chave registrada é usada.
// O HTML estático traz o texto em inglês, igual ao do catálogo, e nenhum texto fora de data-i18n.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import vm from 'node:vm';
import { panel, connectPage } from './panel-harness.mjs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const panelModules = JSON.parse(read('panel/build.json')).modules;
const codeFiles = panelModules.filter(file => !file.startsWith('messages/')).map(file => 'panel/' + file);
const messageFiles = readdirSync(new URL('../panel/messages/', import.meta.url)).map(file => 'panel/messages/' + file);
const languages = ['en', 'pt-BR'];

// Registros de um arquivo: cada bloco `SmartmeI18n.messages({` ... `});` de coluna 0.
function registrations(source) {
  return [...source.matchAll(/^SmartmeI18n\.messages\(\{\n[\s\S]*?^\}\);$/gm)].map(match => match[0]);
}
function catalogOf(sources) {
  const sandbox = { navigator: { languages: ['en'] } };
  vm.createContext(sandbox);
  vm.runInContext(read('public/i18n.js'), sandbox);
  for (const source of sources) for (const block of registrations(source)) vm.runInContext(block, sandbox);
  return new Map(vm.runInContext('SmartmeI18n.entries()', sandbox));
}
const pages = {
  panel: {
    catalog: catalogOf([...messageFiles, 'public/panel-activity.js'].map(read)),
    code: [...codeFiles, 'public/panel-activity.js'],
    html: 'public/index.html',
  },
  connect: {
    catalog: catalogOf([read('public/connect.js')]),
    code: ['public/connect.js'],
    html: 'public/connect.html',
  },
};
const usedKeys = source => [...source.matchAll(/\bt\(\s*'([^']+)'/g)].map(match => match[1]);
const htmlKeys = html => [...html.matchAll(/\bdata-i18n(?:-[a-z]+)?="([^"]+)"/g)].map(match => match[1]);
const fields = text => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();

test('catálogo: toda chave tem en e pt-BR, com os mesmos campos, sem marcação e sem texto vazio', () => {
  for (const [name, page] of Object.entries(pages))
    for (const [key, entry] of page.catalog) {
      const where = name + ': ' + key;
      assert.match(key, /^[a-z][\w-]*(?:\.[\w-]+)+$/, where + ': chave no formato area.nome');
      assert.deepEqual(Object.keys(entry).sort(), languages, where + ': exatamente en e pt-BR');
      const forms = value => (typeof value === 'string' ? { text: value } : value);
      const shape = forms(entry.en);
      assert.deepEqual(Object.keys(forms(entry['pt-BR'])).sort(), Object.keys(shape).sort(), where + ': mesma forma');
      if (typeof entry.en !== 'string') assert.deepEqual(Object.keys(shape).sort(), ['one', 'other'], where);
      for (const form of Object.keys(shape)) {
        const en = forms(entry.en)[form],
          pt = forms(entry['pt-BR'])[form];
        for (const text of [en, pt]) {
          assert.equal(typeof text, 'string', where);
          assert.ok(text.trim(), where + ': texto vazio');
          assert.doesNotMatch(text, /<\/?[a-z]/i, where + ': sem marcação (o HTML usa esc(t(...)))');
        }
        assert.deepEqual(fields(pt), fields(en), where + ': campos {nome} iguais nas duas línguas');
      }
    }
});

test('catálogo: toda chave usada existe na página que a usa, e toda chave registrada é usada', () => {
  for (const [name, page] of Object.entries(pages)) {
    const used = new Set([...page.code.map(read).flatMap(usedKeys), ...htmlKeys(read(page.html))]);
    for (const key of used) assert.ok(page.catalog.has(key), name + ': chave usada sem registro: ' + key);
    for (const key of page.catalog.keys()) assert.ok(used.has(key), name + ': chave registrada sem uso: ' + key);
  }
});

// Texto visível de um HTML: sem script, style, comentários e conteúdo dos elementos data-i18n.
function strayText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<!--[\s\S]*?-->/g, ' ')
    .replace(/(<(\w+)[^>]*\bdata-i18n="[^"]+"[^>]*>)[\s\S]*?<\/\2>/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#?\w+;/g, ' ');
}
const brand = new Set(['smartme']);

test('HTML estático: texto em inglês igual ao catálogo, atributos legíveis traduzidos, nada fora de data-i18n', () => {
  for (const [name, page] of Object.entries(pages)) {
    const html = read(page.html),
      en = key => page.catalog.get(key)?.en;
    for (const match of html.matchAll(/<(\w+)[^>]*\bdata-i18n="([^"]+)"[^>]*>([\s\S]*?)<\/\1>/g)) {
      const [, tag, key, inner] = match;
      assert.doesNotMatch(inner.replace(/<br>/g, ''), /</, name + ': data-i18n só com texto e <br>: ' + key);
      assert.equal(inner.replace(/<br>/g, '\n').replace(/&amp;/g, '&'), en(key), name + ': ' + tag + ' ' + key);
    }
    for (const match of html.matchAll(/<\w+[^>]*>/g)) {
      const tag = match[0];
      for (const [attribute, data] of [
        ['placeholder', 'placeholder'],
        ['aria-label', 'label'],
        ['title', 'title'],
        ['alt', 'alt'],
      ]) {
        const value = new RegExp('\\s' + attribute + '="([^"]*)"').exec(tag)?.[1];
        if (value === undefined || !/\p{L}{2,}/u.test(value)) continue;
        const key = new RegExp('\\sdata-i18n-' + data + '="([^"]+)"').exec(tag)?.[1];
        assert.ok(key, name + ': ' + attribute + ' sem data-i18n-' + data + ': ' + tag);
        assert.equal(value, en(key), name + ': ' + attribute + ' ' + key);
      }
      if (/<meta\s[^>]*name="description"/.test(tag)) {
        const key = /data-i18n-content="([^"]+)"/.exec(tag)?.[1];
        assert.ok(key, name + ': meta description sem data-i18n-content');
        assert.equal(/\scontent="([^"]*)"/.exec(tag)[1], en(key), name + ': meta description');
      }
    }
    const words = (strayText(html).match(/\p{L}{2,}/gu) ?? []).filter(word => !brand.has(word));
    assert.deepEqual(words, [], name + ': texto fora de data-i18n');
    assert.match(html, /<html lang="en">/, name + ': o HTML declara a língua do texto que traz');
  }
});

test('língua: navegador em inglês mostra o painel em inglês; pt e pt-PT caem no português; o resto, inglês', async t => {
  const en = await panel(t, { lang: 'en' });
  assert.equal(en.run('SmartmeI18n.lang'), 'en');
  assert.equal(en.document.documentElement.lang, 'en');
  assert.equal(en.run("t('role.observer')"), 'Observer');
  for (const [tag, expected] of [
    ['pt-BR', 'pt-BR'],
    ['pt-PT', 'pt-BR'],
    ['pt', 'pt-BR'],
    ['en-GB', 'en'],
    ['es-ES', 'en'],
    ['de', 'en'],
  ]) {
    const view = await panel(t, { lang: tag });
    assert.equal(view.run('SmartmeI18n.lang'), expected, tag);
  }
  const page = connectPage({ manifest: {}, lang: 'en' });
  assert.equal(page.run('SmartmeI18n.lang'), 'en');
});
