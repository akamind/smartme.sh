// SMARTME_ORIGIN obrigatória nos pontos de entrada: sem ela (ou inválida) o processo sai 78
// (EX_CONFIG) com uma linha clara em stderr, antes de abrir a base, criar o socket ou ler a
// credencial. src/config.mjs é a fonte única da regra; createHandler usa a mesma validação.
import test from 'node:test';
import assert from 'node:assert/strict';
import { access, copyFile, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { ConfigError, EX_CONFIG, originFromEnv, parseOrigin } from '../src/config.mjs';
import { realHost } from './host-marks.mjs';

const root = new URL('../', import.meta.url).pathname;
const hint = /^Defina SMARTME_ORIGIN \(ex\.: https:\/\/smartme\.exemplo\.com\)\.$/m;
const invalid = /^SMARTME_ORIGIN inválida: informe esquema, host e porta, como https:\/\/smartme\.exemplo\.com\.$/m;
const exists = path =>
  access(path).then(
    () => true,
    () => false,
  );

// Ambiente sem nenhuma SMARTME_*: o processo só vê o que o teste passa.
function run(script, args = [], env = {}) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SMARTME_')));
  const child = spawn(process.execPath, [script, ...args], {
    env: { ...base, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '',
    stderr = '';
  child.stdout.on('data', chunk => (stdout += chunk));
  child.stderr.on('data', chunk => (stderr += chunk));
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
}

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'smartme-ops-config-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('config: parseOrigin canonicaliza e recusa origem ausente, sem http(s) ou malformada', () => {
  assert.equal(EX_CONFIG, 78);
  assert.equal(parseOrigin('https://Smartme.Example:443/painel/?x=1#y'), 'https://smartme.example');
  assert.equal(parseOrigin('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  for (const bad of [undefined, null, '', 'smartme.example', 'ftp://smartme.example', 'file:///tmp/x', 'https://', 42])
    assert.throws(() => parseOrigin(bad), ConfigError, String(bad));
  assert.throws(() => originFromEnv({}), { name: 'ConfigError', message: hint });
  assert.throws(() => originFromEnv({ SMARTME_ORIGIN: '' }), { name: 'ConfigError', message: hint });
  assert.throws(() => originFromEnv({ SMARTME_ORIGIN: 'smartme.example' }), { name: 'ConfigError', message: invalid });
  assert.equal(originFromEnv({ SMARTME_ORIGIN: 'https://smartme.example/' }), 'https://smartme.example');
});

test('server.mjs sem SMARTME_ORIGIN sai 78 com a mensagem e não cria socket nem base', async t => {
  const directory = await scratch(t);
  const env = {
    SMARTME_SOCKET: join(directory, 'smartme.sock'),
    SMARTME_DATABASE: join(directory, 'smartme.sqlite'),
    SMARTME_FILES_DIRECTORY: join(directory, 'files'),
  };
  const missing = await run(join(root, 'server.mjs'), [], env);
  assert.equal(missing.code, EX_CONFIG, missing.stderr);
  assert.match(missing.stderr, hint);
  assert.equal(missing.stdout, '');
  const malformed = await run(join(root, 'server.mjs'), [], { ...env, SMARTME_ORIGIN: 'smartme.example' });
  assert.equal(malformed.code, EX_CONFIG, malformed.stderr);
  assert.match(malformed.stderr, invalid);
  assert.equal(await exists(env.SMARTME_SOCKET), false);
  assert.equal(await exists(env.SMARTME_DATABASE), false);
});

test('agent-worker.mjs e mcp-stdio.mjs sem SMARTME_ORIGIN saem 78 antes de ler a credencial', async t => {
  const directory = await scratch(t),
    tokenFile = join(directory, 'inexistente.token');
  const worker = await run(join(root, 'scripts/agent-worker.mjs'), [], {
    SMARTME_PROVIDER: 'claude',
    SMARTME_TOKEN_FILE: tokenFile,
    SMARTME_SOCKET: join(directory, 'smartme.sock'),
  });
  assert.equal(worker.code, EX_CONFIG, worker.stderr);
  assert.match(worker.stderr, hint);
  assert.equal(worker.stdout, '');
  const adapter = await run(join(root, 'scripts/mcp-stdio.mjs'), ['--token-file', tokenFile]);
  assert.equal(adapter.code, EX_CONFIG, adapter.stderr);
  assert.match(adapter.stderr, hint);
  assert.equal(adapter.stdout, '', 'stdout do adaptador só leva JSON-RPC');
});

test('bootstrap.mjs exige SMARTME_ORIGIN e grava a origem configurada no primeiro acesso', async t => {
  // Árvore temporária: o bootstrap grava private/ ao lado de scripts/, nunca no repositório.
  const directory = await scratch(t),
    database = join(directory, 'smartme.sqlite');
  await mkdir(join(directory, 'scripts'));
  await symlink(join(root, 'src'), join(directory, 'src'));
  await copyFile(join(root, 'scripts/bootstrap.mjs'), join(directory, 'scripts/bootstrap.mjs'));
  const script = join(directory, 'scripts/bootstrap.mjs');
  const missing = await run(script, [], { SMARTME_DATABASE: database });
  assert.equal(missing.code, EX_CONFIG, missing.stderr);
  assert.match(missing.stderr, hint);
  assert.equal(await exists(database), false);
  assert.equal(await exists(join(directory, 'private')), false);
  const done = await run(script, [], { SMARTME_DATABASE: database, SMARTME_ORIGIN: 'https://smartme.example/' });
  assert.equal(done.code, 0, done.stderr);
  const accessFile = join(directory, 'private/initial-access.txt');
  assert(done.stdout.includes(`Credenciais em ${accessFile} (0600).`), done.stdout);
  const text = await readFile(accessFile, 'utf8');
  assert(text.includes('URL: https://smartme.example\n'), 'URL do primeiro acesso é a origem canônica');
  assert.doesNotMatch(text, realHost);
  assert(!done.stdout.includes('/home/smartme'));
});

test('1.36: bootstrap.mjs grava o primeiro acesso na língua da instalação (SMARTME_LANG)', async t => {
  const directory = await scratch(t),
    database = join(directory, 'smartme.sqlite');
  await mkdir(join(directory, 'scripts'));
  await symlink(join(root, 'src'), join(directory, 'src'));
  await copyFile(join(root, 'scripts/bootstrap.mjs'), join(directory, 'scripts/bootstrap.mjs'));
  const env = { SMARTME_DATABASE: database, SMARTME_ORIGIN: 'https://smartme.example', SMARTME_LANG: 'en' };
  const done = await run(join(directory, 'scripts/bootstrap.mjs'), [], env);
  assert.equal(done.code, 0, done.stderr);
  const accessFile = join(directory, 'private/initial-access.txt');
  assert(done.stdout.includes(`Credentials in ${accessFile} (0600).`), done.stdout);
  const text = await readFile(accessFile, 'utf8');
  assert.match(text, /^smartme\.sh — first access\nURL: https:\/\/smartme\.example\nUser: admin\nPassword: \S+\n/);
  assert.doesNotMatch(text, /Senha|Usuário|primeiro acesso/);
  const again = await run(join(directory, 'scripts/bootstrap.mjs'), [], env);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /^Admin already registered; no credential was changed\.$/m);
});
