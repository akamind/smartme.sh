// Testes-ouro (docs/ARQUITETURA.md §14): a API pública, a matriz de rotas
// HTTP e suas dimensões extras (observadora, Origin, OPTIONS/TRACE/método inventado, bearer +
// cookie, variantes de caminho: http-edges.json), as listas de campos por rota, as respostas MCP
// (byte a byte) e os exports do conector têm de continuar idênticos aos capturados em fase2-base.
//
// Este teste SÓ compara: nunca grava nem atualiza arquivos-ouro. Divergência = mudança de
// comportamento a corrigir no código, não no ouro. Regravar é decisão explícita de quem
// coordena a fase, sempre a partir de uma extração limpa da base:
//   git archive fase2-base | tar -x -C /tmp/base
//   node tests/fixtures/golden/write.mjs --write --root /tmp/base
// (sem --write, write.mjs só lista o que mudaria). Coleta em tests/fixtures/golden/collect.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { collect, GOLDEN_FILES, scanUniverse } from './fixtures/golden/collect.mjs';

const golden = name => readFileSync(new URL('./fixtures/golden/' + name, import.meta.url), 'utf8');
// Coleta preguiçosa, dentro do primeiro teste deste arquivo: com --test-isolation=none os
// arquivos são importados juntos, e coletar na importação rodaria em paralelo com outros testes
// (que trocam console.error, setInterval e Date). As sondas de campos usam o universo gravado
// no ouro, não o código atual.
let pending = null;
const collected = () =>
  (pending ??= collect(new URL('../', import.meta.url), {
    universe: JSON.parse(golden('http-field-lists.json')).universe,
  }));

test('a coleta do ouro não registra nada em stderr fora das células gravadas', async () => {
  const { stderrLines, attributed } = await collected();
  assert.equal(stderrLines, attributed);
});

for (const name of GOLDEN_FILES)
  test(`ouro ${name} igual a fase2-base`, async () => {
    const current = (await collected()).files[name],
      stored = golden(name);
    if (name.startsWith('mcp-')) assert.equal(current, stored, `${name}: resposta MCP difere byte a byte`);
    else assert.deepStrictEqual(JSON.parse(current), JSON.parse(stored), `${name}: comportamento público mudou`);
  });

// Dividir módulos ou levar listas ao contrato não pode encolher as sondas em silêncio: a varredura do
// código cobre o universo gravado (write.mjs --rescan-universe só acrescenta chaves).
test('a varredura do código cobre o universo gravado das sondas de campos', async () => {
  const stored = JSON.parse(golden('http-field-lists.json')).universe,
    tools = JSON.parse(golden('mcp-tools.json')).result.tools,
    scanned = await scanUniverse(new URL('../', import.meta.url), tools);
  assert.deepEqual(
    stored.filter(key => !scanned.includes(key)),
    [],
  );
});

test('ouro cobre o combinado da §8', () => {
  const api = JSON.parse(golden('store-api.json')),
    routes = JSON.parse(golden('http-routes.json')),
    client = JSON.parse(golden('client-exports.json'));
  // A contagem acompanha o próprio ouro; 102 é o protótipo de fase2-base, e a Fase 2 só acrescenta.
  assert.equal(api.store_prototype_count, Object.keys(api.store_prototype).length);
  assert(api.store_prototype_count >= 102, 'o protótipo de Store não perde métodos de fase2-base');
  assert.deepEqual(Object.keys(api.exports['src/http.mjs']), ['createHandler', 'requestDeadlines']);
  // dispatchMcpBatch: lote JSON-RPC da MCP 2025-03-26 (1.16). mcpFailed e mcpMetricLabel: métricas de operação do /mcp (1.26).
  assert.deepEqual(Object.keys(api.exports['src/mcp.mjs']), [
    'dispatchMcp',
    'dispatchMcpBatch',
    'mcpFailed',
    'mcpMetricLabel',
    'protocolVersions',
  ]);
  // 43 exports até a 1.12; a 1.13 só acrescenta (watchDeliveries na F0).
  assert(client.count >= 43);
  for (const path of [
    '/api/audit/admin',
    '/api/audit/direct/access',
    '/api/audit/direct/threads',
    '/api/audit/direct/messages',
  ])
    assert(routes['GET ' + path], path);
  const cells = Object.values(routes).flatMap(row => Object.values(row));
  assert.equal(cells.length, Object.keys(routes).length * 4);
  // Costuras da F0 da 1.13 respondem 501 not_implemented, só nas rotas novas; a integração exige zero.
  const stub = cell => cell.status === 501 && cell.error === 'Esta função ainda não está disponível neste servidor.';
  assert(!cells.some(cell => cell.status >= 500 && !stub(cell)), 'nenhuma célula da base termina em 5xx');
  const stubbed = Object.entries(routes)
    .filter(([, row]) => Object.values(row).some(stub))
    .map(([key]) => key.split(' ').slice(1).join(' '));
  for (const path of stubbed)
    assert(
      /^\/api\/(deliveries|delivery-consumers|executions|response-requests|connections\/golden-x\/rooms)/.test(path),
      path,
    );
  assert.deepEqual(
    Object.entries(routes)
      .flatMap(([key, row]) =>
        Object.entries(row)
          .filter(([, cell]) => cell.stream)
          .map(([auth]) => key + ' ' + auth),
      )
      .sort(),
    ['GET /api/agent/events bearer', 'GET /api/events session', 'GET /api/events session_csrf'],
  );
  assert.deepEqual(
    JSON.parse(golden('mcp-tools-listen.json')).result.tools.map(tool => tool.name),
    ['whoami'],
  );
});

test('ouro ampliado cobre as dimensões pedidas pelo security-auditor no S4', () => {
  const edges = JSON.parse(golden('http-edges.json')),
    rows = Object.keys(JSON.parse(golden('http-routes.json'))).length;
  assert.deepEqual(edges.about.cells, {
    observer: rows * 2,
    origin_hostile: rows * 3,
    origin_same_differences: 0,
    bearer_cookie: rows * 2,
    methods: (rows / 6) * 3 * 4,
    paths: Object.values(edges.paths).length * 4,
  });
  assert.deepEqual([...new Set(Object.keys(edges.paths).map(key => key.split(' ')[0]))].sort(), [
    'dot',
    'double_inner',
    'double_leading',
    'percent',
    'query',
    'slash',
    'upper',
  ]);
  assert.deepEqual(
    [...new Set(Object.keys(edges.methods).map(key => key.split(' ')[0]))],
    ['OPTIONS', 'TRACE', 'GOLDEN'],
  );
  assert(Object.values(edges.origin_hostile).every(row => Object.keys(row).length === 3));
});
