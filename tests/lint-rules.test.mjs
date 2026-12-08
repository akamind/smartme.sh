// B16 e correção R1 da 1.10.0, robustez do lint: plugin local tools/eslint/smartme-rules.mjs. As
// funções puras (resolução do especificador, política de camadas, texto SQL) rodam sempre; o teste
// de integração usa o Linter do ESLint com a configuração real do projeto e se pula quando o eslint
// não está instalado (instalação sem devDependencies).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import plugin, {
  projectRoot,
  projectPath,
  resolveSpecifier,
  layerViolation,
  refusesComputedImport,
  storeInternalsImporters,
  isSqlText,
  startsWithSql,
  templateText,
  sqlMembers,
} from '../tools/eslint/smartme-rules.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)),
  file = path => join(root, path),
  resolved = (specifier, importer) => resolveSpecifier(specifier, file(importer), root),
  violation = (importer, specifier) => layerViolation(importer, resolved(specifier, importer));

test('projectPath: caminho do projeto com "/", null na raiz e fora dela', () => {
  assert.equal(projectRoot, root, 'a raiz do plugin é a do repositório');
  assert.equal(projectPath(file('src/http/admin.mjs'), root), 'src/http/admin.mjs');
  assert.equal(projectPath(file('..x/a.mjs'), root), '..x/a.mjs', 'diretório que começa com ".." ainda é do projeto');
  for (const outside of [root, join(root, '..', 'outra-arvore', 'src', 'http.mjs'), '/etc/passwd'])
    assert.equal(projectPath(outside, root), null, outside);
});

test('resolveSpecifier: as formas que o carregador ESM equipara chegam ao mesmo arquivo', () => {
  const http = { kind: 'file', path: 'src/http.mjs' };
  for (const specifier of [
    '../http.mjs',
    './../http.mjs',
    '../store/../http.mjs',
    '.././http.mjs',
    '..//http.mjs',
    './%2e%2e/http.mjs',
    '../http.mjs?v=1#x',
    file('src/http.mjs'),
    pathToFileURL(file('src/http.mjs')).href,
  ])
    assert.deepEqual(resolved(specifier, 'src/store/rooms.mjs'), http, specifier);
  assert.deepEqual(resolved('node:fs', 'src/errors.mjs'), { kind: 'builtin' });
  for (const bare of ['fs', '#interno', 'pacote/sub.mjs', '.../x.mjs', ''])
    assert.deepEqual(resolved(bare, 'connector/cli.mjs'), { kind: 'package' }, bare);
  for (const url of ['https://example.test/x.mjs', 'data:text/javascript,export default 1'])
    assert.deepEqual(resolved(url, 'connector/cli.mjs'), { kind: 'url' }, url);
  assert.deepEqual(resolved('../../../../../../etc/x.mjs', 'src/store/rooms.mjs'), { kind: 'file', path: null });
  assert.deepEqual(resolved('file:///etc/x.mjs', 'src/store/rooms.mjs'), { kind: 'file', path: null });
  assert.deepEqual(resolved('./%2F../http.mjs', 'src/store/rooms.mjs'), { kind: 'invalid' }, 'barra codificada');
});

test('layerViolation: política por camada, com o alvo resolvido', () => {
  const cases = [
    // Fundações: errors.mjs sem projeto; validation.mjs só errors.mjs e i18n.mjs; i18n.mjs só os catálogos.
    ['src/errors.mjs', 'node:crypto', null],
    ['src/errors.mjs', 'crypto', null],
    ['src/errors.mjs', './validation.mjs', 'errors'],
    ['src/errors.mjs', '/etc/x.mjs', 'errors'],
    ['src/validation.mjs', './errors.mjs', null],
    ['src/validation.mjs', './store/../errors.mjs', null],
    ['src/validation.mjs', './contracts.mjs', 'validation'],
    ['src/validation.mjs', './i18n.mjs', null],
    ['src/i18n.mjs', './messages/index.mjs', null],
    ['src/i18n.mjs', './errors.mjs', 'i18n'],
    ['src/messages/index.mjs', './core.mjs', null],
    ['src/messages/core.mjs', '../i18n.mjs', 'messages'],
    ['src/validation.mjs', './%2F/x.mjs', 'validation'],
    // Store: nem fachada (ciclo) nem HTTP/MCP, em qualquer grafia; extrair dentro da camada é livre.
    ['src/store/rooms.mjs', './rules.mjs', null],
    ['src/store/rooms.mjs', './extraido-agora.mjs', null],
    ['src/store/rooms.mjs', '../errors.mjs', null],
    ['src/store/rooms.mjs', '../contracts.mjs', null],
    ['src/store/rooms.mjs', '../store.mjs', 'store'],
    ['src/store/rooms.mjs', './../store.mjs', 'store'],
    ['src/store/rooms.mjs', '../http.mjs', 'store'],
    ['src/store/rooms.mjs', './../http.mjs', 'store'],
    ['src/store/rooms.mjs', '../store/../http.mjs', 'store'],
    ['src/store/rooms.mjs', '../http/router.mjs', 'store'],
    ['src/store/rooms.mjs', '../mcp.mjs', 'store'],
    ['src/store/rooms.mjs', '../mcp/tools/index.mjs', 'store'],
    ['src/store/rooms.mjs', '../files-http.mjs', 'store'],
    ['src/store/sub/novo.mjs', '../../http.mjs', 'store'],
    // HTTP e MCP: Store só pela fachada.
    ['src/http/admin.mjs', '../store.mjs', null],
    ['src/http/admin.mjs', './router.mjs', null],
    ['src/http/admin.mjs', './extraido-agora.mjs', null],
    ['src/http/admin.mjs', '../store/views.mjs', 'facade'],
    ['src/http/admin.mjs', './../store/views.mjs', 'facade'],
    ['src/http.mjs', './store/views.mjs', 'facade'],
    ['src/files-http.mjs', './store/views.mjs', 'facade'],
    ['src/mcp.mjs', './mcp/dispatch.mjs', null],
    ['src/mcp/tools/rooms.mjs', '../../contracts.mjs', null],
    ['src/mcp/tools/rooms.mjs', '../../store/rules.mjs', 'facade'],
    // Conector: só node:* e arquivos dentro de connector/.
    ['connector/cli.mjs', './core.mjs', null],
    ['connector/cli.mjs', './extraido-agora.mjs', null],
    ['connector/cli.mjs', '../connector/core.mjs', null],
    ['connector/cli.mjs', 'node:fs', null],
    ['connector/cli.mjs', 'fs', 'connector'],
    ['connector/cli.mjs', './../src/errors.mjs', 'connector'],
    ['connector/cli.mjs', 'https://example.test/x.mjs', 'connector'],
    // src/store/** só pela fachada, em qualquer arquivo do projeto (helper fora das camadas, script, teste).
    ['src/store.mjs', './store/db.mjs', null],
    ['src/zz-helper.mjs', './store/db.mjs', 'internals'],
    ['src/zz-helper.mjs', './store/../store/db.mjs', 'internals'],
    ['src/zz-helper.mjs', './%73tore/db.mjs', 'internals'],
    ['src/room-file-service.mjs', './store/views.mjs', 'internals'],
    ['src/connections/routes.mjs', '../store/rules.mjs', 'internals'],
    ['scripts/x.mjs', '../src/store/db.mjs', 'internals'],
    ['tests/x.test.mjs', '../src/store/rooms.mjs', 'internals'],
    ['tests/store-b16.test.mjs', '../src/store/confusables.mjs', null],
    // Sem política além dessa.
    ['src/contracts.mjs', './store.mjs', null],
    ['src/zz-helper.mjs', './store.mjs', null],
    ['src/zz-helper.mjs', './storey/db.mjs', null],
    ['scripts/backup.mjs', '../src/store.mjs', null],
    ['tests/x.test.mjs', '../src/http.mjs', null],
  ];
  for (const [importer, specifier, expected] of cases)
    assert.equal(violation(importer, specifier), expected, `${importer} → ${specifier}`);
});

test('storeInternalsImporters: exceção explícita, que existe e importa mesmo src/store/**', () => {
  // Acrescentar uma exceção é decisão de revisão: mude a lista no plugin e aqui.
  assert.deepEqual([...storeInternalsImporters], ['tests/store-b16.test.mjs']);
  for (const path of storeInternalsImporters)
    assert.match(readFileSync(file(path), 'utf8'), /^import .* from '\.\.\/src\/store\//m, path);
});

test('import() calculado: recusado nas camadas, livre em HTTP/MCP e fora delas', () => {
  for (const importer of ['src/errors.mjs', 'src/validation.mjs', 'src/store/rooms.mjs', 'connector/cli.mjs'])
    assert.equal(refusesComputedImport(importer), true, importer);
  for (const importer of ['src/http.mjs', 'src/http/admin.mjs', 'src/mcp/tools/index.mjs', 'src/contracts.mjs'])
    assert.equal(refusesComputedImport(importer), false, importer);
});

test('isSqlText: comando SQL no começo do texto, sem acusar método HTTP nem nome de evento', () => {
  for (const text of [
    'SELECT 1',
    "SELECT id FROM principals WHERE role='admin'",
    '\n      SELECT r.id FROM rooms r',
    'select * from rooms',
    'DELETE FROM sessions WHERE expires_at<?',
    'delete from x',
    'INSERT INTO events(room_id,type,created_at) VALUES(?,?,?)',
    'INSERT OR IGNORE INTO t VALUES(1)',
    'UPDATE rooms SET state=? WHERE id=?',
    'REPLACE INTO t VALUES(1)',
    'WITH x AS (SELECT 1) SELECT * FROM x',
    'PRAGMA synchronous',
    'CREATE INDEX IF NOT EXISTS i ON t(a)',
    'DROP TABLE t',
    'ALTER TABLE t ADD COLUMN c',
    'SAVEPOINT a',
    'RELEASE a',
    'ATTACH DATABASE ? AS outra',
    'EXPLAIN QUERY PLAN SELECT 1',
    'BEGIN',
    'BEGIN IMMEDIATE',
    'COMMIT',
    'END',
    'ROLLBACK',
    'VACUUM',
    'ANALYZE',
    'REINDEX',
    '(SELECT id FROM rooms)',
    '((select 1))',
    '( \n SELECT 1',
    '/* lista */ SELECT id FROM rooms',
    '/* a */ /* b */\n  DELETE FROM t',
    '-- nota\nUPDATE t SET a=1',
    '-- nota\n-- outra\nBEGIN',
    '(/* x */ INSERT INTO t VALUES(1))',
  ])
    assert.equal(isSqlText(text), true, text);
  for (const text of [
    'DELETE',
    'UPDATE',
    'DELETE /api/rooms/1',
    'end',
    'update',
    'select',
    'begin',
    'Selecione a sala.',
    'Endereço inválido.',
    'COMMITTED',
    'BEGINNER',
    'Sala atualizada.',
    'PUT',
    '',
    '(sem nome)',
    '(DELETE /api/x)',
    '-- SELECT 1',
    '/* SELECT 1 */',
    '/* SELECT 1',
    '/* x */ end',
    '(update)',
    '--force',
  ])
    assert.equal(isSqlText(text), false, text);
});

test('startsWithSql: texto montado (null = expressão) e começo depois das expressões iniciais', () => {
  for (const parts of [
    ['SELECT ', null, ' FROM t'],
    ['SELECT ', null],
    [null, 'SELECT id FROM t'],
    ['', null, ' ', null, ' DELETE FROM ', null],
    ['  ', null, '(', null, 'select 1'],
    [null, 'BEGIN'],
    ['/* x */ ', null, 'UPDATE t SET a=?'],
  ])
    assert.equal(startsWithSql(parts), true, JSON.stringify(parts));
  for (const parts of [
    [null],
    ['', null, ''],
    [null, ' /api/x'],
    [null, ' end'],
    [null, ' update'],
    ['DELETE ', '/api/rooms/', null],
    ['Sala ', null, ' UPDATE ', null, ''],
    ['SEL', null, 'ECT id'],
    ['SELECT'],
  ])
    assert.equal(startsWithSql(parts), false, JSON.stringify(parts));
});

test('templateText: expressões viram "?", o texto fixo fica como está', () => {
  const quasi = (cooked, raw = cooked) => ({ value: { cooked, raw } });
  assert.equal(templateText([quasi('SELECT '), quasi(' FROM rooms')]), 'SELECT ? FROM rooms');
  assert.equal(templateText([quasi(''), quasi(' /api')]), '? /api');
  assert.equal(templateText([quasi(undefined, '\\u{'), quasi('')]), '\\u{?', 'sem cooked (template marcado) usa raw');
  assert.equal(isSqlText(templateText([quasi('SELECT '), quasi(' FROM t')])), true);
  assert.equal(isSqlText(templateText([quasi(''), quasi(' FROM t')])), false);
});

test('mensagens das regras antigas mantidas no plugin', () => {
  const { layers, 'no-sql-in-http': noSql } = plugin.rules;
  assert.equal(plugin.meta.name, 'smartme');
  assert.deepEqual(
    [layers.meta.messages.errors, layers.meta.messages.validation, layers.meta.messages.store],
    [
      'errors.mjs não importa módulos do projeto.',
      'validation.mjs só importa ./errors.mjs e ./i18n.mjs.',
      'src/store/** não importa a fachada ../store.mjs (ciclo) nem http/mcp.',
    ],
  );
  assert.equal(
    layers.meta.messages.connector,
    'connector/** importa só node:* e ./ (o build gera um arquivo único sem dependências).',
  );
  for (const message of Object.values(noSql.meta.messages))
    assert.equal(message, 'HTTP não executa SQL direto: use um método do Store (ex.: src/store/http-reads.mjs).');
  for (const name of ['get', 'all', 'run', 'exec']) assert(sqlMembers.has(name), `${name} da regra antiga`);
});

// ---------- Integração: Linter do ESLint com eslint.config.mjs ----------

let Linter = null,
  config = null;
try {
  ({ Linter } = await import('eslint'));
  ({ default: config } = await import('../eslint.config.mjs'));
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  Linter = null;
}
const skip = Linter ? false : 'eslint não instalado (devDependencies ausentes)';

// Mensagens das regras smartme/* (e erros de análise) como [regra, messageId, linha].
function lint(path, code) {
  return (
    new Linter({ cwd: root })
      .verify(code, config, { filename: file(path) })
      // smartme/no-ui-text (texto fora do catálogo) tem testes próprios: aqui só camadas e SQL.
      .filter(
        message => message.fatal || (message.ruleId?.startsWith('smartme/') && message.ruleId !== 'smartme/no-ui-text'),
      )
      .map(message =>
        message.fatal ? ['fatal', message.message, message.line] : [message.ruleId, message.messageId, message.line],
      )
  );
}
const sql = (messageId, line) => ['smartme/no-sql-in-http', messageId, line],
  layer = (messageId, line) => ['smartme/layers', messageId, line];

const httpAndMcp = [
  'src/http/amostra.mjs',
  'src/http.mjs',
  'src/files-http.mjs',
  'src/mcp.mjs',
  'src/mcp/tools/amostra.mjs',
];

test('Linter: SQL no HTTP e no MCP por alias, .db, prepare, desestruturação e texto', { skip }, () => {
  const code = [
    'export function aliases(store, deps, open, table, columns) {',
    '  const s = store;',
    '  s.get("SELECT id FROM rooms WHERE id=?", 1);',
    "  store.db.exec('PRAGMA optimize');",
    '  const { db } = store;',
    '  open().prepare(columns).run();',
    '  deps.store.all(table);',
    '  const get = store.get.bind(store);',
    '  const { run } = store;',
    '  s.run(`DELETE FROM ${table} WHERE id=?`);',
    '  s.all(`SELECT ${columns} FROM rooms`);',
    "  s.run('select id from rooms');",
    "  s.run('BEGIN IMMEDIATE');",
    "  return [store['db'], store.run(table), db, get, run];",
    '}',
  ].join('\n');
  // `s` é alias de store: cada s.get/run/all acusa o membro (storeSql) além do texto.
  const expected = [
    sql('storeSql', 3),
    sql('sqlText', 3),
    sql('db', 4),
    sql('sqlText', 4),
    sql('db', 5),
    sql('prepare', 6),
    sql('storeSql', 7),
    sql('storeSql', 8),
    sql('storeSql', 9),
    sql('storeSql', 10),
    sql('sqlText', 10),
    sql('storeSql', 11),
    sql('sqlText', 11),
    sql('storeSql', 12),
    sql('sqlText', 12),
    sql('storeSql', 13),
    sql('sqlText', 13),
    sql('db', 14),
    sql('storeSql', 14),
  ];
  for (const path of httpAndMcp) assert.deepEqual(lint(path, code), expected, path);
  // Fora do HTTP a regra não vale (o Store executa SQL).
  for (const path of ['src/store/amostra.mjs', 'src/room-files.mjs', 'scripts/amostra.mjs'])
    assert.deepEqual(
      lint(path, code).filter(([rule]) => rule !== 'smartme/layers'),
      [],
      path,
    );
});

test('Linter: Store por alias, desestruturação renomeada, acesso calculado e protótipo (gate R1)', { skip }, () => {
  const code = [
    "import { Store as Facade } from '../store.mjs';",
    'export function probes(deps, cache, k, x) {',
    '  const s = deps.store;',
    '  s.get(x);',
    '  const { store: st } = deps;',
    '  st.all(x);',
    '  deps.store[k](x);',
    '  s[k](x);',
    '  Store.prototype.get.call(s, x);',
    '  Facade.prototype.run.call(s, x);',
    '  const t = s, { [k]: f } = st;',
    '  t.exec(x);',
    '  let later;',
    '  later = deps?.store ?? cache;',
    '  later.tx(x);',
    '  const pick = k ? cache : st;',
    '  pick.get(x);',
    '  const { deps: { store: nested } } = { deps };',
    '  nested.statement(x);',
    '  const { store: { all: listAll } } = deps;',
    '  const { get } = Store.prototype;',
    '  s.constructor.prototype.statements;',
    "  s.run('begin');",
    '  function withDefault(d = deps.store) { return d.run(x); }',
    '  function early() { return hoisted.run(x); }',
    '  const hoisted = t;',
    '  function late() { const u = w; return u.get(x); }',
    '  const w = s;',
    '  { const s = cache; s.get(k); }',
    '  return [f, get, listAll, withDefault, early, late, deps.store.roomList(x)];',
    '}',
  ].join('\n');
  // Linha 29: `s` do bloco é outra variável (escopo léxico). Linhas 25 e 27: uso antes da declaração.
  const expected = [4, 6, 7, 8, 9, 10, 11, 12, 15, 17, 19, 20, 21, 22, 23, 24, 25, 27].map(line =>
    sql('storeSql', line),
  );
  for (const path of ['src/http/amostra.mjs', 'src/mcp/tools/amostra.mjs'])
    assert.deepEqual(lint(path, code), expected, path);
  // Classe Store por membro do módulo, por variável e por desestruturação renomeada.
  const classes = [
    'export function classes(facade, x) {',
    '  const S = facade.Store;',
    '  const { Store: K } = facade;',
    '  return [S.prototype.tx(x), K.prototype.all(x)];',
    '}',
  ].join('\n');
  assert.deepEqual(lint('src/http/amostra.mjs', classes), [sql('storeSql', 4), sql('storeSql', 4)]);
  // Padrão com default aplicado a Store: no parâmetro e aninhado sob a chave store.
  const defaults = 'export const f = ({ run } = store, { store: { tx } = {} } = {}) => [run, tx];';
  assert.deepEqual(lint('src/http/amostra.mjs', defaults), [sql('storeSql', 1), sql('storeSql', 1)]);
});

test('Linter: SQL com comentário, parênteses, concatenação e template que começa por expressão', { skip }, () => {
  const code = [
    'export const texts = (cols, table, where, x) => [',
    "  '(SELECT id FROM rooms)',",
    "  '/* lista */ SELECT id FROM rooms',",
    "  '-- lista\\nDELETE FROM rooms',",
    "  'SELECT ' + cols + ' FROM rooms',",
    "  where + 'UPDATE ' + table + ' SET a=1',",
    "  'SEL' + 'ECT id FROM rooms',",
    '  `${x}SELECT id FROM rooms`,',
    '  `${x} ${cols} DELETE FROM ${table}`,',
    "  '(' + 'select ' + cols + ')',",
    '  `${x}BEGIN`,',
    "  `${x}SELECT ` + cols + ' FROM rooms',",
    "  'DELETE FROM ' + table + ' WHERE id=?',",
    '];',
  ].join('\n');
  // Um aviso por linha: operando que já é SQL sozinho (linha 13) e enchimento ('(' na 10) não repetem.
  const expected = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map(line => sql('sqlText', line));
  for (const path of httpAndMcp) assert.deepEqual(lint(path, code), expected, path);
  // Fora do HTTP/MCP o texto SQL é livre (o Store e os serviços executam SQL).
  assert.deepEqual(lint('src/room-activity.mjs', code), []);
});

test('Linter: HTTP e MCP legítimos passam com os padrões novos', { skip }, () => {
  const code = [
    'export function legit(deps, cache, rows, method, path, k, x, n) {',
    '  const s = deps.cache;',
    '  s.get(k);',
    '  const { cache: st } = deps;',
    '  st.all(k);',
    '  cache[k](x);',
    '  rows[k].run;',
    '  const m = new Map();',
    '  Map.prototype.get.call(m, k);',
    '  const { roomList, store: facade } = deps;',
    '  facade.roomList(x);',
    '  return [',
    '    s,',
    '    roomList(x),',
    '    deps.store.activitySignals.rooms(),',
    "    'Sala ' + n + ' atualizada.',",
    "    'DELETE ' + '/api/rooms/' + k,",
    "    method + ' ' + path,",
    "    '(' + n + ')',",
    "    '-- ' + k,",
    "    '/* ' + x + ' */',",
    '    `${n} end`,',
    '    `${n} update`,',
    '    `${method} DELETE /api/x`,',
    '    `Sala ${n} UPDATE ${x}`,',
    '    `${k}${x}`,',
    '  ];',
    '}',
  ].join('\n');
  for (const path of httpAndMcp) assert.deepEqual(lint(path, code), [], path);
});

test('Linter: HTTP legítimo passa (métodos do Store, rotas, eventos, mensagens)', { skip }, () => {
  const code = [
    "import { route } from './router.mjs';",
    'export const routes = (store, cache) => [',
    "  route('DELETE', '/api/x', ({ res }) => res.end()),",
    "  route('GET', '/api/rooms', ({ principal }) => store.roomList(principal)),",
    "  route('POST', '/api/y', ({ req }) => req.on('end', () => cache.get('k'))),",
    "  { event: 'update', label: 'Selecione a sala.', path: 'DELETE /api/rooms/1', note: 'Endereço' },",
    '  store.activitySignals.rooms(),',
    '];',
  ].join('\n');
  assert.deepEqual(lint('src/http/amostra.mjs', code), []);
});

test('Linter: camadas com ./../, ../store/../, re-export e import() literal ou calculado', { skip }, () => {
  const storeCode = [
    "import { a } from './../http.mjs';",
    "import '../store/../mcp/dispatch.mjs';",
    "export * from '../store.mjs';",
    "export { b } from './rules.mjs';",
    "import { c } from '../errors.mjs';",
    "const lazy = await import('../http/router.mjs');",
    'const literal = await import(`../mcp.mjs`);',
    "const computed = await import('../' + 'http.mjs');",
    'export { a, c, lazy, literal, computed };',
  ].join('\n');
  assert.deepEqual(lint('src/store/amostra.mjs', storeCode), [
    layer('store', 1),
    layer('store', 2),
    layer('store', 3),
    layer('store', 6),
    layer('store', 7),
    layer('computed', 8),
  ]);
  const message = new Linter({ cwd: root })
    .verify("import '../http.mjs';", config, { filename: file('src/store/amostra.mjs') })
    .find(entry => entry.ruleId === 'smartme/layers').message;
  assert.equal(message, 'src/store/** não importa a fachada ../store.mjs (ciclo) nem http/mcp.');

  const httpCode = [
    "import { publicMessage } from '../store/views.mjs';",
    "import { ensure } from '../store.mjs';",
    "import { route } from './router.mjs';",
    'const tool = await import(`./${publicMessage.name}.mjs`);',
    'export { ensure, route, tool };',
  ].join('\n');
  assert.deepEqual(lint('src/http/amostra.mjs', httpCode), [layer('facade', 1)]);
  assert.deepEqual(
    lint('src/mcp/tools/amostra.mjs', "import { adminHuman } from '../../store/rules.mjs';\nexport { adminHuman };"),
    [layer('facade', 1)],
  );

  const connectorCode = [
    "import { fail } from './core.mjs';",
    "import { ensure } from './../src/errors.mjs';",
    "import { readFileSync } from 'fs';",
    "import { join } from 'node:path';",
    "const store = await import('./../src/store.mjs');",
    'export { fail, ensure, readFileSync, join, store };',
  ].join('\n');
  assert.deepEqual(lint('connector/amostra.mjs', connectorCode), [
    layer('connector', 2),
    layer('connector', 3),
    layer('connector', 5),
  ]);
  assert.deepEqual(
    lint('src/errors.mjs', "import { str } from './validation.mjs';\nimport 'node:crypto';\nexport { str };"),
    [layer('errors', 1)],
  );
  assert.deepEqual(
    lint(
      'src/validation.mjs',
      "import { ensure } from './errors.mjs';\nimport { inputs } from './contracts.mjs';\nexport { ensure, inputs };",
    ),
    [layer('validation', 2)],
  );
  // Sem política: contracts, serviços e testes importam o que precisam, menos src/store/**.
  assert.deepEqual(lint('src/contracts.mjs', "import { Store } from './store.mjs';\nexport { Store };"), []);
  assert.deepEqual(lint('tests/amostra.test.mjs', "import { Store } from '../src/store.mjs';\nexport { Store };"), []);
});

test('Linter: src/store/** só pela fachada, também fora de HTTP/MCP (helper, script, teste)', { skip }, () => {
  const helperCode = [
    "import { openDatabase } from './store/db.mjs';",
    "export * from './store/views.mjs';",
    "export { adminHuman } from './store/../store/rules.mjs';",
    "const schema = await import('./store/schema.mjs');",
    "import { Store } from './store.mjs';",
    "const computed = await import('./store/' + 'db.mjs');",
    'export const run = (sql) => openDatabase().exec(sql);',
    'export { Store, schema, computed };',
  ].join('\n');
  // O import() calculado (linha 6) fica fora: arquivo sem camada (limite documentado no plugin).
  const expected = [layer('internals', 1), layer('internals', 2), layer('internals', 3), layer('internals', 4)];
  for (const path of ['src/zz-helper.mjs', 'src/room-files.mjs'])
    assert.deepEqual(lint(path, helperCode), expected, path);
  const message = new Linter({ cwd: root })
    .verify("import './store/db.mjs';", config, { filename: file('src/zz-helper.mjs') })
    .find(entry => entry.ruleId === 'smartme/layers').message;
  assert.equal(
    message,
    'src/store/** é interno do Store: fora dele, só a fachada src/store.mjs o importa (exceções em storeInternalsImporters).',
  );

  const outside = "import { skeleton } from '../src/store/confusables.mjs';\nexport { skeleton };";
  assert.deepEqual(lint('scripts/amostra.mjs', outside), [layer('internals', 1)]);
  assert.deepEqual(lint('tests/amostra.test.mjs', outside), [layer('internals', 1)]);
  assert.deepEqual(lint('tests/store-b16.test.mjs', outside), [], 'exceção explícita');
  assert.deepEqual(lint('src/store.mjs', "export { publicMessage } from './store/views.mjs';"), [], 'a fachada');
  assert.deepEqual(
    lint('src/store/amostra.mjs', "export { publicMessage } from './views.mjs';"),
    [],
    'o próprio Store',
  );
});

// ---------- 1.13 (F7, B17): require, import.meta.resolve, reflexão e SQL por concat/join/+= ----------

test('Linter: smartme/layers vale para require(), createRequire e import.meta.resolve', { skip }, () => {
  const storeCode = [
    "import { createRequire } from 'node:module';",
    "import { createRequire as cr } from 'module';",
    "import * as nodeModule from 'node:module';",
    'const load = createRequire(import.meta.url);',
    "load('../http.mjs');",
    'const other = cr(import.meta.url);',
    "other.resolve('../mcp.mjs');",
    "createRequire(import.meta.url)('../store.mjs');",
    "nodeModule.createRequire(import.meta.url)('./rules.mjs');",
    "import.meta.resolve('../http/router.mjs');",
    "import.meta.resolve('./views.mjs');",
    "require('../files-http.mjs');",
    'const name = String(Date.now());',
    'load(name);',
    'import.meta.resolve(name);',
    'let later;',
    'later = createRequire(import.meta.url);',
    "later('../mcp/dispatch.mjs');",
    "function early() { return hoisted('../http.mjs'); }",
    'const hoisted = createRequire(import.meta.url);',
    'const path = { resolve: x => x }, obj = { require: x => x };',
    "path.resolve('../http.mjs'); obj.require('../http.mjs'); Promise.resolve('../http.mjs');",
    'export { early };',
  ].join('\n');
  assert.deepEqual(lint('src/store/amostra.mjs', storeCode), [
    layer('store', 5),
    layer('store', 7),
    layer('store', 8),
    layer('store', 10),
    layer('store', 12),
    layer('computed', 14),
    layer('computed', 15),
    layer('store', 18),
    layer('store', 19),
  ]);
  const message = new Linter({ cwd: root })
    .verify('const x = String(1);\nrequire(x);', config, { filename: file('src/store/amostra.mjs') })
    .find(entry => entry.ruleId === 'smartme/layers').message;
  assert.equal(
    message,
    'import(), require() ou import.meta.resolve com especificador calculado: a regra de camadas só confere texto fixo.',
  );

  const connectorCode = [
    "import { createRequire } from 'node:module';",
    'const load = createRequire(import.meta.url);',
    "load('fs');",
    "load('node:fs');",
    "load('../src/errors.mjs');",
    "import.meta.resolve('./core.mjs');",
    "import.meta.resolve('../src/store.mjs');",
    'export { load };',
  ].join('\n');
  assert.deepEqual(lint('connector/amostra.mjs', connectorCode), [
    layer('connector', 3),
    layer('connector', 5),
    layer('connector', 7),
  ]);

  // HTTP/MCP: Store só pela fachada também por require; especificador calculado continua livre (lazy).
  const httpCode = [
    "import { createRequire } from 'node:module';",
    'const load = createRequire(import.meta.url);',
    "load('../store/views.mjs');",
    "load('../store.mjs');",
    'load(String(Date.now()));',
    "import.meta.resolve('../store/rules.mjs');",
    'export { load };',
  ].join('\n');
  assert.deepEqual(lint('src/http/amostra.mjs', httpCode), [layer('facade', 3), layer('facade', 6)]);
  assert.deepEqual(lint('src/mcp/tools/amostra.mjs', "require('../../store/rules.mjs');\nexport {};"), [
    layer('facade', 1),
  ]);

  // Fora das camadas: src/store/** só pela fachada, também por require e import.meta.resolve.
  const outside = [
    "import { createRequire } from 'node:module';",
    "createRequire(import.meta.url)('../src/store/db.mjs');",
    "import.meta.resolve('../src/store/rules.mjs');",
    "createRequire(import.meta.url)('../src/store.mjs');",
    "createRequire(import.meta.url)('/opt/playwright/index.js');",
  ].join('\n');
  for (const path of ['tests/amostra.test.mjs', 'scripts/amostra.mjs'])
    assert.deepEqual(lint(path, outside), [layer('internals', 2), layer('internals', 3)], path);
});

test('Linter: reflexão sobre Store no HTTP e no MCP (Reflect.get, apply, ownKeys, getPrototypeOf)', { skip }, () => {
  const code = [
    "import { Store } from '../store.mjs';",
    'export function reflect(store, deps, k, x) {',
    "  Reflect.get(store, 'get');",
    '  Reflect.get(deps.store, k);',
    "  Reflect.get(store, 'db');",
    '  Reflect.apply(k, store, [x]);',
    '  Reflect.apply(Store.prototype.get, store, [x]);',
    '  Reflect.ownKeys(store);',
    '  Object.getPrototypeOf(store).get;',
    '  Reflect.getPrototypeOf(deps.store).run(x);',
    '  const s = deps.store;',
    "  Reflect.get(s, 'all');",
    "  Reflect.get(store, 'roomList');",
    '  Reflect.apply(store.roomList, store, [x]);',
    "  Reflect.get(deps, 'store');",
    '  Reflect.ownKeys(deps);',
    '  Reflect.apply(k, deps, [x]);',
    '  Object.getPrototypeOf(deps).get;',
    '}',
  ].join('\n');
  const expected = [
    sql('storeSql', 3),
    sql('storeSql', 4),
    sql('db', 5),
    sql('storeSql', 6),
    sql('storeSql', 7),
    sql('storeSql', 7),
    sql('storeSql', 8),
    sql('storeSql', 9),
    sql('storeSql', 10),
    sql('storeSql', 12),
  ];
  for (const path of ['src/http/amostra.mjs', 'src/mcp/tools/amostra.mjs'])
    assert.deepEqual(lint(path, code), expected, path);
  assert.deepEqual(lint('src/room-activity.mjs', code), [], 'fora do HTTP/MCP a reflexão é livre');
});

test('Linter: SQL montado com concat, join e += no HTTP e no MCP, sem acusar texto de interface', { skip }, () => {
  const code = [
    'export function built(cols, table, x) {',
    "  const a = 'SELECT '.concat(cols, ' FROM rooms');",
    '  const b = `DELETE FROM `.concat(table);',
    "  const c = ['SELECT', cols, 'FROM rooms'].join(' ');",
    "  const d = ['UPDATE', table, 'SET a=1'].join(' ');",
    "  const e = [x, 'DELETE FROM', table].join(' ');",
    "  let q = 'SELECT ';",
    '  q += cols;',
    "  let r = '';",
    "  r += 'DELETE ';",
    "  q += ' FROM rooms';",
    "  x += 'INSERT INTO ' + table;",
    '  return [a, b, c, d, e, q, r, x];',
    '}',
  ].join('\n');
  // Linha 3 e 6: a peça já é SQL sozinha (um aviso, do literal). Linha 12: a concatenação com + avisa.
  const expected = [2, 3, 4, 5, 6, 8, 10, 11, 12].map(line => sql('sqlText', line));
  for (const path of httpAndMcp) assert.deepEqual(lint(path, code), expected, path);
  assert.deepEqual(lint('src/room-activity.mjs', code), [], 'fora do HTTP/MCP o texto SQL é livre');
  const legit = [
    'export function texts(x, y, rows, n) {',
    "  const a = ['Sala', x, 'atualizada'].join(' ');",
    "  const b = 'Sala '.concat(x);",
    "  const c = ['DELETE', '/api/rooms'].join(' ');",
    "  const d = [x, y].join(', ');",
    "  let label = 'Sala ';",
    '  label += x;',
    "  let line = '';",
    "  line += x + ' end';",
    "  const e = 'select'.concat('');",
    "  const f = ['SELECT'].join(' ');",
    "  const g = rows.join('\\n');",
    "  const h = ['Selecione', n].join(' ');",
    '  return [a, b, c, d, label, line, e, f, g, h];',
    '}',
  ].join('\n');
  for (const path of httpAndMcp) assert.deepEqual(lint(path, legit), [], path);
});
