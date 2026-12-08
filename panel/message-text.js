// ── panel/message-text.js
// Texto de mensagem (salas, DMs e auditoria): links Markdown HTTP(S) e, desde a 1.16 (B20), blocos
// cercados por três crases, código em linha, diffs e tabelas Markdown. Tudo nó a nó, por textContent:
// nenhum HTML da mensagem é interpretado, nada é executado, e nenhuma expressão regular volta atrás
// sobre o texto inteiro (as linhas são lidas uma vez).
function messageLinkUrl(value) {
  if (!/^https?:\/\/[^/]/i.test(value) || /[\s\p{C}\\]/u.test(value)) return null;
  try {
    if (/[\p{C}\\]/u.test(decodeURIComponent(value))) return null;
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}
function appendMessageLinks(fragment, text) {
  const links = /\[([^[\]\r\n]+)\]\(([^()\r\n]+)\)/gu;
  let offset = 0;
  for (const match of text.matchAll(links)) {
    const href = messageLinkUrl(match[2]);
    if (!href || !match[1].trim() || (match.index > 0 && text[match.index - 1] === '\\')) continue;
    fragment.append(document.createTextNode(text.slice(offset, match.index)));
    const link = document.createElement('a');
    link.textContent = match[1];
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    fragment.append(link);
    offset = match.index + match[0].length;
  }
  fragment.append(document.createTextNode(text.slice(offset)));
}
// Em código, um controle de direção do texto reordenaria o que se lê (Trojan Source): ele aparece
// escrito, como [U+202E], em vez de agir.
const codeBidiControls = /[\u202A-\u202E\u2066-\u2069]/gu;
const visibleCode = text =>
  text.replace(codeBidiControls, char => '[U+' + char.codePointAt(0).toString(16).toUpperCase() + ']');
// Código em linha (`assim`) no meio do texto; links só fora dele.
function appendProse(fragment, text) {
  const inline = /`([^`\r\n]+)`/gu;
  let offset = 0;
  for (const match of text.matchAll(inline)) {
    appendMessageLinks(fragment, text.slice(offset, match.index));
    const code = document.createElement('code');
    code.className = 'message-inline-code';
    code.textContent = visibleCode(match[1]);
    fragment.append(code);
    offset = match.index + match[0].length;
  }
  appendMessageLinks(fragment, text.slice(offset));
}
const diffLineClass = line =>
  line.startsWith('@@')
    ? 'diff-hunk'
    : line.startsWith('+') && !line.startsWith('+++')
      ? 'diff-add'
      : line.startsWith('-') && !line.startsWith('---')
        ? 'diff-del'
        : '';
// Linhas seguidas com a mesma marca dividem um nó; passados diffStyledGroups grupos, o resto vai num
// só nó de texto, sem cor. Uma mensagem de 16 mil quebras de linha não monta 16 mil elementos.
const diffStyledGroups = 400;
function diffGroups(lines) {
  const groups = [];
  for (const line of lines) {
    const kind = groups.length >= diffStyledGroups ? '' : diffLineClass(line),
      last = groups.at(-1);
    if (last && last.kind === kind) last.lines.push(line);
    else groups.push({ kind, lines: [line] });
  }
  return groups;
}
// Bloco cercado: <pre><code> com o texto como veio. Em ```diff ou ```patch, as linhas ganham a classe
// da marca (+, -, @@); o próprio sinal continua no texto, então a cor não é a única pista.
function appendCodeBlock(fragment, block) {
  const pre = document.createElement('pre'),
    code = document.createElement('code'),
    diff = block.lang === 'diff' || block.lang === 'patch';
  pre.className = diff ? 'message-code message-diff' : 'message-code';
  if (diff) {
    const groups = diffGroups(block.lines);
    groups.forEach((group, i) => {
      const text = visibleCode(group.lines.join('\n')) + (i < groups.length - 1 ? '\n' : '');
      if (!group.kind) return code.append(document.createTextNode(text));
      const span = document.createElement('span');
      span.className = group.kind;
      span.textContent = text;
      code.append(span);
    });
  } else code.textContent = visibleCode(block.lines.join('\n'));
  pre.append(code);
  fragment.append(pre);
}
// Tabela Markdown: bloco monoespaçado, como foi escrita, com rolagem horizontal (sem montar <table>).
function appendTable(fragment, block) {
  const pre = document.createElement('pre');
  pre.className = 'message-table';
  pre.textContent = visibleCode(block.lines.join('\n'));
  fragment.append(pre);
}
// Abertura: até 3 espaços, três crases e a linguagem (a primeira palavra; o resto da linha, sem crase,
// é ignorado, como no CommonMark).
const fenceOpen = /^ {0,3}```([\w+.#-]{0,32})(?:[ \t][^`]*)?$/u,
  fenceClose = /^ {0,3}```[ \t]*$/u;
const tableRow = line => {
  const trimmed = line.trim();
  return trimmed.length > 1 && trimmed.startsWith('|') && trimmed.endsWith('|');
};
// Separador da tabela: só |, - e :, com uma coluna de pelo menos três hífens.
const tableSeparator = line => {
  const compact = line.replace(/\s/gu, '');
  return /^[|:-]+$/u.test(compact) && compact.includes('|') && compact.includes('---');
};
// Divide o texto em trechos de prosa, blocos de código e tabelas, numa passada pelas linhas. Bloco sem
// fechamento vai até o fim, como no GitHub.
function messageBlocks(text) {
  const lines = text.split('\n'),
    blocks = [];
  let prose = [],
    i = 0;
  const flush = () => {
    if (prose.length) blocks.push({ kind: 'prose', text: prose.join('\n') });
    prose = [];
  };
  while (i < lines.length) {
    const open = lines[i].match(fenceOpen);
    if (open) {
      flush();
      const code = [];
      for (i++; i < lines.length && !fenceClose.test(lines[i]); i++) code.push(lines[i]);
      i++;
      blocks.push({ kind: 'code', lang: open[1].toLowerCase(), lines: code });
    } else if (tableRow(lines[i]) && i + 1 < lines.length && tableSeparator(lines[i + 1])) {
      flush();
      const rows = [];
      for (; i < lines.length && tableRow(lines[i]); i++) rows.push(lines[i]);
      blocks.push({ kind: 'table', lines: rows });
    } else prose.push(lines[i++]);
  }
  flush();
  return blocks;
}
function renderMessageText(element, body) {
  const fragment = document.createDocumentFragment();
  for (const block of messageBlocks(String(body ?? '')))
    if (block.kind === 'code') appendCodeBlock(fragment, block);
    else if (block.kind === 'table') appendTable(fragment, block);
    else appendProse(fragment, block.text);
  element.replaceChildren(fragment);
}
