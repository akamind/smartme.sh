// 1.18: o que os agentes leem em inglês. Com SMARTME_LANG=en o servidor serve public/llms.en.txt e
// public/skills/<cliente>/SKILL.en.md no lugar dos arquivos em português (src/http/public.mjs). A tradução
// não pode perder nem mudar o que o agente copia ou chama: títulos por nível, blocos de código, linhas de
// comando, ferramentas MCP, identificadores, números, URLs e caminhos são os mesmos nas duas línguas.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { serverLanguage, setServerLanguage } from '../src/i18n.mjs';
import { TOOL_ORDER } from '../src/mcp/tools/index.mjs';
import { installHost, realHost, rootHomePattern } from './host-marks.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..'),
  publicDir = join(root, 'public'),
  read = file => readFileSync(join(publicDir, file), 'utf8');
// [caminho servido, arquivo em português, arquivo em inglês]
const pairs = [
  ['/llms.txt', 'llms.txt', 'llms.en.txt'],
  ...['claude', 'codex', 'other'].map(client => [
    `/skills/${client}/SKILL.md`,
    `skills/${client}/SKILL.md`,
    `skills/${client}/SKILL.en.md`,
  ]),
];
// As ferramentas do /mcp e as do modo sob demanda do conector (connector/on-demand*.mjs).
const tools = [...TOOL_ORDER, 'connect', 'connection_status', 'disconnect', 'smartme_tools', 'smartme_call'];

const fence = /^( *)```[^\n]*\n[\s\S]*?^\1```$/gm;
const blocks = text => text.match(fence) ?? [];
const prose = text => text.replace(fence, '');
const inlineCode = text => prose(text).match(/`[^`\n]+`/g) ?? [];
// Linhas que se copiam inteiras no llms.txt: comandos, JSON, pedido HTTP e cabeçalhos.
const literal =
  /^(?:node |curl |Invoke-WebRequest |if \(\(Get-FileHash |umask \d|MEU-LANCADOR-CLAUDE |watch-events --|\{"|(?:GET|POST|PUT|PATCH|DELETE) \/\S*$|(?:Content-Type|Accept|MCP-Protocol-Version): )/;
const commandLines = text =>
  prose(text)
    .split('\n')
    .filter(line => literal.test(line));
const headings = text => {
  const levels = {};
  for (const [, marks] of prose(text).matchAll(/^(#{1,6}) /gm)) levels[marks.length] = (levels[marks.length] ?? 0) + 1;
  return levels;
};
const set = values => [...new Set(values)].sort();
// Opções, snake_case, camelCase e marcadores em maiúsculas (ORIGEM-HTTPS, CODEX_THREAD_ID).
const identifiers = text =>
  set(
    text.match(
      /(?<![\w-])--[a-z][\w-]*|\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[A-Z][A-Z0-9]*(?:[-_][A-Z0-9]+)+\b/g,
    ) ?? [],
  );
const numbers = text => set(text.match(/(?<![\w.])\d+(?:\.\d+)*/g) ?? []);
const urls = text => set(text.match(/https?:\/\/[^\s)>"'`]+/g) ?? []);
const paths = text =>
  set(
    (text.match(/(?:ORIGEM(?:-HTTPS)?|~|(?<![\w.~/:-]))\/[\w.@:%+-]+(?:\/[\w.@:%+-]+)*/g) ?? []).map(path =>
      path.replace(/[.:,;]+$/, ''),
    ),
  );
// Nas skills, o código fica entre crases e em blocos ("connect" em inglês é também verbo); o llms.txt
// não usa crases e cita as ferramentas no texto corrido.
const code = (file, text) => (file.endsWith('.md') ? [...blocks(text), ...inlineCode(text)].join('\n') : text);
const toolsCited = (file, text) =>
  tools.filter(tool => new RegExp(`(?<![\\w-])${tool}(?![\\w-])`).test(code(file, text))).sort();

test('cada par pt/en: mesmos títulos por nível, blocos de código e linhas de comando, na mesma ordem', () => {
  for (const [, ptFile, enFile] of pairs) {
    const pt = read(ptFile),
      en = read(enFile);
    assert.deepEqual(headings(en), headings(pt), enFile + ': títulos por nível');
    assert(blocks(pt).length + commandLines(pt).length > 0, ptFile + ': há o que comparar');
    assert.deepEqual(blocks(en), blocks(pt), enFile + ': blocos de código');
    assert.deepEqual(commandLines(en), commandLines(pt), enFile + ': linhas de comando');
    assert.deepEqual(set(inlineCode(en)), set(inlineCode(pt)), enFile + ': código entre crases');
  }
});

test('cada par pt/en: mesmas ferramentas MCP, identificadores, números, URLs e caminhos', () => {
  for (const [, ptFile, enFile] of pairs) {
    const pt = read(ptFile),
      en = read(enFile);
    assert(toolsCited(ptFile, pt).length > 3, ptFile + ': cita ferramentas');
    assert.deepEqual(toolsCited(enFile, en), toolsCited(ptFile, pt), enFile + ': ferramentas MCP');
    assert.deepEqual(identifiers(en), identifiers(pt), enFile + ': identificadores');
    assert.deepEqual(numbers(en), numbers(pt), enFile + ': números');
    assert.deepEqual(urls(en), urls(pt), enFile + ': URLs');
    assert.deepEqual(paths(en), paths(pt), enFile + ': caminhos');
  }
});

test('as versões em inglês não citam host desta instalação nem URL fora das do original', () => {
  for (const [, ptFile, enFile] of pairs) {
    const en = read(enFile);
    assert.doesNotMatch(en, installHost, enFile);
    assert.doesNotMatch(en, rootHomePattern, enFile);
    // As URLs de documentação externa do original (antigravity.google) são as únicas permitidas.
    const rest = urls(read(ptFile)).reduce((text, url) => text.replaceAll(url, ''), en);
    assert.doesNotMatch(rest, realHost, enFile);
  }
});

test('o servidor em inglês serve as versões en; em português, os arquivos de antes', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  for (const [language, column] of [
    ['en', 2],
    ['pt-BR', 1],
  ]) {
    // A língua é lida na subida (createHandler); troca só aqui, a suíte roda num processo só.
    const before = serverLanguage();
    setServerLanguage(language);
    let handler;
    try {
      handler = createHandler(store, { origin: 'https://smartme.example', publicDir });
    } finally {
      setServerLanguage(before);
    }
    const server = createServer(handler);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      for (const pair of pairs) {
        // O guia segue a instalação, não o Accept-Language de quem pede.
        const other = language === 'en' ? 'pt-BR' : 'en',
          response = await fetch(base + pair[0], { headers: { 'accept-language': other } });
        assert.equal(response.status, 200, `${language} ${pair[0]}`);
        assert.equal(await response.text(), read(pair[column]), `${language} ${pair[0]}`);
      }
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }
});
