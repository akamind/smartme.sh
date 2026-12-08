// smartme/no-ui-text (1.17): texto visível do painel e da página /connect mora no catálogo bilíngue
// (SmartmeI18n.messages, public/i18n.js), nunca solto no código. A detecção é heurística e pura
// (exportada para tests/lint-rules.test.mjs): acusa letra fora do ASCII (o português quase sempre
// tem), texto entre tags ou em atributo legível (aria-label, title, placeholder, alt) de um modelo
// HTML, e prosa (começa com Maiúscula seguida de minúsculas, ou frase com pontuação final). Também
// acusa t() direto num modelo HTML: o texto traduzido e os campos dele entram por esc(t(...)).
// Exceção pontual: // eslint-disable-next-line smartme/no-ui-text -- motivo.

import { isSqlText } from './sql-text.mjs';

// SQL não se traduz: comando SQL no começo (isSqlText, o mesmo de smartme/no-sql-in-http) ou trecho de WHERE montado em partes
// ('room_id=? AND recipient_id=?', `${base} AND name=?`): palavra-chave SQL em maiúsculas e um parâmetro
// ou comparação.
const sqlFragment = text =>
  /\b(?:AND|OR|WHERE|ORDER BY|LIMIT|OFFSET|IN|IS)\b/.test(text) && /[=<>]\s*\?|\bIS (?:NOT )?NULL\b|\?\s*$/.test(text);
export const sqlText = text => isSqlText(text) || sqlFragment(text);
const nonAsciiLetter = /(?=\p{L})[^\p{ASCII}]/u,
  word = /\p{L}{2,}/u,
  readableAttribute = /\b(?:aria-label|aria-description|title|placeholder|alt)\s*=\s*"([^"]*)"/g,
  // Maiúscula + minúsculas e depois espaço, pontuação ou fim: 'Nova sala', 'Fechar', 'Erro: x'.
  capitalProse = /^\s*\p{Lu}\p{Ll}+(?:[\s.,:;!?…]|$)/u,
  // Frase em minúsculas com pontuação final: 'tente novamente.'
  sentence = /\p{L}{2,}\s+\p{L}{2,}.*[.!?…]\s*$/u,
  // Nomes de tecla, de cabeçalho e de produto: parecem prosa e não se traduzem.
  codeWords = new Set([
    ...['Enter', 'Escape', 'Tab', 'Backspace', 'Delete', 'Home', 'End', 'Space', 'Bearer'],
    ...['Claude', 'Claude Code', 'Codex', 'Cursor', 'Antigravity', 'VSCode', 'VS Code', 'Grok', 'Gemini', 'PowerShell'],
  ]);

// Texto que um modelo HTML mostra: sem tags (inteiras ou partidas nas pontas) e sem entidades.
export function visibleText(html) {
  return html
    .replace(/<[^<>]*>/g, ' ')
    .replace(/^[^<]*>/, ' ')
    .replace(/<[^>]*$/, ' ')
    .replace(/&#?\w+;/g, ' ');
}
const looksHtml = text => /<\/?[a-z][\w-]*[\s>/]/i.test(text);

// Motivo de o texto contar como visível, ou null. ${} de um modelo chega como \u0000.
export function uiTextReason(text) {
  if (nonAsciiLetter.test(text)) return 'nonAscii';
  if (looksHtml(text)) {
    if (word.test(visibleText(text).replaceAll('\u0000', ' '))) return 'html';
    for (const match of text.matchAll(readableAttribute))
      if (word.test(match[1].replaceAll('\u0000', ' '))) return 'attribute';
    return null;
  }
  const plain = text.replaceAll('\u0000', ' ');
  if (codeWords.has(plain.trim())) return null;
  if (capitalProse.test(plain) || sentence.test(plain)) return 'prose';
  return null;
}

// t() no painel e na /connect; msg() no servidor (src/i18n.mjs) e no conector: a chave é o 1º argumento.
const keyCalls = new Set(['t', 'msg']);
const isT = callee =>
  (callee.type === 'Identifier' && keyCalls.has(callee.name)) ||
  (callee.type === 'MemberExpression' && !callee.computed && keyCalls.has(callee.property.name));
const calleeName = callee =>
  callee.type === 'Identifier' ? callee.name : callee.type === 'MemberExpression' ? callee.property.name : null;
// Primeiro argumento destas chamadas é código (seletor, evento, atributo, chave), não texto.
const codeArgumentCalls = new Set([
  'querySelector',
  'querySelectorAll',
  'closest',
  'matches',
  'getElementById',
  'createElement',
  'addEventListener',
  'removeEventListener',
  'getAttribute',
  'setAttribute',
  'hasAttribute',
  'removeAttribute',
  'toggleAttribute',
  'getItem',
  'setItem',
  'removeItem',
]);
const comparison = new Set(['===', '!==', '==', '!=']);
const headerCalls = new Set(['setHeader', 'appendHeader', 'getHeader', 'removeHeader', 'hasHeader']);
const consoleCall = callee =>
  callee.type === 'MemberExpression' &&
  ((callee.object.type === 'Identifier' && callee.object.name === 'console') ||
    (callee.property.name === 'write' &&
      callee.object.type === 'MemberExpression' &&
      callee.object.object?.name === 'process' &&
      ['stdout', 'stderr'].includes(callee.object.property?.name)));
// Destinos de texto visível fora de modelo HTML: o que chega a eles é texto, mesmo minúsculo e sem acento
// ('conectado'), que a heurística sozinha não distingue de um código ('active').
const textProperties = new Set(['textContent', 'innerText', 'title', 'placeholder', 'ariaLabel', 'alt']),
  textCalls = new Set(['toast', 'toastError', 'confirm', 'alert', 'Error']),
  readableAttributes = new Set(['aria-label', 'aria-description', 'title', 'placeholder', 'alt']);

// Literal em posição de código: chave de catálogo, chave de objeto, comparação, seletor e afins.
function exempt(node) {
  const child = node,
    parent = node.parent;
  if (parent.type === 'Property' && parent.key === child) return true;
  if (parent.type === 'BinaryExpression' && comparison.has(parent.operator)) return true;
  if (parent.type === 'SwitchCase' && parent.test === child) return true;
  if (parent.type === 'ImportDeclaration' || parent.type === 'ExportNamedDeclaration') return true;
  if (parent.type === 'ExpressionStatement' && parent.directive) return true;
  // Cabeçalho HTTP: nome e valor são protocolo ('Connection', 'close', 'Bearer realm="smartme"').
  if (parent.type === 'CallExpression' && headerCalls.has(calleeName(parent.callee))) return true;
  if (parent.type === 'CallExpression' && parent.arguments[0] === child) {
    if (isT(parent.callee) || codeArgumentCalls.has(calleeName(parent.callee))) return true;
  }
  // Dentro do registro do catálogo, em qualquer profundidade.
  for (let ancestor = parent; ancestor; ancestor = ancestor.parent)
    if (ancestor.type === 'CallExpression' && calleeName(ancestor.callee) === 'messages') return true;
  return false;
}

// Caminho e endereço mostrados como estão ('/mcp', 'https://'): não se traduzem.
const pathLike = text => /^\/[\w./-]*$|^[a-z]+:\/\//.test(text);
// O que uma expressão que vira texto leva: literais (ramos de ?:, operandos de ||, ?? e +, argumento de
// esc()) e chamadas t() fora de esc(). Para em t() (chave), em comparação (código) e em outras chamadas.
function textParts(node, out = { literals: [], templates: [], rawT: [] }, escaped = false) {
  if (!node) return out;
  if (node.type === 'Literal' && typeof node.value === 'string') out.literals.push(node);
  else if (node.type === 'TemplateLiteral') out.templates.push(node);
  else if (node.type === 'ConditionalExpression') {
    textParts(node.consequent, out, escaped);
    textParts(node.alternate, out, escaped);
  } else if (node.type === 'LogicalExpression' || (node.type === 'BinaryExpression' && node.operator === '+')) {
    textParts(node.left, out, escaped);
    textParts(node.right, out, escaped);
  } else if (node.type === 'CallExpression' && calleeName(node.callee) === 'esc')
    textParts(node.arguments[0], out, true);
  else if (node.type === 'CallExpression' && isT(node.callee) && !escaped) out.rawT.push(node);
  return out;
}
const shownText = text => (looksHtml(text) ? visibleText(text) : text);
// Contexto do ${} de número index num modelo HTML: texto entre tags, valor de atributo legível ou código.
function slotIsText(quasis, index) {
  const before = quasis.slice(0, index + 1).join('\u0000'),
    open = before.lastIndexOf('<'),
    close = before.lastIndexOf('>');
  if (open <= close) return true;
  const attribute = /([\w-]+)\s*=\s*"[^"]*$/.exec(before.slice(open));
  return attribute !== null && readableAttributes.has(attribute[1].toLowerCase());
}

export const noUiText = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      nonAscii: 'Texto visível fora do catálogo: registre em SmartmeI18n.messages e use t() (docs/ARQUITETURA.md §7).',
      html: 'Texto entre tags num modelo HTML: registre no catálogo e use esc(t(...)).',
      attribute: 'Atributo legível (aria-label, title, placeholder, alt) com texto fixo: use esc(t(...)).',
      prose: 'Texto visível fora do catálogo: registre em SmartmeI18n.messages e use t().',
      unescapedT: 't() num modelo HTML entra por esc(t(...)): os campos podem trazer dado de terceiros.',
      dynamicKey: "A chave de t() é um texto literal ('area.chave'); escolha entre chaves com ?: fora da chamada.",
      fragment: 'Texto visível fora do catálogo (vai para a tela por aqui): registre no catálogo e use t().',
    },
  },
  create(context) {
    const reported = new Set(),
      report = (node, messageId) => {
        if (reported.has(node)) return;
        reported.add(node);
        context.report({ node, messageId });
      };
    const check = (node, text) => {
      if (exempt(node) || sqlText(text.replaceAll('\u0000', '?'))) return;
      const reason = uiTextReason(text);
      if (reason) report(node, reason);
    };
    // html: o destino é um modelo HTML, onde t() só entra por esc().
    const checkSink = (expression, html = false) => {
      const parts = textParts(expression);
      for (const literal of parts.literals)
        if (!exempt(literal) && word.test(shownText(literal.value)) && !pathLike(literal.value))
          report(literal, 'fragment');
      // Modelo num destino de texto (mensagem de erro, console): o texto fixo dele conta.
      for (const template of parts.templates)
        if (word.test(shownText(template.quasis.map(quasi => quasi.value.cooked ?? '').join(' '))))
          report(template, 'fragment');
      if (html) for (const call of parts.rawT) report(call, 'unescapedT');
    };
    return {
      AssignmentExpression(node) {
        const target = node.left;
        // el.dataset.placeholder é atributo data-* (código), não o placeholder visível.
        const dataset = target.object?.type === 'MemberExpression' && target.object.property?.name === 'dataset';
        if (
          target.type === 'MemberExpression' &&
          !target.computed &&
          textProperties.has(target.property.name) &&
          !dataset
        )
          checkSink(node.right);
      },
      CallExpression(node) {
        const name = calleeName(node.callee);
        // Chave literal: os testes conferem cada chave usada contra o catálogo lendo o código.
        if (isT(node.callee) && !(node.arguments[0]?.type === 'Literal' && typeof node.arguments[0].value === 'string'))
          report(node, 'dynamicKey');
        if (textCalls.has(name)) checkSink(node.arguments[0]);
        // Servidor: a mensagem de ensure(valor, status, mensagem) e de codedError(código, mensagem) vai ao
        // cliente; console e process.stdout/stderr.write, ao operador ou ao agente.
        if (name === 'ensure') checkSink(node.arguments[2]);
        if (name === 'codedError') checkSink(node.arguments[1]);
        if (consoleCall(node.callee)) for (const argument of node.arguments) checkSink(argument);
        if (name === 'setAttribute' && readableAttributes.has(node.arguments[0]?.value)) checkSink(node.arguments[1]);
      },
      NewExpression(node) {
        const name = calleeName(node.callee);
        // AppError(status, mensagem); os demais erros (Error, ConfigError, ArgumentError…) levam a mensagem primeiro.
        if (name === 'AppError') checkSink(node.arguments[1]);
        else if (/Error$/.test(name ?? '')) checkSink(node.arguments[0]);
      },
      Literal(node) {
        if (typeof node.value === 'string') check(node, node.value);
      },
      TemplateLiteral(node) {
        if (node.parent.type === 'TaggedTemplateExpression') return;
        const joined = node.quasis.map(quasi => quasi.value.cooked ?? quasi.value.raw).join('\u0000');
        check(node, joined);
        if (!looksHtml(joined)) return;
        const quasis = node.quasis.map(quasi => quasi.value.cooked ?? quasi.value.raw);
        node.expressions.forEach((expression, index) => {
          if (slotIsText(quasis, index)) checkSink(expression, true);
          else for (const call of textParts(expression).rawT) report(call, 'unescapedT');
        });
      },
    };
  },
};
