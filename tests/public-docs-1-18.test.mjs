// Documentação pública bilíngue (1.18): cada documento de docs/github/ (a raiz da versão pública, que
// scripts/export-public.mjs publica) sai em par, X.md em inglês (o padrão) e X.pt-BR.md em português. O par
// tem a mesma sequência de títulos por nível, os mesmos blocos de código na mesma ordem e com o mesmo
// conteúdo, e o link para o outro idioma antes da primeira seção; os links levam a documentos da mesma
// língua e as âncoras existem no título do alvo; nenhum dos dois cita host, IP ou home desta instalação (os
// padrões embutidos da exportação e o domínio e o endereço da linha 3 do AGENTS.md interno). Roda na árvore
// de trabalho e na exportada.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtinChecks, documentPairs, kindsOf, listFiles, overlay } from '../scripts/export-public.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
// Na árvore exportada docs/github/ já virou a raiz pública.
const publicLayout = !existsSync(join(root, 'docs/github'));
// Checklist interno do autor: fica em docs/github/ e fora da exportação.
const internalDocuments = new Set(['docs/github/PUBLICAR.md']);
// O README em par desde a 1.17 traduz o diagrama e os comentários dos blocos: nele valem só o número de
// blocos e a linguagem de cada um. Nos demais pares, os blocos são idênticos.
const translatedBlocks = new Set(['README']);

const languages = [
  { name: 'en', suffix: '.md', label: 'English' },
  { name: 'pt-BR', suffix: '.pt-BR.md', label: 'Português' },
];
// [{ base, docs: { en, 'pt-BR' } }], cada doc com o caminho publicado (target) e o texto.
const pairs = Object.entries(documentPairs).map(([source, target]) => ({
  base: target,
  docs: Object.fromEntries(
    languages.map(({ name, suffix }) => {
      const file = publicLayout ? target + suffix : source + suffix;
      return [name, { target: target + suffix, file, text: existsSync(join(root, file)) ? read(file) : null }];
    }),
  ),
}));
function read(file) {
  return readFileSync(join(root, file), 'utf8');
}
const byTarget = new Map(pairs.flatMap(pair => languages.map(({ name }) => [pair.docs[name].target, { pair, name }])));

// Linhas fora de blocos cercados, os blocos (linguagem e conteúdo) e os títulos, em ordem.
function parse(text) {
  const prose = [],
    blocks = [],
    headings = [];
  let fence = null;
  text.split('\n').forEach((line, index) => {
    if (fence) {
      if (line.trim() === fence.mark) {
        blocks.push({ info: fence.info, body: fence.lines.join('\n') });
        fence = null;
      } else fence.lines.push(line);
      return;
    }
    const open = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (open) {
      fence = { mark: open[1], info: open[2].trim(), lines: [] };
      return;
    }
    prose.push({ line, number: index + 1 });
    const heading = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (heading) headings.push({ level: heading[1].length, text: heading[2], number: index + 1 });
  });
  assert.equal(fence, null, 'bloco de código sem fechamento');
  return { prose, blocks, headings };
}

// Âncora do GitHub para um título: texto sem crases, ênfase e links; minúsculas; só letras, marcas,
// dígitos, "_", "-" e espaço, e cada espaço vira "-". Título repetido ganha -1, -2...
function anchors(headings) {
  const seen = new Map();
  return new Set(
    headings.map(({ text }) => {
      const slug = text
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/[`*]/g, '')
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
        .replace(/ /g, '-');
      const count = seen.get(slug) ?? 0;
      seen.set(slug, count + 1);
      return count ? `${slug}-${count}` : slug;
    }),
  );
}

// Links de Markdown na prosa (fora de blocos e de código inline): { href, number }.
const links = prose =>
  prose.flatMap(({ line, number }) =>
    [...line.replace(/`[^`]*`/g, '').matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map(([, href]) => ({
      href,
      number,
    })),
  );

test('documentos públicos: todo documento de docs/github/ sai em par, X.md e X.pt-BR.md', () => {
  assert(pairs.length >= 15, 'README, INSTALL, CONNECT, SECURITY, CONTRIBUTING, AGENTS, índice e guias');
  const missing = pairs.flatMap(pair =>
    languages.filter(({ name }) => pair.docs[name].text === null).map(({ name }) => pair.docs[name].file),
  );
  assert.deepEqual(missing, [], 'metade de par ausente');
  for (const pair of pairs)
    for (const { name } of languages) assert(Object.values(overlay).includes(pair.docs[name].target), pair.base);
  if (publicLayout) return;
  // Documento novo em docs/github/ sem par em documentPairs sumiria da exportação sem aviso.
  const unpaired = listFiles(join(root, 'docs/github'))
    .map(file => `docs/github/${file}`)
    .filter(file => /\.md$/i.test(file) && !internalDocuments.has(file) && !(file in overlay));
  assert.deepEqual(unpaired, [], 'documento de docs/github/ fora de documentPairs (scripts/export-public.mjs)');
});

test('par: mesma sequência de títulos por nível e os mesmos blocos de código, na mesma ordem', () => {
  const problems = [];
  for (const { base, docs } of pairs) {
    const [en, pt] = [parse(docs.en.text), parse(docs['pt-BR'].text)];
    const levels = doc => doc.headings.map(({ level }) => level).join(' ');
    if (levels(en) !== levels(pt)) problems.push(`${base}: títulos por nível (${levels(en)} | ${levels(pt)})`);
    if (en.blocks.length !== pt.blocks.length)
      problems.push(`${base}: ${en.blocks.length} blocos de código em inglês e ${pt.blocks.length} em português`);
    en.blocks.forEach((block, index) => {
      const other = pt.blocks[index];
      if (!other) return;
      const same = translatedBlocks.has(base)
        ? block.info === other.info
        : block.info === other.info && block.body === other.body;
      if (!same)
        problems.push(`${base}: bloco de código ${index + 1} difere entre ${docs.en.target} e ${docs['pt-BR'].target}`);
    });
  }
  assert.deepEqual(problems, []);
});

test('par: link para o outro idioma antes da primeira seção; links na mesma língua; âncoras existentes', () => {
  const problems = [];
  const parsed = new Map(
    pairs.flatMap(pair => languages.map(({ name }) => [pair.docs[name].target, parse(pair.docs[name].text)])),
  );
  for (const { pair, name } of byTarget.values()) {
    const doc = pair.docs[name],
      { prose, headings } = parsed.get(doc.target);
    const other = languages.find(language => language.name !== name),
      counterpart = pair.docs[other.name].target;
    // O rótulo é o do outro idioma, como no README: [Português](X.pt-BR.md) no inglês, [English](X.md) no português.
    const switcher = `[${name === 'en' ? 'Português' : 'English'}](${posix.basename(counterpart)})`;
    const firstSection = prose.findIndex(({ line }) => /^##\s/.test(line));
    const prelude = prose.slice(0, firstSection < 0 ? prose.length : firstSection).map(({ line }) => line);
    if (!prelude.some(line => line.includes(switcher)))
      problems.push(`${doc.target}: sem ${switcher} antes da primeira seção`);
    for (const { href, number } of links(prose)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(href)) continue; // URL externa
      const [path, anchor] = href.split('#');
      const resolved = path ? posix.normalize(posix.join(posix.dirname(doc.target), decodeURI(path))) : doc.target;
      const linked = byTarget.get(resolved);
      if (!linked) continue; // documento sem par (CHANGELOG, docs/ARQUITETURA.md...), arquivo ou diretório
      if (linked.name !== name && resolved !== counterpart)
        problems.push(`${doc.target}:${number}: ${href} leva ao documento em ${linked.name}`);
      if (anchor !== undefined && !anchors(parsed.get(resolved).headings).has(decodeURI(anchor)))
        problems.push(`${doc.target}:${number}: âncora inexistente ${href}`);
    }
    if (!headings.length) problems.push(`${doc.target}: sem títulos`);
  }
  assert.deepEqual(problems, []);
});

test('par: nenhum documento cita host, IP ou home desta instalação', () => {
  // Os padrões embutidos da exportação (home do root, IPv4 privado, ULA, e-mail, chave, token, /tmp de outro
  // projeto) e, na árvore de trabalho, o domínio e o endereço deste host, da linha 3 do AGENTS.md interno
  // (na árvore exportada essa linha é a do AGENTS.md público, sem host).
  const hostLine = read('AGENTS.md').split('\n')[2] ?? '';
  const hostValues = [
    hostLine.match(/domínio `https?:\/\/([^`/:]+)/)?.[1],
    hostLine.match(/rede interna `\[?([^`\]]+?)\]?(?::\d+)?`/)?.[1],
  ].filter(Boolean);
  if (!publicLayout) assert.equal(hostValues.length, 2, 'domínio e endereço na linha 3 do AGENTS.md interno');
  const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const checks = [
    ...builtinChecks(),
    ...hostValues.map(value => {
      const pattern = new RegExp(`(?<![A-Za-z0-9_-])${escape(value)}(?![A-Za-z0-9_-])`, 'i');
      return { kind: 'host ou endereço desta instalação', test: line => pattern.test(line) };
    }),
  ];
  // arquivo:linha e tipo, nunca o valor encontrado.
  const findings = pairs.flatMap(pair =>
    languages.flatMap(({ name }) =>
      pair.docs[name].text
        .split('\n')
        .flatMap((line, index) =>
          [...kindsOf(checks, line)].map(kind => `${pair.docs[name].target}:${index + 1}: ${kind}`),
        ),
    ),
  );
  assert.deepEqual(findings, []);
});

test('todo git clone dos documentos públicos aponta para o repositório publicado', () => {
  let clones = 0;
  for (const pair of pairs)
    for (const { name } of languages) {
      const doc = pair.docs[name];
      if (doc.text === null) continue;
      assert.doesNotMatch(doc.text, /URL-DO-REPOSIT|REPOSITORY-URL/i, doc.file);
      for (const line of doc.text.split('\n').filter(text => /\bgit clone\b/.test(text))) {
        clones++;
        assert.match(line, /git clone https:\/\/github\.com\/akamind\/smartme\.sh\.git(?:\s|$)/, doc.file);
      }
    }
  assert(clones >= 4, 'git clone nos documentos públicos');
});
