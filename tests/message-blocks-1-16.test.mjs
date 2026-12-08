// B20 (1.16): blocos cercados por três crases, código em linha, diffs e tabelas Markdown no texto das
// mensagens (salas, DMs e auditoria usam o mesmo renderizador). DOM restrito, como em
// tests/message-links.test.mjs: interpretar HTML falha; só nós e textContent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const renderer = source.slice(source.indexOf('function messageLinkUrl('), source.search(/const avatar\s*=/));
class DomNode {
  constructor(type, name = '', text = '') {
    this.nodeType = type;
    this.tagName = name;
    this.data = text;
    this.className = '';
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
const elements = node => node.children.filter(child => child.nodeType === 1);
const shape = node =>
  node.children.map(child =>
    child.nodeType === 3 ? ['texto', child.data] : [child.tagName, child.className, child.textContent],
  );

test('bloco cercado vira <pre><code> com o texto literal; as cercas saem e o resto fica', () => {
  const node = render('Antes\n```js\nconst a = "<b>1</b>";\n  if (a) run();\n```\nDepois [link](https://example.test)');
  const [pre, link] = elements(node);
  assert.equal(pre.tagName, 'PRE');
  assert.equal(pre.className, 'message-code');
  assert.equal(pre.children.length, 1);
  assert.equal(pre.children[0].tagName, 'CODE');
  assert.equal(pre.textContent, 'const a = "<b>1</b>";\n  if (a) run();');
  assert.equal(link.tagName, 'A');
  assert.equal(node.textContent, 'Antes' + 'const a = "<b>1</b>";\n  if (a) run();' + 'Depois link');
});

test('diff e patch marcam as linhas por classe; cabeçalhos +++ e --- ficam sem marca', () => {
  for (const lang of ['diff', 'patch', 'DIFF']) {
    const [pre] = elements(render('```' + lang + '\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-velho\n+novo\n contexto\n```'));
    assert.equal(pre.className, 'message-code message-diff', lang);
    assert.deepEqual(
      pre.children[0].children.map(span => [span.className, span.textContent]),
      [
        ['', '--- a/x\n+++ b/x\n'],
        ['diff-hunk', '@@ -1 +1 @@\n'],
        ['diff-del', '-velho\n'],
        ['diff-add', '+novo\n'],
        ['', ' contexto'],
      ],
      lang,
    );
  }
  // Sem a linguagem, + e - são texto comum de código.
  const [plain] = elements(render('```\n+novo\n```'));
  assert.equal(plain.className, 'message-code');
  assert.equal(plain.children[0].children[0].nodeType, 3);
});

test('diff grande não monta um elemento por linha: linhas iguais juntas e, depois de 400 grupos, texto só', () => {
  const blank = elements(render('```diff\n' + '\n'.repeat(15990) + '```'))[0].children[0];
  assert.equal(blank.children.length, 1, 'linhas sem marca seguidas viram um nó');
  const lines = Array.from({ length: 8000 }, (_, i) => (i % 2 ? '-' : '+')),
    code = elements(render('```diff\n' + lines.join('\n') + '\n```'))[0].children[0];
  assert.equal(code.children.length, 401);
  assert.equal(code.children.filter(node => node.nodeType === 1).length, 400);
  assert.equal(code.children.at(-1).nodeType, 3, 'o resto vai sem cor, num nó de texto');
  assert.equal(code.textContent, lines.join('\n'), 'o texto continua inteiro');
});

test('código em linha não vira link; link fora dele continua', () => {
  const node = render('Rode `npm test` e veja `[x](https://a.test)` ou [docs](https://b.test).');
  assert.deepEqual(shape(node), [
    ['texto', 'Rode '],
    ['CODE', 'message-inline-code', 'npm test'],
    ['texto', ' e veja '],
    ['CODE', 'message-inline-code', '[x](https://a.test)'],
    ['texto', ' ou '],
    ['A', '', 'docs'],
    ['texto', '.'],
  ]);
  // Crase sem par, ou atravessando a linha, fica literal.
  assert.equal(elements(render('meio ` solto\noutra ` linha')).length, 0);
});

test('tabela Markdown vira bloco monoespaçado como foi escrita; sem separador, é texto', () => {
  const table = '| Nome | Valor |\n|:-----|------:|\n| a    | 1     |\n| b    | 2     |';
  const node = render('Resumo:\n' + table + '\nfim');
  assert.deepEqual(shape(node), [
    ['texto', 'Resumo:'],
    ['PRE', 'message-table', table],
    ['texto', 'fim'],
  ]);
  assert.equal(elements(render('| só uma linha |\nsem separador')).length, 0);
  assert.equal(elements(render('| a |\n| -- |')).length, 0, 'separador precisa de três hífens');
});

test('injeção: HTML, javascript: e controles de direção dentro do código não agem', () => {
  const hostile =
    '```html\n<script>globalThis.executed=true</script>\n<a href="javascript:alert(1)">x</a>\nif (ok‮) {}\n```';
  const [pre] = elements(render(hostile));
  assert.equal(globalThis.executed, undefined);
  assert.equal(
    pre.textContent,
    '<script>globalThis.executed=true</script>\n<a href="javascript:alert(1)">x</a>\nif (ok[U+202E]) {}',
  );
  assert(pre.children.every(child => child.tagName === 'CODE'));
  assert(pre.children[0].children.every(child => child.nodeType === 3));
  const [inline] = elements(render('veja `a⁦b⁩c`'));
  assert.equal(inline.textContent, 'a[U+2066]b[U+2069]c');
  // Fora do código, o texto segue como antes (o painel já isola nomes; a mensagem não muda).
  assert.equal(render('texto ‮ comum').textContent, 'texto ‮ comum');
});

test('bloco sem fechamento vai até o fim; cerca com quatro crases ou recuo grande é texto', () => {
  const [open] = elements(render('início\n```\nlinha 1\nlinha 2'));
  assert.equal(open.textContent, 'linha 1\nlinha 2');
  assert.equal(elements(render('````\nx\n````')).length, 0);
  assert.equal(elements(render('    ```\nx\n    ```')).length, 0);
  // Linguagem: a primeira palavra (até 32 caracteres de [\w+.#-]); o resto da linha é ignorado, mas
  // crase nele desfaz a cerca.
  assert.equal(elements(render('```c++ extra\nx\n```'))[0].textContent, 'x');
  assert.equal(elements(render('```diff título\n+a\n```'))[0].className, 'message-code message-diff');
  assert(elements(render('```js `x`\ny')).every(node => node.tagName !== 'PRE'));
});

test('entradas adversariais de 16 mil caracteres renderizam em tempo linear', () => {
  const cases = [
    '`'.repeat(16000),
    '|'.repeat(16000),
    '```\n'.repeat(4000),
    '| a |\n|---|\n'.repeat(1200),
    ('-'.repeat(30) + '|').repeat(500),
    '[' + 'x'.repeat(15990) + '](',
  ];
  for (const text of cases) {
    const started = performance.now();
    render(text);
    assert(performance.now() - started < 200, text.slice(0, 20));
  }
});
