// 1.39.0: os nomes da 1.37 (startme.sh) não são mais lidos. STARTME_* não vale em lugar nenhum (nem a
// língua), uma base só com o nome anterior (data/startme.sqlite) faz o processo recusar subir com 78
// em vez de criar uma vazia, o manifesto antigo dá 404, o cookie antigo não abre sessão, o conector não
// lê ~/.startme nem o manifesto antigo nem troca as entradas MCP antigas, e o render só lê
// deploy/smartme.env. Ficam, por segurança de dados, a restauração dos backups feitos com o nome
// anterior (startme-backup/1 e dots-backup/1) e as exclusões de deploy/startme.env e de
// /startme-backups/ no git e na cópia da suíte (tests/ops-run-suite.test.mjs, tests/publication.test.mjs).
// O que a 1.15 fez com o nome da 1.13 está em tests/sem-legado-1-15.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ConfigError, EX_CONFIG } from '../src/config.mjs';
import { resolveDatabase } from '../src/env.mjs';
import { createHandler } from '../src/http.mjs';
import { hashPassword } from '../src/auth.mjs';
import { Store } from '../src/store.mjs';
import { listBackups, runBackup } from '../scripts/backup.mjs';
import { restoreCheck } from '../scripts/restore-check.mjs';
import { RenderError, parseEnvFile } from '../deploy/render.mjs';
import { identityStatePath } from '../connector/core.mjs';
import { ledgerAnnounced } from '../connector/ledger.mjs';
import { manifestLanguage } from '../connector/enrollment.mjs';
import { installOnDemand } from '../connector/install.mjs';
import { installCodexOnDemand } from '../connector/codex-on-demand.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)),
  publicDir = join(root, 'public'),
  ORIGIN = 'https://smartme.example.test';

// Ambiente do processo filho: o do teste sem nenhum dos três prefixos, mais o que o caso pede.
function cleanEnv(extra = {}) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith('SMARTME_') && !key.startsWith('STARTME_') && !key.startsWith('DOTS_'),
    ),
  );
  return { ...base, ...extra };
}

function run(script, args = [], env = {}, { input } = {}) {
  const child = spawn(process.execPath, [script, ...args], {
    env: cleanEnv(env),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '',
    stderr = '';
  child.stdout.on('data', chunk => (stdout += chunk));
  child.stderr.on('data', chunk => (stderr += chunk));
  child.stdin.end(input ?? '');
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
}

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'smartme-sem-legado-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function syncDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'smartme-sem-legado-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// ---------------------------------------------------------------------------------------------
// Ambiente: STARTME_* não vale em lugar nenhum.

test('server.mjs só com STARTME_*: sai 78 pedindo SMARTME_ORIGIN, na língua padrão, sem aviso e sem tocar na base', async t => {
  const directory = await scratch(t);
  const out = await run(join(root, 'server.mjs'), [], {
    STARTME_ORIGIN: ORIGIN,
    STARTME_DATABASE: join(directory, 'antiga.sqlite'),
    STARTME_LANG: 'en',
  });
  assert.equal(out.code, EX_CONFIG, out.stderr);
  // pt-BR: o STARTME_LANG=en não mudou a língua.
  assert.match(out.stderr, /Defina SMARTME_ORIGIN/);
  assert(!out.stderr.includes('deprecated_env') && !out.stderr.includes('STARTME_'), out.stderr);
  assert.deepEqual(readdirSync(directory), [], 'nenhuma base criada');
});

test('os outros pontos de entrada também ignoram STARTME_* (bootstrap, worker, backup)', async t => {
  const directory = await scratch(t);
  const only = {
    STARTME_ORIGIN: ORIGIN,
    STARTME_PROVIDER: 'claude',
    STARTME_DATABASE: join(directory, 'antiga.sqlite'),
  };
  const bootstrap = await run(join(root, 'scripts/bootstrap.mjs'), [], only);
  assert.equal(bootstrap.code, EX_CONFIG, bootstrap.stderr);
  assert.match(bootstrap.stderr, /Defina SMARTME_ORIGIN/);
  const workerProvider = await run(join(root, 'scripts/agent-worker.mjs'), [], only);
  assert.notEqual(workerProvider.code, 0);
  assert.match(workerProvider.stderr, /Defina SMARTME_PROVIDER/);
  const workerOrigin = await run(join(root, 'scripts/agent-worker.mjs'), [], { ...only, SMARTME_PROVIDER: 'claude' });
  assert.equal(workerOrigin.code, EX_CONFIG, workerOrigin.stderr);
  assert.match(workerOrigin.stderr, /Defina SMARTME_ORIGIN/);
  // A base pedida pelo nome antigo não é a base: o caminho vem do padrão, nunca de STARTME_DATABASE.
  const backup = await run(join(root, 'scripts/backup.mjs'), ['--database-path'], only);
  assert.equal(backup.code, 0, backup.stderr);
  assert.equal(backup.stdout, join(root, 'data', 'smartme.sqlite') + '\n');
  const current = await run(join(root, 'scripts/backup.mjs'), ['--database-path'], {
    SMARTME_DATABASE: join(directory, 'nova.sqlite'),
  });
  assert.equal(current.stdout, join(directory, 'nova.sqlite') + '\n');
  assert.deepEqual(readdirSync(directory), [], 'nada criado');
});

test('STARTME_LANG não escolhe a língua do servidor nem a do conector; SMARTME_LANG escolhe', () => {
  const language = (file, expression, env) => {
    const out = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { ${expression.name} } from ${JSON.stringify(pathToFileURL(join(root, file)).href)}; console.log(${expression.call});`,
      ],
      { env: cleanEnv(env), encoding: 'utf8' },
    );
    assert.equal(out.status, 0, out.stderr);
    return out.stdout.trim();
  };
  for (const [file, expression] of [
    ['src/i18n.mjs', { name: 'serverLanguage', call: 'serverLanguage()' }],
    ['connector/i18n.mjs', { name: 'connectorLanguage', call: 'connectorLanguage()' }],
  ]) {
    assert.equal(language(file, expression, { STARTME_LANG: 'en' }), 'pt-BR', file);
    assert.equal(language(file, expression, { SMARTME_LANG: 'en' }), 'en', file);
    assert.equal(language(file, expression, { SMARTME_LANG: 'en', STARTME_LANG: 'pt-BR' }), 'en', file);
  }
});

// ---------------------------------------------------------------------------------------------
// Base: só data/startme.sqlite recusa, como só data/dots.sqlite desde a 1.15.

const exists =
  (base, ...names) =>
  path =>
    names.some(name => path === join(base, 'data', name));

test('base: só data/startme.sqlite (ou só data/dots.sqlite) recusa com ConfigError; nunca escolhe a antiga', () => {
  const base = '/raiz';
  assert.equal(
    resolveDatabase({ SMARTME_DATABASE: '/x/b.sqlite' }, base, {
      exists: exists(base, 'startme.sqlite', 'dots.sqlite'),
    }),
    '/x/b.sqlite',
  );
  assert.equal(resolveDatabase({}, base, { exists: exists(base, 'smartme.sqlite') }), '/raiz/data/smartme.sqlite');
  assert.equal(
    resolveDatabase({}, base, { exists: exists(base, 'smartme.sqlite', 'startme.sqlite', 'dots.sqlite') }),
    '/raiz/data/smartme.sqlite',
    'com a nova ao lado, a antiga não atrapalha',
  );
  assert.equal(resolveDatabase({}, base, { exists: exists(base) }), '/raiz/data/smartme.sqlite', 'nenhuma: a nova');
  for (const names of [['startme.sqlite'], ['dots.sqlite'], ['startme.sqlite', 'dots.sqlite']])
    assert.throws(
      () => resolveDatabase({}, base, { exists: exists(base, ...names) }),
      error =>
        error instanceof ConfigError &&
        error.message.includes(`/raiz/data/${names[0]}`) &&
        /renomeie a base/.test(error.message) &&
        /Nada foi criado/.test(error.message),
      names.join('+'),
    );
  // O nome antigo da variável não vale.
  assert.equal(
    resolveDatabase({ STARTME_DATABASE: '/y/c.sqlite' }, base, { exists: exists(base) }),
    '/raiz/data/smartme.sqlite',
  );
});

test('ponto de entrada com só data/startme.sqlite sai 78 e não cria base nenhuma nem mexe na antiga', async t => {
  const directory = await scratch(t);
  await mkdir(join(directory, 'data'));
  const legacyFile = join(directory, 'data', 'startme.sqlite');
  new Store(legacyFile, { log: null }).close();
  const before = await readFile(legacyFile);
  const script = join(directory, 'entrada.mjs');
  await writeFile(
    script,
    `import { databasePath } from ${JSON.stringify(new URL('../src/env.mjs', import.meta.url).href)};\n` +
      `import { Store } from ${JSON.stringify(new URL('../src/store.mjs', import.meta.url).href)};\n` +
      `new Store(databasePath(process.env, ${JSON.stringify(directory)})).close();\n`,
  );
  const out = await run(script);
  assert.equal(out.code, EX_CONFIG, out.stderr);
  assert.match(out.stderr, /data\/startme\.sqlite, sem smartme\.sqlite/);
  assert.match(out.stderr, /renomeie a base/);
  assert.equal(existsSync(join(directory, 'data', 'smartme.sqlite')), false, 'nenhuma base vazia');
  assert.deepEqual(await readdir(join(directory, 'data')), ['startme.sqlite'], 'nada renomeado nem criado');
  assert.deepEqual(await readFile(legacyFile), before, 'a base antiga intacta');
  // Renomeada com o serviço parado, como a mensagem manda, a mesma entrada abre a base.
  await rename(legacyFile, join(directory, 'data', 'smartme.sqlite'));
  const renamed = await run(script);
  assert.equal(renamed.code, 0, renamed.stderr);
  // Os pontos de entrada reais usam essa mesma resolução.
  for (const file of ['server.mjs', 'scripts/backup.mjs', 'scripts/bootstrap.mjs', 'scripts/reset-password.mjs'])
    assert.match(await readFile(join(root, file), 'utf8'), /databasePath\(process\.env, root\)/, file);
});

// ---------------------------------------------------------------------------------------------
// HTTP: o manifesto e o cookie antigos.

class Response extends Writable {
  headers = {};
  statusCode = 200;
  output = '';
  setHeader(k, v) {
    this.headers[k.toLowerCase()] = v;
  }
  writeHead(code, headers = {}) {
    this.statusCode = code;
    for (const [k, v] of Object.entries(headers)) this.setHeader(k, v);
    return this;
  }
  _write(chunk, encoding, cb) {
    this.output += chunk.toString();
    cb();
  }
}
async function request(handler, path, { method = 'GET', data, headers = {} } = {}) {
  const req = new PassThrough();
  const all = { ...(data !== undefined ? { 'content-type': 'application/json' } : {}), ...headers };
  Object.assign(req, { method, url: path, headers: all, socket: { remoteAddress: '127.0.0.1' } });
  const res = new Response();
  const finished = new Promise(resolve => res.on('finish', resolve));
  req.end(data !== undefined ? JSON.stringify(data) : undefined);
  await handler(req, res);
  await finished;
  return { status: res.statusCode, headers: res.headers, text: res.output };
}
function fixture(t, origin = ORIGIN) {
  const store = new Store(':memory:');
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Admin','human','admin','admin',?)",
    Date.now(),
  );
  t.after(() => store.close());
  return {
    store,
    admin: store.principal('admin'),
    handler: createHandler(store, { origin, publicDir, secureCookies: origin.startsWith('https:') }),
  };
}

test('manifesto: /.well-known/startme.json dá 404 (GET e HEAD); o canônico segue; o Link só cita o novo', async t => {
  const f = fixture(t);
  const current = await request(f.handler, '/.well-known/smartme.json');
  assert.equal(current.status, 200);
  assert.match(current.headers.link, /\/\.well-known\/smartme\.json>; rel="service-desc"/);
  assert.doesNotMatch(current.headers.link, /startme/i);
  for (const method of ['GET', 'HEAD']) {
    const legacy = await request(f.handler, '/.well-known/startme.json', { method });
    assert.equal(legacy.status, 404, method);
    assert(!legacy.text.includes('"service"'), 'não é o manifesto');
  }
});

test('manifesto: sem os nomes antigos de campo (content_guard.startme_credentials, legacy_reference_type)', async t => {
  const f = fixture(t),
    manifest = JSON.parse((await request(f.handler, '/.well-known/smartme.json')).text);
  assert.equal(typeof manifest.content_guard.smartme_credentials, 'string');
  assert.equal(manifest.notifications.generic.cli.reference_type, 'smartme_event_reference');
  assert(!('startme_credentials' in manifest.content_guard));
  assert(!('legacy_reference_type' in manifest.notifications.generic.cli));
  assert.doesNotMatch(JSON.stringify(manifest), /startme/i);
});

test('cookie: o nome antigo não abre sessão; o login e a saída só falam do nome novo', async t => {
  for (const [origin, current, legacy] of [
    ['https://smartme.example', '__Host-smartme_session', '__Host-startme_session'],
    ['http://127.0.0.1:8787', 'smartme_session', 'startme_session'],
  ]) {
    const f = fixture(t, origin);
    const session = f.store.addSession(f.admin);
    const auth = cookie => ({ cookie, 'x-csrf-token': session.csrf, origin });
    assert.equal(
      (await request(f.handler, '/api/me', { headers: auth(`${legacy}=${session.token}`) })).status,
      401,
      `${origin}: o cookie antigo não abre sessão`,
    );
    assert.equal(
      (await request(f.handler, '/api/me', { headers: auth(`${current}=invalido; ${legacy}=${session.token}`) }))
        .status,
      401,
      `${origin}: nem ao lado de um novo inválido`,
    );
    assert.equal(
      (await request(f.handler, '/api/me', { headers: auth(`${current}=${session.token}`) })).status,
      200,
      `${origin}: o novo abre`,
    );
    // A saída apaga só o nome novo.
    const out = await request(f.handler, '/api/logout', {
      method: 'POST',
      headers: auth(`${current}=${session.token}; ${legacy}=${session.token}`),
    });
    assert.equal(out.status, 200, origin);
    const cleared = out.headers['set-cookie'];
    assert.equal(typeof cleared, 'string', 'um único Set-Cookie: ' + origin);
    assert(cleared.startsWith(`${current}=;`) && cleared.includes('Max-Age=0'), cleared);
    assert(!cleared.includes(legacy), cleared);
    // O login emite só o nome novo.
    f.store.run(
      'UPDATE principals SET password_hash=? WHERE id=?',
      await hashPassword('Senha suficientemente longa!'),
      'admin',
    );
    const login = await request(f.handler, '/api/login', {
      method: 'POST',
      data: { username: 'admin', password: 'Senha suficientemente longa!' },
    });
    assert.equal(login.status, 200, origin);
    assert(login.headers['set-cookie'].startsWith(current + '='));
    assert(!login.headers['set-cookie'].includes(legacy));
  }
});

// ---------------------------------------------------------------------------------------------
// Conector: nada de ~/.startme, manifesto antigo, entradas MCP antigas nem script com o nome antigo.

test('conector: identidade só em ~/.startme/clients não é achada (HOME temporário); --state-dir segue valendo', t => {
  const home = syncDirectory(t);
  mkdirSync(join(home, '.startme/clients'), { recursive: true });
  writeFileSync(join(home, '.startme/clients/herdada.json'), '{}\n', { mode: 0o600 });
  assert.equal(identityStatePath({}, 'herdada', home), join(home, '.smartme/clients/herdada.json'));
  assert.equal(identityStatePath({ 'state-dir': join(home, 'x') }, 'herdada', home), join(home, 'x/herdada.json'));
  const status = spawnSync(
    process.execPath,
    [join(root, 'public/client.mjs'), 'status', '--identity', 'herdada', '--json'],
    { env: { PATH: '/nao/existe', HOME: home }, encoding: 'utf8', timeout: 20000 },
  );
  assert.equal(status.status, 1, status.stdout + status.stderr);
  assert.match(status.stdout + status.stderr, /ENOENT/);
  assert.equal(readFileSync(join(home, '.startme/clients/herdada.json'), 'utf8'), '{}\n', 'nada lido nem trocado');
  assert(!existsSync(join(home, '.smartme')), 'nada copiado para ~/.smartme');
});

test('conector: servidor que dá 404 no manifesto novo não é consultado pelo nome antigo', async () => {
  const manifest = {
    language: 'en',
    notifications: { delivery_ledger_implemented: true, protocol_versions: [1, 2, 3] },
  };
  const asked = [];
  const request = async (_state, path) => {
    asked.push(path);
    if (path === '/.well-known/startme.json') return manifest;
    throw Object.assign(new Error('HTTP 404'), { status: 404 });
  };
  assert.equal(await ledgerAnnounced({}, { request }), null);
  assert.equal(await manifestLanguage('https://smartme.example', { request }), null);
  assert.deepEqual(asked, ['/.well-known/smartme.json', '/.well-known/smartme.json']);
});

test('conector: install-on-demand não troca nem remove a entrada MCP startme, e o Codex não avisa da skill antiga', t => {
  const dir = syncDirectory(t),
    file = join(dir, '.claude.json'),
    script = '/caminho/novo/smartme-connect.mjs',
    node = '/usr/bin/node';
  const old = {
    command: node,
    args: ['/home/u/.startme/bin/startme-connect.mjs', 'serve', '--on-demand', '--channel'],
  };
  writeFileSync(file, JSON.stringify({ mcpServers: { startme: old } }), { mode: 0o600 });
  const logs = [];
  installOnDemand(
    { 'config-file': file, name: 'perfil', url: 'https://smartme.example' },
    { script, node, log: line => logs.push(line) },
  );
  const after = JSON.parse(readFileSync(file, 'utf8')).mcpServers;
  assert.deepEqual(Object.keys(after).sort(), ['smartme', 'startme']);
  assert.deepEqual(after.startme, old, 'a entrada antiga fica como estava');
  assert(!/startme/i.test(logs.join('\n')), logs.join('\n'));
  // O Codex: a skill antiga, sozinha, não gera aviso.
  const codexHome = join(dir, 'codex');
  mkdirSync(join(codexHome, 'skills/startme'), { recursive: true });
  writeFileSync(join(codexHome, 'skills/startme/SKILL.md'), 'skill do 1.37\n');
  const codexLogs = [];
  installCodexOnDemand(
    { url: 'https://smartme.example', 'codex-home': codexHome },
    { script, node, log: line => codexLogs.push(line), register: () => ({ status: 0 }), home: dir, env: {} },
  );
  assert(!/startme/i.test(codexLogs.join('\n')), codexLogs.join('\n'));
});

test('conector: rodando como startme-connect.mjs o modo sob demanda do Codex oferece só smartme_tools e smartme_call', async t => {
  const dir = syncDirectory(t),
    script = join(dir, 'startme-connect.mjs'),
    home = join(dir, 'home');
  mkdirSync(home);
  cpSync(join(root, 'public/client.mjs'), script);
  const lines =
    [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'teste', version: '1' } },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ]
      .map(line => JSON.stringify(line))
      .join('\n') + '\n';
  const out = await run(
    script,
    ['serve', '--on-demand', '--client', 'codex', '--url', ORIGIN, '--project', dir],
    { HOME: home, PATH: '/nao/existe' },
    { input: lines },
  );
  assert.equal(out.code, 0, out.stderr);
  const answers = out.stdout
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
  const names = answers.find(answer => answer.id === 2).result.tools.map(tool => tool.name);
  assert.deepEqual([...names].sort(), ['connect', 'connection_status', 'disconnect', 'smartme_call', 'smartme_tools']);
  assert(!names.some(name => name.startsWith('startme_')), names.join(' '));
  assert(!out.stdout.includes('startme_'), 'nem nas descrições nem nas instruções');
});

// ---------------------------------------------------------------------------------------------
// Implantação: o render só lê deploy/smartme.env, com chaves SMARTME_*.

test('render: sem deploy/smartme.env recusa, mesmo com um deploy/startme.env ao lado; STARTME_* é variável desconhecida', t => {
  const dir = syncDirectory(t);
  cpSync(join(root, 'deploy'), join(dir, 'deploy'), { recursive: true, filter: source => !/\.env$/.test(source) });
  cpSync(join(root, 'src'), join(dir, 'src'), { recursive: true });
  const example = readFileSync(join(root, 'deploy/smartme.env.example'), 'utf8');
  writeFileSync(join(dir, 'deploy/startme.env'), example.replaceAll('SMARTME_', 'STARTME_'), { mode: 0o600 });
  const output = join(dir, 'saida');
  const out = spawnSync(process.execPath, [join(dir, 'deploy/render.mjs'), '--output', output, '--no-host-check'], {
    env: cleanEnv(),
    encoding: 'utf8',
  });
  assert.equal(out.status, 1, out.stderr);
  assert.match(out.stderr, /não foi possível ler .*deploy\/smartme\.env \(ENOENT\)/);
  assert.equal(existsSync(output), false, 'nada gravado');
  // Dado o arquivo antigo explicitamente, as chaves STARTME_* não existem para o render.
  assert.throws(
    () => parseEnvFile('STARTME_ROOT=/x\n', 'teste'),
    error => error instanceof RenderError && /variável desconhecida STARTME_ROOT/.test(error.message),
  );
});

// ---------------------------------------------------------------------------------------------
// Backups: NÃO é legado. Os três formatos restauram e conferem para sempre (segurança de dados).

const formats = [
  { format: 'smartme-backup/1', file: 'smartme.sqlite' },
  { format: 'startme-backup/1', file: 'startme.sqlite' },
  { format: 'dots-backup/1', file: 'dots.sqlite' },
];

// Regrava um backup como o formato de outra geração o gravava (nome da base e manifesto).
async function asFormat(backup, { format, file }) {
  const manifestFile = join(backup, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  const from = manifest.database.file;
  if (from !== file) await rename(join(backup, from), join(backup, file));
  manifest.format = format;
  manifest.database.file = file;
  manifest.files = manifest.files.map(item => (item.path === from ? { ...item, path: file } : item));
  await writeFile(manifestFile, JSON.stringify(manifest), { mode: 0o600 });
  return manifest;
}

async function sourceTree(directory) {
  const database = join(directory, 'smartme.sqlite');
  await mkdir(join(directory, 'files', 'blobs'), { recursive: true, mode: 0o700 });
  new Store(database, { log: null }).close();
  return { database, filesDirectory: join(directory, 'files'), socket: join(directory, 'sem-servico.sock') };
}

test('backup novo grava smartme-backup/1 com smartme.sqlite', async t => {
  const directory = await scratch(t);
  const source = await sourceTree(directory);
  const { directory: backup, manifest } = await runBackup({ ...source, destination: join(directory, 'backups') });
  assert.equal(manifest.format, 'smartme-backup/1');
  assert.equal(manifest.database.file, 'smartme.sqlite');
  assert(existsSync(join(backup, 'smartme.sqlite')) && !existsSync(join(backup, 'startme.sqlite')));
  assert.deepEqual((await restoreCheck(backup)).problems, []);
});

for (const { format, file } of formats) {
  test(`restore-check confere o backup ${format} (${file}) e só aceita o nome do próprio formato`, async t => {
    const directory = await scratch(t);
    const source = await sourceTree(directory);
    const { directory: backup } = await runBackup({ ...source, destination: join(directory, 'backups') });
    const manifest = await asFormat(backup, { format, file });
    const result = await restoreCheck(backup);
    assert.deepEqual(result.problems, []);
    assert.equal(result.summary.files, manifest.files.length);
    // O nome de uma geração só vale no formato dela.
    for (const other of formats.filter(item => item.format !== format)) {
      await writeFile(join(backup, 'manifest.json'), JSON.stringify({ ...manifest, format: other.format }), {
        mode: 0o600,
      });
      assert.match(
        (await restoreCheck(backup)).problems.join('; '),
        new RegExp(`${other.file.replace('.', '\\.')} não pôde ser restaurado`),
      );
    }
    await writeFile(join(backup, 'manifest.json'), JSON.stringify({ ...manifest, format: 'outro/1' }), { mode: 0o600 });
    await assert.rejects(restoreCheck(backup), /Formato de manifesto desconhecido/);
  });
}

test('listagem e retenção independem do formato; o CLI do restore-check confere o mais recente de qualquer geração', async t => {
  const directory = await scratch(t);
  const source = await sourceTree(directory);
  const destination = join(directory, 'backups');
  const made = [];
  for (let second = 0; second < 3; second++)
    made.push(
      (await runBackup({ ...source, destination, keep: 5, now: new Date(Date.UTC(2026, 11, 1, 10, 0, second)) }))
        .directory,
    );
  // O mais antigo no formato da 1.13, o do meio no da 1.14 a 1.37, o mais novo no atual.
  await asFormat(made[0], formats[2]);
  await asFormat(made[1], formats[1]);
  assert.deepEqual(await listBackups(destination), made.map(path => path.split('/').pop()).reverse());
  for (const backup of made) assert.deepEqual((await restoreCheck(backup)).problems, [], backup);
  const cli = join(root, 'scripts/restore-check.mjs');
  const newest = await run(cli, [], { SMARTME_BACKUP_DIR: destination });
  assert.equal(newest.code, 0, newest.stderr);
  assert.match(newest.stdout, new RegExp(made[2].split('/').pop()));
  // Escolher o mais antigo (dots-backup/1) e o do meio (startme-backup/1) pelo caminho também passa.
  for (const backup of [made[0], made[1]]) {
    const chosen = await run(cli, [backup]);
    assert.equal(chosen.code, 0, chosen.stderr);
  }
  // Um backup novo com retenção 2 poda os mais antigos, qualquer que seja o formato deles.
  const fourth = await runBackup({ ...source, destination, keep: 2, now: new Date(Date.UTC(2026, 11, 1, 10, 0, 3)) });
  assert.deepEqual(fourth.removed.sort(), [made[0], made[1]].map(path => path.split('/').pop()).sort());
  assert.deepEqual(
    await listBackups(destination),
    [fourth.directory, made[2]].map(path => path.split('/').pop()),
  );
  assert.deepEqual((await restoreCheck(made[2])).problems, []);
});
