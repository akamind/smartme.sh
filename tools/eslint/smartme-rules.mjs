// Plugin ESLint local do smartme.sh, sem dependências: camadas de import (smartme/layers), SQL fora do
// HTTP e do MCP (smartme/no-sql-in-http) e texto visível fora do catálogo bilíngue (smartme/no-ui-text,
// em ui-text.mjs). Resolução e classificação são funções puras, exportadas para
// tests/lint-rules.test.mjs; as regras só as ligam ao AST.
import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { noUiText } from './ui-text.mjs';
import { isFiller, isSqlText } from './sql-text.mjs';

export { isSqlText };

export const projectRoot = fileURLToPath(new URL('../../', import.meta.url));

// Caminho relativo à raiz, com '/', ou null fora dela.
export function projectPath(file, root = projectRoot) {
  const path = relative(root, file);
  if (!path || path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) return null;
  return path.split(sep).join('/');
}

// Resolve como o carregador ESM do Node: './', '../' e '/' contra o URL de quem importa
// (o que também desfaz '%2e%2e', '//' e '?consulta'), 'file:' como URL absoluto. Devolve
// { kind: 'builtin' } (node:*), { kind: 'package' } (nome nu), { kind: 'url' } (outro
// esquema), { kind: 'invalid' } ou { kind: 'file', path } (path null fora da raiz).
export function resolveSpecifier(specifier, importerFile, root = projectRoot) {
  let url;
  try {
    url = /^\.{0,2}\//.test(specifier) ? new URL(specifier, pathToFileURL(importerFile)) : new URL(specifier);
  } catch {
    return { kind: 'package' };
  }
  if (url.protocol === 'node:') return { kind: 'builtin' };
  if (url.protocol !== 'file:') return { kind: 'url' };
  try {
    return { kind: 'file', path: projectPath(fileURLToPath(url), root) };
  } catch {
    return { kind: 'invalid' };
  }
}

const inside = (path, directory) => path?.startsWith(directory + '/') === true;
const httpOrMcp = path =>
  ['src/http.mjs', 'src/files-http.mjs', 'src/mcp.mjs'].includes(path) ||
  inside(path, 'src/http') ||
  inside(path, 'src/mcp');

// Política pelo caminho de quem importa. Fundações e conector têm lista do que podem importar
// (allow; strict: também recusa pacote e URL); Store, HTTP e MCP, do que não podem (deny).
// Extrair um módulo novo dentro da própria camada continua livre em todas.
function layerOf(importer) {
  if (importer === 'src/errors.mjs') return { messageId: 'errors', allow: () => false };
  // 1.18: src/i18n.mjs é fundação (só lê os catálogos de src/messages/, dados puros); validation.mjs a usa.
  if (importer === 'src/validation.mjs')
    return { messageId: 'validation', allow: path => path === 'src/errors.mjs' || path === 'src/i18n.mjs' };
  if (importer === 'src/i18n.mjs') return { messageId: 'i18n', allow: path => inside(path, 'src/messages') };
  if (inside(importer, 'src/messages')) return { messageId: 'messages', allow: path => inside(path, 'src/messages') };
  if (inside(importer, 'connector'))
    return { messageId: 'connector', allow: path => inside(path, 'connector'), strict: true };
  if (inside(importer, 'src/store'))
    return { messageId: 'store', deny: path => path === 'src/store.mjs' || httpOrMcp(path) };
  if (httpOrMcp(importer)) return { messageId: 'facade', deny: path => inside(path, 'src/store'), lazy: true };
  return null;
}

// src/store/** é interno do Store: fora da própria camada, só a fachada src/store.mjs o importa, em
// qualquer arquivo do projeto. Sem isso, um módulo sem camada (src/zz-helper.mjs, scripts/, tests/) que
// importasse src/store/db.mjs abriria o banco sem a fachada, e HTTP ou MCP poderiam importá-lo.
// Exceções, uma por arquivo e com o motivo:
export const storeInternalsImporters = new Set([
  // Teste unitário do esqueleto UTS #39 (confusables.mjs) e da procedência dos dados gerados
  // (confusables-data.mjs: versão do Unicode, SHA-256 e contagem).
  'tests/store-b16.test.mjs',
]);
const importsStoreInternals = (importer, path) =>
  inside(path, 'src/store') && importer !== 'src/store.mjs' && !storeInternalsImporters.has(importer);

// messageId da violação (null = permitido) para o alvo devolvido por resolveSpecifier.
export function layerViolation(importer, target) {
  const layer = layerOf(importer);
  if (!layer) return target.kind === 'file' && importsStoreInternals(importer, target.path) ? 'internals' : null;
  if (layer.deny) return target.kind === 'file' && layer.deny(target.path) ? layer.messageId : null;
  if (target.kind === 'file') return layer.allow(target.path) ? null : layer.messageId;
  if (target.kind === 'builtin') return null;
  if (target.kind === 'invalid' || layer.strict) return layer.messageId;
  return null;
}

// import() com especificador calculado não tem alvo conferível: as camadas o recusam, menos
// HTTP e MCP (lazy), que podem carregar módulos sob demanda.
export function refusesComputedImport(importer) {
  const layer = layerOf(importer);
  return layer !== null && !layer.lazy;
}

// Limites de smartme/layers (a regra vê import/export, import(), require() e import.meta.resolve):
// - require() vale por nome (`require`, também o global do CommonJS), pela função devolvida por
//   createRequire (variável inicializada ou atribuída, `createRequire(u)(x)`, import renomeado,
//   `module.createRequire`) e por `.resolve` de qualquer uma delas; import.meta.resolve(x) conta como
//   import de x. O especificador calculado segue a regra do import() calculado;
// - import() calculado continua livre em HTTP/MCP (lazy) e em arquivos sem camada;
// - fica fora o que exige análise de fluxo: função require recebida por parâmetro ou retorno, o URL
//   de import.meta.resolve guardado e lido depois, module.register;
// - um symlink dentro do projeto apontando para src/store/ é resolvido pelo nome, não pelo destino.

// Detecção de SQL em tools/eslint/sql-text.mjs, compartilhada com smartme/no-ui-text (que isenta SQL).
// Texto montado como partes: string fixa ou null para cada expressão, que vira '?'.
const joinParts = parts => parts.map(part => part ?? '?').join('');
const quasiText = quasi => quasi.value.cooked ?? quasi.value.raw;
// Texto de um literal de template: cada expressão vira '?' (`SELECT ${a} FROM t` → 'SELECT ? FROM t').
export const templateText = quasis => quasis.map(quasiText).join('?');

// SQL no começo do texto montado. Se ele começa por expressão (`${x}SELECT …`, `${a} ${b} DELETE FROM t`),
// vale o primeiro texto fixo depois das expressões e do enchimento iniciais.
export function startsWithSql(parts) {
  let start = 0;
  while (start < parts.length && (parts[start] === null || isFiller(parts[start]))) start++;
  return isSqlText(joinParts(parts.slice(parts.slice(0, start).includes(null) ? start : 0)));
}

// Membros do Store que executam SQL ou abrem transação.
export const sqlMembers = new Set(['all', 'exec', 'get', 'run', 'statement', 'statements', 'tx']);

function literalText(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return templateText(node.quasis);
  return null;
}
function memberName(node) {
  if (node.computed) return literalText(node.property);
  return node.property.type === 'Identifier' ? node.property.name : null;
}
function keyName(property) {
  if (property.computed) return literalText(property.key);
  return property.key.type === 'Identifier' ? property.key.name : literalText(property.key);
}
// Membro que executa SQL ou calculado (`store[k]`, `{ [k]: f } = store`): o nome não é conferível.
const sqlOrComputed = (name, computed) => sqlMembers.has(name) || (computed && name === null);

// Partes de texto de um nó (ver joinParts) e operandos de uma concatenação com +, já achatada.
function textParts(node) {
  if (node.type === 'Literal') return [typeof node.value === 'string' ? node.value : null];
  if (node.type === 'TemplateLiteral')
    return node.quasis.flatMap((quasi, i) => (i ? [null, quasiText(quasi)] : [quasiText(quasi)]));
  return [null];
}
const isPlus = node => node?.type === 'BinaryExpression' && node.operator === '+';
const plusOperands = node => (isPlus(node) ? [...plusOperands(node.left), ...plusOperands(node.right)] : [node]);
const isStringNode = node =>
  node.type === 'TemplateLiteral' || (node.type === 'Literal' && typeof node.value === 'string');

// Variável de um identificador pelo escopo léxico (sourceCode.getScope), ou null.
function variableOf(sourceCode, identifier) {
  for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
    const variable = scope.set.get(identifier.name);
    if (variable) return variable;
  }
  return null;
}
const importedName = specifier =>
  specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value;
// import.meta.resolve(x): resolve x como o carregador, para ler ou importar depois.
const isImportMetaResolve = callee =>
  callee.type === 'MemberExpression' &&
  callee.object.type === 'MetaProperty' &&
  callee.object.meta.name === 'import' &&
  callee.object.property.name === 'meta' &&
  memberName(callee) === 'resolve';

// Funções require de um arquivo: `require`, o resultado de createRequire (por nome, import renomeado
// de node:module ou `x.createRequire`) e as variáveis que o recebem, resolvidas no fim do arquivo.
function requireTracker(sourceCode) {
  const factories = new Set(),
    functions = new Set();
  const isFactory = callee =>
    (callee.type === 'Identifier' &&
      (callee.name === 'createRequire' || factories.has(variableOf(sourceCode, callee)))) ||
    (callee.type === 'MemberExpression' && memberName(callee) === 'createRequire');
  const isRequire = node =>
    (node.type === 'Identifier' && (node.name === 'require' || functions.has(variableOf(sourceCode, node)))) ||
    (node.type === 'CallExpression' && isFactory(node.callee));
  return {
    importFrom(node) {
      if (!['node:module', 'module'].includes(node.source.value)) return;
      for (const specifier of node.specifiers)
        if (specifier.type === 'ImportSpecifier' && importedName(specifier) === 'createRequire')
          factories.add(variableOf(sourceCode, specifier.local));
    },
    bind(target, value) {
      if (target?.type === 'Identifier' && value?.type === 'CallExpression' && isFactory(value.callee))
        functions.add(variableOf(sourceCode, target));
    },
    // Especificador de require(x) ou require.resolve(x); undefined quando a chamada não é require.
    source(call) {
      const callee = call.callee,
        target = callee.type === 'MemberExpression' && memberName(callee) === 'resolve' ? callee.object : callee;
      return isRequire(target) ? (call.arguments[0] ?? null) : undefined;
    },
  };
}

const layers = {
  meta: {
    type: 'problem',
    docs: { description: 'Camadas de import do smartme.sh, com o especificador resolvido a partir do arquivo.' },
    schema: [],
    messages: {
      errors: 'errors.mjs não importa módulos do projeto.',
      validation: 'validation.mjs só importa ./errors.mjs e ./i18n.mjs.',
      i18n: 'i18n.mjs só importa os catálogos de ./messages/.',
      messages: 'Catálogo de src/messages/ é dado puro: só o índice importa os catálogos irmãos.',
      store: 'src/store/** não importa a fachada ../store.mjs (ciclo) nem http/mcp.',
      connector: 'connector/** importa só node:* e ./ (o build gera um arquivo único sem dependências).',
      facade: 'HTTP e MCP chegam ao Store só pela fachada src/store.mjs, nunca por src/store/**.',
      internals:
        'src/store/** é interno do Store: fora dele, só a fachada src/store.mjs o importa (exceções em storeInternalsImporters).',
      computed:
        'import(), require() ou import.meta.resolve com especificador calculado: a regra de camadas só confere texto fixo.',
    },
  },
  create(context) {
    const importer = projectPath(context.filename);
    if (!importer) return {};
    const requires = requireTracker(context.sourceCode),
      calls = [];
    function check(source) {
      if (!source) return;
      const specifier = literalText(source);
      if (specifier === null) {
        if (refusesComputedImport(importer)) context.report({ node: source, messageId: 'computed' });
        return;
      }
      const messageId = layerViolation(importer, resolveSpecifier(specifier, context.filename));
      if (messageId) context.report({ node: source, messageId });
    }
    return {
      ImportDeclaration(node) {
        check(node.source);
        requires.importFrom(node);
      },
      ExportNamedDeclaration: node => check(node.source),
      ExportAllDeclaration: node => check(node.source),
      ImportExpression: node => check(node.source),
      CallExpression(node) {
        if (isImportMetaResolve(node.callee)) check(node.arguments[0] ?? null);
        else calls.push(node);
      },
      VariableDeclarator: node => requires.bind(node.id, node.init),
      AssignmentExpression(node) {
        if (node.operator === '=') requires.bind(node.left, node.right);
      },
      'Program:exit'() {
        for (const call of calls) {
          const source = requires.source(call);
          if (source !== undefined) check(source);
        }
      },
    };
  },
};

// Quem guarda o Store num arquivo, pelo escopo léxico (sourceCode.getScope), sem análise de fluxo. Store é
// `store`, `x.store`, `x['store']`, `x?.store`, uma variável inicializada ou atribuída com Store (também em
// cadeia, `const t = s`), o nome de `{ store: st }` e os ramos de `a ?? b`, `a || b` e `c ? a : b`. O protótipo
// conta como Store: `Store.prototype`, com a classe por nome, import renomeado (`{ Store as S }`),
// `facade.Store` ou `store.constructor`. As ligações são resolvidas no fim do arquivo, então o uso pode vir
// antes da declaração (função que usa um alias declarado depois).
function storeTracker(sourceCode) {
  const aliases = new Set(),
    classes = new Set(),
    links = [];
  const lookup = identifier => variableOf(sourceCode, identifier);
  const marked = (set, node) => set.size > 0 && node?.type === 'Identifier' && set.has(lookup(node));
  function isStoreClass(node) {
    if (node?.type === 'Identifier') return node.name === 'Store' || marked(classes, node);
    if (node?.type !== 'MemberExpression') return false;
    const name = memberName(node);
    return name === 'Store' || (name === 'constructor' && holdsStore(node.object));
  }
  function holdsStore(node) {
    switch (node?.type) {
      case 'Identifier':
        return node.name === 'store' || marked(aliases, node);
      case 'MemberExpression': {
        const name = memberName(node);
        return name === 'store' || (name === 'prototype' && isStoreClass(node.object));
      }
      case 'ChainExpression':
        return holdsStore(node.expression);
      case 'LogicalExpression':
        return holdsStore(node.left) || holdsStore(node.right);
      case 'ConditionalExpression':
        return holdsStore(node.consequent) || holdsStore(node.alternate);
      // O protótipo de Store também é Store: Object.getPrototypeOf(store), Reflect.getPrototypeOf(store).
      case 'CallExpression':
        return isGlobalCall(node, ['Object', 'Reflect'], 'getPrototypeOf') && holdsStore(node.arguments[0]);
      default:
        return false;
    }
  }
  // Nome ligado diretamente (`{ store: st }`, `{ store: st = x }`, import { Store as S }).
  function bind(set, target) {
    const identifier = target?.type === 'AssignmentPattern' ? target.left : target;
    const variable = identifier?.type === 'Identifier' ? lookup(identifier) : null;
    if (variable) set.add(variable);
  }
  // Nome que recebe um valor (`const s = v`, `s = v`, `(s = v) =>`): decidido no fim, até estabilizar.
  function link(target, value) {
    if (target?.type === 'Identifier' && value) links.push([lookup(target), value]);
  }
  function settle() {
    for (let grew = true; grew;) {
      grew = false;
      for (const [variable, value] of links)
        for (const [set, holds] of [
          [aliases, holdsStore],
          [classes, isStoreClass],
        ])
          if (variable && !set.has(variable) && holds(value)) {
            set.add(variable);
            grew = true;
          }
    }
  }
  // Padrão de objeto aplicado a Store: `const { a } = store`, `({ a } = s)`, default `({ a } = store) =>`,
  // ou aninhado sob a chave store (`{ store: { a } }`).
  function patternHoldsStore(pattern) {
    const holder = pattern.parent;
    switch (holder?.type) {
      case 'VariableDeclarator':
        return holder.id === pattern && holdsStore(holder.init);
      case 'AssignmentExpression':
        return holder.left === pattern && holdsStore(holder.right);
      case 'AssignmentPattern':
        return holder.left === pattern && (holdsStore(holder.right) || patternHoldsStore(holder));
      case 'Property':
        return holder.value === pattern && keyName(holder) === 'store';
      default:
        return false;
    }
  }
  return { aliases, classes, holdsStore, patternHoldsStore, bind, link, settle };
}

// Chamada a Global.nome(…) com o global pelo nome (Reflect.get, Object.getPrototypeOf).
function isGlobalCall(node, globals, name) {
  const callee = node?.type === 'CallExpression' ? node.callee : null;
  return (
    callee?.type === 'MemberExpression' &&
    callee.object.type === 'Identifier' &&
    globals.includes(callee.object.name) &&
    memberName(callee) === name
  );
}
// Partes de texto de uma expressão qualquer (concatenação com + achatada; o resto vira null).
const exprParts = node => (isPlus(node) ? plusOperands(node) : [node]).flatMap(textParts);
const alreadySql = nodes => nodes.some(node => node && startsWithSql(exprParts(node)));
// Texto montado por 'SELECT '.concat(…) ou ['SELECT', cols, 'FROM t'].join(' '): as partes, ou null. Uma
// peça que já é SQL sozinha fica com Literal/TemplateLiteral/BinaryExpression (sem aviso repetido).
function builtParts(node) {
  const callee = node.callee;
  if (callee.type !== 'MemberExpression') return null;
  const name = memberName(callee);
  if (name === 'concat' && isStringNode(callee.object)) {
    if (alreadySql([callee.object, ...node.arguments])) return null;
    return [...textParts(callee.object), ...node.arguments.flatMap(exprParts)];
  }
  if (name === 'join' && callee.object.type === 'ArrayExpression') {
    const elements = callee.object.elements;
    if (alreadySql(elements.filter(element => element?.type !== 'SpreadElement'))) return null;
    const separator = node.arguments.length === 0 ? ',' : literalText(node.arguments[0]);
    return elements.flatMap((element, i) => [
      ...(i ? [separator] : []),
      ...(element && element.type !== 'SpreadElement' ? exprParts(element) : [null]),
    ]);
  }
  return null;
}

// Limites de smartme/no-sql-in-http (de propósito sem análise de fluxo; o Store e a revisão cobrem o resto):
// - reflexão coberta: Reflect.get(store, k) com k de SQL ou calculado, Reflect.apply(f, store, …) com f
//   que não é membro conhecido sem SQL, Reflect.ownKeys(store), Object/Reflect.getPrototypeOf(store).get;
//   fora: Object.values/entries(store), super.get numa subclasse de Store;
// - Store sob outro nome vindo de parâmetro ou retorno de função (`function q(db2) { db2.get(x) }`,
//   `const s = pick(deps)`), de array (`const [s] = [store]`), de propriedade de outro objeto
//   (`this.s = store; this.s.get()`) ou de chave calculada (`deps[k]` com k === 'store');
// - SQL montado: +, template, 'SELECT '.concat(…), [literais e expressões].join(sep) e `q += …` (com o
//   texto inicial de `q` quando a variável nasce de um literal; o que vem depois do += conta como
//   continuação). Fica fora o que exige fluxo: SQL importado de outro módulo, array ou texto montado
//   noutra função; palavra-chave sem continuação ('SELECT ' + nada); em template, só o começo ou o
//   primeiro texto depois das expressões iniciais (`Sala ${n} UPDATE ${x}` passa), porque texto de
//   interface no meio de template é comum;
// - serviços fora do HTTP/MCP que recebem o Store e executam SQL (src/connections/*, room-activity…):
//   é o desenho atual, e o HTTP os chama.
const sqlMessage = 'HTTP não executa SQL direto: use um método do Store (ex.: src/store/http-reads.mjs).';
const noSqlInHttp = {
  meta: {
    type: 'problem',
    docs: { description: 'HTTP e MCP não executam SQL: nem banco, nem prepare, nem texto de comando SQL.' },
    schema: [],
    messages: { storeSql: sqlMessage, db: sqlMessage, prepare: sqlMessage, sqlText: sqlMessage },
  },
  create(context) {
    const tracker = storeTracker(context.sourceCode),
      members = [],
      patterns = [],
      reflections = [];
    const report = (node, messageId) => context.report({ node, messageId });
    // Reflexão sobre Store, decidida no fim do arquivo (o alias pode ser declarado depois).
    function reflectionUse(node) {
      const [first, second] = node.arguments;
      if (isGlobalCall(node, ['Reflect'], 'ownKeys')) return tracker.holdsStore(first) ? 'storeSql' : null;
      if (isGlobalCall(node, ['Reflect'], 'get')) {
        if (!tracker.holdsStore(first)) return null;
        const key = literalText(second);
        return key === 'db' ? 'db' : sqlOrComputed(key, true) ? 'storeSql' : null;
      }
      if (isGlobalCall(node, ['Reflect'], 'apply')) {
        const known = first?.type === 'MemberExpression' && memberName(first) !== null;
        return tracker.holdsStore(second) && (!known || sqlMembers.has(memberName(first))) ? 'storeSql' : null;
      }
      return null;
    }
    // Texto acrescentado com +=: o começo é o literal que iniciou a variável (ou desconhecido) e o
    // acréscimo continua (`let q = 'SELECT '; q += cols`, `q += 'DELETE '`). Peça que já é SQL
    // sozinha (o literal inicial ou o acréscimo) já tem aviso próprio.
    function appended(node) {
      const variable = node.left.type === 'Identifier' ? variableOf(context.sourceCode, node.left) : null,
        init = variable?.defs.length === 1 ? variable.defs[0].node.init : null,
        start = init && (isStringNode(init) || isPlus(init)) ? init : null;
      if (alreadySql([start, node.right])) return;
      if (startsWithSql([...(start ? exprParts(start) : [null]), ...exprParts(node.right), null]))
        report(node, 'sqlText');
    }
    return {
      MemberExpression(node) {
        const name = memberName(node);
        if (name === 'db') report(node, 'db');
        else if (sqlOrComputed(name, node.computed)) members.push(node);
      },
      CallExpression(node) {
        if (node.callee.type === 'MemberExpression' && memberName(node.callee) === 'prepare') report(node, 'prepare');
        if (isGlobalCall(node, ['Reflect'], node.callee.type === 'MemberExpression' ? memberName(node.callee) : null))
          reflections.push(node);
        const built = builtParts(node);
        if (built && startsWithSql(built)) report(node, 'sqlText');
      },
      'ObjectPattern > Property'(node) {
        const name = keyName(node);
        if (name === 'db') report(node, 'db');
        else if (sqlOrComputed(name, node.computed)) patterns.push(node);
        else if (name === 'store') tracker.bind(tracker.aliases, node.value);
        else if (name === 'Store') tracker.bind(tracker.classes, node.value);
      },
      ImportSpecifier(node) {
        const imported = node.imported.type === 'Identifier' ? node.imported.name : node.imported.value;
        if (imported === 'Store') tracker.bind(tracker.classes, node.local);
      },
      VariableDeclarator: node => tracker.link(node.id, node.init),
      AssignmentExpression(node) {
        if (['=', '??=', '||=', '&&='].includes(node.operator)) tracker.link(node.left, node.right);
        if (node.operator === '+=') appended(node);
      },
      AssignmentPattern: node => tracker.link(node.left, node.right),
      'Program:exit'() {
        tracker.settle();
        for (const node of members) if (tracker.holdsStore(node.object)) report(node, 'storeSql');
        for (const node of patterns) if (tracker.patternHoldsStore(node.parent)) report(node, 'storeSql');
        for (const node of reflections) {
          const messageId = reflectionUse(node);
          if (messageId) report(node, messageId);
        }
      },
      Literal(node) {
        if (typeof node.value === 'string' && isSqlText(node.value)) report(node, 'sqlText');
      },
      TemplateLiteral(node) {
        if (startsWithSql(textParts(node))) report(node, 'sqlText');
      },
      // Concatenação ('SELECT ' + colunas + ' FROM t'): cada operando de texto fixo vale com o que vem
      // depois dele, cada expressão como '?'. Operando que já é SQL sozinho fica com Literal/TemplateLiteral;
      // operando só de enchimento (' ', '(') não começa nada (o texto seguinte responde por si).
      BinaryExpression(node) {
        if (!isPlus(node) || isPlus(node.parent)) return;
        const operands = plusOperands(node);
        operands.forEach((operand, i) => {
          const own = isStringNode(operand) ? textParts(operand) : null;
          if (!own || isFiller(joinParts(own)) || startsWithSql(own)) return;
          if (startsWithSql(operands.slice(i).flatMap(textParts))) report(operand, 'sqlText');
        });
      },
    };
  },
};

export default { meta: { name: 'smartme' }, rules: { layers, 'no-sql-in-http': noSqlInHttp, 'no-ui-text': noUiText } };
