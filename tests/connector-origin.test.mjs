// O conector não embute o servidor de uma instalação: onde cria uma identidade ou grava uma
// configuração, a origem vem de --url (sem ela, erro de uso com saída 64, antes de rede ou disco);
// uma identidade já cadastrada usa a origem gravada no arquivo de identidade.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import {
  createState,
  installLauncher,
  installOnDemand,
  launch,
  readState,
  serveOnDemand,
  setup,
  status,
} from '../public/client.mjs';
import { realHost } from './host-marks.mjs';

const client = fileURLToPath(new URL('../public/client.mjs', import.meta.url));
const ORIGIN = 'https://smartme.example';
const MESSAGE = 'Informe --url https://SEU-SMARTME, a origem HTTPS do seu smartme.sh.';
const usage = error => error.clientSafe === true && error.exitCode === 64 && error.message === MESSAGE;
const deps = { script: '/tmp/smartme-connect.mjs', node: '/usr/bin/node', log: () => {} };
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-origin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const run = args => spawnSync(process.execPath, [client, ...args], { encoding: 'utf8', input: '', timeout: 20000 });
// Alvos locais que cada comando confere antes de --url: perfil Claude e lançador executável.
function targets(t) {
  const dir = directory(t),
    config = join(dir, '.claude.json'),
    cli = join(dir, 'claude');
  writeFileSync(config, '{}\n', { mode: 0o600 });
  writeFileSync(cli, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  return { dir, config, cli, bin: join(dir, 'bin'), state: join(dir, 'clients') };
}

test('CLI: setup, launch, serve --on-demand e install-* sem --url saem 64 antes de rede ou disco', t => {
  const f = targets(t),
    commands = [
      ['setup', '--client', 'codex', '--name', 'Codex', '--identity', 'nova', '--state-dir', f.state, '--no-wait'],
      ['launch', '--cli', 'claude', '--project', f.dir, '--state-dir', f.state],
      ['serve', '--on-demand', '--channel', '--name', 'perfil', '--project', f.dir, '--state-dir', f.state],
      ['install-on-demand', '--config-file', f.config, '--name', 'perfil'],
      ['install-launcher', '--cli', f.cli, '--bin-dir', f.bin],
    ];
  for (const args of commands) {
    const out = run(args);
    assert.equal(out.status, 64, args[0] + ': ' + out.stderr);
    assert.equal(out.stderr, MESSAGE + '\n', args[0]);
    assert.equal(out.stdout, '', args[0]);
  }
  const json = run(['setup', '--client', 'codex', '--name', 'Codex', '--state-dir', f.state, '--no-wait', '--json']);
  assert.equal(json.status, 64);
  assert.deepEqual(JSON.parse(json.stderr), { error: MESSAGE });
  // Nada gravado: nem identidade, nem lançador, nem backup do perfil.
  assert.deepEqual(readdirSync(f.dir).sort(), ['.claude.json', 'claude']);
  assert.equal(readFileSync(f.config, 'utf8'), '{}\n');
  // Origem inválida continua sendo a recusa de sempre (saída 1), não erro de uso.
  const invalid = run([
    'setup',
    '--url',
    'http://smartme.example',
    '--client',
    'codex',
    '--name',
    'X',
    '--state-dir',
    f.state,
  ]);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /origem HTTPS/);
});

test('API: identidade nova, launch e sob demanda exigem --url; a recusa não cria arquivos', async t => {
  const f = targets(t),
    request = async () => assert.fail('sem rede antes de --url');
  await assert.rejects(
    () => setup({ client: 'codex', name: 'Codex', 'state-dir': f.state, 'no-wait': true }, { request }),
    usage,
  );
  await assert.rejects(() => launch({ cli: 'claude', project: f.dir, 'state-dir': f.state }, [], { request }), usage);
  await assert.rejects(
    () =>
      serveOnDemand(
        { project: f.dir, 'state-dir': f.state },
        { input: new PassThrough(), output: new PassThrough(), request, log: () => {} },
      ),
    usage,
  );
  assert.throws(() => installOnDemand({ 'config-file': f.config, name: 'perfil' }, deps), usage);
  assert.throws(() => installLauncher({ cli: f.cli, 'bin-dir': f.bin }, deps), usage);
  assert.deepEqual(readdirSync(f.dir).sort(), ['.claude.json', 'claude']);
});

test('identidade já cadastrada dispensa --url: a origem vem do arquivo de identidade', async t => {
  const file = join(directory(t), 'codex.json'),
    seen = [];
  createState(file, { url: ORIGIN, name: 'Codex', provider: 'codex', client_kind: 'codex' });
  const request = async (state, path) => {
    seen.push(state.url + path);
    return { status: 'pending', verification_code: 'ABCDE-12345' };
  };
  const resumed = await setup({ 'state-file': file, 'no-wait': true, json: true }, { request, log: () => {} });
  assert.equal(resumed.status, 'pending');
  assert.equal((await status({ 'state-file': file, json: true }, { request, log: () => {} })).status, 'pending');
  assert.deepEqual(seen, [ORIGIN + '/api/join', ORIGIN + '/api/join/status']);
  assert.equal(readState(file).url, ORIGIN);
});

test('configurações gravadas levam a origem: --url no sob demanda e no lançador, arquivo de identidade no serve', async t => {
  const f = targets(t);
  installOnDemand({ 'config-file': f.config, name: 'perfil', url: ORIGIN }, deps);
  const args = JSON.parse(readFileSync(f.config, 'utf8')).mcpServers.smartme.args;
  assert.deepEqual(args, [deps.script, 'serve', '--on-demand', '--channel', '--name', 'perfil', '--url', ORIGIN]);
  const { file } = installLauncher({ cli: f.cli, 'bin-dir': f.bin, url: ORIGIN }, deps);
  assert(
    readFileSync(file, 'utf8').includes(
      " 'launch' '--cli' '" + f.cli + "' '--name' 'claude' '--url' '" + ORIGIN + "' -- ",
    ),
  );
  // launch: o .mcp.json da sessão aponta para o arquivo de identidade, que guarda a origem.
  let transport, saved;
  const request = async (state, path) => {
    if (path === '/healthz') return { features: ['session-launch'] };
    if (path === '/api/join') return { status: 'approved', verification_code: 'ABCDE-12345', participant_id: 'p1' };
    if (path === '/api/connection/close') return { closed: true };
    assert.fail(path);
  };
  const code = await launch({ cli: 'claude', project: f.dir, 'state-dir': f.state, url: ORIGIN }, [], {
    ...deps,
    request,
    runCli: async (_cli, cliArgs) => {
      transport = JSON.parse(readFileSync(cliArgs[cliArgs.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.smartme;
      saved = readState(transport.args[3]);
      return 0;
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(transport.args.slice(0, 3), [deps.script, 'serve', '--state-file']);
  assert.equal(saved.url, ORIGIN);
});

test('help não cita o servidor de uma instalação e mostra --url como parte dos comandos', () => {
  const out = run(['help']);
  assert.equal(out.status, 0);
  assert.doesNotMatch(out.stdout, realHost);
  for (const command of [
    'setup --url https://SEU-SMARTME',
    'launch --url https://SEU-SMARTME',
    'install-launcher --url',
    'install-on-demand --url',
  ])
    assert(out.stdout.includes(command), command);
});
