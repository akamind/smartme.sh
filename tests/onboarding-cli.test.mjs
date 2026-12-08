import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  readdirSync,
  statSync,
  existsSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createContext, runInContext } from 'node:vm';
import { Store } from '../src/store.mjs';
import { setup, status, statePath, readState } from '../public/client.mjs';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'smartme-onboarding-'));
  const store = new Store(':memory:');
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',1)");
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const admin = store.principal('admin'),
    calls = [],
    logs = [];
  const dependencies = {
    log: line => logs.push(line),
    wait: async () => assert.fail('O fluxo curto não pode aguardar aprovação'),
    register: () => assert.fail('O fluxo curto não pode instalar MCP'),
    request: async (state, path, options = {}) => {
      calls.push({ path, method: options.method ?? 'GET', token: state.token });
      const out =
        path === '/api/join'
          ? store.requestJoin(state.token, options.data)
          : path === '/api/join/status'
            ? store.joinStatus(state.token)
            : assert.fail('Endpoint inesperado: ' + path);
      // Não copiar campos extras, mesmo quando o servidor os inclui por engano.
      return { ...out, token: state.token, debug: { authorization: state.token } };
    },
  };
  const options = {
    client: 'codex',
    name: 'Minha sessão',
    identity: 'sessao-teste',
    url: 'https://smartme.example.test',
    'state-dir': directory,
    'no-wait': true,
    json: true,
  };
  return { directory, store, admin, calls, logs, dependencies, options };
}
function noSecrets(output, token) {
  assert(!JSON.stringify(output).includes(token), 'A saída não pode conter a credencial');
  assert(!JSON.stringify(output).includes('authorization'));
}

test('pedido curto termina pending sem espera/instalação, em JSON privado e idempotente', async t => {
  const f = fixture(t),
    first = await setup(f.options, f.dependencies);
  const file = statePath(f.directory, f.options.identity),
    saved = readState(file);
  assert.equal(first.status, 'pending');
  assert.equal(first.state_file, file);
  assert.match(first.verification_code, /^[0-9A-F]{5}-[0-9A-F]{5}$/);
  assert.deepEqual(JSON.parse(f.logs[0]), first);
  assert.equal(f.logs.length, 1);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const again = await setup({ ...f.options, name: 'Nome ignorado ao retomar' }, f.dependencies);
  assert.deepEqual(again, first);
  assert.equal(readState(file).token, saved.token);
  assert.equal(f.store.listJoins(f.admin).length, 1);
  assert.deepEqual(
    f.calls.map(c => [c.path, c.method]),
    [
      ['/api/join', 'POST'],
      ['/api/join', 'POST'],
    ],
  );
  noSecrets({ first, again, logs: f.logs }, saved.token);
});

test('status consulta o mesmo pedido pending/approved/revoked sem criar identidade', async t => {
  const f = fixture(t),
    pending = await setup(f.options, f.dependencies),
    saved = readState(pending.state_file);
  const options = { identity: f.options.identity, 'state-dir': f.directory, json: true };
  assert.equal((await status(options, f.dependencies)).status, 'pending');
  const approved = f.store.decideJoin(f.admin, f.store.listJoins(f.admin)[0].id, { action: 'approve' });
  const result = await status({ 'state-file': pending.state_file, json: true }, f.dependencies);
  assert.equal(result.status, 'approved');
  assert.equal(result.participant_id, approved.participant.id);
  f.store.updatePrincipal(f.admin, approved.participant.id, { enabled: false });
  assert.equal((await status(options, f.dependencies)).status, 'revoked');
  assert.equal(f.store.all('SELECT * FROM join_requests').length, 1);
  assert.deepEqual(
    f.calls.map(c => c.path),
    ['/api/join', '/api/join/status', '/api/join/status', '/api/join/status'],
  );
  assert(f.calls.every(c => c.token === saved.token));
  noSecrets(f.logs, saved.token);
});

test('pedido recusado é consultável e não ganha credencial nova ao retomar', async t => {
  const f = fixture(t),
    pending = await setup(f.options, f.dependencies),
    saved = readState(pending.state_file);
  f.store.decideJoin(f.admin, f.store.listJoins(f.admin)[0].id, { action: 'reject' });
  assert.equal((await status({ 'state-file': pending.state_file, json: true }, f.dependencies)).status, 'rejected');
  assert.equal((await setup(f.options, f.dependencies)).status, 'rejected');
  await assert.rejects(
    () => setup({ 'state-file': pending.state_file, 'no-install': true }, f.dependencies),
    /Conexão rejected/,
  );
  assert.equal(f.store.all('SELECT * FROM join_requests').length, 1);
  assert.equal(readState(pending.state_file).token, saved.token);
  noSecrets(f.logs, saved.token);
});

test('aprovação imediata também não instala no pedido curto; retomada usa cliente e arquivo originais', async t => {
  const f = fixture(t),
    request = f.dependencies.request;
  f.dependencies.request = async (state, path, options) => {
    let out = await request(state, path, options);
    if (out.status === 'pending') {
      f.store.decideJoin(f.admin, out.id, { action: 'approve' });
      out = { ...f.store.joinStatus(state.token), token: state.token };
    }
    return out;
  };
  const approved = await setup(f.options, f.dependencies),
    saved = readState(approved.state_file);
  assert.equal(approved.status, 'approved');
  await setup({ 'state-file': approved.state_file, 'no-install': true }, f.dependencies);
  assert(
    f.logs.some(line => line.includes('[mcp_servers.')),
    'A retomada deve preservar o cliente Codex',
  );
  assert.equal(f.store.all('SELECT * FROM join_requests').length, 1);
  assert.equal(readState(approved.state_file).token, saved.token);
  noSecrets(f.logs, saved.token);
});

test('enroll-only legado ainda aguarda aprovação e retorna estado interno sem imprimir token', async t => {
  const f = fixture(t);
  let waits = 0;
  const enrolled = await setup(
    { ...f.options, json: false, 'no-wait': false, 'enroll-only': true },
    {
      ...f.dependencies,
      wait: async () => {
        waits++;
        f.store.decideJoin(f.admin, f.store.listJoins(f.admin)[0].id, { action: 'approve' });
      },
    },
  );
  assert.equal(waits, 1);
  assert.equal(enrolled.state.token, readState(enrolled.file).token);
  assert.equal(enrolled.participant_id, f.store.authenticateToken(enrolled.state.token).id);
  noSecrets(f.logs, enrolled.state.token);
});

test('status sem identidade existente falha sem criar arquivo ou pedido; setup JSON exige modo curto', async t => {
  const f = fixture(t);
  await assert.rejects(() => status({ json: true }, f.dependencies), /--identity ou --state-file/);
  await assert.rejects(() => status({ identity: 'nao-existe', 'state-dir': f.directory, json: true }, f.dependencies), {
    code: 'ENOENT',
  });
  await assert.rejects(() => setup({ ...f.options, 'no-wait': false }, f.dependencies), /--json com --no-wait/);
  assert.deepEqual(readdirSync(f.directory), []);
  assert.deepEqual(f.calls, []);
});

test('CLI real sem terminal devolve código antes de aprovação, aceita status e nunca instala no modo curto', t => {
  const directory = mkdtempSync(join(tmpdir(), 'smartme-onboarding-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const mock = join(directory, 'fetch-fixture.mjs'),
    record = join(directory, 'requests.jsonl'),
    bin = join(directory, 'bin'),
    marker = join(directory, 'installed');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'codex'),
    '#!' +
      process.execPath +
      '\nimport {writeFileSync} from "node:fs";writeFileSync(process.env.SMARTME_FIXTURE_INSTALL_MARKER,"installed");\n',
    { mode: 0o700 },
  );
  writeFileSync(
    mock,
    `import {appendFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
globalThis.fetch=async (input,options)=>{
  const url=new URL(input);
  if(url.origin!=='https://smartme.example.test' || !['/api/join','/api/join/status'].includes(url.pathname))throw new Error('A fixture recusou rede inesperada');
  appendFileSync(process.env.SMARTME_FIXTURE_RECORD,JSON.stringify({path:url.pathname,method:options.method,credential_hash:createHash('sha256').update(options.headers.Authorization).digest('hex')})+'\\n');
  const status=process.env.SMARTME_FIXTURE_STATUS;
  return new Response(JSON.stringify({status,verification_code:'ABCDE-12345',participant_id:status==='approved'?'fixture-participant':undefined,token:options.headers.Authorization}),{status:200});
};\n`,
  );
  const script = fileURLToPath(new URL('../public/client.mjs', import.meta.url));
  const run = (args, apiStatus = 'pending') =>
    spawnSync(process.execPath, ['--import', mock, script, ...args], {
      encoding: 'utf8',
      timeout: 5000,
      env: {
        ...process.env,
        PATH: bin,
        SMARTME_FIXTURE_RECORD: record,
        SMARTME_FIXTURE_STATUS: apiStatus,
        SMARTME_FIXTURE_INSTALL_MARKER: marker,
      },
    });
  const base = ['--identity', 'cli-sessao', '--state-dir', directory];
  const pending = run([
    'setup',
    '--url',
    'https://smartme.example.test',
    '--client',
    'codex',
    '--name',
    'CLI sem terminal',
    ...base,
    '--no-wait',
    '--json',
  ]);
  assert.equal(pending.error, undefined);
  assert.equal(pending.status, 0, pending.stderr);
  assert.equal(pending.stderr, '');
  const out = JSON.parse(pending.stdout),
    saved = readState(out.state_file);
  assert.equal(out.status, 'pending');
  assert.equal(out.verification_code, 'ABCDE-12345');
  const approved = run(['status', ...base, '--json'], 'approved');
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(JSON.parse(approved.stdout).status, 'approved');
  const rejected = run(['status', '--state-file', out.state_file, '--json'], 'rejected');
  assert.equal(rejected.status, 0, rejected.stderr);
  assert.equal(JSON.parse(rejected.stdout).status, 'rejected');
  const repeat = run(['setup', '--state-file', out.state_file, '--no-wait', '--json'], 'approved');
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.equal(JSON.parse(repeat.stdout).status, 'approved');
  const legacy = run(['setup', ...base, '--enroll-only'], 'approved');
  assert.equal(legacy.status, 0, legacy.stderr);
  assert(!legacy.stdout.includes('[mcp_servers.'));
  const requests = readFileSync(record, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(
    requests.map(c => c.path),
    ['/api/join', '/api/join/status', '/api/join/status', '/api/join', '/api/join'],
  );
  assert(requests.every(c => c.credential_hash === requests[0].credential_hash));
  assert.equal(readState(out.state_file).token, saved.token);
  assert.equal(existsSync(marker), false);
  noSecrets(
    [pending.stdout, pending.stderr, approved.stdout, rejected.stdout, repeat.stdout, legacy.stdout],
    saved.token,
  );
  const error = run(['status', '--state-file', join(directory, 'missing.json'), '--json']);
  assert.equal(error.status, 1);
  assert.equal(error.stdout, '');
  assert.match(JSON.parse(error.stderr).error, /ENOENT/);
});

test('página gera pedido curto e consulta/retomada para a mesma identidade com quoting de nomes', () => {
  const elements = new Map();
  const getElement = id => {
    if (!elements.has(id)) elements.set(id, { value: '', addEventListener() {} });
    return elements.get(id);
  };
  getElement('setup-client').value = 'codex';
  getElement('setup-name').value = "Codex ' teste";
  // 1.17: o connect.js registra os textos no catálogo (public/i18n.js, carregado antes, como na página)
  // e traduz a página estática, que aqui não tem nós data-i18n.
  const context = createContext({
    document: { getElementById: getElement, querySelectorAll: () => [] },
    crypto: { randomUUID: () => '12345678-1234-1234-1234-123456789abc' },
    location: { origin: 'https://smartme.example.test' },
  });
  runInContext(readFileSync(new URL('../public/i18n.js', import.meta.url), 'utf8'), context);
  runInContext(readFileSync(new URL('../public/connect.js', import.meta.url), 'utf8'), context);
  const request = getElement('setup-command').value,
    query = getElement('status-command').value,
    resume = getElement('resume-command').value;
  assert(request.includes('--no-wait --json --no-install'));
  assert(request.includes("'\"'\"'"));
  for (const command of [request, query, resume])
    assert(command.includes("--identity 'session-12345678-1234-1234-1234-123456789abc'"));
  assert(query.includes(' status '));
  assert(resume.includes(' setup '));
  assert(resume.includes('--no-install'));
});
