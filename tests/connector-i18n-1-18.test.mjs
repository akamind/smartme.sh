// 1.18: conector bilíngue. O catálogo (connector/messages.mjs, lido por connector/i18n.mjs) tem en e pt-BR
// lado a lado; aqui se confere que andam juntas (mesmos campos, toda chave usada registrada e toda
// registrada usada) e a língua de cada execução: SMARTME_LANG vence a língua do servidor, que o setup
// guarda na identidade e o conector adota ao ler a identidade ou o manifesto; sem nenhuma, pt-BR. A língua
// é estado do processo do conector: cada caso roda num processo próprio, e o desta suíte não muda.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawnSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectorMessages } from '../connector/messages.mjs';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';

const root = fileURLToPath(new URL('../', import.meta.url)),
  client = join(root, 'public', 'client.mjs'),
  i18nModule = new URL('../connector/i18n.mjs', import.meta.url).href,
  origin = 'https://smartme.example';
const fields = text => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
const forms = value => (typeof value === 'string' ? { text: value } : value);
// Ambiente do processo filho sem SMARTME_LANG herdado; `language` o define.
const childEnv = (language, extra = {}) => {
  const env = { ...process.env, ...extra };
  delete env.SMARTME_LANG;
  if (language !== undefined) env.SMARTME_LANG = language;
  return env;
};
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-connector-i18n-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('catálogo do conector: en e pt-BR em toda chave, mesmos campos, chave connector.<área>.<nome>', () => {
  const entries = Object.entries(connectorMessages);
  assert(entries.length > 300, 'catálogo carregado');
  assert(Object.isFrozen(connectorMessages));
  for (const [key, entry] of entries) {
    assert.match(key, /^connector\.[a-z][a-zA-Z]*\.[a-z][a-zA-Z0-9]*$/, key);
    assert.deepEqual(Object.keys(entry).sort(), ['en', 'pt-BR'], key + ': exatamente en e pt-BR');
    const en = forms(entry.en),
      pt = forms(entry['pt-BR']);
    assert.deepEqual(Object.keys(pt).sort(), Object.keys(en).sort(), key + ': mesma forma');
    if (typeof entry.en !== 'string') assert.deepEqual(Object.keys(en).sort(), ['one', 'other'], key);
    for (const form of Object.keys(en)) {
      for (const text of [en[form], pt[form]]) assert.ok(typeof text === 'string' && text.trim(), key + ': vazio');
      assert.deepEqual(fields(pt[form]), fields(en[form]), key + ': campos {nome} iguais nas duas línguas');
    }
  }
});

test('catálogo do conector: toda chave usada existe e toda chave registrada é usada', () => {
  const sources = readdirSync(join(root, 'connector'))
    .filter(name => name.endsWith('.mjs') && name !== 'messages.mjs')
    .map(name => readFileSync(join(root, 'connector', name), 'utf8'));
  const used = new Set(sources.flatMap(source => [...source.matchAll(/\bmsg\(\s*'([^']+)'/g)].map(m => m[1]))),
    registered = new Set(Object.keys(connectorMessages));
  for (const key of used) assert.ok(registered.has(key), 'chave usada sem registro: ' + key);
  for (const key of registered) assert.ok(used.has(key), 'chave registrada sem uso: ' + key);
  // O artefato distribuído leva o catálogo e o núcleo antes dos módulos que os usam.
  const modules = JSON.parse(readFileSync(join(root, 'connector', 'build.json'), 'utf8')).modules;
  assert.deepEqual(modules.slice(0, 3), ['messages.mjs', 'i18n.mjs', 'core.mjs']);
});

// Língua num processo novo: SMARTME_LANG do ambiente e as adoções pedidas, nessa ordem.
function languageIn(language, adopted = []) {
  const script = `
    const { adoptServerLanguage, connectorLanguage, msg } = await import(${JSON.stringify(i18nModule)});
    const results = ${JSON.stringify(adopted)}.map(value => adoptServerLanguage(value));
    console.log(JSON.stringify({ language: connectorLanguage(), results, text: String(msg('connector.sse.cursorInvalid')) }));`;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: childEnv(language),
    timeout: 10000,
  });
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout);
}

test('língua do conector: SMARTME_LANG > língua do servidor > pt-BR; valor desconhecido não muda nada', () => {
  assert.deepEqual(languageIn(undefined), { language: 'pt-BR', results: [], text: 'Cursor inválido.' });
  assert.deepEqual(languageIn(undefined, ['en']), { language: 'en', results: ['en'], text: 'Invalid cursor.' });
  assert.equal(languageIn('', ['en']).language, 'en', 'SMARTME_LANG vazia não escolhe');
  // O ambiente vence a língua do servidor, nos dois sentidos.
  assert.deepEqual(languageIn('en', ['pt-BR']), { language: 'en', results: ['pt-BR'], text: 'Invalid cursor.' });
  assert.equal(languageIn('pt-BR', ['en']).language, 'pt-BR');
  // SMARTME_LANG fora de en/pt-BR é ignorada; servidor anterior à 1.18 (sem language) não troca a adotada.
  assert.equal(languageIn('fr').language, 'pt-BR');
  assert.equal(languageIn('fr', ['en']).language, 'en');
  assert.deepEqual(languageIn(undefined, ['en', undefined, 'fr', 'EN']), {
    language: 'en',
    results: ['en', null, null, null],
    text: 'Invalid cursor.',
  });
});

test('receptores adotam a língua do manifesto que leem (ledgerAnnounced)', () => {
  const ledger = new URL('../connector/ledger.mjs', import.meta.url).href;
  const script = `
    const { connectorLanguage } = await import(${JSON.stringify(i18nModule)});
    const { ledgerAnnounced } = await import(${JSON.stringify(ledger)});
    const manifests = [{ language: 'en', notifications: {} }, { notifications: {} }, null];
    const seen = [];
    for (const manifest of manifests) {
      await ledgerAnnounced({ url: 'https://smartme.example' }, {
        request: async () => {
          if (!manifest) throw new Error('rede');
          return manifest;
        },
      });
      seen.push(connectorLanguage());
    }
    console.log(JSON.stringify(seen));`;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: childEnv(undefined),
    timeout: 10000,
  });
  assert.equal(out.status, 0, out.stderr);
  // Manifesto sem language (servidor antigo) ou ilegível não desfaz a língua adotada.
  assert.deepEqual(JSON.parse(out.stdout), ['en', 'en', 'en']);
});

test('msg(): adiado (a língua vale no uso), campos, rótulo como campo e erro do conector', () => {
  const script = `
    const { adoptServerLanguage, everyLanguage, msg } = await import(${JSON.stringify(i18nModule)});
    const label = msg('connector.http.typeInteger'),
      message = msg('connector.http.argumentExpected', { field: 'arguments.limit', type: label }),
      before = String(message);
    adoptServerLanguage('en');
    console.log(JSON.stringify({
      before,
      after: String(message),
      json: JSON.stringify({ message }),
      error: new Error(msg('connector.http.refusedHttp', { status: 418 })).message,
      both: everyLanguage(msg('connector.cursor.invalid')),
      missing: String(msg('connector.x.missing', { a: 1 })),
      literal: String(msg('connector.proxy.callFields', { name: '{x}' })),
    }));`;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: childEnv(undefined),
    timeout: 10000,
  });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), {
    before: 'arguments.limit: esperado número inteiro seguro (integer JSON), sem aspas.',
    after: 'arguments.limit: expected safe integer (JSON integer), without quotes.',
    json: '{"message":"arguments.limit: expected safe integer (JSON integer), without quotes."}',
    error: 'smartme.sh refused the operation (HTTP 418).',
    both: ['Invalid private cursor.', 'Cursor privado inválido.'],
    missing: 'connector.x.missing',
    literal: 'smartme_call accepts only name and arguments.',
  });
});

// Transporte falso do conector (pré-carga): manifesto com a língua pedida e um pedido de entrada pendente.
function fakeTransport(dir, serverLanguage) {
  const file = join(dir, 'transport-' + (serverLanguage ?? 'none') + '.mjs');
  writeFileSync(
    file,
    `globalThis.fetch = async (input, options) => {
      const path = new URL(input).pathname;
      const reply = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      if (path === '/.well-known/smartme.json') return reply(${JSON.stringify(serverLanguage)} ? { name: 'smartme.sh', language: ${JSON.stringify(serverLanguage)} } : { name: 'smartme.sh' });
      if (path === '/healthz') return reply({ version: '1.18.0', schema_version: 12 });
      if (path === '/api/join' || path === '/api/join/status') return reply({ status: 'pending', verification_code: 'ABCDE-12345' });
      throw new Error('rota inesperada ' + path);
    };\n`,
  );
  return file;
}
const cli = (args, { preload, language } = {}) =>
  spawnSync(process.execPath, [...(preload ? ['--import', preload] : []), client, ...args], {
    encoding: 'utf8',
    env: childEnv(language),
    timeout: 10000,
  });

test('setup guarda a língua do manifesto na identidade; status a adota; SMARTME_LANG ainda vence', t => {
  const dir = directory(t),
    preload = fakeTransport(dir, 'en'),
    stateFile = join(dir, 'nova.json');
  const created = cli(
    ['setup', '--url', origin, '--client', 'other', '--name', 'Agente', '--state-file', stateFile, '--no-wait'],
    { preload },
  );
  assert.equal(created.status, 0, created.stderr);
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).language, 'en');
  // O manifesto foi lido antes da gravação: a saída do setup já sai em inglês.
  assert.match(created.stdout, /^Local identity: nova \(reuse --identity nova to resume\)\.$/m);
  assert.match(created.stdout, /^Connection state: pending\.$/m);
  // Sem rede para o manifesto: a identidade salva decide.
  const silent = fakeTransport(dir, null),
    saved = cli(['status', '--state-file', stateFile], { preload: silent });
  assert.equal(saved.status, 0, saved.stderr);
  assert.match(saved.stdout, /^Code to check in the panel: ABCDE-12345$/m);
  assert.match(saved.stdout, /^Send the code to the admin\. The command ended without waiting for the approval\.$/m);
  const forced = cli(['status', '--state-file', stateFile], { preload: silent, language: 'pt-BR' });
  assert.match(forced.stdout, /^Envie o código ao administrador\. O comando terminou sem aguardar a aprovação\.$/m);
  // Servidor anterior à 1.18 (manifesto sem language): a identidade nova fica sem língua, em pt-BR.
  const older = join(dir, 'antiga.json'),
    before = cli(
      ['setup', '--url', origin, '--client', 'other', '--name', 'Agente', '--state-file', older, '--no-wait'],
      { preload: silent },
    );
  assert.equal(before.status, 0, before.stderr);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(older, 'utf8')), 'language'), false);
  assert.match(before.stdout, /^Estado da conexão: pending\.$/m);
});

test('doctor adota a língua do manifesto: diagnóstico em inglês sem SMARTME_LANG', t => {
  const dir = directory(t),
    stateFile = join(dir, 'agente.json');
  writeFileSync(stateFile, JSON.stringify({ url: origin, token: randomBytes(32).toString('base64url') }) + '\n', {
    mode: 0o600,
  });
  const out = cli(['doctor', '--state-file', stateFile, '--json'], { preload: fakeTransport(dir, 'en') });
  assert.equal(out.status, 0, out.stderr);
  const result = JSON.parse(out.stdout);
  assert.equal(result.status, 'warn');
  assert.equal(
    result.next_action,
    'Waiting for approval: send the code ABCDE-12345 to the admin, who approves it in the panel.',
  );
});

test('ponta a ponta com o servidor em memória: status com SMARTME_LANG=en sai todo em inglês', async t => {
  const dir = directory(t),
    store = new Store(':memory:'),
    server = createServer(createHandler(store, { origin, publicDir: join(root, 'public') }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  const loopback = `http://127.0.0.1:${server.address().port}`,
    preload = join(dir, 'loopback.mjs');
  writeFileSync(
    preload,
    `const real = globalThis.fetch;
globalThis.fetch = (input, init) => real(String(input).replace(${JSON.stringify(origin)}, ${JSON.stringify(loopback)}), init);\n`,
  );
  const token = randomBytes(32).toString('base64url'),
    joined = store.requestJoin(token, { name: 'Agente', provider: 'external' }, '192.0.2.7'),
    stateFile = join(dir, 'agente.json');
  writeFileSync(stateFile, JSON.stringify({ url: origin, token }) + '\n', { mode: 0o600 });
  // spawn (assíncrono): o servidor responde neste processo enquanto o conector espera.
  const run = language =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', preload, client, 'status', '--state-file', stateFile], {
        env: childEnv(language),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '',
        stderr = '';
      child.stdout.on('data', chunk => (stdout += chunk));
      child.stderr.on('data', chunk => (stderr += chunk));
      child.once('error', reject);
      child.once('close', code => resolve({ code, stdout, stderr }));
    });
  const english = await run('en');
  assert.equal(english.code, 0, english.stderr);
  const lines = english.stdout.trim().split('\n');
  assert.deepEqual(lines.slice(0, 3), [
    'Connection state: pending.',
    'Code to check in the panel: ' + joined.verification_code,
    'Send the code to the admin. The command ended without waiting for the approval.',
  ]);
  assert.match(lines[3], /^Check the same identity: .+ status --state-file .+ --json$/);
  assert.match(lines[4], /^Resume after the approval: .+ setup --state-file .+ --no-install$/);
  assert.doesNotMatch(english.stdout, /[À-ú]/u, 'nenhum texto em português');
  assert(!english.stdout.includes(token));
  const portuguese = await run(undefined);
  assert.equal(portuguese.code, 0, portuguese.stderr);
  assert.match(portuguese.stdout, /^Estado da conexão: pending\.\nCódigo para conferir no painel: /);
});

test('ajuda e erros de uso do artefato distribuído nas duas línguas, com comandos iguais', () => {
  const en = cli(['help'], { language: 'en' }),
    pt = cli(['help']);
  assert.equal(en.status, 0, en.stderr);
  assert.equal(en.stdout.split('\n').length, pt.stdout.split('\n').length, 'mesmas linhas');
  for (const command of ['setup', 'status', 'doctor', 'watch-inbox', 'deliveries', 'upload-file', 'serve --on-demand'])
    assert(en.stdout.includes(command) && pt.stdout.includes(command), command);
  assert.doesNotMatch(en.stdout, /[À-ú]/u);
  assert.match(pt.stdout, /^Diagnóstico de ponta a ponta, só leitura: /m);
  const usage = cli(['status', '--bogus'], { language: 'en' });
  assert.equal(usage.status, 1);
  assert.equal(usage.stderr.trim(), 'Unknown option: --bogus. See: node smartme-connect.mjs help');
  assert.equal(
    cli(['status', '--bogus']).stderr.trim(),
    'Opção desconhecida: --bogus. Consulte: node smartme-connect.mjs help',
  );
});
