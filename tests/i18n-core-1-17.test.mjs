// 1.17: núcleo bilíngue (public/i18n.js) sobre um DOM mínimo: escolha da língua, t() com campos e
// plural, chave repetida, tradução da página estática e o seletor que salva a escolha e recarrega.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/i18n.js', import.meta.url), 'utf8');

class Node {
  constructor(tag, attributes = {}) {
    this.tag = tag;
    this.attributes = new Map(Object.entries(attributes));
    this.children = [];
    this.listeners = {};
    this.text = '';
  }
  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  set textContent(value) {
    this.text = String(value);
    this.children = [];
  }
  get textContent() {
    return this.text + this.children.map(child => (typeof child === 'string' ? child : child.textContent)).join('');
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    this.text = '';
    this.children = nodes;
  }
  addEventListener(type, listener) {
    this.listeners[type] = listener;
  }
}
function load({ languages = ['en'], stored = null, storage = 'ok', nodes = [] } = {}) {
  const calls = { reload: 0, saved: [] };
  const localStorage =
    storage === 'blocked'
      ? undefined
      : {
          getItem: () => {
            if (storage === 'throws') throw new Error('SecurityError');
            return stored;
          },
          setItem: (key, value) => {
            if (storage === 'throws') throw new Error('SecurityError');
            calls.saved.push([key, value]);
          },
        };
  const document = {
    documentElement: { lang: '' },
    createElement: tag => new Node(tag),
    querySelectorAll: selector => {
      const name = /^\[([\w-]+)\]$/.exec(selector)[1];
      return nodes.filter(node => node.attributes.has(name));
    },
  };
  const sandbox = { navigator: { languages }, document, location: { reload: () => calls.reload++ } };
  if (localStorage) sandbox.localStorage = localStorage;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  const i18n = vm.runInContext('SmartmeI18n', sandbox);
  return { i18n, document, calls };
}

test('língua: a escolha salva vence; salva inválida ou armazenamento que lança cai na do navegador', () => {
  assert.equal(load({ languages: ['en'], stored: 'pt-BR' }).i18n.lang, 'pt-BR');
  assert.equal(load({ languages: ['pt-BR'], stored: 'en' }).i18n.lang, 'en');
  assert.equal(load({ languages: ['pt-BR'], stored: 'fr' }).i18n.lang, 'pt-BR');
  assert.equal(load({ languages: ['pt-BR'], storage: 'throws' }).i18n.lang, 'pt-BR');
  assert.equal(load({ languages: ['fr-FR', 'pt-BR'], storage: 'blocked' }).i18n.lang, 'pt-BR');
  assert.equal(load({ languages: [] }).i18n.lang, 'en');
});

test('t(): campos, plural por count (só 1 é one), recuo para o inglês e para a chave; chave repetida falha', () => {
  const { i18n } = load({ languages: ['pt-BR'] });
  i18n.messages({
    'x.hello': { en: 'Hello, {name}', 'pt-BR': 'Olá, {name}' },
    'x.count': {
      en: { one: '{count} file', other: '{count} files' },
      'pt-BR': { one: '{count} arquivo', other: '{count} arquivos' },
    },
    'x.onlyEn': { en: 'English only' },
  });
  assert.equal(i18n.t('x.hello', { name: 'Ana' }), 'Olá, Ana');
  assert.equal(i18n.t('x.hello'), 'Olá, {name}');
  assert.equal(i18n.t('x.hello', { name: '{other}' }), 'Olá, {other}');
  assert.equal(i18n.t('x.count', { count: 1 }), '1 arquivo');
  assert.equal(i18n.t('x.count', { count: 0 }), '0 arquivos');
  assert.equal(i18n.t('x.count', { count: 3 }), '3 arquivos');
  assert.equal(i18n.t('x.onlyEn'), 'English only');
  assert.equal(i18n.t('x.missing'), 'x.missing');
  assert.throws(() => i18n.messages({ 'x.hello': { en: 'Again', 'pt-BR': 'De novo' } }), /chave repetida: x\.hello/);
});

test('página estática: texto com quebra, atributos, lang do documento e seletor de língua', () => {
  const title = new Node('h1', { 'data-i18n': 'x.title' }),
    search = new Node('input', { 'data-i18n-placeholder': 'x.search', 'data-i18n-label': 'x.searchLabel' }),
    select = new Node('select', { 'data-language-select': '' });
  const { i18n, document, calls } = load({ languages: ['pt-BR'], nodes: [title, search, select] });
  i18n.messages({
    'x.title': { en: 'Good ideas\nget a room.', 'pt-BR': 'Boas ideias\nganham uma sala.' },
    'x.search': { en: 'Search…', 'pt-BR': 'Buscar…' },
    'x.searchLabel': { en: 'Search rooms', 'pt-BR': 'Buscar salas' },
  });
  i18n.translatePage();
  assert.equal(document.documentElement.lang, 'pt-BR');
  assert.equal(title.text, 'Boas ideias');
  assert.equal(title.children[0].tag, 'br');
  assert.equal(title.children[1], 'ganham uma sala.');
  assert.equal(search.getAttribute('placeholder'), 'Buscar…');
  assert.equal(search.getAttribute('aria-label'), 'Buscar salas');
  assert.deepEqual(
    select.children.map(option => [option.value, option.textContent, option.selected]),
    [
      ['en', 'English', false],
      ['pt-BR', 'Português (Brasil)', true],
    ],
  );
  assert.equal(select.value, 'pt-BR');
  select.value = 'en';
  select.listeners.change();
  assert.deepEqual(calls.saved, [['smartme.lang', 'en']]);
  assert.equal(calls.reload, 1);
});

test('troca de língua: valor fora da lista e armazenamento que lança não recarregam e o seletor volta', () => {
  const select = new Node('select', { 'data-language-select': '' });
  const { i18n, calls } = load({ languages: ['en'], storage: 'throws', nodes: [select] });
  assert.equal(i18n.setLanguage('fr'), false);
  i18n.translatePage();
  select.value = 'pt-BR';
  select.listeners.change();
  assert.equal(select.value, 'en');
  assert.equal(calls.reload, 0);
  assert.deepEqual(calls.saved, []);
});

test('troca de língua sem armazenamento nenhum: não recarrega à toa', () => {
  const { i18n, calls } = load({ languages: ['en'], storage: 'blocked' });
  assert.equal(i18n.setLanguage('pt-BR'), false);
  assert.equal(calls.reload, 0);
});
