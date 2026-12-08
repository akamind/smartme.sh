#!/usr/bin/env node
// Monta a árvore pública do smartme.sh num diretório novo, só com o conteúdo commitado de um ref
// (git archive: nada não rastreado entra), aplica o layout público, varre a árvore em busca de
// dados de instalação e, limpa, roda `npm test` nela e cria um repositório git novo com um único
// commit. Sem remote e sem push: enviar é um passo do autor (checklist de publicação).
//
//   node scripts/export-public.mjs --output DIR [--ref HEAD] [--repo .] [--smartme-env deploy/smartme.env]
//     [--patterns ARQUIVO] [--message 'smartme.sh 1.12.0']
//
// --smartme-env: os valores desse smartme.env (e o host da origem e o endereço do nginx) entram na
// varredura, menos os genéricos (os do smartme.env.example, os padrões do render e contas de sistema).
// --patterns: uma expressão regular por linha (JavaScript, sem distinção de maiúsculas; linhas
// vazias e "#" ignoradas), de um arquivo fora do git e fora do ref. Achados saem como arquivo:linha
// (ou diretório/<nome> quando o achado é um nome de arquivo) e o tipo, nunca o valor encontrado.
// Como root, a suíte roda isolada por deploy/run-suite.sh (usuário dinâmico, sem terminal); o git
// roda sem configuração global ou de sistema e sem variáveis GIT_* herdadas.
// Saída 64: uso inválido; 1: achado, falha da suíte ou do git.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnvFile, resolveVariables, variables } from '../deploy/render.mjs';
import { rootHomes } from '../deploy/passwd.mjs';

export const author = { name: 'Juliano Primavesi', email: 'jprimavesi@akamind.net' };

// Documentos públicos em par (1.18): origem em docs/github/ → destino publicado, sem a extensão. Cada um
// sai como X.md, em inglês (o padrão da versão pública), e X.pt-BR.md, em português
// (tests/public-docs-1-18.test.mjs confere o par).
export const documentPairs = {
  'docs/github/README': 'README',
  'docs/github/CONNECT': 'CONNECT',
  'docs/github/INSTALL': 'INSTALL',
  'docs/github/SECURITY': 'SECURITY',
  'docs/github/CONTRIBUTING': 'CONTRIBUTING',
  'docs/github/AGENTS': 'AGENTS',
  'docs/github/docs/README': 'docs/README',
  'docs/github/howto/install-server': 'docs/howto/install-server',
  'docs/github/howto/first-room': 'docs/howto/first-room',
  'docs/github/howto/connect-claude-code': 'docs/howto/connect-claude-code',
  'docs/github/howto/connect-codex': 'docs/howto/connect-codex',
  'docs/github/howto/connect-cursor-vscode': 'docs/howto/connect-cursor-vscode',
  'docs/github/howto/connect-antigravity': 'docs/howto/connect-antigravity',
  'docs/github/howto/connect-any-client': 'docs/howto/connect-any-client',
  'docs/github/howto/concepts': 'docs/howto/concepts',
};
const pairedDocuments = Object.entries(documentPairs).flatMap(([source, target]) =>
  ['.md', '.pt-BR.md'].map(suffix => [source + suffix, target + suffix]),
);

// Layout público: docs/github/ escreve a raiz publicada.
export const overlay = {
  ...Object.fromEntries(pairedDocuments),
  'docs/github/workflows/check.yml': '.github/workflows/check.yml',
  'docs/github/workflows/pages.yml': '.github/workflows/pages.yml',
  'docs/github/site/index.html': 'site/index.html',
  'docs/github/site/pt-BR/index.html': 'site/pt-BR/index.html',
  'docs/github/site/site.css': 'site/site.css',
  'docs/github/site/social-preview.svg': 'site/social-preview.svg',
};
// Históricos de docs/ (estado "histórico" ou "proposta" em docs/README.md).
export const historicalDocuments = [
  'docs/ARQUITETURA-MODULOS-1.9.md',
  'docs/ACTIVITY-CONTRACT.md',
  'docs/IDENTITY-CONNECTION-CONTRACT.md',
  'docs/DOTS-PROJETO-1.5.md',
  'docs/DOTS-INTEGRACAO-ANTIGRAVITY.md',
  'docs/DOTS-ENTREGA-CONFIAVEL-v1.md',
  'docs/DOTS-ENTREGA-CONFIAVEL-v1.1.md',
  'docs/DOTS-ARQUITETURA-COLABORACAO-MULTIAGENTE.md',
];
// Documentos internos: descrevem este host ou o processo interno e ficam fora.
export const internalPaths = [
  'VALIDATION.md',
  'deploy/HARDENING.md',
  'docs/BACKLOG.md',
  'docs/DOTS-ANALISE-COMPARATIVA-2026-11-05.md',
  ...historicalDocuments,
  'docs/github',
  // Registros de regravação do ouro por rodada (processo interno); nenhum teste os lê.
  'tests/fixtures/golden/deltas',
];
// Todo documento da árvore pública (isDocument) precisa estar aqui, inclusive em tests/: documento novo sem
// classificação para a exportação, em vez de sair sem revisão.
export const publicDocuments = [
  ...pairedDocuments.map(([, target]) => target),
  'CHANGELOG.md',
  'docs/ARQUITETURA.md',
  'docs/CLIENT-CONTRACT.md',
  'public/llms.txt',
  // Skills de conexão por cliente (1.16.4), servidas em /skills/<cliente>/SKILL.md.
  'public/skills/claude/SKILL.md',
  'public/skills/codex/SKILL.md',
  'public/skills/other/SKILL.md',
];
// Versão em inglês de um documento servido (1.18: public/llms.en.txt, public/skills/<cliente>/SKILL.en.md):
// classificada junto com a base, que precisa estar em publicDocuments. Só em public/; fora dele cada
// documento entra na lista.
const servedBase = file => (file.startsWith('public/') ? file.replace(/\.en(\.[^./]+)$/, '$1') : file);
export const isPublicDocument = file => publicDocuments.includes(file) || publicDocuments.includes(servedBase(file));

export class ExportError extends Error {}

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// O valor isolado: sem letra, dígito, "_" ou "-" colado antes ou depois (um caminho segue por "/",
// um host pode ser subdomínio). Um caminho absoluto também não pode vir depois de "." ou "~"
// (relativo: ./x, ~/x).
const bounded = (text, flags = '') =>
  new RegExp(`(?<![A-Za-z0-9_${text.startsWith('/') ? '~.' : ''}-])${escape(text)}(?![A-Za-z0-9_-])`, flags);

// Octeto com ou sem zeros à esquerda (para muitas bibliotecas os octetos 010 e 001 valem 10 e 1).
const ipv4 = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?(?!\.?\d)/g;
// RFC 1918 e o espaço compartilhado 100.64.0.0/10 (RFC 6598, comum em VPNs). As faixas de
// documentação (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24) não são privadas e passam.
const privateIpv4 = (a, b) =>
  a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
// Os blocos inteiros, como nas negações de rede das unidades, não identificam um host.
const wholeBlocks = new Set(['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10']);
function hasPrivateIpv4(line) {
  for (const match of line.matchAll(ipv4)) {
    const [text, ...octets] = match;
    const [a, b, c, d] = octets.slice(0, 4).map(Number);
    if ([a, b, c, d].some(value => value > 255)) continue;
    const canonical = `${a}.${b}.${c}.${d}${match[5] === undefined ? '' : '/' + Number(match[5])}`;
    if (privateIpv4(a, b) && !(wholeBlocks.has(canonical) && canonical === text)) return true;
  }
  return false;
}

// Endereço com ou sem ponto no domínio (um endereço sem domínio completo também identifica uma
// conta). O usuário começa por letra ou dígito e não vem colado a "/" (actions/checkout@v4 é
// caminho); o último rótulo do domínio começa por letra (smartme@1.2 é versão).
const email =
  /(?<![\w.%+/-])[A-Za-z0-9][A-Za-z0-9._%+-]*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)*[A-Za-z][A-Za-z0-9-]*/g;
// Instância de unidade systemd (smartme-agent@codex.service, smartme-agent@codex) não é e-mail.
const unitSuffix = /\.(?:service|socket|timer|target|mount|automount|path|slice|scope|device|swap)$/;
// O CHANGELOG histórico cita as unidades da 1.13 (dots-agent@codex) e da 1.37 (startme-agent@codex), que também não são e-mail.
const unitTemplate = /^(?:smartme|startme|dots)-(?:agent|notify|alert)$/;
// Domínios reservados para exemplo (RFC 2606/6761).
const exampleDomain = /(?:^|\.)(?:example\.(?:com|net|org)|example|test|invalid|localhost)$/i;
export function emailAllowed(address, allowed = [author.email]) {
  const [local, domain] = [address.slice(0, address.lastIndexOf('@')), address.slice(address.lastIndexOf('@') + 1)];
  return (
    unitSuffix.test(domain) ||
    unitTemplate.test(local) ||
    allowed.some(item => item.toLowerCase() === address.toLowerCase()) ||
    /^no-?reply$/i.test(local) ||
    exampleDomain.test(domain)
  );
}
const hasForeignEmail = line => [...line.matchAll(email)].some(([address]) => !emailAllowed(address));

// IPv6 de rede local única (fc00::/7); os blocos inteiros das negações de rede passam.
const ula = /(?<![0-9a-f:])f[cd][0-9a-f]{2}:(?:[0-9a-f]{0,4}:){1,6}[0-9a-f]{0,4}(?:\/\d{1,3})?/gi;
const hasUla = line => [...line.matchAll(ula)].some(([text]) => !['fc00::/7', 'fd00::/8'].includes(text.toLowerCase()));

// Prefixos de credenciais de provedores (Anthropic, OpenAI, GitHub, Slack, AWS) e JWT.
const token =
  /\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,})/;

const tmpProject = /(?<![\w.-])\/tmp\/(?!codex-daemon-)[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+/;

// [{ kind, test(line) }]: os padrões embutidos.
export function builtinChecks({ homes = rootHomes() } = {}) {
  const homePatterns = homes.map(home => bounded(home));
  return [
    { kind: 'caminho da home do root', test: line => homePatterns.some(pattern => pattern.test(line)) },
    { kind: 'IPv4 privado', test: hasPrivateIpv4 },
    { kind: 'IPv6 de rede local (ULA)', test: hasUla },
    { kind: 'e-mail fora da lista permitida', test: hasForeignEmail },
    {
      kind: 'chave privada',
      test: line => /-----BEGIN (?:[A-Z ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/.test(line),
    },
    { kind: 'token de API ou JWT', test: line => token.test(line) },
    // Caminho em /tmp com diretório de outro projeto (/tmp/<projeto>/...); o do App Server do Codex,
    // /tmp/codex-daemon-<uid>, é do protocolo.
    { kind: 'caminho de /tmp de outro projeto', test: line => tmpProject.test(line) },
  ];
}

// Valores de um smartme.env que identificam o host: tudo menos o que já é público (valores do
// smartme.env.example, padrões do render) e nomes genéricos de contas.
const genericNames = new Set(['root', 'nobody', 'nginx', 'www-data', 'smartme', 'smartme-agent', 'codex', 'claude']);
export function envChecks(envText, exampleText) {
  const values = parseEnvFile(envText, 'smartme.env');
  const example = new Set(
    exampleText
      .split('\n')
      .map(line => line.match(/^#?SMARTME_[A-Z0-9_]+=(.*)$/)?.[1]?.trim())
      .filter(Boolean),
  );
  let fallbacks = {};
  try {
    fallbacks = resolveVariables(values, 'smartme.env');
  } catch {
    // smartme.env de outra versão ou incompleto: os valores presentes continuam na varredura.
  }
  const generic = value =>
    example.has(value) ||
    genericNames.has(value) ||
    /^\d+$/.test(value) ||
    Object.values(variables).some(spec => spec.fallback?.(fallbacks) === value);
  const checks = [];
  const add = (key, value) => {
    if (value && !generic(value)) checks.push({ kind: `valor do smartme.env (${key})`, pattern: bounded(value, 'i') });
  };
  for (const [key, value] of Object.entries(values)) {
    add(key, value);
    if (key === 'SMARTME_ORIGIN') add(key, URL.canParse(value) ? new URL(value).hostname : '');
    if (key.startsWith('SMARTME_LISTEN')) {
      const address = value.replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
      if (!['*', '0.0.0.0', '::'].includes(address)) add(key, address);
    }
  }
  return checks.map(({ kind, pattern }) => ({ kind, test: line => pattern.test(line) }));
}

export function patternChecks(text) {
  return text.split('\n').flatMap((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return [];
    let pattern;
    try {
      pattern = new RegExp(line, 'i');
    } catch {
      throw new ExportError(`arquivo de padrões, linha ${index + 1}: expressão regular inválida`);
    }
    // A linha vale como expressão e como texto literal (um ponto ou "+" no meio continua achando o texto).
    const literal = line.toLowerCase();
    return [
      {
        kind: `padrão extra da linha ${index + 1}`,
        test: value => pattern.test(value) || value.toLowerCase().includes(literal),
      },
    ];
  });
}

// Arquivos da árvore, relativos e em ordem; o .git da raiz fica de fora. Link simbólico é recusado
// (a exportação nunca segue um link para fora da árvore).
export function listFiles(directory, base = directory) {
  return readdirSync(directory, { withFileTypes: true })
    .flatMap(entry => {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new ExportError(`link simbólico na árvore: ${relative(base, path)}`);
      if (entry.isDirectory()) return entry.name === '.git' && directory === base ? [] : listFiles(path, base);
      return [relative(base, path)];
    })
    .sort();
}

// O texto e, se tiver sequências %XX, também a versão decodificada: a regra vale para os dois.
const decoded = text =>
  /%[0-9a-f]{2}/i.test(text)
    ? text.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    : null;
export const kindsOf = (checks, text) =>
  new Set(
    checks
      .filter(check => check.test(text) || (decoded(text) !== null && check.test(decoded(text))))
      .map(check => check.kind),
  );
// Só texto UTF-8 é varrido; o resto (UTF-16, compactado, binário) é recusado em vez de passar sem
// leitura.
const utf8 = new TextDecoder('utf-8', { fatal: true });
function textOf(directory, file) {
  const bytes = readFileSync(join(directory, file));
  try {
    if (bytes.includes(0)) throw new Error('NUL');
    return utf8.decode(bytes);
  } catch {
    throw new ExportError(
      `arquivo que não é texto UTF-8 (binário, UTF-16 ou compactado): ${file}; a varredura não o lê`,
    );
  }
}

// [{ file, line, kind }] em ordem; nunca o texto encontrado. Os nomes de arquivos e diretórios
// também são varridos: o achado sai como diretório/<nome>, sem o componente que o contém.
export function scanTree(directory, checks) {
  const findings = [],
    reported = new Set();
  for (const file of listFiles(directory)) {
    const parts = file.split('/');
    for (let index = 0; index < parts.length; index++) {
      // Cada componente sozinho (um e-mail logo depois de "/" não passa) e o caminho até ele.
      const prefix = parts.slice(0, index + 1).join('/');
      const kinds = new Set([...kindsOf(checks, parts[index]), ...kindsOf(checks, prefix)]);
      if (!kinds.size) continue;
      const shown = [...parts.slice(0, index), '<nome>'].join('/');
      for (const kind of kinds)
        if (!reported.has(`${prefix}\0${kind}`)) {
          reported.add(`${prefix}\0${kind}`);
          findings.push({ file: shown, line: null, kind });
        }
      break;
    }
    textOf(directory, file)
      .split('\n')
      .forEach((text, index) => {
        for (const kind of kindsOf(checks, text)) findings.push({ file, line: index + 1, kind });
      });
  }
  return findings;
}
export const formatFinding = ({ file, line, kind }) =>
  line === null ? `${file}: ${kind} (nome)` : `${file}:${line}: ${kind}`;

const run = (command, args, options = {}) => {
  const out = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 1 << 30, ...options });
  if (out.error) throw new ExportError(`${command}: ${out.error.message}`);
  return out;
};
// Git sem configuração global ou de sistema, sem variáveis GIT_* de quem chama, sem fsmonitor nem
// pager; só a configuração do próprio repositório vale.
export const gitEnv = (extra = {}) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  ...extra,
});
const git = (repo, args, { env, ...options } = {}) =>
  run('git', ['--no-pager', '-c', 'core.fsmonitor=false', '-C', repo, ...args], { ...options, env: gitEnv(env) });
const within = (path, root) => path === root || path.startsWith(root + '/');
const lstatOrNull = path => {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
};

// Um arquivo privado de entrada (padrões, smartme.env) não pode estar no ref exportado: sairia publicado.
function notInRef(repo, top, commit, file, label) {
  let path;
  try {
    path = realpathSync(file);
  } catch (error) {
    throw new ExportError(`não foi possível ler ${label} (${error.code})`);
  }
  if (!within(path, top)) return;
  if (git(repo, ['ls-tree', '-r', '--name-only', commit, '--', relative(top, path)]).stdout.trim())
    throw new ExportError(`${label} está no ref exportado; mantenha-o fora do git`);
}

// Só arquivos comuns: link simbólico (120000) ou submódulo (160000) no ref são recusados antes de
// extrair, e a árvore extraída é conferida de novo por listFiles.
function regularOnly(repo, commit) {
  const odd = git(repo, ['ls-tree', '-r', '-z', '--full-tree', commit])
    .stdout.split('\0')
    .filter(entry => /^(?:120000|160000) /.test(entry))
    .map(entry => entry.slice(entry.indexOf('\t') + 1));
  if (odd.length) throw new ExportError(`link simbólico ou submódulo no ref: ${odd.join(', ')}`);
}

export function resolveCommit(repo, ref) {
  const commit = git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (commit.status !== 0) throw new ExportError(`ref inexistente: ${ref}`);
  return commit.stdout.trim();
}

// Extrai o ref em `output` (que não pode existir) com git archive.
export function extract(repo, ref, output) {
  const commit = resolveCommit(repo, ref);
  regularOnly(repo, commit);
  // Os blobs crus do commit (git cat-file --batch), sem passar por git archive: nenhum atributo do
  // repositório (filtro smudge, export-subst, export-ignore, eol) nem conversão de fim de linha.
  const entries = git(repo, ['ls-tree', '-r', '-z', '--full-tree', commit])
    .stdout.split('\0')
    .filter(Boolean)
    .map(entry => {
      const [meta, path] = [entry.slice(0, entry.indexOf('\t')), entry.slice(entry.indexOf('\t') + 1)];
      const [mode, type, object] = meta.split(' ');
      return { mode, type, object, path };
    });
  if (
    entries.some(
      ({ type, path }) => type !== 'blob' || path.split('/').some(part => ['', '.', '..', '.git'].includes(part)),
    )
  )
    throw new ExportError('entrada inesperada no ref (não é arquivo comum ou o caminho não é seguro)');
  const batch = git(repo, ['cat-file', '--batch'], {
    input: Buffer.from(entries.map(({ object }) => object).join('\n') + '\n'),
    encoding: 'buffer',
  });
  if (batch.status !== 0) throw new ExportError(`git cat-file falhou: ${String(batch.stderr).trim()}`);
  if (!existsSync(dirname(output))) throw new ExportError(`o diretório pai do destino não existe: ${dirname(output)}`);
  mkdirSync(output, { mode: 0o755 });
  let offset = 0;
  for (const { mode, object, path } of entries) {
    const headerEnd = batch.stdout.indexOf(0x0a, offset);
    const [name, , size] = batch.stdout.subarray(offset, headerEnd).toString().split(' ');
    if (name !== object) throw new ExportError(`resposta inesperada do git cat-file para ${path}`);
    const content = batch.stdout.subarray(headerEnd + 1, headerEnd + 1 + Number(size));
    offset = headerEnd + 1 + Number(size) + 1;
    mkdirSync(dirname(join(output, path)), { recursive: true, mode: 0o755 });
    writeFileSync(join(output, path), content, { mode: mode === '100755' ? 0o755 : 0o644, flag: 'wx' });
  }
  listFiles(output);
  return commit;
}

// Documento é qualquer .md (em qualquer caixa), .markdown, .txt, .rst ou .adoc, inclusive em tests/.
export const isDocument = file => /\.(?:md|markdown|txt|rst|adoc)$/i.test(file);

// Aplica o layout público no diretório exportado.
export function applyLayout(output) {
  for (const [source, target] of Object.entries(overlay)) {
    if (!existsSync(join(output, source))) throw new ExportError(`falta ${source} no ref exportado`);
    mkdirSync(dirname(join(output, target)), { recursive: true });
    cpSync(join(output, source), join(output, target));
  }
  for (const path of internalPaths) rmSync(join(output, path), { recursive: true, force: true });
  const unclassified = listFiles(output).filter(file => isDocument(file) && !isPublicDocument(file));
  if (unclassified.length)
    throw new ExportError(
      `documento sem classificação para a exportação: ${unclassified.join(', ')}; ` +
        'inclua em publicDocuments ou internalPaths de scripts/export-public.mjs',
    );
}

const manifest = directory =>
  listFiles(directory)
    .map(
      file =>
        `${createHash('sha256')
          .update(readFileSync(join(directory, file)))
          .digest('hex')}  ${file}`,
    )
    .join('\n');
const runSuiteScript = fileURLToPath(new URL('../deploy/run-suite.sh', import.meta.url));

// npm test com umask 077, como o instalador e o CI; a suíte não pode mudar a árvore exportada.
// Como root, roda isolada por deploy/run-suite.sh (usuário dinâmico, sem terminal, cópia somente
// leitura); fora do root, como quem chama, com ambiente mínimo.
export function runSuite(output, { stdio = 'inherit', uid = process.getuid?.() } = {}) {
  const before = manifest(output);
  let suite;
  if (uid === 0) {
    const scratch = mkdtempSync(join(tmpdir(), 'smartme-export-lista-'));
    try {
      writeFileSync(join(scratch, 'lista'), listFiles(output).join('\0') + '\0', { mode: 0o600 });
      suite = run(
        'bash',
        [runSuiteScript, '--files', join(scratch, 'lista'), output, '/bin/sh', '-c', 'exec npm test'],
        {
          stdio,
          env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8' },
        },
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  } else {
    const env = Object.fromEntries(
      ['PATH', 'HOME', 'TMPDIR', 'LANG'].filter(key => process.env[key]).map(key => [key, process.env[key]]),
    );
    suite = run('sh', ['-c', 'umask 077 && exec npm test'], { cwd: output, stdio, env });
  }
  if (suite.status !== 0) throw new ExportError(`npm test falhou na árvore exportada (saída ${suite.status})`);
  if (manifest(output) !== before) throw new ExportError('npm test alterou a árvore exportada; nada foi commitado');
}

// git init -b main e um único commit, com autor e committer fixos, sem modelo, hooks, assinatura
// nem conversão de fim de linha herdados da configuração global; o commit tem de ser a árvore.
export function commitTree(output, message, { now = Date.now() } = {}) {
  // Data em UTC (+0000): o fuso de quem exporta não vai para o commit.
  const date = `${Math.floor(now / 1000)} +0000`;
  const env = {
    TZ: 'UTC',
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: author.name,
    GIT_COMMITTER_EMAIL: author.email,
    GIT_COMMITTER_DATE: date,
  };
  const config = ['core.hooksPath=/dev/null', 'commit.gpgsign=false', 'core.autocrlf=false', `user.name=${author.name}`]
    .concat(`user.email=${author.email}`)
    .flatMap(item => ['-c', item]);
  for (const [step, args] of [
    ['init', ['init', '--quiet', '--template=', '-b', 'main']],
    ['add', [...config, 'add', '--all', '--force', '.']],
    ['commit', [...config, 'commit', '--quiet', '--no-verify', '-m', message]],
  ]) {
    const out = git(output, args, { env });
    if (out.status !== 0) throw new ExportError(`git ${step} falhou: ${out.stderr.trim()}`);
  }
  assertCommitMatches(output);
  return git(output, ['rev-parse', 'HEAD']).stdout.trim();
}

// Nada fora do commit: arquivo não rastreado, ignorado ou alterado depois do add.
export function assertCommitMatches(output) {
  const status = git(output, ['status', '--porcelain', '--untracked-files=all', '--ignored']);
  if (status.status !== 0 || status.stdout) throw new ExportError('o commit não corresponde à árvore exportada');
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
// Uma entrada privada (padrões, smartme.env) copiada para dentro do ref com outro nome também é recusada.
function notCopied(target, inputs) {
  const hashes = new Map(inputs.map(([label, file]) => [sha256(readFileSync(file)), label]));
  for (const file of listFiles(target)) {
    const label = hashes.get(sha256(readFileSync(join(target, file))));
    if (label) throw new ExportError(`${label} aparece na árvore exportada (mesmo conteúdo em ${file})`);
  }
}

export function exportPublic({
  repo,
  ref = 'HEAD',
  output,
  smartmeEnv,
  patterns,
  message,
  log = console.error,
  stdio,
}) {
  const topOut = git(repo, ['rev-parse', '--show-toplevel']);
  if (topOut.status !== 0) throw new ExportError(`${repo} não é um repositório git`);
  const top = realpathSync(topOut.stdout.trim());
  // Caminhos reais: um link no meio do caminho não leva o destino para dentro da origem.
  let parent;
  try {
    parent = realpathSync(dirname(resolve(output)));
  } catch {
    throw new ExportError(`o diretório pai do destino não existe: ${dirname(resolve(output))}`);
  }
  const target = join(parent, basename(resolve(output)));
  if (within(target, top)) throw new ExportError('o destino precisa ficar fora do repositório de origem');
  // lstat: um link quebrado no destino também já existe (existsSync o seguiria).
  if (existsSync(target) || lstatOrNull(target))
    throw new ExportError(`o destino já existe: ${target}; use um diretório novo`);
  const commitId = resolveCommit(repo, ref);
  const extra = [];
  if (patterns) {
    notInRef(repo, top, commitId, patterns, 'o arquivo de padrões');
    extra.push(...patternChecks(readFileSync(patterns, 'utf8')));
  }
  if (smartmeEnv) notInRef(repo, top, commitId, smartmeEnv, 'o smartme.env');
  const commit = extract(repo, commitId, target);
  notCopied(target, [
    ...(patterns ? [['o arquivo de padrões', patterns]] : []),
    ...(smartmeEnv ? [['o smartme.env', smartmeEnv]] : []),
  ]);
  applyLayout(target);
  if (smartmeEnv)
    extra.push(
      ...envChecks(readFileSync(smartmeEnv, 'utf8'), readFileSync(join(target, 'deploy/smartme.env.example'), 'utf8')),
    );
  const findings = scanTree(target, [...builtinChecks(), ...extra]);
  if (findings.length) {
    for (const finding of findings) log(formatFinding(finding));
    throw new ExportError(`${findings.length} achado(s) na árvore exportada; nada foi commitado`);
  }
  log(`Varredura limpa: ${listFiles(target).length} arquivos de ${ref} (${commit.slice(0, 12)}).`);
  runSuite(target, { stdio });
  const version = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')).version;
  const head = commitTree(target, message ?? `smartme.sh ${version}`);
  log(`Repositório novo em ${target}: branch main, commit ${head.slice(0, 12)}, sem remote.`);
  return { commit: head, files: listFiles(target).length };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const known = new Set(['--output', '--ref', '--repo', '--smartme-env', '--patterns', '--message']);
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!known.has(args[i]) || args[i + 1] === undefined) {
      console.error(
        'Uso: export-public.mjs --output DIR [--ref HEAD] [--repo .] [--smartme-env ARQ] [--patterns ARQ] [--message TEXTO]',
      );
      process.exit(64);
    }
    options[args[i].slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = args[i + 1];
  }
  if (!options.output) {
    console.error('export-public: --output é obrigatório');
    process.exit(64);
  }
  try {
    exportPublic({ repo: options.repo ?? join(dirname(fileURLToPath(import.meta.url)), '..'), ...options });
  } catch (error) {
    if (!(error instanceof ExportError)) throw error;
    console.error(`export-public: ${error.message}`);
    process.exitCode = 1;
  }
}
