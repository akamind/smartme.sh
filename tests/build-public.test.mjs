// Artefatos gerados (docs/ARQUITETURA.md §10 e §11): o arquivo servido é exatamente o que
// as fontes geram, os exports públicos batem com o ouro e o --check acusa artefato desatualizado.
// Os casos de recusa e de --check rodam numa cópia temporária: a árvore real não é alterada.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TARGETS, buildTarget, outputPath } from '../scripts/build-public.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const config = JSON.parse(readFileSync(join(root, 'connector/build.json'), 'utf8'));
const golden = JSON.parse(readFileSync(join(root, 'tests/fixtures/golden/client-exports.json'), 'utf8'));

function copyTree(t) {
  const directory = mkdtempSync(join(tmpdir(), 'smartme-build-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const path of ['scripts/build-public.mjs', 'connector', 'public/client.mjs', 'panel', 'public/app.js'])
    cpSync(join(root, path), join(directory, path), { recursive: true });
  const run = (...args) =>
    spawnSync(process.execPath, [join(directory, 'scripts/build-public.mjs'), ...args], { encoding: 'utf8' });
  return { directory, run };
}

test('cada artefato versionado é exatamente o que as fontes geram', () => {
  assert.deepEqual(TARGETS, ['connector', 'panel']);
  for (const name of TARGETS) assert.equal(readFileSync(outputPath(name), 'utf8'), buildTarget(name), name);
});

test('exports do conector gerado = build.json = ouro de fase2-base', async () => {
  const client = await import('../public/client.mjs');
  assert.deepEqual(Object.keys(client).sort(), [...config.exports].sort());
  assert.deepEqual([...config.exports].sort(), Object.keys(golden.exports).sort());
  assert.equal(config.exports.length, golden.count);
});

test('artefato é um arquivo único: só imports node:*, sem export fora da lista e com shebang', () => {
  const text = readFileSync(outputPath('connector'), 'utf8');
  assert(text.startsWith('#!/usr/bin/env node\n'));
  assert.match(text, /ARQUIVO GERADO/);
  const sources = [...text.matchAll(/^import [\s\S]*? from '([^']+)';$/gm)].map(match => match[1]);
  assert(sources.length > 0 && sources.every(source => source.startsWith('node:')));
  const exported = [...text.matchAll(/^export (?:async function\*?|function\*?|const|let|class)\s+([\w$]+)/gm)].map(
    match => match[1],
  );
  assert.deepEqual(exported.sort(), [...config.exports].sort());
  assert(!/^\/\/ prettier-ignore$/m.test(text), 'marca de largura das fontes não chega ao artefato');
  for (const module of config.modules) assert(text.includes('\n// ── connector/' + module + '\n'), module);
});

test('banner dos artefatos declara a licença (SPDX), o titular (NOTICE) e o conector mantém o shebang na primeira linha', () => {
  const spdx = '// SPDX-License-Identifier: Apache-2.0';
  // O titular é o mesmo do NOTICE (seção 4d da Apache-2.0), na linha seguinte ao SPDX.
  const holder = readFileSync(join(root, 'NOTICE'), 'utf8').split('\n')[1];
  assert.match(holder, /^Copyright \d{4} \S.*$/);
  for (const name of TARGETS) {
    const banner = JSON.parse(readFileSync(join(root, name, 'build.json'), 'utf8')).banner,
      lines = readFileSync(outputPath(name), 'utf8').split('\n');
    assert(banner.includes(spdx), name);
    assert.equal(banner[banner.indexOf(spdx) + 1], '// ' + holder, name);
    assert.deepEqual(lines.slice(0, banner.length), banner, name);
  }
  assert.equal(readFileSync(outputPath('connector'), 'utf8').split('\n')[1], spdx);
  assert.equal(readFileSync(outputPath('panel'), 'utf8').split('\n')[0], spdx);
});

test('--check sai 1 com artefato desatualizado e 0 depois de gerar de novo', t => {
  const tree = copyTree(t),
    output = join(tree.directory, 'public/client.mjs');
  assert.equal(tree.run('--check').status, 0);
  appendFileSync(output, '// editado à mão\n');
  const stale = tree.run('--check');
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /Desatualizado: .*public\/client\.mjs/);
  assert.equal(tree.run().status, 0);
  assert.equal(tree.run('--check').status, 0);
  assert.equal(readFileSync(output, 'utf8'), readFileSync(outputPath('connector'), 'utf8'));
  assert.equal(tree.run('--bogus').status, 64);
});

test('build recusa fontes fora das regras sem gravar o artefato', t => {
  const cases = [
    ['import no meio do corpo', 'core.mjs', text => text + "import { x } from './http.mjs';\n", /imports só no topo/],
    ['import fora de node:* e ./', 'core.mjs', text => "import { x } from 'lodash';\n" + text, /fora de node/],
    [
      'alias em import relativo',
      'files.mjs',
      text => "import { fail as falha } from './core.mjs';\n" + text,
      /inválido/,
    ],
    ['export default', 'core.mjs', text => text + 'export default 1;\n', /export fora de declaração/],
    ['nome repetido', 'http.mjs', text => text + 'function fail() {}\n', /nome repetido/],
    ['guarda da CLI fora do fim', 'core.mjs', text => text + 'if (process.argv[1]) main();\n', /guarda da CLI/],
    [
      'import de nome não exportado',
      'http.mjs',
      text => "import { SAFE_ID } from './core.mjs';\n" + text,
      /não é exportado/,
    ],
  ];
  for (const [label, file, edit, expected] of cases) {
    const tree = copyTree(t),
      source = join(tree.directory, 'connector', file),
      before = readFileSync(join(tree.directory, 'public/client.mjs'), 'utf8');
    writeFileSync(source, edit(readFileSync(source, 'utf8')));
    const out = tree.run();
    assert.notEqual(out.status, 0, label);
    assert.match(out.stderr, expected, label);
    assert.equal(readFileSync(join(tree.directory, 'public/client.mjs'), 'utf8'), before, label);
  }
  const tree = copyTree(t),
    buildFile = join(tree.directory, 'connector/build.json'),
    broken = JSON.parse(readFileSync(buildFile, 'utf8'));
  broken.exports.push('naoExiste');
  writeFileSync(buildFile, JSON.stringify(broken));
  assert.match(tree.run().stderr, /export público sem declaração exportada: naoExiste/);
});

test('artefato com erro de sintaxe é recusado pelo node --check antes de gravar', t => {
  const tree = copyTree(t),
    source = join(tree.directory, 'connector/cli.mjs'),
    before = readFileSync(join(tree.directory, 'public/client.mjs'), 'utf8');
  writeFileSync(source, readFileSync(source, 'utf8') + 'function quebrada( {\n');
  const out = tree.run();
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /artefato inválido/);
  assert.equal(readFileSync(join(tree.directory, 'public/client.mjs'), 'utf8'), before);
});

// ── Painel (§7): fragmentos de script clássico concatenados em public/app.js.
const panelConfig = JSON.parse(readFileSync(join(root, 'panel/build.json'), 'utf8'));
const withoutMarkers = text =>
  text
    .split('\n')
    .filter(line => !line.startsWith('// ── panel/') && !panelConfig.banner.includes(line))
    .join('\n');

test('painel: public/app.js é a concatenação dos fragmentos, com marcador por fragmento e strict no topo', () => {
  assert.equal(panelConfig.kind, 'script');
  assert.equal(panelConfig.output, 'public/app.js');
  assert.equal(panelConfig.modules.at(-1), 'boot.js', 'a inicialização roda por último');
  const text = readFileSync(outputPath('panel'), 'utf8'),
    sources = panelConfig.modules.map(file => readFileSync(join(root, 'panel', file), 'utf8'));
  assert.equal(text, panelConfig.banner.join('\n') + '\n' + sources.join(''));
  assert.deepEqual(
    [...text.matchAll(/^\/\/ ── (panel\/(?:messages\/)?[\w-]+\.js)$/gm)].map(match => match[1]),
    panelConfig.modules.map(file => 'panel/' + file),
  );
  // Fora os marcadores, nada além do código das fontes: o primeiro comando é 'use strict'.
  assert(withoutMarkers(text).startsWith("'use strict';\n"));
  assert.doesNotMatch(text, /^(?:import|export)\b/m);
  // message-links.test.mjs recorta este trecho: segue contíguo no artefato.
  const from = text.indexOf('function messageLinkUrl('),
    to = text.search(/const avatar\s*=/);
  assert(from > 0 && to > from);
  assert.deepEqual(
    text
      .slice(from, to)
      .split('\n')
      .filter(line => line.startsWith('// ── ')),
    ['// ── panel/ui.js'],
  );
});

test('painel: --check acusa app.js desatualizado e o alvo pode ser escolhido', t => {
  const tree = copyTree(t),
    output = join(tree.directory, 'public/app.js');
  assert.equal(tree.run('--check', 'panel').status, 0);
  appendFileSync(output, '// editado à mão\n');
  const stale = tree.run('--check', 'panel');
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /Desatualizado: .*public\/app\.js/);
  assert.equal(tree.run('panel').status, 0);
  assert.equal(tree.run('--check', 'panel').status, 0);
  assert.equal(readFileSync(output, 'utf8'), readFileSync(outputPath('panel'), 'utf8'));
  assert.equal(tree.run('--check', 'painel').status, 64);
});

test('painel: build recusa fragmentos fora das regras sem gravar o artefato', t => {
  const cases = [
    [
      'function repetida em outro fragmento',
      'ui.js',
      text => text + 'function esc() {}\n',
      /nome repetido em core\.js: esc/,
    ],
    [
      'let repetido fora da coluna 0 (vm.Script)',
      'ui.js',
      text => text + 'let zz1 = 1,\n  zz2 = 2;\nconst zz2 = 3;\n',
      /artefato inválido/,
    ],
    ['import em fragmento', 'rooms.js', text => text + "import { x } from './y.js';\n", /não usa import\/export/],
    ['export em fragmento', 'rooms.js', text => text + 'export const y = 1;\n', /não usa import\/export/],
    ['sem marcador', 'files.js', text => text.split('\n').slice(1).join('\n'), /marcador \/\/ ── panel\/files\.js/],
    ['use strict fora do primeiro', 'files.js', text => text.replace('\n', "\n'use strict';\n"), /só no primeiro/],
    ['inicialização fora do fim', 'rooms.js', text => text + '(async () => {})();\n', /último fragmento/],
    ['sintaxe quebrada', 'audit-log.js', text => text + 'function quebrada( {\n', /artefato inválido/],
    ['linha em branco sobrando no fim', 'ui.js', text => text + '\n', /exatamente uma quebra/],
  ];
  for (const [label, file, edit, expected] of cases) {
    const tree = copyTree(t),
      source = join(tree.directory, 'panel', file),
      before = readFileSync(join(tree.directory, 'public/app.js'), 'utf8');
    writeFileSync(source, edit(readFileSync(source, 'utf8')));
    const out = tree.run('panel');
    assert.notEqual(out.status, 0, label);
    assert.match(out.stderr, expected, label);
    assert.equal(readFileSync(join(tree.directory, 'public/app.js'), 'utf8'), before, label);
  }
});
