#!/usr/bin/env node
// Gera src/store/confusables-data.mjs (protótipos do UTS #39) a partir do confusables.txt do
// Unicode 17.0.0, o mesmo Unicode do Node 24. Nada é baixado: o arquivo vem por caminho e é dado
// não confiável. O SHA-256 e a linha "# Version:" têm de bater com os fixados abaixo; cada linha é
// vazia, comentário ("#" na coluna 0) ou mapeamento no formato exato
//   ORIGEM ;<TAB>PROTÓTIPO ;<TAB>MA<TAB># comentário
// com code points hexadecimais maiúsculos de 4 a 6 dígitos (o protótipo tem um ou mais, separados
// por espaço). O resto é recusado, inclusive controle fora de TAB/LF, code point fora do Unicode ou
// substituto, origem repetida e total diferente do rodapé "# total:".
//   node scripts/gen-confusables.mjs <confusables.txt>           grava o módulo
//   node scripts/gen-confusables.mjs <confusables.txt> --check   sai 1 se o módulo versionado difere
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SOURCE = Object.freeze({
  url: 'https://www.unicode.org/Public/17.0.0/security/confusables.txt',
  version: '17.0.0',
  sha256: '091c7f82fc39ef208faf8f94d29c244de99254675e09de163160c810d13ef22a',
  mappings: 6565,
});
export const OUTPUT = fileURLToPath(new URL('../src/store/confusables-data.mjs', import.meta.url));
const WIDTH = 120;
const MAPPING = /^([0-9A-F]{4,6}) ;\t([0-9A-F]{4,6}(?: [0-9A-F]{4,6})*) ;\tMA\t#/;

function refuse(line, message) {
  throw new Error(`confusables.txt${line ? ', linha ' + line : ''}: ${message}`);
}
function codePoint(hex, line) {
  const value = Number.parseInt(hex, 16);
  if (value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) refuse(line, `code point inválido: ${hex}`);
  return value;
}

// Texto do arquivo → [[origem, [protótipo...]]] na ordem do arquivo. Confere versão e rodapé.
export function parseConfusables(text) {
  if (/(?![\t\n])\p{Cc}/u.test(text)) refuse(0, 'caractere de controle fora de TAB e LF');
  if (!text.endsWith('\n')) refuse(0, 'o arquivo não termina em quebra de linha');
  const mappings = [],
    seen = new Set();
  let version = null,
    total = null;
  text
    .slice(0, -1)
    .split('\n')
    .forEach((content, index) => {
      const line = index + 1;
      if (content === '') return;
      if (content.startsWith('#')) {
        const header = /^# Version: (.*)$/.exec(content),
          footer = /^# total: (\d+)$/.exec(content);
        if (header) {
          if (version !== null || mappings.length) refuse(line, 'linha "# Version:" repetida ou depois dos dados');
          if (header[1] !== SOURCE.version) refuse(line, `versão ${header[1]}; esperada ${SOURCE.version}`);
          version = header[1];
        }
        if (footer) {
          if (total !== null) refuse(line, 'rodapé "# total:" repetido');
          total = Number(footer[1]);
        }
        return;
      }
      const match = MAPPING.exec(content);
      if (!match) refuse(line, 'linha fora do formato de mapeamento');
      if (version === null) refuse(line, 'mapeamento antes da linha "# Version:"');
      if (total !== null) refuse(line, 'mapeamento depois do rodapé "# total:"');
      const source = codePoint(match[1], line);
      if (seen.has(source)) refuse(line, `origem repetida: ${match[1]}`);
      seen.add(source);
      mappings.push([source, match[2].split(' ').map(hex => codePoint(hex, line))]);
    });
  if (version === null) refuse(0, 'sem a linha "# Version:"');
  if (total !== mappings.length) refuse(0, `rodapé "# total:" ${total} para ${mappings.length} mapeamentos`);
  return mappings;
}

const hex = value => value.toString(16).toUpperCase().padStart(4, '0');
const compareCodes = (a, b) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
};
// Grupos "protótipo:origens" na ordem dos protótipos (origens em ordem crescente), quebrados em
// linhas de até WIDTH colunas depois de "," ou ";".
export function renderModule(mappings) {
  const groups = new Map();
  for (const [source, prototype] of mappings) {
    const key = prototype.join(' ');
    if (!groups.has(key)) groups.set(key, { prototype, sources: [] });
    groups.get(key).sources.push(source);
  }
  // Cada origem com o separador que a segue: "protótipo:origem," … "origem;" (o último grupo sem ";").
  const atoms = [];
  for (const { prototype, sources } of [...groups.values()].sort((a, b) => compareCodes(a.prototype, b.prototype))) {
    sources.sort((a, b) => a - b);
    sources.forEach((source, i) =>
      atoms.push((i ? '' : prototype.map(hex).join('.') + ':') + hex(source) + (i < sources.length - 1 ? ',' : ';')),
    );
  }
  atoms[atoms.length - 1] = atoms.at(-1).slice(0, -1);
  const lines = [''];
  for (const atom of atoms)
    if (lines.at(-1).length + atom.length > WIDTH) lines.push(atom);
    else lines[lines.length - 1] += atom;
  return [
    '// Gerado por scripts/gen-confusables.mjs; não edite. Regenerar (com --check, só compara):',
    '//   node scripts/gen-confusables.mjs <caminho do confusables.txt>',
    `// Origem: ${SOURCE.url}`,
    `// Unicode ${SOURCE.version} (UTS #39), SHA-256 ${SOURCE.sha256}.`,
    '// Grupos "protótipo:origens" separados por ";", na ordem dos protótipos; code points em hexadecimal',
    '// (4 a 6 dígitos), "." entre os de um protótipo e "," entre as origens. Espaços e quebras de linha',
    '// não têm significado.',
    `export const unicodeVersion = '${SOURCE.version}';`,
    `export const sourceSha256 = '${SOURCE.sha256}';`,
    `export const mappingCount = ${mappings.length};`,
    'export const prototypes = `',
    ...lines,
    '`;',
    '',
  ].join('\n');
}

// Bytes do arquivo → texto do módulo: SHA-256 antes de decodificar (UTF-8 estrito, BOM mantido e
// recusado pela gramática), depois a gramática e o total fixado.
export function generate(bytes) {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== SOURCE.sha256) refuse(0, `SHA-256 ${sha256}; esperado ${SOURCE.sha256}`);
  const mappings = parseConfusables(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  if (mappings.length !== SOURCE.mappings) refuse(0, `${mappings.length} mapeamentos; esperados ${SOURCE.mappings}`);
  return renderModule(mappings);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2),
    check = args.includes('--check'),
    paths = args.filter(arg => arg !== '--check');
  if (paths.length !== 1 || paths[0].startsWith('--')) {
    console.error('Uso: node scripts/gen-confusables.mjs <confusables.txt> [--check]');
    process.exit(2);
  }
  try {
    const module = generate(readFileSync(paths[0]));
    if (check) {
      let current = null;
      try {
        current = readFileSync(OUTPUT, 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (current !== module) {
        console.error(`${OUTPUT} difere do que ${paths[0]} gera.`);
        process.exit(1);
      }
      console.log(`${OUTPUT} confere com ${paths[0]}.`);
    } else {
      writeFileSync(OUTPUT, module);
      console.log(`${OUTPUT} gravado (${SOURCE.mappings} mapeamentos, Unicode ${SOURCE.version}).`);
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
