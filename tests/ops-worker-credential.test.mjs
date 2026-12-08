import test from 'node:test';
import { copyWorkerFiles } from './worker-files.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const exists = path =>
  access(path).then(
    () => true,
    () => false,
  );

// Servidor MCP mínimo no socket Unix: registra o bearer de cada chamada.
async function fixture(t, { refuse = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'smartme-ops-credential-'));
  await mkdir(join(directory, 'scripts'));
  await mkdir(join(directory, 'src'));
  await copyWorkerFiles(directory);
  const seen = [],
    published = [],
    claims = [],
    leases = [];
  let claimed = false;
  const results = {
    whoami: () => ({ provider: 'claude', kind: 'agent', enabled: true, name: 'Claude de teste' }),
    claim_turn: args => {
      claims.push(args);
      if (claimed) return { turn: null };
      claimed = true;
      return {
        turn: {
          id: 'turno-1',
          token: 'licenca',
          room_id: 'sala',
          expires_at: Date.now() + 60000,
          request_message_id: 1,
        },
        room: { free_sending: false },
        other_agents: [],
        messages: [],
      };
    },
    turn_status: args => (leases.push(args.turn_token), { active: true }),
    send_message: args => (published.push(args.body), leases.push(args.turn_token), { id: 1 }),
    fail_turn: () => ({ failed: true }),
  };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      seen.push(req.headers.authorization);
      if (refuse) {
        res.writeHead(401).end();
        return;
      }
      const { id, method, params } = JSON.parse(body);
      // Servidor sem o campo license no schema de claim_turn (anterior à 1.13): o worker fica no token.
      const result =
        method === 'tools/list'
          ? { tools: [{ name: 'claim_turn', inputSchema: { type: 'object', properties: {} } }] }
          : { structuredContent: results[params.name](params.arguments) };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
  const socket = join(directory, 'smartme.sock');
  await new Promise(resolve => server.listen(socket, resolve));
  const report = join(directory, 'cli-env.json'),
    cli = join(directory, 'fake-claude.mjs');
  await writeFile(
    cli,
    '#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\n' +
      `writeFileSync(${JSON.stringify(report)}, JSON.stringify(Object.keys(process.env)));\n` +
      'process.stdin.resume();process.stdin.on("end",()=>{console.log(JSON.stringify({structured_output:' +
      '{body:"resposta",kind:"conclusion",requires_response:false,recipient_id:null}}));});\n',
    { mode: 0o700 },
  );
  const children = [];
  const launch = env => {
    const base = {
      SMARTME_PROVIDER: 'claude',
      SMARTME_SOCKET: socket,
      SMARTME_ORIGIN: 'https://smartme.example.test',
      SMARTME_CLAUDE_BIN: cli,
    };
    const child = spawn(process.execPath, [join(directory, 'scripts/agent-worker.mjs')], {
      env: {
        PATH: process.env.PATH,
        ...base,
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const result = { child, stdout: '', stderr: '' };
    child.stdout.on('data', chunk => (result.stdout += chunk));
    child.stderr.on('data', chunk => (result.stderr += chunk));
    result.done = new Promise(resolve => child.once('exit', code => resolve(code)));
    children.push(result);
    return result;
  };
  t.after(async () => {
    for (const { child, done } of children)
      if (child.exitCode === null) {
        child.kill('SIGKILL');
        await done;
      }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const token = async (name, value) => {
    const path = join(directory, name);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, value + '\n', { mode: 0o600 });
    return path;
  };
  return { directory, seen, published, claims, leases, report, launch, token };
}

test('worker usa $CREDENTIALS_DIRECTORY/token antes de SMARTME_TOKEN_FILE e não o repassa ao CLI', async t => {
  const f = await fixture(t);
  await f.token('credenciais/token', 'token-da-credencial');
  const file = await f.token('arquivo.token', 'token-do-arquivo');
  // Um resto do ambiente da 1.37 (STARTME_*, com valor diferente do SMARTME_*) não vale e também não chega ao CLI.
  const worker = f.launch({
    CREDENTIALS_DIRECTORY: join(f.directory, 'credenciais'),
    SMARTME_TOKEN_FILE: file,
    STARTME_ORIGIN: 'https://resto-antigo.example.test',
    STARTME_TOKEN_FILE: join(f.directory, 'resto-antigo.token'),
  });
  for (let i = 0; i < 250 && !f.published.length; i++) await wait(20);
  assert.deepEqual(f.published, ['resposta'], worker.stderr);
  // Sem license no schema, o claim segue sem o campo e os envios levam o token.
  assert.deepEqual(f.claims[0], {});
  assert(f.leases.length >= 2 && f.leases.every(lease => lease === 'licenca'));
  assert(f.seen.length >= 3);
  assert(f.seen.every(header => header === 'Bearer token-da-credencial'));
  const cliEnv = JSON.parse(await readFile(f.report, 'utf8'));
  assert(!cliEnv.includes('CREDENTIALS_DIRECTORY'));
  assert(!cliEnv.some(key => key.startsWith('SMARTME_') || key.startsWith('STARTME_')), cliEnv.join(' '));
  assert(!worker.stderr.includes('deprecated_env') && !worker.stderr.includes('STARTME_'), worker.stderr);
  worker.child.kill('SIGTERM');
  assert.equal(await worker.done, 0);
  assert(!worker.stdout.includes('token-da-credencial') && !worker.stderr.includes('token-da-credencial'));
});

test('sem token no diretório de credenciais, cai para SMARTME_TOKEN_FILE e depois para private/', async t => {
  const f = await fixture(t, { refuse: true });
  await mkdir(join(f.directory, 'credenciais-vazias'));
  const file = await f.token('arquivo.token', 'token-do-arquivo');
  const viaFile = f.launch({
    CREDENTIALS_DIRECTORY: join(f.directory, 'credenciais-vazias'),
    SMARTME_TOKEN_FILE: file,
  });
  assert.equal(await viaFile.done, 78);
  assert.deepEqual(f.seen, ['Bearer token-do-arquivo']);
  await f.token('private/claude-01.token', 'token-legado');
  const legacy = f.launch({});
  assert.equal(await legacy.done, 78);
  assert.deepEqual(f.seen, ['Bearer token-do-arquivo', 'Bearer token-legado']);
  assert(!(await exists(f.report)), 'credencial recusada não chega ao CLI');
});
