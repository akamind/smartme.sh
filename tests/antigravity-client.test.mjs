import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  existsSync,
  statSync,
  chmodSync,
  symlinkSync,
  linkSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createContext, runInContext } from 'node:vm';
import { setup, status, readState, connectionConfig, installAntigravityMcp } from '../public/client.mjs';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'smartme-antigravity-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const logs = [],
    calls = [];
  let approval = 'pending',
    waits = 0,
    registrations = 0;
  const request = async (state, path, options = {}) => {
    calls.push({ path, options, state: structuredClone(state) });
    assert(['/api/join', '/api/join/status'].includes(path));
    return {
      status: approval,
      verification_code: 'A1B2C-D3E4F',
      participant_id: approval === 'approved' ? 'agent-1' : undefined,
      token: state.token,
    };
  };
  const options = {
    url: 'https://smartme.example.test',
    client: 'antigravity',
    identity: 'ag-projeto',
    'state-dir': directory,
    name: 'Antigravity-projeto',
    'no-wait': true,
    json: true,
  };
  return {
    directory,
    logs,
    calls,
    options,
    dependencies: {
      request,
      log: line => logs.push(line),
      wait: async () => {
        waits++;
      },
      register: () => {
        registrations++;
      },
    },
    approve: () => {
      approval = 'approved';
    },
    get waits() {
      return waits;
    },
    get registrations() {
      return registrations;
    },
  };
}

test('Antigravity solicita identidade external curta e retoma a mesma credencial sem instalar ou hooks', async t => {
  const f = fixture(t),
    pending = await setup(f.options, f.dependencies),
    state = readState(pending.state_file);
  assert.equal(pending.status, 'pending');
  assert.equal(state.provider, 'external');
  assert.equal(state.client_kind, 'antigravity');
  assert.equal(f.waits, 0);
  assert.equal(f.registrations, 0);
  assert.equal(statSync(pending.state_file).mode & 0o777, 0o600);
  assert.equal(f.calls[0].options.data.client_kind, 'antigravity');
  assert.equal(f.calls[0].options.data.provider, 'external');
  f.approve();
  assert.equal((await status({ 'state-file': pending.state_file, json: true }, f.dependencies)).status, 'approved');
  const before = readdirSync(f.directory);
  await setup({ 'state-file': pending.state_file, 'no-install': true }, f.dependencies);
  assert.deepEqual(readdirSync(f.directory), before);
  assert.equal(f.registrations, 0);
  assert(f.calls.every(call => call.state.token === state.token));
  const output = f.logs.join('\n');
  assert(!output.includes(state.token));
  assert(output.includes('.gemini/config/mcp_config.json'));
  assert(output.includes('.agents/mcp_config.json'));
  assert(output.includes('Não foram instalados hooks'));
  assert(output.includes('"command"'));
  assert(output.includes('"serve"'));
});

test('instalação Antigravity é opt-in e setup curto nunca escreve MCP mesmo com --install', async t => {
  const f = fixture(t),
    configFile = join(f.directory, 'mcp_config.json');
  f.approve();
  const result = await setup({ ...f.options, install: true, 'config-file': configFile }, f.dependencies);
  assert(!existsSync(configFile));
  await setup({ 'state-file': result.state_file, install: true, 'config-file': configFile }, f.dependencies);
  const config = JSON.parse(readFileSync(configFile, 'utf8')),
    entry = config.mcpServers['smartme-ag-projeto'];
  assert.deepEqual(entry, connectionConfig('antigravity', result.state_file));
  assert(!Object.hasOwn(entry, 'type'));
  assert(!readFileSync(configFile, 'utf8').includes(readState(result.state_file).token));
  assert.equal(f.registrations, 0);
});

test('Antigravity recusa identidade de outro cliente e combinações inconsistentes antes da rede', async t => {
  const f = fixture(t);
  await assert.rejects(() => setup({ ...f.options, provider: 'claude' }, f.dependencies), /provider external/);
  await assert.rejects(
    () => setup({ ...f.options, install: true, 'no-install': true }, f.dependencies),
    /--install ou --no-install/,
  );
  assert.equal(f.calls.length, 0);
  const first = await setup({ ...f.options, client: 'codex' }, f.dependencies),
    count = f.calls.length;
  await assert.rejects(
    () => setup({ 'state-file': first.state_file, client: 'antigravity', 'no-wait': true, json: true }, f.dependencies),
    /identidade própria/,
  );
  assert.equal(f.calls.length, count);
});

test('instalador preserva MCPs e campos existentes, faz backup privado e é idempotente', t => {
  const f = fixture(t),
    configFile = join(f.directory, 'mcp_config.json'),
    transport = { command: process.execPath, args: ['/helper.mjs', 'serve', '--state-file', '/private/ag.json'] };
  const original =
    JSON.stringify(
      {
        otherField: { value: 1 },
        mcpServers: {
          existing: { serverUrl: 'https://example.test/mcp', headers: { Authorization: 'SECRET-EXISTING' } },
        },
      },
      null,
      2,
    ) + '\n';
  writeFileSync(configFile, original, { mode: 0o644 });
  const result = installAntigravityMcp('smartme-ag', transport, { configFile, log: line => f.logs.push(line) });
  assert.equal(result.changed, true);
  assert.equal(readFileSync(result.backup_file, 'utf8'), original);
  assert.equal(statSync(result.backup_file).mode & 0o777, 0o600);
  const next = JSON.parse(readFileSync(configFile, 'utf8'));
  assert.deepEqual(next.otherField, { value: 1 });
  assert.deepEqual(next.mcpServers.existing, JSON.parse(original).mcpServers.existing);
  assert.deepEqual(next.mcpServers['smartme-ag'], transport);
  assert.equal(statSync(configFile).mode & 0o777, 0o600);
  assert(!f.logs.join('\n').includes('SECRET-EXISTING'));
  const files = readdirSync(f.directory);
  assert.equal(installAntigravityMcp('smartme-ag', transport, { configFile, log: () => {} }).changed, false);
  assert.deepEqual(readdirSync(f.directory), files);
  assert.throws(
    () => installAntigravityMcp('smartme-ag', { ...transport, args: ['/other.mjs'] }, { configFile, log: () => {} }),
    /outro MCP/,
  );
  assert.deepEqual(JSON.parse(readFileSync(configFile, 'utf8')), next);
});

test('instalador recusa symlink, hardlink, diretório aberto e lock de outra instância sem alterar alvos', t => {
  for (const mode of ['symlink', 'hardlink', 'directory', 'unsafe', 'lock']) {
    const f = fixture(t),
      configFile = join(f.directory, 'mcp_config.json'),
      other = join(f.directory, 'other.json'),
      original = '{"mcpServers":{"keep":{"command":"keep"}}}\n';
    writeFileSync(other, original, { mode: 0o600 });
    if (mode === 'symlink') symlinkSync(other, configFile);
    if (mode === 'hardlink') linkSync(other, configFile);
    if (mode === 'directory') mkdirSync(configFile, { mode: 0o700 });
    if (mode === 'unsafe') chmodSync(f.directory, 0o777);
    if (mode === 'lock') writeFileSync(configFile + '.smartme-install.lock', 'outro dono', { mode: 0o600 });
    assert.throws(() => installAntigravityMcp('smartme', { command: 'node', args: [] }, { configFile, log: () => {} }));
    assert.equal(readFileSync(other, 'utf8'), original);
    if (mode === 'lock') assert.equal(readFileSync(configFile + '.smartme-install.lock', 'utf8'), 'outro dono');
    else assert(!existsSync(configFile + '.smartme-install.lock'));
  }
});

test('instalador detecta atualização concorrente existente ou primeira criação e preserva trabalho externo', t => {
  for (const existing of [false, true]) {
    const f = fixture(t),
      configFile = join(f.directory, 'mcp_config.json'),
      external = '{"mcpServers":{"newer":{"command":"other"}}}\n';
    if (existing) writeFileSync(configFile, '{"mcpServers":{}}\n', { mode: 0o600 });
    assert.throws(
      () =>
        installAntigravityMcp(
          'smartme',
          { command: 'node', args: [] },
          { configFile, log: () => {}, beforeCommit: () => writeFileSync(configFile, external, { mode: 0o600 }) },
        ),
      /mudou durante/,
    );
    assert.equal(readFileSync(configFile, 'utf8'), external);
    assert(!existsSync(configFile + '.smartme-install.lock'));
    assert(!readdirSync(f.directory).some(name => name.endsWith('.tmp') || name.includes('backup')));
  }
});

test('CLI real aceita antigravity e setup/status retornam código JSON sem terminal, espera ou conteúdo privado', t => {
  const f = fixture(t),
    mock = join(f.directory, 'transport.mjs');
  writeFileSync(
    mock,
    `globalThis.fetch=async(input,options)=>{
    const path=new URL(input).pathname;if(!['/api/join','/api/join/status'].includes(path))throw Error('unexpected');
    if(path==='/api/join'){const data=JSON.parse(options.body);if(data.provider!=='external'||data.client_kind!=='antigravity')throw Error('wrong-client');}
    return new Response(JSON.stringify({status:process.env.SMARTME_AG_TEST_STATUS??'pending',verification_code:'A1B2C-D3E4F',token:options.headers.Authorization}));
  };`,
  );
  const script = fileURLToPath(new URL('../public/client.mjs', import.meta.url)),
    stateFile = join(f.directory, 'cli.json');
  const run = (args, status = 'pending') =>
    spawnSync(process.execPath, ['--import', mock, script, ...args], {
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env, SMARTME_AG_TEST_STATUS: status },
    });
  const pending = run([
    'setup',
    '--url',
    'https://smartme.example.test',
    '--client',
    'antigravity',
    '--state-file',
    stateFile,
    '--name',
    'Antigravity-fixture',
    '--no-wait',
    '--json',
  ]);
  assert.equal(pending.status, 0, pending.stderr);
  assert.equal(pending.stderr, '');
  assert.equal(JSON.parse(pending.stdout).status, 'pending');
  const approved = run(['status', '--state-file', stateFile, '--json'], 'approved');
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(JSON.parse(approved.stdout).status, 'approved');
  const token = readState(stateFile).token;
  assert(!pending.stdout.includes(token));
  assert(!approved.stdout.includes(token));
  assert(!readdirSync(f.directory).some(name => name.includes('mcp') || name.includes('hook')));
});

test('onboarding visual gera Antigravity + associação explícita sem revelar IP automático ou instalar hooks', () => {
  const elements = new Map(),
    element = id => {
      if (!elements.has(id)) elements.set(id, { value: '', hidden: false, addEventListener() {} });
      return elements.get(id);
    };
  element('setup-client').value = 'antigravity';
  element('setup-name').value = "Antigravity ' projeto";
  element('setup-participant').value = '11111111-2222-4333-8444-555555555555';
  // 1.17: o connect.js registra os textos no catálogo (public/i18n.js, carregado antes, como na página)
  // e traduz a página estática, que aqui não tem nós data-i18n.
  const context = createContext({
    document: { getElementById: element, querySelectorAll: () => [] },
    crypto: { randomUUID: () => 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' },
    location: { origin: 'https://smartme.example.test' },
  });
  runInContext(readFileSync(new URL('../public/i18n.js', import.meta.url), 'utf8'), context);
  runInContext(readFileSync(new URL('../public/connect.js', import.meta.url), 'utf8'), context);
  const command = element('setup-command').value;
  assert(command.includes('--client antigravity'));
  assert(command.includes("--participant-id '11111111-2222-4333-8444-555555555555'"));
  assert(command.includes("'\"'\"'"));
  assert(command.includes('--no-wait --json --no-install'));
  assert.equal(element('antigravity-note').hidden, false);
  assert(!command.includes('--ip'));
  for (const id of ['setup-command', 'status-command', 'resume-command'])
    assert(element(id).value.includes('session-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'));
});
