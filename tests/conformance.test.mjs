// B08 (1.13, F7): suíte de conformidade em loopback. Cada cenário de tests/fixtures/conformance/*.json
// vira um teste contra o servidor real (createHandler + arquivos) com duas identidades (o agente e quem
// pede a ele) e uma sala de chat livre. Cenário com `todo` roda e fica marcado até a frente dona entrar
// na integração (na 1.13 nenhum: diário, licença por credencial e prazo já valem). O CLI roda uma vez de
// verdade, com a credencial só no arquivo de identidade.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import timers from 'node:timers';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';
import { runConformance, loadScenarios, checkUrl, readIdentity } from '../scripts/conformance.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

// Defesa: o npm test roda os arquivos no mesmo processo (--test-isolation=none), e um arquivo que deixe
// setInterval/clearInterval globais trocados por mocks (dois t.mock.method do mesmo global restaurados
// na ordem errada; corrigido na origem em activity-http e agent-events-replay, que conferem isso no
// fim) para o tick do SSE do servidor. Durante cada teste daqui, os temporizadores do node:timers
// valem; o servidor fecha no t.after (ainda com eles, então os intervalos reais são limpos) e o estado
// global volta a ser o que era, sem mudar o que os arquivos seguintes encontram.
function realIntervals(t) {
  if (globalThis.setInterval !== timers.setInterval) t.mock.method(globalThis, 'setInterval', timers.setInterval);
  if (globalThis.clearInterval !== timers.clearInterval)
    t.mock.method(globalThis, 'clearInterval', timers.clearInterval);
}
const scenarios = loadScenarios();
const directory = mkdtempSync(join(tmpdir(), 'smartme-conformance-'));
test.after(() => rmSync(directory, { recursive: true, force: true }));

// Servidor por teste (os cenários são independentes: chaves com o `run` de cada execução), fechado no
// t.after com as conexões, o que encerra os fluxos SSE e seus intervalos ainda dentro do teste.
async function world(t) {
  realIntervals(t);
  const store = new Store(':memory:');
  store.run(
    "INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)",
    Date.now(),
  );
  const admin = store.principal('admin'),
    subject = store.createPrincipal(admin, { name: 'Agente em conformidade', provider: 'claude' }),
    peer = store.createPrincipal(admin, { name: 'Quem pede', provider: 'codex' });
  const room = store.createRoom(admin, {
    title: 'Conformidade',
    objective: 'Cenários da suíte',
    participants: [subject.participant.id, peer.participant.id],
    participation_mode: 'open',
    limit_policy: 'time_only',
    max_seconds: 3600,
  });
  const files = mkdtempSync(join(directory, 'arquivos-'));
  store.fileService = await createRoomFileService(store, { rootDir: files });
  const server = createServer(
    createHandler(store, { origin: 'https://smartme.example.test', publicDir: join(root, 'public') }),
  );
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  return { url: `http://127.0.0.1:${server.address().port}`, subject, peer, room };
}

test('cenários: nomes únicos, passos declarados e todo só com o motivo e a frente', () => {
  const names = scenarios.map(s => s.name);
  assert.equal(new Set(names).size, names.length);
  for (const required of ['transporte', 'request-key', 'claim-turn', 'sse-p2', 'upload-sha', 'codigos'])
    assert(names.includes(required), required);
  for (const scenario of scenarios) {
    assert(scenario.steps.length > 0 && typeof scenario.description === 'string', scenario.name);
    if (scenario.todo) assert.match(scenario.todo, /^F[1-6]: /, scenario.name);
  }
  assert.deepEqual(
    scenarios.filter(s => s.todo).map(s => s.name),
    [],
  );
});

for (const scenario of scenarios)
  test(`conformidade: ${scenario.name}`, scenario.todo ? { todo: scenario.todo } : {}, async t => {
    const { url, subject, peer, room } = await world(t);
    const [result] = await runConformance({
      url,
      token: subject.token,
      peerToken: peer.token,
      room: room.id,
      scenarios: [scenario],
    });
    assert.equal(result.status, 'pass', `${result.scenario}, passo ${result.step}: ${result.reason}`);
  });

test('executor: sem par nem sala, os cenários que precisam deles saem como skip', async t => {
  const { url, subject } = await world(t);
  const results = await runConformance({ url, token: subject.token, scenarios });
  for (const result of results) {
    const scenario = scenarios.find(s => s.name === result.scenario);
    if (scenario.requires?.length) assert.equal(result.status, 'skip', result.scenario);
    else if (!scenario.todo) assert.equal(result.status, 'pass', `${result.scenario}: ${result.reason}`);
  }
});

test('executor: falha diz o passo e o motivo sem conteúdo da resposta', async t => {
  const { url, subject, room } = await world(t);
  const [result] = await runConformance({
    url,
    token: subject.token,
    room: room.id,
    scenarios: [
      {
        name: 'proposital',
        steps: [
          { mcp: 'whoami', expect: { result: { kind: 'agent' } } },
          { mcp: 'get_room', args: { room_id: '${room}' }, expect: { result: { title: 'Outro título' } } },
        ],
      },
    ],
  });
  assert.deepEqual([result.status, result.step], ['fail', 2]);
  assert.equal(result.reason, 'structuredContent.title: esperado "Outro título", veio texto(12)');
  assert(!JSON.stringify(result).includes('Conformidade'), 'o texto da sala não sai no relatório');
});

test('identidade e origem: https ou loopback, arquivo 0600 e url igual à do arquivo', () => {
  assert.equal(checkUrl('https://smartme.example'), 'https://smartme.example');
  assert.equal(checkUrl('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  for (const bad of [
    'http://smartme.example',
    'https://smartme.example/mcp',
    'https://u:p@smartme.example',
    'smartme.example',
  ])
    assert.throws(() => checkUrl(bad), { name: 'ConformanceError' }, bad);
  const file = join(directory, 'identidade.json'),
    url = 'https://smartme.example',
    token = 'A'.repeat(43);
  writeFileSync(file, JSON.stringify({ url, token }), { mode: 0o600 });
  assert.equal(readIdentity(file, url), token);
  assert.throws(() => readIdentity(file, 'https://outro.example'), /outro servidor/);
  chmodSync(file, 0o644);
  assert.throws(() => readIdentity(file, url), /0600/);
});

// CLI real: processo separado (spawn assíncrono: o servidor está neste processo).
function cli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, 'scripts/conformance.mjs'), ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '',
      stderr = '';
    child.stdout.on('data', chunk => (stdout += chunk));
    child.stderr.on('data', chunk => (stderr += chunk));
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
}

test('CLI: credencial só pelo arquivo; uma linha JSON por cenário, resumo e saída 0', async t => {
  const { url, subject, peer, room } = await world(t);
  const subjectFile = join(directory, 'agente.json'),
    peerFile = join(directory, 'par.json');
  writeFileSync(subjectFile, JSON.stringify({ url, token: subject.token }), { mode: 0o600 });
  writeFileSync(peerFile, JSON.stringify({ token: peer.token }), { mode: 0o600 });
  const out = await cli([
    '--url',
    url,
    '--state-file',
    subjectFile,
    '--peer-state-file',
    peerFile,
    '--room',
    room.id,
    '--only',
    'transporte',
    '--only',
    'claim-turn',
    '--only',
    'licenca-credencial',
  ]);
  assert.equal(out.code, 0, out.stdout + out.stderr);
  const lines = out.stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(
    lines.map(line => [line.scenario ?? 'resumo', line.status ?? null]),
    [
      ['transporte', 'pass'],
      ['claim-turn', 'pass'],
      ['licenca-credencial', 'pass'],
      ['resumo', null],
    ],
  );
  assert.deepEqual(lines.at(-1), { summary: true, pass: 3, fail: 0, skip: 0, todo: 0 });
  for (const token of [subject.token, peer.token]) assert(!(out.stdout + out.stderr).includes(token));
  // Erros de uso: token em argumento não existe (64), origem insegura (64), identidade aberta (78).
  assert.equal((await cli(['--url', url, '--token', subject.token])).code, 64);
  assert.equal((await cli(['--url', 'http://smartme.example', '--state-file', subjectFile])).code, 64);
  assert.equal((await cli(['--url', url])).code, 64);
  chmodSync(peerFile, 0o640);
  const open = await cli(['--url', url, '--state-file', subjectFile, '--peer-state-file', peerFile]);
  assert.equal(open.code, 78);
  assert.match(open.stderr, /0600/);
  // Cenário que falha: saída 1.
  const failing = join(directory, 'falhos');
  rmSync(failing, { recursive: true, force: true });
  await import('node:fs/promises').then(fs => fs.mkdir(failing));
  writeFileSync(
    join(failing, 'x.json'),
    JSON.stringify({
      name: 'x',
      description: 'falha',
      steps: [{ mcp: 'whoami', expect: { result: { kind: 'human' } } }],
    }),
  );
  const failed = await cli(['--url', url, '--state-file', subjectFile, '--scenarios', failing]);
  assert.equal(failed.code, 1);
  assert.deepEqual(JSON.parse(failed.stdout.trim().split('\n').at(-1)), {
    summary: true,
    pass: 0,
    fail: 1,
    skip: 0,
    todo: 0,
  });
});
