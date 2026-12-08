// Regravação EXPLÍCITA dos testes-ouro (docs/ARQUITETURA.md §14).
//
//   node tests/fixtures/golden/write.mjs [--write] [--root /caminho/da/arvore]
//                                        [--rescan-universe [--allow-shrink]]
//
// Sem --write só mostra o que mudaria, com o diff por chave de cada JSON. --root aponta a
// árvore a capturar (padrão: este repositório); para recapturar a base use uma extração limpa:
//   git archive fase2-base | tar -x -C /tmp/base && node tests/fixtures/golden/write.mjs --write --root /tmp/base
//
// Universo das sondas de campos: por padrão é o GRAVADO em http-field-lists.json, o mesmo que
// tests/golden.test.mjs usa. Recalcular a partir do código só com --rescan-universe; nesse caso
// a regravação é recusada se alguma chave do universo gravado sumir (a cobertura encolheria em
// silêncio), a menos que venha também --allow-shrink. Chaves novas entram e são listadas.
// Regravar ouro é decisão de quem coordena a fase, nunca de um fluxo de extração.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { collect, GOLDEN_FILES } from './collect.mjs';

const args = process.argv.slice(2),
  flag = name => args.includes(name),
  known = ['--write', '--root', '--rescan-universe', '--allow-shrink'],
  rootIndex = args.indexOf('--root');
const unknown = args.filter((arg, i) => !known.includes(arg) && !(rootIndex >= 0 && i === rootIndex + 1));
if (unknown.length || (rootIndex >= 0 && !args[rootIndex + 1])) {
  console.error(`Uso: write.mjs [--write] [--root DIR] [--rescan-universe [--allow-shrink]]. Recusado: ${unknown}`);
  process.exit(2);
}
if (flag('--allow-shrink') && !flag('--rescan-universe')) {
  console.error('--allow-shrink só vale junto com --rescan-universe.');
  process.exit(2);
}
const root = rootIndex >= 0 ? pathToFileURL(resolve(args[rootIndex + 1]) + '/') : new URL('../../../', import.meta.url);
const golden = name => {
  const target = new URL(name, import.meta.url);
  return existsSync(target) ? readFileSync(target, 'utf8') : null;
};

const stored = golden('http-field-lists.json'),
  storedUniverse = stored === null ? null : JSON.parse(stored).universe;
if (!flag('--rescan-universe') && !Array.isArray(storedUniverse)) {
  console.error('Sem universo gravado em http-field-lists.json: use --rescan-universe para calculá-lo.');
  process.exit(1);
}
const { files, stderrLines, attributed } = await collect(
  root,
  flag('--rescan-universe') ? {} : { universe: storedUniverse },
);

if (flag('--rescan-universe') && Array.isArray(storedUniverse)) {
  const scanned = JSON.parse(files['http-field-lists.json']).universe,
    lost = storedUniverse.filter(key => !scanned.includes(key)),
    added = scanned.filter(key => !storedUniverse.includes(key));
  if (added.length) console.log(`universo: ${added.length} chave(s) nova(s): ${added.join(', ')}`);
  if (lost.length) {
    console.log(`universo: ${lost.length} chave(s) do ouro sumiram da varredura: ${lost.join(', ')}`);
    if (!flag('--allow-shrink')) {
      console.error('Recusado: o universo encolheria e as listas "accepted" perderiam cobertura em silêncio.');
      console.error('Rode sem --rescan-universe (usa o universo gravado) ou confirme com --allow-shrink.');
      process.exit(1);
    }
  }
}

// Diff por folha para a revisão: caminho JSON, antes e depois. Listas são comparadas inteiras.
function leaves(value, path = '', out = new Map()) {
  if (value && typeof value === 'object' && !Array.isArray(value))
    for (const [key, child] of Object.entries(value)) leaves(child, path ? path + ' › ' + key : key, out);
  else out.set(path, JSON.stringify(value));
  return out;
}
function describeChange(name, before, after) {
  if (before === null) return ['  (arquivo novo)'];
  if (name.startsWith('mcp-')) {
    let i = 0;
    while (i < before.length && before[i] === after[i]) i++;
    return [`  byte a byte: primeira diferença no caractere ${i} (${before.length} → ${after.length} caracteres)`];
  }
  const a = leaves(JSON.parse(before)),
    b = leaves(JSON.parse(after)),
    lines = [];
  for (const [key, value] of a)
    if (!b.has(key)) lines.push(`  - ${key}: ${value}`);
    else if (b.get(key) !== value) lines.push(`  ~ ${key}: ${value} → ${b.get(key)}`);
  for (const [key, value] of b) if (!a.has(key)) lines.push(`  + ${key}: ${value}`);
  return lines;
}

let changed = 0;
for (const name of GOLDEN_FILES) {
  const before = golden(name);
  if (before === files[name]) continue;
  changed++;
  const lines = describeChange(name, before, files[name]);
  console.log(`${before === null ? 'novo' : 'alterado'}: ${name} (${lines.length} mudança(s))`);
  for (const line of lines.slice(0, 200)) console.log(line);
  if (lines.length > 200) console.log(`  … mais ${lines.length - 200}`);
  if (flag('--write')) writeFileSync(new URL(name, import.meta.url), files[name]);
}
console.log(
  `${changed} arquivo(s) ${flag('--write') ? 'gravado(s)' : 'diferente(s) (use --write para gravar)'}; ` +
    `raiz ${root.pathname}; universo ${flag('--rescan-universe') ? 'recalculado' : 'gravado'}; ` +
    `linhas em stderr: ${stderrLines} (${attributed} em células).`,
);
