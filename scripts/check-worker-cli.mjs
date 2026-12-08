#!/usr/bin/env node
// Confere, sem inferência, se os CLIs instalados ainda aceitam o que o worker
// passa a eles (src/runner.mjs → cliArgs). Só executa `--version`, `--help`,
// `exec --help` e `features list`; nenhum prompt é enviado.
//
// Falha (saída ≠0) se uma opção usada pelo worker sumiu da ajuda, se um valor
// não está entre as escolhas listadas (ex.: --permission-mode, --sandbox) ou se
// uma feature desativada com --disable não existe mais no Codex (o --disable
// deixaria de ter efeito e a integração voltaria ligada).
//
// Uso: check-worker-cli.mjs [claude|codex]...  (padrão: os dois)
// Binários: SMARTME_CLAUDE_BIN e SMARTME_CODEX_BIN; sem elas, `claude` e `codex` pelo PATH, como no worker.
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { cliArgs, responseSchema } from '../src/runner.mjs';

// Mesmos padrões de scripts/agent-worker.mjs: nomes resolvidos pelo PATH de quem executa.
export const defaultBinaries = { claude: 'claude', codex: 'codex' };
const isOption = token => /^--?[A-Za-z]/.test(token);

// Opções usadas pelo worker, cada uma com o valor seguinte (se houver).
export function usedOptions(provider) {
  const args = cliArgs(provider, responseSchema([{ id: 'agente-01', name: 'Agente' }]), '/dev/null');
  const options = [];
  for (let i = 0; i < args.length; i++) {
    if (!isOption(args[i])) continue;
    const next = args[i + 1];
    options.push({ flag: args[i], value: next !== undefined && !isOption(next) ? next : undefined });
  }
  return options;
}

// Divide a ajuda em blocos por opção: nomes da primeira linha + texto do bloco.
export function parseHelp(text) {
  const blocks = [];
  let current = null;
  for (const line of String(text).replace(/\r/g, '').split('\n')) {
    const match = line.match(/^\s{1,12}((?:-[A-Za-z0-9], )?--?[A-Za-z0-9][\w-]*)(.*)$/);
    if (match) {
      current = { names: match[1].split(', ').map(name => name.trim()), text: match[2] };
      blocks.push(current);
    } else if (!line.trim())
      continue; // linhas em branco ficam dentro do bloco (clap)
    else if (current && /^\s+\S/.test(line)) current.text += ' ' + line.trim();
    else current = null; // título de seção (ex.: "Options:")
  }
  for (const block of blocks) block.text = block.text.replace(/\s+/g, ' ').trim();
  return blocks;
}

// Escolhas declaradas na ajuda (commander: `choices: "a", "b"`; clap: `[possible values: a, b]`).
export function declaredChoices(blockText) {
  const commander = blockText.match(/choices:\s*((?:"[^"]*"\s*,?\s*)+)/);
  if (commander) return [...commander[1].matchAll(/"([^"]*)"/g)].map(m => m[1]);
  const clap = blockText.match(/\[possible values:\s*([^\]]+)\]/);
  if (clap) return clap[1].split(',').map(value => value.trim());
  return null;
}

export function checkOptions(provider, helpText) {
  const blocks = parseHelp(helpText);
  const problems = [];
  for (const { flag, value } of usedOptions(provider)) {
    const block = blocks.find(candidate => candidate.names.includes(flag));
    if (!block) {
      problems.push(`${provider}: a opção ${flag} não aparece na ajuda`);
      continue;
    }
    const choices = value === undefined ? null : declaredChoices(block.text);
    if (choices && !choices.includes(value))
      problems.push(`${provider}: ${flag} ${value} não está entre as escolhas (${choices.join(', ')})`);
  }
  return problems;
}

// `codex features list`: "nome  estágio  estado" por linha.
export function checkFeatures(listText) {
  const known = new Map();
  for (const line of String(listText).split('\n')) {
    const match = line.match(/^([a-z0-9_]+)\s+(.+?)\s+(true|false)\s*$/);
    if (match) known.set(match[1], match[2]);
  }
  const problems = [];
  if (!known.size) return ['codex: `features list` não listou nenhuma feature'];
  const options = usedOptions('codex');
  for (const { flag, value } of options)
    if ((flag === '--disable' || flag === '--enable') && !known.has(value))
      problems.push(`codex: a feature ${value} (${flag}) não existe nesta versão`);
  return problems;
}

function execute(binary, args) {
  // PATH de quem executa (é por ele que `claude` e `codex` se resolvem), HOME do usuário e locale fixo.
  const env = { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: homedir(), LANG: 'C.UTF-8' };
  env.NO_COLOR = '1';
  env.TERM = 'dumb';
  const result = spawnSync(binary, args, {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) return { ok: false, reason: result.error.code ?? result.error.message };
  if (result.status !== 0) return { ok: false, reason: `saída ${result.status ?? result.signal}` };
  return { ok: true, text: `${result.stdout}\n${result.stderr}` };
}

export function checkProvider(provider, binary) {
  const problems = [];
  const version = execute(binary, ['--version']);
  if (!version.ok)
    return { problems: [`${provider}: não foi possível executar ${binary} --version (${version.reason})`] };
  const help = execute(binary, provider === 'codex' ? ['exec', '--help'] : ['--help']);
  if (!help.ok) return { problems: [`${provider}: a ajuda de ${binary} falhou (${help.reason})`] };
  problems.push(...checkOptions(provider, help.text));
  if (provider === 'codex') {
    const features = execute(binary, ['features', 'list']);
    if (!features.ok) problems.push(`codex: \`features list\` falhou (${features.reason})`);
    else problems.push(...checkFeatures(features.text));
  }
  return { problems, version: version.text.trim().split('\n')[0].slice(0, 80) };
}

if (import.meta.main) {
  const providers = process.argv.slice(2).length ? process.argv.slice(2) : ['claude', 'codex'];
  const binaries = {
    claude: process.env.SMARTME_CLAUDE_BIN ?? defaultBinaries.claude,
    codex: process.env.SMARTME_CODEX_BIN ?? defaultBinaries.codex,
  };
  let failed = false;
  for (const provider of providers) {
    if (!binaries[provider]) {
      console.error(`Provedor desconhecido: ${provider}. Use claude ou codex.`);
      failed = true;
      continue;
    }
    const { problems, version } = checkProvider(provider, binaries[provider]);
    if (problems.length) {
      failed = true;
      console.error(`CLI ${provider} INCOMPATÍVEL com o worker (${binaries[provider]}):`);
      for (const problem of problems) console.error(`  - ${problem}`);
    } else
      console.log(
        `CLI ${provider} compatível: ${version}; ${usedOptions(provider).length} opções do worker conferidas na ajuda.`,
      );
  }
  if (failed) {
    console.error('Não habilite os workers até alinhar src/runner.mjs (cliArgs) com a versão instalada do CLI.');
    process.exitCode = 1;
  }
}
