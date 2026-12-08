#!/usr/bin/env node
// Gera os artefatos servidos em public/ a partir das fontes (connector/*.mjs, panel/*.js), sem dependências.
// O conector é distribuído como um único arquivo executável: os módulos são concatenados na ordem
// de build.json, os imports node:* são unidos no topo e os relativos descartados.
// O painel (build.json com "kind": "script") é script clássico: fragmentos concatenados na ordem,
// sem import/export, cada um começando pelo próprio marcador `// ── panel/x.js`.
//   node scripts/build-public.mjs          grava os artefatos
//   node scripts/build-public.mjs --check  sai 1 se algum artefato estiver desatualizado
//   node scripts/build-public.mjs [--check] panel   restringe aos alvos nomeados (connector, panel)
// Regras das fontes (o resto é recusado): imports só no topo, de node:* (alias permitido) ou de
// ./x.mjs com nomes simples; `export` só em declaração de coluna 0; nomes de nível superior únicos.
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Script } from 'node:vm';

const root = fileURLToPath(new URL('..', import.meta.url));
export const TARGETS = ['connector', 'panel'];
const PRINT_WIDTH = 120;
const DECLARATION = /^(export )?(?:async function\*?|function\*?|const|let|class)\s+([A-Za-z_$][\w$]*)/;
const NAME = /^[A-Za-z_$][\w$]*$/;

function invalid(file, message) {
  throw new Error(file + ': ' + message);
}
// Separa o bloco de imports do topo e o corpo de um módulo-fonte.
function parseModule(file, text) {
  const lines = text.split('\n'),
    imports = [];
  let index = 0;
  while (index < lines.length && (!lines[index].trim() || lines[index].startsWith('import '))) {
    if (!lines[index].trim()) {
      index++;
      continue;
    }
    let statement = lines[index++];
    while (!statement.trimEnd().endsWith(';')) {
      if (index >= lines.length) invalid(file, 'import sem término');
      statement += ' ' + lines[index++].trim();
    }
    const match = /^import \{([^}]*)\} from '([^']+)';$/.exec(statement.replace(/\s+/g, ' '));
    if (!match) invalid(file, 'use somente import { nomes } from "node:x" ou "./x.mjs"');
    const source = match[2],
      relative = source.startsWith('./');
    if (!relative && !source.startsWith('node:')) invalid(file, 'import fora de node:* e ./: ' + source);
    for (const part of match[1]
      .split(',')
      .map(item => item.trim())
      .filter(Boolean)) {
      const [imported, local = imported, extra] = part.split(/\s+as\s+/);
      if (extra !== undefined || !NAME.test(imported) || !NAME.test(local) || (relative && local !== imported))
        invalid(file, 'nome importado inválido: ' + part);
      imports.push({ source, imported, local });
    }
  }
  const body = lines.slice(index);
  if (body.some(line => /^import[\s{]/.test(line))) invalid(file, 'imports só no topo do módulo');
  const declared = [],
    exported = [];
  for (const line of body) {
    if (line.startsWith('export ') && !DECLARATION.test(line)) invalid(file, 'export fora de declaração: ' + line);
    const match = DECLARATION.exec(line);
    if (!match) continue;
    declared.push(match[2]);
    if (match[1]) exported.push(match[2]);
  }
  return { imports, body, declared, exported };
}
// Mesmo formato do Prettier: uma linha até a largura; acima disso, um nome por linha.
function importLine(source, names) {
  const single = 'import { ' + names.join(', ') + " } from '" + source + "';";
  if (single.length <= PRINT_WIDTH) return single;
  return 'import {\n' + names.map(name => '  ' + name + ',\n').join('') + "} from '" + source + "';";
}

// Painel (§7): em script clássico uma `function` repetida não dá erro (a última vence em silêncio),
// por isso os nomes de coluna 0 são conferidos aqui; `const`/`let` repetidos o vm.Script recusa.
const SCRIPT_DECLARATION = /^(?:async function\*?|function\*?|const|let|class)\s+([A-Za-z_$][\w$]*)/;
function buildScript(name, config) {
  const owners = new Map(),
    parts = [config.banner.join('\n')],
    last = config.modules.length - 1;
  config.modules.forEach((file, index) => {
    const label = name + '/' + file,
      text = readFileSync(join(root, name, file), 'utf8'),
      lines = text.split('\n');
    // O marcador fica na fonte: assim o artefato sem marcadores é o arquivo único original,
    // inclusive as linhas em branco nas fronteiras.
    if (lines[0] !== '// ── ' + label) invalid(label, 'a primeira linha deve ser o marcador // ── ' + label);
    if (!text.endsWith('\n') || text.endsWith('\n\n')) invalid(label, 'termine com exatamente uma quebra de linha');
    if (index === 0 && lines[1] !== "'use strict';") invalid(label, "o primeiro fragmento começa com 'use strict'");
    for (const line of lines.slice(index === 0 ? 2 : 1)) {
      if (/^(?:import|export)\b/.test(line)) invalid(label, 'fragmento de script clássico não usa import/export');
      if (line.startsWith("'use strict'")) invalid(label, "'use strict' só no primeiro fragmento");
      if (line.startsWith('(async () => {') && index !== last)
        invalid(label, 'a inicialização pertence ao último fragmento de build.json');
      const match = SCRIPT_DECLARATION.exec(line);
      if (!match) continue;
      if (owners.has(match[1])) invalid(label, 'nome repetido em ' + owners.get(match[1]) + ': ' + match[1]);
      owners.set(match[1], file);
    }
    parts.push(text.slice(0, -1));
  });
  return parts.join('\n') + '\n';
}
function readConfig(name) {
  return JSON.parse(readFileSync(join(root, name, 'build.json'), 'utf8'));
}

export function buildTarget(name) {
  const directory = join(root, name),
    config = readConfig(name);
  if (config.kind === 'script') return buildScript(name, config);
  const modules = config.modules.map(file => ({
    file,
    ...parseModule(name + '/' + file, readFileSync(join(directory, file), 'utf8')),
  }));
  // A guarda que executa a CLI roda no fim da avaliação: só o último módulo pode tê-la.
  for (const module of modules.slice(0, -1))
    if (module.body.some(line => line.startsWith('if (process.argv[1]')))
      invalid(name + '/' + module.file, 'a guarda da CLI pertence ao último módulo de build.json');
  const owners = new Map(),
    publicNames = new Set(config.exports);
  for (const module of modules)
    for (const declared of module.declared) {
      if (owners.has(declared)) invalid(name + '/' + module.file, 'nome repetido em ' + owners.get(declared));
      owners.set(declared, module.file);
    }
  for (const exported of publicNames)
    if (!modules.some(module => module.exported.includes(exported)))
      invalid(name + '/build.json', 'export público sem declaração exportada: ' + exported);
  // Imports node:* unidos por ordem de primeira aparição; relativos só precisam existir.
  const nodeImports = new Map(),
    locals = new Map();
  for (const module of modules)
    for (const { source, imported, local } of module.imports) {
      if (source.startsWith('./')) {
        const target = modules.find(other => './' + other.file === source);
        if (!target?.exported.includes(imported))
          invalid(name + '/' + module.file, imported + ' não é exportado por ' + source);
        continue;
      }
      const key = source + ' ' + imported;
      if (locals.has(local) && locals.get(local) !== key)
        invalid(name + '/' + module.file, 'nome local ' + local + ' importado de duas origens');
      if (owners.has(local)) invalid(name + '/' + module.file, 'import ' + local + ' colide com uma declaração');
      locals.set(local, key);
      if (!nodeImports.has(source)) nodeImports.set(source, []);
      const names = nodeImports.get(source),
        text = local === imported ? local : imported + ' as ' + local;
      if (!names.includes(text)) names.push(text);
    }
  const parts = [
    config.banner.join('\n'),
    [...nodeImports].map(([source, names]) => importLine(source, names)).join('\n'),
  ];
  for (const module of modules) {
    const body = [];
    for (const line of module.body) {
      const match = DECLARATION.exec(line);
      if (match?.[1] && !publicNames.has(match[2])) {
        // `// prettier-ignore` só protege a largura da linha com o prefixo `export ` na fonte.
        if (body.at(-1) === '// prettier-ignore') body.pop();
        body.push(line.slice('export '.length));
      } else body.push(line);
    }
    while (body.length && !body[0].trim()) body.shift();
    while (body.length && !body.at(-1).trim()) body.pop();
    parts.push('// ── ' + name + '/' + module.file + '\n' + body.join('\n'));
  }
  return parts.join('\n\n') + '\n';
}

// O artefato precisa ser sintaticamente válido antes de ir para o disco: o conector como módulo
// (node --check), o painel como script clássico (vm.Script, que recusa const/let repetidos).
function syntaxCheck(text, kind, output) {
  if (kind === 'script') {
    try {
      new Script(text, { filename: output });
    } catch (error) {
      throw new Error('artefato inválido:\n' + error.message, { cause: error });
    }
    return;
  }
  const directory = mkdtempSync(join(tmpdir(), 'smartme-build-'));
  try {
    const file = join(directory, 'artifact.mjs');
    writeFileSync(file, text);
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error('artefato inválido:\n' + result.stderr);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
export function outputPath(name) {
  return join(root, readConfig(name).output);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  // Sem alvos nomeados, processa todos; `panel` ou `connector` restringem (útil com fontes alheias em edição).
  const args = process.argv.slice(2),
    check = args.includes('--check'),
    selected = args.filter(arg => arg !== '--check');
  if (selected.some(arg => !TARGETS.includes(arg))) {
    console.error('Uso: node scripts/build-public.mjs [--check] [' + TARGETS.join('|') + ' ...]');
    process.exit(64);
  }
  let stale = 0;
  for (const name of selected.length ? TARGETS.filter(target => selected.includes(target)) : TARGETS) {
    const text = buildTarget(name),
      output = outputPath(name);
    syntaxCheck(text, readConfig(name).kind, output);
    let current = null;
    try {
      current = readFileSync(output, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (current === text) continue;
    if (check) {
      console.error('Desatualizado: ' + output + ' (rode npm run build).');
      stale++;
    } else {
      writeFileSync(output, text);
      console.log('Gerado: ' + output);
    }
  }
  if (stale) process.exitCode = 1;
}
