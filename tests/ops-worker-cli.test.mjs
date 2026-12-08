import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { defaultBinaries, usedOptions } from '../scripts/check-worker-cli.mjs';

const checker = new URL('../scripts/check-worker-cli.mjs', import.meta.url).pathname;

const claudeHelp = ({ drop = [], permissionChoices = '"acceptEdits", "default", "dontAsk", "plan"' } = {}) =>
  [
    'Usage: claude [options] [command] [prompt]',
    '',
    'Options:',
    '  -p, --print                           Print response and exit',
    '  --output-format <format>              Output format (only works with --print):',
    '                                        "text" (default), "json" (single result)',
    '                                        (choices: "text", "json",',
    '                                        "stream-json")',
    '  --json-schema <schema>                JSON Schema for structured output',
    '  --restricted                          Restricted mode: removes the built-in tools',
    '  --tools <tools...>                    Specify the list of available tools',
    '  --strict-mcp-config                   Only use MCP servers from --mcp-config',
    '  --mcp-config <configs...>             Load MCP servers from JSON files or strings',
    '  --setting-sources <sources>           Comma-separated list of setting sources',
    '  --settings <file-or-json>             Path to a settings JSON file',
    '  --no-session-persistence              Disable session persistence',
    '  --permission-mode <mode>              Permission mode to use for the session',
    `                                        (choices: ${permissionChoices})`,
    '  -h, --help                            Display help for command',
  ]
    .filter(line => !drop.some(flag => line.includes(`  ${flag} `) || line.includes(`, ${flag} `)))
    .join('\n');

const features = ['shell_tool', 'code_mode_host', 'apps', 'plugins', 'multi_agent', 'computer_use'].concat([
  'browser_use',
  'image_generation',
  'view_image',
  'skill_search',
]);
const codexHelp = ({ sandboxValues = 'read-only, workspace-write, danger-full-access' } = {}) =>
  [
    'Run Codex non-interactively',
    '',
    'Options:',
    '      --disable <FEATURE>',
    '          Disable a feature (repeatable).',
    '',
    '  -s, --sandbox <SANDBOX_MODE>',
    '          Select the sandbox policy to use when executing model-generated shell commands',
    '          ',
    `          [possible values: ${sandboxValues}]`,
    '',
    '      --skip-git-repo-check',
    '          Allow running Codex outside a Git repository',
    '      --ephemeral',
    '          Run without persisting session files to disk',
    '      --ignore-user-config',
    '          Do not load $CODEX_HOME/config.toml',
    '      --output-schema <FILE>',
    '          Path to a JSON Schema file',
    '      --json',
    '          Print events to stdout as JSONL',
    '  -h, --help',
    '          Print help',
  ].join('\n');

// CLI falso: registra cada argv e só responde às consultas permitidas.
async function fakeCli(directory, name, { version, help, featureList = '' }) {
  const path = join(directory, name),
    log = join(directory, `${name}.calls`);
  await writeFile(
    path,
    '#!/usr/bin/env node\n' +
      `import { appendFileSync } from 'node:fs';\n` +
      `const args = process.argv.slice(2);\n` +
      `appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');\n` +
      `const key = args.join(' ');\n` +
      `const out = { '--version': ${JSON.stringify(version)}, '--help': ${JSON.stringify(help)}, ` +
      `'exec --help': ${JSON.stringify(help)}, 'features list': ${JSON.stringify(featureList)} }[key];\n` +
      `if (out === undefined) { console.error('consulta não permitida: ' + key); process.exit(64); }\n` +
      `console.log(out);\n`,
    { mode: 0o700 },
  );
  return { path, calls: async () => (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse) };
}

async function fixture(t, { claude = {}, codex = {}, featureNames = features } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'smartme-ops-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const featureList = featureNames
    .map(name => `${name.padEnd(40)} stable             true`)
    .concat(['apply_patch_freeform                     removed            false'])
    .join('\n');
  return {
    directory,
    claude: await fakeCli(directory, 'claude', { version: '9.9.9 (Claude Code)', help: claudeHelp(claude) }),
    codex: await fakeCli(directory, 'codex', { version: 'codex-cli 9.9.9', help: codexHelp(codex), featureList }),
  };
}

function check(f, args = [], env = {}) {
  const child = spawn(process.execPath, [checker, ...args], {
    env: { PATH: process.env.PATH, SMARTME_CLAUDE_BIN: f.claude.path, SMARTME_CODEX_BIN: f.codex.path, ...env },
  });
  let stdout = '',
    stderr = '';
  child.stdout.on('data', chunk => (stdout += chunk));
  child.stderr.on('data', chunk => (stderr += chunk));
  return new Promise(resolve => child.once('close', code => resolve({ code, stdout, stderr })));
}

test('check-worker-cli: CLIs compatíveis passam e só ajuda/versão/features são consultadas', async t => {
  const f = await fixture(t);
  const result = await check(f);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /CLI claude compatível: 9\.9\.9 \(Claude Code\); 11 opções/);
  assert.match(result.stdout, /CLI codex compatível: codex-cli 9\.9\.9; 16 opções/);
  assert.deepEqual(await f.claude.calls(), [['--version'], ['--help']]);
  assert.deepEqual(await f.codex.calls(), [['--version'], ['exec', '--help'], ['features', 'list']]);
  // Nenhuma chamada de inferência: nunca --print, nunca exec sem --help, nunca prompt por stdin.
  for (const call of [...(await f.claude.calls()), ...(await f.codex.calls())]) {
    assert(!call.includes('--print') && !call.includes('-'));
    if (call[0] === 'exec') assert.deepEqual(call, ['exec', '--help']);
  }
});

test('check-worker-cli: opção removida da ajuda falha com mensagem clara', async t => {
  const f = await fixture(t, { claude: { drop: ['--restricted', '--strict-mcp-config'] } });
  const result = await check(f);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /CLI claude INCOMPATÍVEL/);
  assert.match(result.stderr, /a opção --restricted não aparece na ajuda/);
  assert.match(result.stderr, /a opção --strict-mcp-config não aparece na ajuda/);
  assert.match(result.stderr, /Não habilite os workers/);
  assert.match(result.stdout, /CLI codex compatível/);
});

test('check-worker-cli: valor fora das escolhas declaradas falha (claude e codex)', async t => {
  const f = await fixture(t, {
    claude: { permissionChoices: '"acceptEdits", "default", "plan"' },
    codex: { sandboxValues: 'workspace-write, danger-full-access' },
  });
  const result = await check(f);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /claude: --permission-mode dontAsk não está entre as escolhas/);
  assert.match(result.stderr, /codex: --sandbox read-only não está entre as escolhas/);
});

test('check-worker-cli: feature desativada que sumiu do Codex falha', async t => {
  const f = await fixture(t, { featureNames: features.filter(name => name !== 'shell_tool') });
  const result = await check(f, ['codex']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /codex: a feature shell_tool \(--disable\) não existe nesta versão/);
  assert.deepEqual(await f.claude.calls().catch(() => []), [], 'só o provedor pedido é consultado');
});

test('check-worker-cli: binário ausente falha sem tentar outro caminho', async t => {
  const f = await fixture(t);
  const result = await check(f, ['claude'], { SMARTME_CLAUDE_BIN: join(f.directory, 'inexistente') });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /claude: não foi possível executar .*inexistente --version \(ENOENT\)/);
});

test('check-worker-cli: opções extraídas de cliArgs cobrem as flags de segurança', () => {
  const claude = usedOptions('claude').map(option => option.flag);
  for (const flag of ['--restricted', '--tools', '--strict-mcp-config', '--permission-mode'])
    assert(claude.includes(flag));
  const codex = usedOptions('codex');
  assert(codex.some(option => option.flag === '--sandbox' && option.value === 'read-only'));
  assert(codex.some(option => option.flag === '--disable' && option.value === 'shell_tool'));
});

test('check-worker-cli: sem SMARTME_*_BIN resolve claude e codex pelo PATH; a variável prevalece', async t => {
  assert.deepEqual(defaultBinaries, { claude: 'claude', codex: 'codex' });
  const f = await fixture(t);
  const onPath = {
    PATH: f.directory + ':' + process.env.PATH,
    SMARTME_CLAUDE_BIN: undefined,
    SMARTME_CODEX_BIN: undefined,
  };
  const result = await check(f, [], onPath);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /CLI claude compatível: 9\.9\.9 \(Claude Code\)/);
  assert.match(result.stdout, /CLI codex compatível: codex-cli 9\.9\.9/);
  assert.deepEqual(await f.claude.calls(), [['--version'], ['--help']]);
  // Com o CLI no PATH, SMARTME_CLAUDE_BIN ainda manda: caminho inexistente falha em vez de cair no PATH.
  const missing = join(f.directory, 'inexistente');
  const overridden = await check(f, ['claude'], { ...onPath, SMARTME_CLAUDE_BIN: missing });
  assert.equal(overridden.code, 1);
  assert(overridden.stderr.includes(`não foi possível executar ${missing} --version (ENOENT)`), overridden.stderr);
  assert.deepEqual(await f.claude.calls(), [['--version'], ['--help']], 'o claude do PATH não foi consultado de novo');
});
