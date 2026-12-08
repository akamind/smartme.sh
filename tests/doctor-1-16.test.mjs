// B19 (1.16): comando doctor do conector. Só leitura; cada situação do aceite tem código e ação
// próprios: aprovação pendente, credencial recusada, sem rota (pelo servidor), receptor parado, lock
// ocupado e consumidor parado; mais origem fora do ar, conector desatualizado e entrada MCP ausente.
// Nada sai com a credencial.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { doctor } from '../public/client.mjs';
import { ledgerFixture } from './ledger-harness.mjs';

const clientPath = fileURLToPath(new URL('../public/client.mjs', import.meta.url)),
  clientSha = createHash('sha256').update(readFileSync(clientPath)).digest('hex');
const codes = result => result.findings.map(item => item.code);

function setup(t, { manifestSha = clientSha, healthy = true, diagnosis = null } = {}) {
  const f = ledgerFixture(t.mock);
  t.after(f.close);
  const dir = mkdtempSync(join(tmpdir(), 'smartme-doctor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  // Mesmo contrato de requestJson: erros do smartme.sh viram { status }.
  const request = async (state, path) => {
    calls.push(path);
    if (path === '/healthz') {
      if (!healthy) throw new Error('rede');
      return { version: '1.16.0', schema_version: 12 };
    }
    if (path === '/.well-known/smartme.json') return { client: { sha256: manifestSha } };
    if (path === '/api/diagnosis' && diagnosis) return diagnosis;
    try {
      if (path === '/api/join/status') return f.store.joinStatus(state.token);
      if (path === '/api/diagnosis') return f.store.connectionDiagnosis(f.store.authenticateToken(state.token));
    } catch (error) {
      throw Object.assign(new Error(error.message), { status: error.status });
    }
    throw new Error('rota inesperada ' + path);
  };
  const identity = ({ approve = true, name = 'Agente' } = {}) => {
    const token = randomBytes(32).toString('base64url'),
      file = join(dir, name + '.json');
    const joined = f.store.requestJoin(token, { name, provider: 'external' }, '192.0.2.5');
    if (approve) f.store.decideJoin(f.admin, joined.id, { action: 'approve' });
    writeFileSync(file, JSON.stringify({ url: 'https://smartme.example', token }) + '\n', { mode: 0o600 });
    return { token, file, joined };
  };
  const run = async (options, extra = {}) => {
    const lines = [],
      result = await doctor(options, { request, log: line => lines.push(line), script: clientPath, ...extra });
    return { result, text: lines.join('\n') };
  };
  return { f, dir, calls, identity, run };
}

test('aprovação pendente: código de conferência e nenhuma consulta autenticada', async t => {
  const s = setup(t),
    id = s.identity({ approve: false });
  const { result, text } = await s.run({ 'state-file': id.file, json: true });
  assert.deepEqual(codes(result), ['approval_pending']);
  assert.equal(result.status, 'warn');
  assert.match(result.next_action, new RegExp(id.joined.verification_code));
  assert(!s.calls.includes('/api/diagnosis'));
  assert(!text.includes(id.token), 'sem credencial na saída');
  assert.deepEqual(result.server, { version: '1.16.0', schema_version: 12 });
});

test('aprovado: achados do servidor (sem sala), conector conferido, saída sem credencial', async t => {
  const s = setup(t),
    id = s.identity();
  const { result, text } = await s.run({ 'state-file': id.file, json: true });
  assert.deepEqual(codes(result), ['no_rooms']);
  assert.equal(result.connector.local_sha256, clientSha);
  assert.equal(JSON.parse(text).status, 'warn');
  assert(!text.includes(id.token));
  // Texto para gente: uma linha por achado e a próxima ação.
  const human = await s.run({ 'state-file': id.file });
  assert.match(human.text, /^Diagnóstico de Agente: warn\.\n! no_rooms: .+\nPróxima ação: .+Convidar agente/u);
});

test('achado do servidor fora do formato não chega ao terminal: sem sequência de escape nem gravidade inventada', async t => {
  const findings = [
    { code: '\u001b]52;c;ZXZpbA==\u0007', severity: 'fail', action: 'código com escape' },
    { code: 'no_rooms', severity: '\u001b[2J', action: 'gravidade com escape' },
    { code: 'route_missing', severity: 'warn', action: 'Ação \u202e invertida \u001b[31m vermelha' },
  ];
  const s = setup(t, { diagnosis: { rooms: 0, consumers: [], last_delivery: null, findings } }),
    id = s.identity();
  const { result, text } = await s.run({ 'state-file': id.file });
  assert.deepEqual(codes(result), ['route_missing', 'diagnosis_malformed']);
  assert.equal(result.status, 'warn');
  // eslint-disable-next-line no-control-regex
  assert(!/[\u0007\u001b\u202e]/u.test(text), 'nada de controle nem marca bidi no terminal');
  assert.match(text, /! route_missing: Ação {3}invertida {2}\[31m vermelha/u);
});

test('credencial recusada, identidade revogada, ilegível e origem fora do ar', async t => {
  const s = setup(t),
    id = s.identity();
  const stranger = join(s.dir, 'estranha.json');
  writeFileSync(
    stranger,
    JSON.stringify({ url: 'https://smartme.example', token: randomBytes(32).toString('base64url') }),
    { mode: 0o600 },
  );
  assert.deepEqual(codes((await s.run({ 'state-file': stranger })).result), ['credential_refused']);
  s.f.store.rotateToken(s.f.admin, s.f.store.joinStatus(id.token).participant_id);
  const revoked = (await s.run({ 'state-file': id.file })).result;
  assert.deepEqual(codes(revoked), ['approval_revoked']);
  assert.equal(revoked.status, 'fail');
  assert.deepEqual(codes((await s.run({ 'state-file': join(s.dir, 'nao-existe.json') })).result), [
    'identity_unreadable',
  ]);
  const down = setup(t, { healthy: false }),
    other = down.identity();
  assert.deepEqual(codes((await down.run({ 'state-file': other.file })).result), ['origin_unreachable']);
});

test('conector diferente do manifesto, receptor e lock, entrada MCP', async t => {
  const s = setup(t, { manifestSha: 'f'.repeat(64) }),
    id = s.identity();
  const cursor = join(s.dir, 'cursor.json'),
    inbox = join(s.dir, 'fila'),
    config = join(s.dir, 'config.json');
  let { result } = await s.run({ 'state-file': id.file, 'cursor-file': cursor, 'config-file': config });
  assert(codes(result).includes('connector_outdated'));
  assert(codes(result).includes('receiver_not_running'));
  assert(codes(result).includes('mcp_config_unreadable'));
  // Lock de um receptor vivo (este processo) e de um que morreu.
  writeFileSync(cursor + '.watch-events.lock', JSON.stringify({ version: 1, pid: process.pid }), { mode: 0o600 });
  writeFileSync(config, JSON.stringify({ mcpServers: { smartme: { args: ['serve', '--state-file', id.file] } } }), {
    mode: 0o600,
  });
  ({ result } = await s.run({ 'state-file': id.file, 'cursor-file': cursor, 'config-file': config }));
  const running = result.findings.find(item => item.code === 'receiver_running');
  assert.match(running.action, new RegExp(`pid ${process.pid}`));
  assert(!codes(result).includes('mcp_entry_missing'));
  rmSync(cursor + '.watch-events.lock');
  writeFileSync(cursor + '.watch-events.lock', JSON.stringify({ version: 1, pid: 4194000 }), { mode: 0o600 });
  writeFileSync(config, JSON.stringify({ mcpServers: {} }), { mode: 0o600 });
  ({ result } = await s.run({
    'state-file': id.file,
    'cursor-file': cursor,
    'config-file': config,
    'inbox-dir': inbox,
  }));
  assert(codes(result).includes('lock_stale'));
  assert(codes(result).includes('mcp_entry_missing'));
  assert(codes(result).includes('receiver_not_running'), 'fila sem lock: watch-inbox parado');
  // A ordem é da gravidade: avisos antes de informações.
  const order = { fail: 0, warn: 1, info: 2 };
  assert.deepEqual(
    result.findings.map(item => order[item.severity]),
    [...result.findings.map(item => order[item.severity])].sort(),
  );
});

test('consumidor parado e receptor parado chegam do servidor ao doctor', async t => {
  const s = setup(t),
    id = s.identity();
  const p = s.f.store.authenticateToken(id.token),
    room = s.f.room('Sala', [p.id]),
    { consumer } = s.f.store.openDeliveryConsumer(p, { name: 'inbox:' + randomUUID().slice(0, 8) });
  assert(room.id);
  s.f.advance(3 * 60 * 1000);
  assert.deepEqual(codes((await s.run({ 'state-file': id.file })).result), ['receiver_stopped']);
  s.f.store.stopDeliveryConsumer(p, { consumer_id: consumer.id, reason: 'user' });
  const stopped = (await s.run({ 'state-file': id.file })).result;
  assert.deepEqual(codes(stopped), ['consumer_stopped']);
  assert.equal(stopped.status, 'fail');
});
