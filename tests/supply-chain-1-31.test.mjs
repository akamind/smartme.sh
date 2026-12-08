// 1.31: trava permanente contra código escondido ("jabutis"). Varre os arquivos versionados e recusa o que
// não está numa lista fechada: caractere invisível ou de direção escrito literalmente no código (Trojan
// Source), módulos de processo, rede e avaliação fora dos arquivos que já os usavam, avaliação dinâmica,
// dependência de produção ou script de instalação do npm, pacote sem hash de integridade, recurso externo nas
// páginas e o nome ou o endereço desta instalação no código. Uma entrada nova numa lista abaixo é decisão de
// revisão, com o motivo no comentário.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// Os arquivos do repositório: no executor isolado só há os rastreados; num checkout, fica de fora o que é
// local deste host (base, segredos, estado dos workers), como em rename-sweep.
const skipDirectories = new Set(['.git', 'node_modules', 'data', 'private', 'run', 'worker-state']);
const skipFiles = new Set(['deploy/smartme.env']);
function listFiles(directory = root, prefix = '') {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = prefix + entry.name;
    if (entry.isDirectory())
      return skipDirectories.has(entry.name) ? [] : listFiles(join(directory, entry.name), path + '/');
    return entry.isFile() && !skipFiles.has(path) ? [path] : [];
  });
}
const tracked = listFiles();
const read = file => readFileSync(join(root, file), 'utf8');
// Código que roda: servidor, conector, painel, páginas, scripts, implantação e ferramentas de lint. Os
// arquivos gerados (public/app.js e public/client.mjs) saem do painel e do conector (build --check).
const generated = new Set(['public/app.js', 'public/client.mjs']);
const codeFiles = tracked.filter(
  file => /^(src|connector|panel|public|scripts|deploy|tools)\//.test(file) || /^[^/]+\.(mjs|js|json)$/.test(file),
);
const sourceFiles = codeFiles.filter(file => /\.(mjs|js|cjs|sh|html|css|json)$/.test(file) && !generated.has(file));
const lineOf = (text, index) => text.slice(0, index).split('\n').length;

test('1.31: nenhum caractere invisível ou de direção escrito literalmente no código', () => {
  const hidden = /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/gu;
  const found = [];
  for (const file of codeFiles) {
    const text = read(file);
    for (const match of text.matchAll(hidden))
      found.push(`${file}:${lineOf(text, match.index)} U+${match[0].codePointAt(0).toString(16).toUpperCase()}`);
  }
  assert.deepEqual(found, [], 'escreva como \\uXXXX');
});

// Quem pode importar cada módulo sensível, e por quê.
const allowedImports = {
  child_process: [
    'connector/codex-on-demand.mjs', // `codex mcp add`, comando fixo, shell: false
    'connector/enrollment.mjs', // `claude`/`codex`/`code mcp add` e o lançador, shell: false
    'deploy/passwd.mjs', // systemctl show
    'deploy/render.mjs', // getent e openssl
    'scripts/build-public.mjs', // node --check nos gerados
    'scripts/check-worker-cli.mjs', // versão dos CLIs dos workers
    'scripts/export-public.mjs', // git
    'scripts/load-ledger.mjs', // sobe o servidor do ensaio de carga
    'src/runner.mjs', // CLI do worker, sem ferramentas
  ],
  http: [
    'connector/codex-rpc.mjs', // socket local do app-server do Codex
    'scripts/agent-worker.mjs',
    'scripts/backup.mjs',
    'scripts/mcp-stdio.mjs',
    'server.mjs',
  ],
  https: ['scripts/agent-worker.mjs', 'scripts/mcp-stdio.mjs'],
  net: [
    'connector/codex-on-demand.mjs',
    'connector/enrollment.mjs',
    'connector/install.mjs',
    'connector/on-demand.mjs',
    'src/connections/requests.mjs',
    'src/store/joins.mjs',
    'src/store/principals.mjs',
    'src/store/rules.mjs',
  ],
  tls: [],
  dgram: [],
  vm: ['scripts/build-public.mjs'], // confere que o painel gerado é um script clássico válido
  inspector: [],
  worker_threads: ['src/wal-checkpointer-worker.mjs', 'src/wal-checkpointer.mjs'],
};

test('1.31: módulos de processo, rede e avaliação só nos arquivos da lista fechada', () => {
  const found = {};
  for (const file of sourceFiles.filter(name => /\.(mjs|js|cjs)$/.test(name))) {
    const text = read(file);
    for (const module of Object.keys(allowedImports)) {
      const pattern = new RegExp(`(?:from|import|require\\()\\s*\\(?\\s*['"](?:node:)?${module}(?:/[a-z]+)?['"]`, 'u');
      if (pattern.test(text)) (found[module] ??= []).push(file);
    }
  }
  for (const [module, allowed] of Object.entries(allowedImports))
    assert.deepEqual((found[module] ?? []).sort(), [...allowed].sort(), `node:${module}`);
});

test('1.31: sem avaliação dinâmica de texto e sem import calculado no código', () => {
  // Linha a linha, fora das linhas só de comentário; `import()` vazio é texto de mensagem do lint.
  const dynamic =
    /\beval\s*\(|\bnew\s+Function\s*\(|\bFunction\s*\(\s*['"`]|\bset(?:Timeout|Interval)\s*\(\s*['"`]|\bimport\s*\(\s*(?![\s'"`)])/u;
  const found = [];
  for (const file of sourceFiles.filter(name => /\.(mjs|js|cjs|html)$/.test(name))) {
    read(file)
      .split('\n')
      .forEach((line, index) => {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
        const match = line.match(dynamic);
        if (match) found.push(`${file}:${index + 1} ${match[0]}`);
      });
  }
  assert.deepEqual(found, []);
});

test('1.31: nenhuma dependência de produção nem script de instalação do npm', () => {
  const manifest = JSON.parse(read('package.json'));
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies'])
    assert.deepEqual(Object.keys(manifest[field] ?? {}), [], field);
  const lifecycle = ['preinstall', 'install', 'postinstall', 'prepare', 'prepublish', 'preprepare', 'postprepare'];
  assert.deepEqual(
    Object.keys(manifest.scripts ?? {}).filter(name => lifecycle.includes(name)),
    [],
  );
  for (const command of Object.values(manifest.scripts ?? {}))
    assert.doesNotMatch(command, /\b(curl|wget|bash -c|sh -c)\b|https?:\/\//, command);
});

test('1.31: todo pacote do package-lock vem do registro do npm com hash de integridade e sem script de instalação', () => {
  const lock = JSON.parse(read('package-lock.json'));
  const problems = [];
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    if (path === '' || entry.link) continue;
    if (!/^sha512-[A-Za-z0-9+/]+=*$/.test(entry.integrity ?? '')) problems.push(`${path}: integrity`);
    if (!String(entry.resolved ?? '').startsWith('https://registry.npmjs.org/')) problems.push(`${path}: resolved`);
    if (entry.hasInstallScript) problems.push(`${path}: hasInstallScript`);
    if (!entry.dev) problems.push(`${path}: não é de desenvolvimento`);
  }
  assert.deepEqual(problems, []);
});

test('1.31: as páginas não carregam nada de fora da própria origem', () => {
  for (const file of ['public/index.html', 'public/connect.html']) {
    const text = read(file);
    const external = [...text.matchAll(/\b(?:src|href|action|srcset|data)\s*=\s*["']\s*(?:https?:)?\/\/[^"']*/giu)].map(
      match => match[0],
    );
    assert.deepEqual(external, [], file);
    assert.doesNotMatch(text, /<(?:iframe|object|embed|base)\b/iu, file);
  }
});

test('1.31: o código não traz o nome nem o endereço desta instalação', () => {
  // Origem desta instalação: a linha 3 do AGENTS.md interno, como em public-docs-1-18 (o valor nunca é impresso).
  // Na árvore exportada essa linha é a do AGENTS.md público, sem host: lá quem barra o domínio é a varredura da
  // exportação (--smartme-env e --patterns), e o domínio antigo entra só pela lista privada de padrões.
  const publicLayout = !existsSync(join(root, 'docs/github'));
  const line = read('AGENTS.md').split('\n')[2] ?? '';
  const hosts = [...line.matchAll(/https:\/\/([a-z0-9.-]+)|\b(\d{1,3}(?:\.\d{1,3}){3})\b/giu)].map(m => m[1] ?? m[2]);
  if (publicLayout) return;
  assert(hosts.length >= 2, 'AGENTS.md sem domínio e endereço na linha 3');
  const found = [];
  for (const file of codeFiles.filter(name => !/\.md$/.test(name)))
    for (const host of hosts) if (read(file).includes(host)) found.push(file);
  assert.deepEqual(found, []);
});
