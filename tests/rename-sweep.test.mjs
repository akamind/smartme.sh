// Varredura das trocas de nome: nenhum "dots" (1.14.0, Dots → startme.sh) nem "startme" (1.38.0,
// startme.sh → smartme.sh), sem diferenciar caixa, nos arquivos do projeto nem nos caminhos, fora das
// exceções de cada nome, cada uma com o motivo. Uma exceção que deixou de ser usada também falha, para a
// lista não crescer à toa. Quando o legado de um nome sai (1.15 para dots, 1.39 para startme), a lista
// "legacy" dele encolhe e fica só com as travas de segurança.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
// Na árvore pública (scripts/export-public.mjs) não há docs/github/: os documentos de lá viram a raiz.
const publicLayout = !existsSync(join(root, 'docs/github'));
// O domínio de produção fica na linha 3 do AGENTS.md (a da instalação); na
// árvore pública essa linha traz o marcador SEU-SMARTME e não há domínio a permitir.
const productionHost = readFileSync(join(root, 'AGENTS.md'), 'utf8')
  .split('\n')[2]
  .match(/domínio `https:\/\/([^`]+)`/)?.[1];
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const skipDirectories = new Set(['.git', 'node_modules', 'data', 'private', 'run', 'worker-state']);
// Arquivos de implantação deste host (fora do git, nunca lidos aqui).
const skipFiles = new Set(['deploy/smartme.env', 'deploy/startme.env', 'deploy/dots.env']);

// Nome da 1.13. Arquivos inteiros, por prefixo de caminho.
const dotsHistorical = {
  'VALIDATION.md': 'registro acumulativo de verificação e publicação de cada versão',
  'CHANGELOG.md': 'entradas até a 1.13.3 são históricas; a 1.14.0 documenta a migração com os nomes da 1.13',
  'docs/BACKLOG.md': 'histórico das rodadas, decisões e propostas com os nomes de então',
  'docs/DOTS-': 'documentos históricos (nome de arquivo e conteúdo), indexados em docs/README.md',
  'docs/ARQUITETURA-MODULOS-1.9.md': 'documento histórico (Fase 2 da modularização)',
  'docs/IDENTITY-CONNECTION-CONTRACT.md': 'documento histórico (1.8.0)',
  'deploy/HARDENING.md':
    'documento interno deste host: seções históricas datadas, valores reais (usuários dots e dots-agent, /home/dots) e o runbook da migração para a 1.14',
  'tests/fixtures/golden/deltas/': 'registros de regravação do ouro de rodadas passadas e o da troca de nome',
  'tests/fixtures/legacy-1.13/':
    'artefatos publicados da 1.13.3 (conector e vhost) usados nos testes de compatibilidade',
  'tests/rename-sweep.test.mjs': 'esta lista',
};
// Desde a 1.15 o nome da 1.13 não é lido. Ficam só travas de segurança, cada uma com o motivo.
const dotsLegacy = {
  '.gitignore': 'deploy/dots.env e /dots-backups/ de um host vindo da 1.13 nunca entram no git',
  'deploy/run-suite.sh': 'um deploy/dots.env que sobrou num host nunca entra na cópia da suíte',
  'src/env.mjs': 'base só com o nome anterior (data/dots.sqlite): o processo recusa subir em vez de criar uma vazia',
  'scripts/backup.mjs':
    'backups feitos antes da 1.14 (dots-backup/1, dots.sqlite) continuam restauráveis (segurança de dados)',
  'scripts/export-public.mjs': 'docs históricos DOTS-*.md e unidades dots-agent@ citadas no CHANGELOG histórico',
  'tests/sem-legado-1-15.test.mjs': 'prova que o nome anterior não vale mais e que os backups antigos restauram',
  'tests/sem-legado-1-39.test.mjs': 'base só com o nome da 1.13 continua recusada e os backups dots-backup/1 restauram',
  'tests/ops-run-suite.test.mjs': 'run-suite.sh recusa deploy/dots.env',
  'tests/ops-render.test.mjs': 'run-suite.sh recusa dots.env na cópia',
  'tests/publication.test.mjs': 'deploy/dots.env fora da árvore pública',
};
// Trechos permitidos em qualquer arquivo.
const dotsEverywhere = [
  ...(productionHost ? [new RegExp(escape(productionHost), 'g')] : []), // domínio de produção
  /DOTS-(?:ANALISE|ARQUITETURA|ENTREGA|INTEGRACAO|PROJETO)[\w.-]*/g, // nomes dos documentos históricos
];
// Trechos permitidos por arquivo: fatos desta instalação, que não mudam de nome.
const dotsLines = {
  'docs/README.md': [/de Dots para startme\.sh/g],
};
// Trechos de documento que explicam o legado: do marcador até o fim indicado.
const dotsRegions = {
  'docs/ARQUITETURA.md': ['**Nome anterior.**', '\n\n'],
  // 1.18: o INSTALL público tem par, em inglês (INSTALL.md) e em português (INSTALL.pt-BR.md).
  [publicLayout ? 'INSTALL.md' : 'docs/github/INSTALL.md']: [
    '### Upgrading from 1.13 (Dots)',
    '### Upgrading from 1.12',
  ],
  [publicLayout ? 'INSTALL.pt-BR.md' : 'docs/github/INSTALL.pt-BR.md']: [
    '### Atualizando a partir da 1.13 (Dots)',
    '### Atualizando a partir da 1.12',
  ],
};

// Nome da 1.37 (startme.sh). Registros históricos inteiros.
const startmeHistorical = {
  'VALIDATION.md': 'registro acumulativo de verificação e publicação de cada versão',
  'CHANGELOG.md': 'entradas até a 1.37.0 são históricas; a 1.38.0 documenta a migração com os nomes da 1.37',
  'docs/BACKLOG.md': 'histórico das rodadas, decisões e propostas com os nomes de então',
  'deploy/HARDENING.md':
    'documento interno deste host: seções históricas datadas e valores reais (contas startme e startme-agent, /home/startme) até a migração do host na 1.39',
  'tests/fixtures/golden/deltas/': 'registros de regravação do ouro de rodadas passadas e o da troca de nome',
  'tests/rename-sweep.test.mjs': 'esta lista',
};
// Desde a 1.39 o nome da 1.37 não é lido. Ficam só travas de segurança, cada uma com o motivo.
const startmeLegacy = {
  '.gitignore': 'deploy/startme.env e /startme-backups/ de um host vindo da 1.37 nunca entram no git',
  'deploy/run-suite.sh': 'um deploy/startme.env que sobrou num host nunca entra na cópia da suíte',
  'src/env.mjs': 'base só com o nome anterior (data/startme.sqlite): o processo recusa subir em vez de criar uma vazia',
  'src/runner.mjs': 'STARTME_* de um host antigo continuam fora do ambiente do CLI do worker (nada vaza para o agente)',
  'scripts/backup.mjs':
    'backups startme-backup/1 (startme.sqlite) continuam restauráveis sem prazo (segurança de dados)',
  'scripts/export-public.mjs': 'unidades startme-*@ citadas no CHANGELOG histórico não são e-mail',
  'tests/sem-legado-1-39.test.mjs': 'prova que o nome anterior não vale mais e que os backups antigos restauram',
  'tests/ops-worker-credential.test.mjs': 'um resto de STARTME_* no ambiente do worker não vale nem chega ao CLI',
  'tests/ops-run-suite.test.mjs': 'run-suite.sh recusa deploy/startme.env',
  'tests/ops-render.test.mjs': 'run-suite.sh recusa startme.env na cópia',
  'tests/publication.test.mjs': 'deploy/startme.env fora da árvore pública',
};
const startmeLines = {
  'docs/README.md': [/de Dots para startme\.sh/g],
};
const startmeRegions = {
  'docs/ARQUITETURA.md': ['**Nome anterior.**', '\n\n'],
  [publicLayout ? 'INSTALL.md' : 'docs/github/INSTALL.md']: [
    '### Upgrading from 1.37 (startme.sh)',
    'Upgrading from a version before 1.11.0',
  ],
  [publicLayout ? 'INSTALL.pt-BR.md' : 'docs/github/INSTALL.pt-BR.md']: [
    '### Atualizando a partir da 1.37 (startme.sh)',
    'Atualizando de uma versão anterior à 1.11.0',
  ],
};

function listFiles(directory = root, prefix = '') {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = prefix + entry.name;
    if (entry.isDirectory())
      return skipDirectories.has(entry.name) ? [] : listFiles(join(directory, entry.name), path + '/');
    return entry.isFile() && !skipFiles.has(path) ? [path] : [];
  });
}
const excepted = (path, table) =>
  Object.keys(table).find(
    key => path === key || (key.endsWith('/') || key.endsWith('-') ? path.startsWith(key) : false),
  );

function sweep(word, { historical, legacy, everywhere = [], lines = {}, regions = {} }) {
  const pattern = new RegExp(word, 'i'),
    context = new RegExp(`.{0,40}${word}.{0,40}`, 'i');
  const found = [],
    used = new Set();
  for (const path of listFiles()) {
    const whole = excepted(path, historical) ?? excepted(path, legacy);
    let text = readFileSync(join(root, path), 'utf8');
    if (whole) {
      if (pattern.test(path + '\n' + text)) used.add(whole);
      continue;
    }
    if (pattern.test(path)) found.push(`${path}: nome do arquivo`);
    const region = regions[path];
    if (region) {
      const start = text.indexOf(region[0]);
      assert(start >= 0, `${path}: trecho do legado não encontrado`);
      const end = text.indexOf(region[1], start + region[0].length);
      text = text.slice(0, start) + text.slice(end < 0 ? text.length : end);
      used.add(path);
    }
    text.split('\n').forEach((line, index) => {
      if (!pattern.test(line)) return;
      let rest = line;
      for (const pattern of [...everywhere, ...(lines[path] ?? [])]) rest = rest.replace(pattern, '');
      if (lines[path] && rest !== line) used.add(path);
      if (pattern.test(rest)) found.push(`${path}:${index + 1}: ${rest.match(context)[0]}`);
    });
  }
  assert.deepEqual(found, []);
  // Só conta a exceção de um arquivo que existe nesta árvore (a pública não tem os internos).
  const files = listFiles();
  const unused = [...Object.keys(historical), ...Object.keys(legacy), ...Object.keys(lines), ...Object.keys(regions)]
    .filter(key => !used.has(key))
    .filter(key =>
      files.some(path => path === key || ((key.endsWith('/') || key.endsWith('-')) && path.startsWith(key))),
    );
  // A lista é mantida na árvore interna; na pública faltam os arquivos e as linhas do host.
  if (!publicLayout) assert.deepEqual(unused, [], 'exceção sem uso: retire da lista');
}

test('varredura: nenhum "dots" fora das exceções, e toda exceção ainda é usada', () =>
  sweep('dots', {
    historical: dotsHistorical,
    legacy: dotsLegacy,
    everywhere: dotsEverywhere,
    lines: dotsLines,
    regions: dotsRegions,
  }));

test('varredura: nenhum "startme" fora das exceções, e toda exceção ainda é usada', () =>
  sweep('startme', {
    historical: startmeHistorical,
    legacy: startmeLegacy,
    lines: startmeLines,
    regions: startmeRegions,
  }));
