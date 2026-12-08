import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const renderer = source.slice(source.indexOf('function messageLinkUrl('), source.search(/const avatar\s*=/));
// DOM restrito: qualquer tentativa de interpretar HTML falha. Os nós guardam
// texto e atributos para exercitar o renderizador público, sem dependência DOM.
class DomNode {
  constructor(type, name = '', text = '') {
    this.nodeType = type;
    this.tagName = name;
    this.data = text;
    this.children = [];
  }
  set innerHTML(value) {
    throw new Error('O corpo não pode interpretar HTML.');
  }
  get textContent() {
    return this.nodeType === 3 ? this.data : this.children.map(node => node.textContent).join('');
  }
  set textContent(value) {
    this.children = [new DomNode(3, '', String(value))];
  }
  append(...nodes) {
    for (const node of nodes) this.children.push(...(node.nodeType === 11 ? node.children : [node]));
  }
  replaceChildren(...nodes) {
    this.children = [];
    this.append(...nodes);
  }
}
const document = {
  createDocumentFragment: () => new DomNode(11),
  createTextNode: text => new DomNode(3, '', text),
  createElement: name => new DomNode(1, name.toUpperCase()),
};
const { renderMessageText } = runInNewContext(renderer + '\n({renderMessageText});', { document, URL });
const render = text => {
  const node = new DomNode(1, 'P');
  renderMessageText(node, text);
  return node;
};
const links = node => node.children.filter(child => child.tagName === 'A');

test('links Markdown HTTP/HTTPS viram âncoras DOM sem perder texto ou quebras de linha', () => {
  const node = render(
    'Antes\n[OpenAI Docs — App Server](https://learn.chatgpt.com/docs/app-server)\ndepois [Local](HTTP://example.test:8080/a%20b?q=1&x=2#parte).',
  );
  const anchors = links(node);
  assert.equal(anchors.length, 2);
  assert.equal(node.textContent, 'Antes\nOpenAI Docs — App Server\ndepois Local.');
  assert.equal(anchors[0].href, 'https://learn.chatgpt.com/docs/app-server');
  assert.equal(anchors[1].href, 'http://example.test:8080/a%20b?q=1&x=2#parte');
  for (const anchor of anchors) {
    assert.equal(anchor.target, '_blank');
    assert.equal(anchor.rel, 'noopener noreferrer');
  }
});
test('esquemas perigosos, URLs relativas, obfuscadas e com controles continuam texto literal', () => {
  const invalid = [
    'javascript:alert%281%29',
    'JaVaScRiPt:alert%281%29',
    'data:text/html,alert',
    'file:///etc/passwd',
    '//example.test/path',
    '/relativo',
    'java&#115;cript:alert',
    'https&#58;//example.test',
    'https://example.test/\u0000x',
    'https://example.test/\u202ex',
    'https://example.test/%0Aalert',
    'https://example.test/%C2%80',
    'https://example.test/\tx',
    'https:///example.test',
    'https://example.test\\@evil.test',
    'https://user:secret@example.test',
    'https://example.test/%zz',
  ];
  for (const value of invalid) {
    const text = 'Antes [Abrir](' + value + ') depois\nFim',
      node = render(text);
    assert.equal(links(node).length, 0, value);
    assert.equal(node.textContent, text);
  }
});
test('HTML e atributos maliciosos são texto, inclusive dentro do rótulo de link válido', () => {
  const label = '<img src=x onerror="globalThis.executed=true">',
    body =
      '<script>globalThis.executed=true</script>\n[' +
      label +
      '](https://example.test/path?q=%22valor%22)\n[x](javascript:alert(1))';
  const node = render(body),
    anchors = links(node);
  assert.equal(anchors.length, 1);
  assert.equal(anchors[0].textContent, label);
  assert(node.textContent.startsWith('<script>globalThis.executed=true</script>\n' + label));
  assert(node.textContent.endsWith('[x](javascript:alert(1))'));
  assert(node.children.every(child => child.nodeType === 3 || child.tagName === 'A'));
  assert(anchors[0].children.every(child => child.nodeType === 3));
});
test('sintaxe não suportada fica literal e nova renderização substitui links antigos', () => {
  const text = '\\[escapado](https://example.test)\n[quebrado](https://example.test\n/path)\n[ ](https://example.test)',
    node = render(text);
  assert.equal(links(node).length, 0);
  assert.equal(node.textContent, text);
  renderMessageText(node, '[Atual](https://example.test/atual)');
  assert.equal(links(node).length, 1);
  renderMessageText(node, 'Sem link\nsegunda linha');
  assert.equal(links(node).length, 0);
  assert.equal(node.textContent, 'Sem link\nsegunda linha');
});
