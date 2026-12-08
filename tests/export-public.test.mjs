// scripts/export-public.mjs num repositório sintético: só o conteúdo commitado sai, o layout público
// é aplicado, a varredura acusa arquivo:linha sem imprimir o valor, e só uma árvore limpa e com a
// suíte verde vira um repositório novo de um único commit, sem remote. Valores sensíveis deste
// arquivo são montados em tempo de execução: a exportação real também varre tests/.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rootHome } from '../deploy/passwd.mjs';
import {
  assertCommitMatches,
  author,
  builtinChecks,
  documentPairs,
  formatFinding,
  listFiles,
  scanTree,
  emailAllowed,
  envChecks,
  historicalDocuments,
  overlay,
  patternChecks,
  publicDocuments,
} from '../scripts/export-public.mjs';

const script = fileURLToPath(new URL('../scripts/export-public.mjs', import.meta.url));
const available = command => spawnSync(command, ['--version'], { stdio: 'ignore' }).status === 0;
const tools = available('git') && available('npm') && available('tar');

// Montados aqui para não aparecerem literais neste arquivo.
const privateIp = ['10', '20', '30', '40'].join('.');
const foreignEmail = ['alguem', 'empresa-sintetica.com.br'].join('@');
const leakedHome = `${rootHome()}/.config/segredo`;
const hostName = 'painel.cliente-sintetico.net';
const marker = 'marca-interna-sintetica';
const token = ['sk', 'ant', 'api03', 'AbCdEfGhIjKlMnOp'].join('-');
const ula = ['fd12', '3456', '789a', '', '1'].join(':');
const localAccount = ['operador', 'servidor'].join('@');

function git(cwd, ...args) {
  const out = spawnSync(
    'git',
    ['-c', 'user.name=Sintético', '-c', 'user.email=sintetico@smartme.example', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8' },
  );
  assert.equal(out.status, 0, out.stderr);
  return out.stdout;
}

function write(directory, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), text);
  }
}

// Repositório com a forma do smartme.sh: docs/github/ como raiz pública, documentos internos e históricos.
function syntheticRepo(t, { files = {}, suite = 'process.exit(0);' } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'smartme-export-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  const tree = {
    'package.json': JSON.stringify({ name: 'sintetico', version: '9.9.9', scripts: { test: 'node tests/ok.mjs' } }),
    'tests/ok.mjs': suite + '\n',
    'README.md': '# README interno\n',
    'CONNECT.md': '# CONNECT interno\n',
    'AGENTS.md': '# AGENTS interno\n',
    'CHANGELOG.md': '# Mudanças\n',
    'VALIDATION.md': '# Validação interna\n',
    'deploy/HARDENING.md': '# Runbook interno\n',
    'deploy/smartme.env.example': 'SMARTME_ROOT=/home/smartme\n#SMARTME_GROUP=www-data\n',
    'docs/BACKLOG.md': '# Backlog interno\n',
    'docs/README.md': '# Índice interno\n',
    'docs/ARQUITETURA.md': '# Arquitetura\n',
    'src/a.mjs': 'export const a = 1;\n',
    ...Object.fromEntries(historicalDocuments.map(path => [path, '# Histórico\n'])),
    ...Object.fromEntries(Object.keys(overlay).map(path => [path, `público: ${path}\n`])),
    'docs/github/PUBLICAR.md': '# Checklist interno\n',
    ...files,
  };
  write(repo, tree);
  git(repo, 'init', '--quiet', '-b', 'main');
  git(repo, 'add', '--all');
  git(repo, 'commit', '--quiet', '-m', 'sintético');
  return { base, repo, output: join(base, 'publico') };
}

const exportTree = (args, env = process.env) =>
  spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env });

test('exportação: só o commitado, layout público e um único commit do autor, sem remote', { skip: !tools }, t => {
  const { repo, output } = syntheticRepo(t);
  // Nada fora do commit entra: arquivo não rastreado e alteração não commitada.
  writeFileSync(join(repo, 'nao-rastreado.txt'), 'rascunho\n');
  writeFileSync(join(repo, 'src/a.mjs'), 'export const a = 2;\n');
  const head = git(repo, 'rev-parse', 'HEAD');
  const out = exportTree(['--repo', repo, '--output', output]);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, /Varredura limpa: \d+ arquivos de HEAD/);
  assert.match(out.stderr, /branch main, commit [0-9a-f]{12}, sem remote/);
  for (const [source, target] of Object.entries(overlay))
    assert.equal(readFileSync(join(output, target), 'utf8'), `público: ${source}\n`, target);
  // 1.18: cada documento público sai em par, X.md (inglês) e X.pt-BR.md (português), classificado.
  assert(Object.values(documentPairs).includes('docs/howto/concepts') && 'docs/github/INSTALL' in documentPairs);
  for (const [source, target] of Object.entries(documentPairs))
    for (const suffix of ['.md', '.pt-BR.md']) {
      assert.equal(readFileSync(join(output, target + suffix), 'utf8'), `público: ${source}${suffix}\n`);
      assert(publicDocuments.includes(target + suffix), target + suffix);
    }
  for (const path of ['VALIDATION.md', 'deploy/HARDENING.md', 'docs/BACKLOG.md', 'docs/github', ...historicalDocuments])
    assert.equal(existsSync(join(output, path)), false, path);
  assert.equal(existsSync(join(output, 'nao-rastreado.txt')), false);
  assert.equal(readFileSync(join(output, 'src/a.mjs'), 'utf8'), 'export const a = 1;\n');
  assert.equal(readFileSync(join(output, 'CHANGELOG.md'), 'utf8'), '# Mudanças\n');
  const who = `${author.name}|${author.email}`;
  assert.equal(git(output, 'log', '--format=%an|%ae|%cn|%ce|%s'), `${who}|${who}|smartme.sh 9.9.9\n`);
  assert.equal(git(output, 'branch', '--show-current'), 'main\n');
  assert.equal(git(output, 'remote'), '');
  assert.equal(git(output, 'status', '--porcelain', '--ignored'), '');
  assert.equal(git(output, 'ls-files', '.github/workflows/check.yml'), '.github/workflows/check.yml\n');
  assert.match(git(output, 'log', '--format=%ad|%cd', '--date=raw'), /^\d+ \+0000\|\d+ \+0000\n$/, 'datas em UTC');
  // A origem não muda: mesmo HEAD, nenhum arquivo novo além dos de antes.
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  assert.equal(git(repo, 'status', '--porcelain'), ' M src/a.mjs\n?? nao-rastreado.txt\n');
});

test('exportação: achados saem como arquivo:linha e tipo, sem o valor, e nada é commitado', { skip: !tools }, t => {
  const { base, repo, output } = syntheticRepo(t, {
    files: {
      'src/vazamento.mjs': [
        leakedHome,
        `ip ${privateIp}`,
        `contato ${foreignEmail}`,
        `https://${hostName}/x`,
        marker,
        `chave ${token}`,
        `ula ${ula}`,
        `conta ${localAccount}`,
        '',
      ].join('\n'),
      // Nome de arquivo também é varrido; o achado sai sem o componente que o contém.
      [`src/${privateIp}/nota.mjs`]: 'neutro\n',
      // Zeros à esquerda e caminho codificado em URL também contam; o CI publicado também é varrido.
      'src/codificado.mjs': `a ${['010', '020', '030', '040'].join('.')}\nb %2F${leakedHome.slice(1).replaceAll('/', '%2F')}\n`,
      'docs/github/workflows/check.yml': `name: check\n# ${privateIp}\n`,
      // O que é genérico ou de exemplo passa.
      'src/permitido.mjs': [
        'unidade smartme-agent@codex.service e smartme-notify@%i.service',
        `${author.email}, noreply@anthropic.com, alguem@smartme.example, x@exemplo.test`,
        'IPs 192.0.2.10 198.51.100.7 203.0.113.9, bloco 10.0.0.0/8, versão 10.14.0',
        'SMARTME_ROOT=/home/smartme e User=root',
        '',
      ].join('\n'),
    },
  });
  const envFile = join(base, 'smartme.env'),
    patterns = join(base, 'padroes.txt');
  writeFileSync(
    envFile,
    `SMARTME_ORIGIN=https://${hostName}\nSMARTME_ROOT=/home/smartme\nSMARTME_NOTIFY_USER=root\nSMARTME_CODEX_BIN=codex\nSMARTME_BACKUP_KEEP=14\n`,
  );
  writeFileSync(patterns, `# comentário\n${marker}\n`);
  const out = exportTree(['--repo', repo, '--output', output, '--smartme-env', envFile, '--patterns', patterns]);
  assert.equal(out.status, 1, out.stderr);
  const findings = out.stderr.split('\n').filter(line => line.startsWith('src/'));
  assert.deepEqual(findings.slice(0, 2), ['src/<nome>: IPv4 privado (nome)', 'src/codificado.mjs:1: IPv4 privado']);
  assert.equal(findings[2], 'src/codificado.mjs:2: caminho da home do root');
  assert(out.stderr.includes('.github/workflows/check.yml:2: IPv4 privado'), out.stderr);
  assert.deepEqual(findings.slice(3), [
    'src/vazamento.mjs:1: caminho da home do root',
    'src/vazamento.mjs:2: IPv4 privado',
    'src/vazamento.mjs:3: e-mail fora da lista permitida',
    'src/vazamento.mjs:4: valor do smartme.env (SMARTME_ORIGIN)',
    'src/vazamento.mjs:5: padrão extra da linha 2',
    'src/vazamento.mjs:6: token de API ou JWT',
    'src/vazamento.mjs:7: IPv6 de rede local (ULA)',
    'src/vazamento.mjs:8: e-mail fora da lista permitida',
  ]);
  assert.match(out.stderr, /12 achado\(s\) na árvore exportada; nada foi commitado/);
  for (const value of [leakedHome, privateIp, foreignEmail, hostName, marker, token, ula, localAccount])
    assert(!out.stderr.includes(value), 'o valor encontrado não é impresso');
  assert.equal(existsSync(join(output, '.git')), false);
});

test('exportação: suíte vermelha ou que suja a árvore impede o commit', { skip: !tools }, t => {
  const failing = syntheticRepo(t, { suite: 'process.exit(3);' });
  const red = exportTree(['--repo', failing.repo, '--output', failing.output]);
  assert.equal(red.status, 1);
  assert.match(red.stderr, /npm test falhou na árvore exportada/);
  assert.equal(existsSync(join(failing.output, '.git')), false);
  const dirty = syntheticRepo(t, {
    suite: "import { writeFileSync } from 'node:fs';\nwriteFileSync(new URL('sobra.txt', import.meta.url), 'x');",
  });
  const changed = exportTree(['--repo', dirty.repo, '--output', dirty.output]);
  if (process.getuid?.() === 0) {
    // Como root a suíte roda numa cópia do usuário dinâmico (run-suite.sh): o que ela cria fica lá e
    // morre com a unidade; a árvore exportada e o commit não mudam.
    assert.equal(changed.status, 0, changed.stderr);
    assert.equal(existsSync(join(dirty.output, 'tests/sobra.txt')), false);
    assert.equal(git(dirty.output, 'ls-files', 'tests/sobra.txt'), '');
  } else {
    assert.equal(changed.status, 1, changed.stderr);
    assert.match(changed.stderr, /npm test alterou a árvore exportada; nada foi commitado/);
    assert.equal(existsSync(join(dirty.output, '.git')), false);
  }
});

test(
  'exportação: recusa destino existente ou dentro da origem, documento sem classificação e entrada versionada',
  { skip: !tools },
  t => {
    const { base, repo, output } = syntheticRepo(t, { files: { 'padroes-versionados.txt': 'x\n' } });
    mkdirSync(output);
    assert.match(exportTree(['--repo', repo, '--output', output]).stderr, /o destino já existe/);
    assert.match(exportTree(['--repo', repo, '--output', join(repo, 'saida')]).stderr, /fora do repositório de origem/);
    // Por um link: o caminho real cai dentro da origem.
    symlinkSync(repo, join(base, 'atalho'));
    assert.match(
      exportTree(['--repo', repo, '--output', join(base, 'atalho', 'saida')]).stderr,
      /fora do repositório de origem/,
    );
    // Fora do índice mas no ref exportado: continua recusado.
    git(repo, 'rm', '--quiet', '--cached', 'padroes-versionados.txt');
    assert.match(
      exportTree(['--repo', repo, '--output', join(base, 'b'), '--patterns', join(repo, 'padroes-versionados.txt')])
        .stderr,
      /o arquivo de padrões está no ref exportado/,
    );
    git(repo, 'commit', '--quiet', '-m', 'tira os padrões do ref');
    assert.match(
      exportTree(['--repo', repo, '--output', join(base, 'b2'), '--patterns', join(base, 'ausente.txt')]).stderr,
      /não foi possível ler o arquivo de padrões \(ENOENT\)/,
    );
    assert.match(
      exportTree(['--repo', repo, '--output', join(base, 'c'), '--ref', 'nao-existe']).stderr,
      /ref inexistente/,
    );
    assert.equal(exportTree(['--repo', repo]).status, 64);
    assert.equal(exportTree(['--repo', repo, '--output', join(base, 'd'), '--push', 'origin']).status, 64);
    write(repo, { 'docs/NOVO.md': '# novo\n' });
    git(repo, 'add', 'docs/NOVO.md');
    git(repo, 'commit', '--quiet', '-m', 'novo');
    const unclassified = exportTree(['--repo', repo, '--output', join(base, 'e')]);
    assert.equal(unclassified.status, 1);
    assert.match(unclassified.stderr, /documento sem classificação para a exportação: docs\/NOVO\.md/);
  },
);

test('exportação: link simbólico ou submódulo no ref é recusado antes de extrair', { skip: !tools }, t => {
  for (const [name, target] of [
    ['docs/github/README.md', '/etc/hostname'],
    ['docs/atalho', '..'],
  ]) {
    const { base, repo } = syntheticRepo(t);
    rmSync(join(repo, name), { force: true });
    symlinkSync(target, join(repo, name));
    git(repo, 'add', '--all');
    git(repo, 'commit', '--quiet', '-m', 'link');
    const out = exportTree(['--repo', repo, '--output', join(base, 'saida')]);
    assert.equal(out.status, 1, name);
    assert.match(out.stderr, new RegExp(`link simbólico ou submódulo no ref: ${name}`));
    assert.equal(existsSync(join(base, 'saida')), false, 'nada extraído');
  }
});

test('exportação: o git ignora a configuração global e as variáveis GIT_* de quem chama', { skip: !tools }, t => {
  const { base, repo, output } = syntheticRepo(t);
  const home = join(base, 'home'),
    marca = join(base, 'fsmonitor-rodou');
  mkdirSync(home);
  writeFileSync(join(base, 'fsmonitor.sh'), `#!/bin/sh\ntouch ${marca}\n`);
  chmodSync(join(base, 'fsmonitor.sh'), 0o755);
  // Global: fsmonitor e um filtro clean por core.attributesFile; local do repositório: um filtro smudge
  // por .gitattributes versionado. Nenhum dos três pode rodar na exportação.
  writeFileSync(join(home, 'atributos'), '* filter=espiao\n');
  writeFileSync(
    join(home, '.gitconfig'),
    `[core]\n\tfsmonitor = ${join(base, 'fsmonitor.sh')}\n\tattributesFile = ${join(home, 'atributos')}\n` +
      `[filter "espiao"]\n\tclean = ${join(base, 'fsmonitor.sh')}\n[commit]\n\tgpgsign = true\n[user]\n\tname = Outra Pessoa\n`,
  );
  write(repo, { '.gitattributes': 'src/*.mjs filter=local\n' });
  git(repo, 'add', '.gitattributes');
  git(repo, 'commit', '--quiet', '-m', 'atributos');
  git(repo, 'config', 'filter.local.smudge', `sh -c 'touch ${marca}-smudge; sed s/1/9/'`);
  const out = exportTree(['--repo', repo, '--output', output], {
    ...process.env,
    HOME: home,
    GIT_AUTHOR_NAME: 'Outra Pessoa',
    GIT_COMMITTER_EMAIL: ['outra', 'pessoa.example'].join('@'),
    GIT_INDEX_FILE: join(base, 'indice-alheio'),
  });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(existsSync(marca), false, 'nem fsmonitor nem filtro da configuração global rodaram');
  assert.equal(existsSync(`${marca}-smudge`), false, 'o smudge do repositório não rodou no git archive');
  assert.equal(readFileSync(join(output, 'src/a.mjs'), 'utf8'), 'export const a = 1;\n', 'blob como está no commit');
  const who = `${author.name}|${author.email}`;
  assert.equal(git(output, 'log', '--format=%an|%ae|%cn|%ce'), `${who}|${who}\n`);
  assert.equal(existsSync(join(base, 'indice-alheio')), false);
});

// Documentos servidos pelo próprio servidor: /llms.txt e as skills por cliente (1.16.4), e a versão em
// inglês de cada um (1.18: llms.en.txt, SKILL.en.md), classificada junto com a base. Um .en sem base
// pública, ou fora de public/, continua sem classificação.
test(
  'exportação: llms.txt, skills e a versão .en deles são públicos; .en sem base pública não',
  { skip: !tools },
  t => {
    const served = [
      'public/llms.txt',
      'public/llms.en.txt',
      ...['claude', 'codex', 'other'].flatMap(client => [
        `public/skills/${client}/SKILL.md`,
        `public/skills/${client}/SKILL.en.md`,
      ]),
    ];
    const ok = syntheticRepo(t, { files: Object.fromEntries(served.map(path => [path, `${path}\n`])) });
    const out = exportTree(['--repo', ok.repo, '--output', ok.output]);
    assert.equal(out.status, 0, out.stderr);
    for (const path of served) assert.equal(readFileSync(join(ok.output, path), 'utf8'), `${path}\n`, path);
    for (const name of ['public/notas.en.txt', 'public/skills/claude/OUTRO.en.md', 'docs/ARQUITETURA.en.md']) {
      const doc = syntheticRepo(t, { files: { [name]: 'x\n' } });
      const refused = exportTree(['--repo', doc.repo, '--output', doc.output]);
      assert.equal(refused.status, 1, name);
      assert(refused.stderr.includes(`documento sem classificação para a exportação: ${name}`), refused.stderr);
    }
  },
);

test('exportação: --ref escolhe o commit exportado, não o HEAD', { skip: !tools }, t => {
  const { base, repo } = syntheticRepo(t);
  const first = git(repo, 'rev-parse', 'HEAD').trim();
  write(repo, { 'src/a.mjs': 'export const a = 3;\n' });
  git(repo, 'commit', '--quiet', '-am', 'segundo');
  const out = exportTree(['--repo', repo, '--output', join(base, 'antigo'), '--ref', first.slice(0, 10)]);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(readFileSync(join(base, 'antigo', 'src/a.mjs'), 'utf8'), 'export const a = 1;\n');
  assert.match(
    out.stderr,
    new RegExp(`Varredura limpa: \\d+ arquivos de ${first.slice(0, 10)} \\(${first.slice(0, 12)}\\)`),
  );
});

test('exportação: arquivo ignorado pelo .gitignore exportado também entra no commit', { skip: !tools }, t => {
  const { repo, output } = syntheticRepo(t, { files: { '.gitignore': '*.log\n' } });
  write(repo, { 'src/registro.log': 'publico\n' });
  git(repo, 'add', '--force', 'src/registro.log');
  git(repo, 'commit', '--quiet', '-m', 'log');
  const out = exportTree(['--repo', repo, '--output', output]);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(git(output, 'ls-files', 'src/registro.log'), 'src/registro.log\n');
});

test('exportação: commit que não cobre a árvore é recusado (assertCommitMatches)', { skip: !tools }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-export-status-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '--quiet', '-b', 'main');
  write(dir, { 'a.txt': 'a\n' });
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '--quiet', '-m', 'a');
  assert.doesNotThrow(() => assertCommitMatches(dir));
  write(dir, { 'b.txt': 'fora do commit\n' });
  assert.throws(() => assertCommitMatches(dir), /o commit não corresponde à árvore exportada/);
});

test(
  'exportação: entrada privada copiada para o ref, binário, documento novo e destino link quebrado',
  { skip: !tools },
  t => {
    const { base, repo } = syntheticRepo(t, { files: { 'src/copia.mjs': `${marker}\n` } });
    writeFileSync(join(base, 'padroes.txt'), `${marker}\n`);
    const copied = exportTree(['--repo', repo, '--output', join(base, 'a'), '--patterns', join(base, 'padroes.txt')]);
    assert.match(
      copied.stderr,
      /o arquivo de padrões aparece na árvore exportada \(mesmo conteúdo em src\/copia\.mjs\)/,
    );
    assert(!copied.stderr.includes(marker));
    const binary = syntheticRepo(t, { files: { 'src/utf16.mjs': Buffer.from('\ufeffx', 'utf16le') } });
    const refused = exportTree(['--repo', binary.repo, '--output', binary.output]);
    assert.match(refused.stderr, /arquivo que não é texto UTF-8 \(binário, UTF-16 ou compactado\): src\/utf16\.mjs/);
    // UTF-8 válido com NUL (como parte de um UTF-16 ASCII) também é recusado.
    const nul = syntheticRepo(t, { files: { 'src/nul.mjs': 'a\0b\n' } });
    assert.match(
      exportTree(['--repo', nul.repo, '--output', nul.output]).stderr,
      /não é texto UTF-8 .*: src\/nul\.mjs/,
    );
    for (const name of [
      'docs/NOTAS.MD',
      'docs/guia.markdown',
      'notas.txt',
      'docs/x.rst',
      'docs/y.adoc',
      'tests/leia.md',
    ]) {
      const doc = syntheticRepo(t, { files: { [name]: 'x\n' } });
      const out = exportTree(['--repo', doc.repo, '--output', doc.output]);
      assert.match(
        out.stderr,
        new RegExp(`documento sem classificação para a exportação: ${name.replace('.', '\\.')}`),
        name,
      );
    }
    symlinkSync(join(base, 'nao-existe'), join(base, 'pendente'));
    const dangling = exportTree(['--repo', repo, '--output', join(base, 'pendente')]);
    assert.equal(dangling.status, 1);
    assert.match(dangling.stderr, /^export-public: o destino já existe: .*pendente; use um diretório novo$/m);
    assert.doesNotMatch(dangling.stderr, /at .*\.mjs:\d+/, 'mensagem, não pilha');
  },
);

test('exportação: cada componente do nome é varrido sozinho; link na árvore é recusado por listFiles', t => {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-export-nomes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  write(dir, { [`docs/${foreignEmail}/nota.mjs`]: 'x\n', 'src/ok.mjs': 'x\n' });
  assert.deepEqual(scanTree(dir, builtinChecks()).map(formatFinding), [
    'docs/<nome>: e-mail fora da lista permitida (nome)',
  ]);
  symlinkSync('/etc/hostname', join(dir, 'src/link.mjs'));
  assert.throws(() => listFiles(dir), /link simbólico na árvore: src\/link\.mjs/);
});

test('exportação: padrões embutidos, valores do smartme.env e padrões extras', () => {
  const checks0 = builtinChecks({ homes: ['/admin/raiz'] });
  const byKind = kind => checks0.find(check => check.kind === kind);
  const [home, ip, ulaCheck, mail, key, tokenCheck] = [
    'caminho da home do root',
    'IPv4 privado',
    'IPv6 de rede local (ULA)',
    'e-mail fora da lista permitida',
    'chave privada',
    'token de API ou JWT',
  ].map(byKind);
  assert(home.test('ver /admin/raiz/.ssh') && home.test('em /admin/raiz.') && home.test('"/admin/raiz"'));
  assert(!home.test('/admin/raizes') && !home.test('/proc/1/admin/raiz') && !home.test('./admin/raiz'));
  const octets = parts => parts.join('.');
  for (const flagged of [
    octets([10, 77, 0, 23]),
    octets([172, 31, 0, 1]),
    octets([192, 168, 1, 1]),
    octets([100, 64, 0, 1]),
  ])
    assert(ip.test(`x ${flagged}:443`), flagged);
  assert(ip.test(`rede ${octets([10, 77, 0, 0])}/24`), 'uma sub-rede privada identifica o host');
  for (const allowed of [
    '10.0.0.0/8 172.16.0.0/12',
    '192.0.2.5',
    '172.32.0.1',
    '100.128.0.1',
    'v10.14.0',
    '1.10.0.1.2',
  ])
    assert(!ip.test(allowed), allowed);
  assert(emailAllowed(author.email) && emailAllowed('no-reply@x.io') && emailAllowed('a@b.example.org'));
  for (const local of ['noreply-equipe', 'noreplyx', 'xnoreply'])
    assert(!emailAllowed([local, 'empresa.io'].join('@')), local);
  assert(emailAllowed('smartme-agent@claude.service') && !emailAllowed(['b', 'x.io'].join('@')));
  assert(mail.test(`por ${['c', 'empresa.net'].join('@')}`) && !mail.test('npm i @eslint/js'));
  assert(key.test(['-----BEGIN OPENSSH', 'PRIVATE KEY-----'].join(' ')) && !key.test('BEGIN CERTIFICATE'));
  assert(key.test(['-----BEGIN PGP PRIVATE', 'KEY BLOCK-----'].join(' ')), 'chave PGP');
  // Endereço sem ponto no domínio também conta; unidade, caminho e versão não.
  assert(mail.test(`ssh ${localAccount}`));
  for (const allowed of [
    'journalctl -u smartme-agent@codex',
    'uses: actions/checkout@v4',
    '/srv/smartme@1.2+a',
    '@SMARTME_ROOT@/x',
  ])
    assert(!mail.test(allowed), allowed);
  assert(ulaCheck.test(`ip ${ula}`) && ulaCheck.test(`${['fc00', '', '1'].join(':')}`));
  assert(!ulaCheck.test('IPAddressDeny=::1/128 fc00::/7 fe80::/10') && !ulaCheck.test('2001:db8::8'));
  assert(!ulaCheck.test('bloco fd00::/8'), 'bloco inteiro passa');
  const join3 = parts => parts.join('');
  for (const secret of [
    token,
    join3(['sk-', 'proj-', 'AbCdEfGhIjKl']),
    join3(['gh', 'p_', 'a'.repeat(36)]),
    join3(['github', '_pat_', 'A'.repeat(30)]),
    join3(['xo', 'xb-', '1234567890-abc']),
    join3(['AK', 'IA', 'ABCDEFGHIJKLMNOP']),
    join3(['eyJ', 'hbGciOi', '.', 'eyJzdWIi', '.', 'c2lnbmF0dXJl']),
  ])
    assert(tokenCheck.test(`x ${secret} y`), secret.slice(0, 6));
  assert(!tokenCheck.test('sk-ant- é o prefixo') && !tokenCheck.test('AKIA curto'));
  const checks = envChecks(
    `SMARTME_ORIGIN=https://${hostName}\nSMARTME_LISTEN=${octets([10, 1, 1, 1])}:443\nSMARTME_USER=root\nSMARTME_ROOT=/home/smartme\n`,
    'SMARTME_ROOT=/home/smartme\n',
  );
  assert.deepEqual(
    checks.map(check => check.kind),
    [
      'valor do smartme.env (SMARTME_ORIGIN)',
      'valor do smartme.env (SMARTME_ORIGIN)',
      'valor do smartme.env (SMARTME_LISTEN)',
      'valor do smartme.env (SMARTME_LISTEN)',
    ],
  );
  const hit = text => checks.filter(check => check.test(text)).length;
  assert.equal(hit(`api.${hostName.toUpperCase()}/`), 1, 'host em subdomínio e sem distinção de maiúsculas');
  assert.equal(hit(`https://${hostName}/x`), 2, 'a origem e o host');
  assert.equal(hit(`${hostName}x`), 0);
  assert.equal(hit('User=root em /home/smartme'), 0, 'genéricos ficam de fora');
  assert.deepEqual(
    patternChecks('# x\n\nsegredo\\d+\n').map(check => [check.kind, check.test('SEGREDO42')]),
    [['padrão extra da linha 3', true]],
  );
  // A linha vale também como texto literal ("a+b" como regex não acha "a+b").
  const [literal] = patternChecks('servidor+interno.local\n');
  assert(literal.test('ver Servidor+Interno.local aqui'));
  const tmp = builtinChecks().find(check => check.kind === 'caminho de /tmp de outro projeto');
  assert(tmp.test(`require('${['', 'tmp', 'outro-projeto', 'node_modules', 'x'].join('/')}')`));
  for (const allowed of ['/tmp/codex-daemon-0/sock', 'em /tmp/base', "'/tmp/smartme-connect.mjs'"])
    assert(!tmp.test(allowed), allowed);
  assert.throws(() => patternChecks('ok\n(\n'), /arquivo de padrões, linha 2: expressão regular inválida/);
});
