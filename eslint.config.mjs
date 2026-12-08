import js from '@eslint/js';
import globals from 'globals';
import smartme from './tools/eslint/smartme-rules.mjs';

// Lint estrutural: camadas de import e SQL fora do HTTP e do MCP (docs/ARQUITETURA.md §14).
const lineLimit = { max: 600, skipBlankLines: true, skipComments: true },
  functionLimit = { max: 150, skipBlankLines: true, skipComments: true };
// Código de produção sob limite de tamanho, como erro desde a Fase 3 (1.10.0): nenhum arquivo ou
// função de src/, connector/ e panel/ passa do limite. Testes e scripts ficam fora.
// Artefatos gerados (public/client.mjs, public/app.js) ficam fora: o limite vale nas fontes.
const sizedCode = ['src/**', 'connector/**', 'panel/**'];

// Identificadores internos em camelCase. Campos de protocolo (room_id, request_key...)
// continuam em snake_case como propriedades: `properties: 'never'` não os acusa,
// mas desestruturar ou declarar variáveis locais em snake_case é recusado.
export default [
  { ignores: ['node_modules/**', 'data/**', 'private/**', 'run/**', 'worker-state/**'] },
  js.configs.recommended,
  {
    files: ['**/*.mjs', '**/*.js'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: { ...globals.node } },
    rules: {
      camelcase: [
        'error',
        { properties: 'never', ignoreDestructuring: false, ignoreImports: false, ignoreGlobals: true },
      ],
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrors: 'none', varsIgnorePattern: '^_' }],
      eqeqeq: ['error', 'smart'],
      'prefer-const': 'error',
      'no-var': 'error',
    },
  },
  {
    files: sizedCode,
    rules: { 'max-lines': ['error', lineLimit], 'max-lines-per-function': ['error', functionLimit] },
  },
  {
    // Conector distribuído: o arquivo gerado roda em Node ≥ 20.3. Os limites de tamanho valem nas
    // fontes (connector/), não no artefato concatenado (public/client.mjs fica fora de sizedCode).
    files: ['connector/**/*.mjs', 'public/client.mjs'],
    languageOptions: { ecmaVersion: 2023 },
  },
  // Camadas (§1) e SQL fora do HTTP/MCP: plugin local tools/eslint/smartme-rules.mjs. smartme/layers resolve
  // o especificador a partir do arquivo (./../x, ../store/../x, import() literal) e aplica a
  // política pelo caminho de quem importa. Vale em todo o projeto porque src/store/** só é importado
  // pela fachada src/store.mjs (exceções listadas no plugin); fora de src/ e connector/ é a única política.
  { plugins: { smartme } },
  { files: ['**/*.mjs', '**/*.js'], rules: { 'smartme/layers': 'error' } },
  {
    // HTTP e MCP (a rota /mcp e suas ferramentas) não executam SQL: consultas são métodos do Store
    // (src/store/http-reads.mjs e afins).
    files: ['src/http.mjs', 'src/http/**', 'src/files-http.mjs', 'src/mcp.mjs', 'src/mcp/**'],
    rules: { 'smartme/no-sql-in-http': 'error' },
  },
  {
    // Artefatos gerados: as exceções pontuais de smartme/no-ui-text vêm das fontes, onde a regra vale;
    // aqui ela está desligada e elas apareceriam como diretiva sem uso.
    files: ['public/app.js', 'public/client.mjs'],
    linterOptions: { reportUnusedDisableDirectives: 'off' },
  },
  {
    // Painel e /connect bilíngues (1.17): texto visível só no catálogo (SmartmeI18n.messages). O
    // public/app.js gerado fica fora (as fontes em panel/ já respondem) e o public/i18n.js é o catálogo.
    files: ['panel/**/*.js', 'public/panel-activity.js', 'public/connect.js'],
    rules: { 'smartme/no-ui-text': 'error' },
  },
  {
    // 1.18: servidor e conector bilíngues; texto visível em src/messages/*.mjs e connector/messages.mjs
    // (dados, fora da regra e do limite de linhas), lido por msg() (src/i18n.mjs, connector/i18n.mjs).
    files: ['src/**/*.mjs', 'connector/**/*.mjs', 'server.mjs'],
    ignores: ['src/messages/**', 'src/store/confusables-data.mjs', 'connector/messages.mjs'],
    rules: { 'smartme/no-ui-text': 'error' },
  },
  { files: ['src/messages/**', 'connector/messages.mjs'], rules: { 'max-lines': 'off' } },
  {
    files: ['public/app.js', 'public/panel-activity.js', 'public/connect.js', 'public/i18n.js'],
    languageOptions: { sourceType: 'script', globals: { ...globals.browser } },
  },
  {
    // Painel em fragmentos de script clássico (§7): nomes vindos de outros fragmentos só existem no
    // public/app.js gerado, que mantém no-undef e no-unused-vars completos e acusa referência quebrada.
    files: ['panel/**/*.js'],
    languageOptions: { sourceType: 'script', globals: { ...globals.browser } },
    rules: {
      'no-undef': 'off',
      'no-unused-vars': [
        'error',
        { vars: 'local', argsIgnorePattern: '^_', caughtErrors: 'none', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    // Scripts de QA de navegador: o código dentro de page.evaluate roda no navegador.
    files: ['tests/browser-*.mjs'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
];
