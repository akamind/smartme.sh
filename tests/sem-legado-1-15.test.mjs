// 1.15.0: o nome anterior (Dots, até a 1.13) não é mais lido. DOTS_* e deploy/dots.env não valem, o
// manifesto antigo dá 404, o cookie antigo não abre sessão, e uma base só com o nome antigo faz o
// processo recusar subir (78) em vez de criar uma vazia. Fica, por segurança de dados, a restauração
// dos backups feitos antes da 1.14 (dots-backup/1).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, EX_CONFIG } from '../src/config.mjs';
import { existsSync } from 'node:fs';
import { resolveDatabase } from '../src/env.mjs';
import { createHandler } from '../src/http.mjs';
import { RenderError, parseEnvFile } from '../deploy/render.mjs';
import { Store } from '../src/store.mjs';
import { runBackup } from '../scripts/backup.mjs';
import { restoreCheck } from '../scripts/restore-check.mjs';

const root = new URL('../', import.meta.url).pathname;

function run(script, args = [], env = {}) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('SMARTME_') && !key.startsWith('DOTS_')),
  );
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
  const directory = await mkdtemp(join(tmpdir(), 'smartme-env-legacy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('base: só data/dots.sqlite (sem smartme.sqlite) recusa com ConfigError; nunca escolhe a antiga', () => {
  const base = '/raiz';
  const only =
    (...names) =>
    path =>
      names.some(name => path === join(base, 'data', name));
  assert.equal(
    resolveDatabase({ SMARTME_DATABASE: '/x/b.sqlite' }, base, { exists: only('dots.sqlite') }),
    '/x/b.sqlite',
  );
  assert.equal(
    resolveDatabase({}, base, { exists: only('smartme.sqlite', 'dots.sqlite') }),
    '/raiz/data/smartme.sqlite',
  );
  assert.equal(resolveDatabase({}, base, { exists: only() }), '/raiz/data/smartme.sqlite');
  assert.throws(
    () => resolveDatabase({}, base, { exists: only('dots.sqlite') }),
    error =>
      error instanceof ConfigError && /renomeie a base/.test(error.message) && /Nada foi criado/.test(error.message),
  );
  assert.equal(
    resolveDatabase({ DOTS_DATABASE: '/y/c.sqlite' }, base, { exists: only() }),
    '/raiz/data/smartme.sqlite',
  );
});

test('ponto de entrada com só data/dots.sqlite sai 78 e não cria base nenhuma', async t => {
  const directory = await scratch(t);
  await mkdir(join(directory, 'data'));
  await writeFile(join(directory, 'data', 'dots.sqlite'), 'base antiga');
  const script = join(directory, 'entrada.mjs');
  await writeFile(
    script,
    `import { databasePath } from ${JSON.stringify(new URL('../src/env.mjs', import.meta.url).href)};\n` +
      `import { Store } from ${JSON.stringify(new URL('../src/store.mjs', import.meta.url).href)};\n` +
      `new Store(databasePath(process.env, ${JSON.stringify(directory)})).close();\n`,
  );
  const out = await run(script);
  assert.equal(out.code, EX_CONFIG, out.stderr);
  assert.match(out.stderr, /data\/dots\.sqlite, sem smartme\.sqlite/);
  assert.equal(existsSync(join(directory, 'data', 'smartme.sqlite')), false, 'nenhuma base vazia');
  assert.equal(await readFile(join(directory, 'data', 'dots.sqlite'), 'utf8'), 'base antiga');
  const server = await readFile(new URL('../server.mjs', import.meta.url), 'utf8');
  // 1.26: o caminho fica numa constante, que a linha de métricas também usa para o tamanho do WAL.
  assert.match(server, /const databaseFile = databasePath\(process\.env, root\);/, 'o servidor usa a mesma resolução');
  assert.match(server, /new Store\(databaseFile,/, 'e abre a base por ela');
});

test('DOTS_* não vale mais: server.mjs só com DOTS_ORIGIN sai 78 pedindo SMARTME_ORIGIN', async t => {
  const directory = await scratch(t);
  const out = await run(join(root, 'server.mjs'), [], {
    DOTS_ORIGIN: 'https://smartme.example.test',
    SMARTME_DATABASE: join(directory, 'base.sqlite'),
  });
  assert.equal(out.code, EX_CONFIG, out.stderr);
  assert.match(out.stderr, /Defina SMARTME_ORIGIN/);
  assert.equal(existsSync(join(directory, 'base.sqlite')), false);
  assert.throws(
    () => parseEnvFile('DOTS_ROOT=/x\n', 'teste'),
    error => error instanceof RenderError && /variável desconhecida DOTS_ROOT/.test(error.message),
  );
});

test('HTTP: /.well-known/dots.json dá 404 e o cookie antigo não abre sessão', async t => {
  const store = new Store(':memory:', { log: null });
  t.after(() => store.close());
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Admin','human','admin','admin',?)",
    Date.now(),
  );
  const session = store.addSession(store.principal('admin'));
  const handler = createHandler(store, {
    origin: 'https://smartme.example',
    publicDir: new URL('../public', import.meta.url).pathname,
  });
  const request = async (url, headers = {}) => {
    const { PassThrough, Writable } = await import('node:stream');
    const req = Object.assign(new PassThrough(), {
      method: 'GET',
      url,
      headers,
      socket: { remoteAddress: '127.0.0.1' },
    });
    let status = 200;
    const res = Object.assign(new Writable({ write: (_c, _e, cb) => cb() }), {
      setHeader() {},
      writeHead(code) {
        status = code;
        return this;
      },
    });
    const done = new Promise(resolve => res.on('finish', resolve));
    req.end();
    await handler(req, res);
    await done;
    return status;
  };
  assert.equal(await request('/.well-known/smartme.json'), 200);
  assert.equal(await request('/.well-known/dots.json'), 404);
  assert.equal(
    await request('/api/me', { cookie: `__Host-dots_session=${session.token}`, 'x-csrf-token': session.csrf }),
    401,
  );
  assert.equal(
    await request('/api/me', { cookie: `__Host-smartme_session=${session.token}`, 'x-csrf-token': session.csrf }),
    200,
  );
});

test('restore-check aceita o backup da 1.13 (dots-backup/1 com dots.sqlite) e recusa formato desconhecido', async t => {
  const directory = await scratch(t);
  const database = join(directory, 'smartme.sqlite');
  await mkdir(join(directory, 'files', 'blobs'), { recursive: true, mode: 0o700 });
  const store = new Store(database, { log: null });
  store.close();
  const { directory: backup } = await runBackup({
    database,
    filesDirectory: join(directory, 'files'),
    destination: join(directory, 'backups'),
    socket: join(directory, 'sem-servico.sock'),
  });
  assert.deepEqual((await restoreCheck(backup)).problems, []);
  // O mesmo backup como a 1.13 o gravava.
  const manifestFile = join(backup, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  await rename(join(backup, 'smartme.sqlite'), join(backup, 'dots.sqlite'));
  manifest.format = 'dots-backup/1';
  manifest.database.file = 'dots.sqlite';
  manifest.files = manifest.files.map(file =>
    file.path === 'smartme.sqlite' ? { ...file, path: 'dots.sqlite' } : file,
  );
  await writeFile(manifestFile, JSON.stringify(manifest), { mode: 0o600 });
  const legacy = await restoreCheck(backup);
  assert.deepEqual(legacy.problems, []);
  assert.equal(legacy.summary.files, manifest.files.length);
  // O nome antigo só vale no formato antigo, e vice-versa.
  await writeFile(manifestFile, JSON.stringify({ ...manifest, format: 'smartme-backup/1' }), { mode: 0o600 });
  assert.match((await restoreCheck(backup)).problems.join('; '), /smartme\.sqlite não pôde ser restaurado/);
  await writeFile(manifestFile, JSON.stringify({ ...manifest, format: 'outro/1' }), { mode: 0o600 });
  await assert.rejects(restoreCheck(backup), /Formato de manifesto desconhecido/);
});
