import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { callTool, installCodexOnDemand, readState } from '../public/client.mjs';
import { installHost } from './host-marks.mjs';

// 1.16.4: skills por cliente servidas em /skills/<cliente>/SKILL.md. Elas citam ferramentas, campos,
// comandos e opções; estes testes reprovam a skill que ficar para trás do código. 1.18: também as versões
// em inglês (SKILL.en.md), que o servidor serve com SMARTME_LANG=en (tests/agent-docs-1-18.test.mjs).
const root = join(dirname(fileURLToPath(import.meta.url)), '..'),
  publicDir = join(root, 'public'),
  clients = ['claude', 'codex', 'other'],
  skillText = (client, language = 'pt-BR') =>
    readFileSync(join(publicDir, 'skills', client, language === 'en' ? 'SKILL.en.md' : 'SKILL.md'), 'utf8'),
  // [rótulo, texto] de cada skill nas duas línguas.
  skills = clients.flatMap(client => [
    [client, skillText(client)],
    [client + ' (en)', skillText(client, 'en')],
  ]);

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith('.mjs') ? [readFileSync(path, 'utf8')] : [];
  });
}
const code = [...sources(join(root, 'src')), ...sources(join(root, 'connector'))].join('\n'),
  cli =
    readFileSync(join(root, 'connector', 'cli.mjs'), 'utf8') +
    readFileSync(join(root, 'connector', 'core.mjs'), 'utf8');

test('as skills são servidas sem credencial, em Markdown, com os bytes do arquivo', async t => {
  const store = new Store(':memory:');
  const server = createServer(createHandler(store, { origin: 'https://smartme.example', publicDir }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const client of clients)
    for (const method of ['GET', 'HEAD']) {
      const response = await fetch(`${base}/skills/${client}/SKILL.md`, { method });
      assert.equal(response.status, 200, client);
      assert.equal(response.headers.get('content-type'), 'text/markdown; charset=utf-8');
      assert.equal(await response.text(), method === 'GET' ? skillText(client) : '');
    }
  for (const path of ['/skills/', '/skills/grok/SKILL.md', '/skills/claude/skill.md', '/skills/claude/SKILL.md/'])
    assert.notEqual((await fetch(base + path)).status, 200, path);
});

// O nome antigo do projeto fica com a varredura de tests/rename-sweep.test.mjs, que cobre public/.
test('cada skill tem cabeçalho válido, não cita host e só usa ORIGEM', () => {
  for (const [client, text] of skills) {
    const head = /^---\nname: ([^\n]+)\ndescription: ([^\n]+)\n---\n/.exec(text);
    assert(head, client + ': cabeçalho');
    assert.equal(head[1], 'smartme');
    assert(head[2].length >= 80 && head[2].length <= 1024, client + ': descrição');
    assert.doesNotMatch(text, /https?:\/\//i, client);
    assert.doesNotMatch(text, installHost, client);
    assert.match(text, /ORIGEM\/llms\.txt/, client);
  }
});

test('ferramentas, campos e valores citados entre crases existem no código', () => {
  const missing = [];
  for (const [client, text] of skills)
    for (const [, token] of text.matchAll(/`([a-z][a-z0-9_]*)`/g))
      if (token !== 'curl' && !code.includes(`'${token}'`) && !code.includes(`${token}:`))
        missing.push(client + ': ' + token);
  // Campos de permissão citados como permissions.campo.
  for (const [client, text] of skills)
    for (const [, field] of text.matchAll(/permissions\.([a-z_]+)/g))
      if (!code.includes(field)) missing.push(client + ': permissions.' + field);
  assert.deepEqual(missing, []);
});

test('comandos e opções do conector citados nas skills existem na linha de comando', () => {
  const missing = [];
  for (const [client, text] of skills) {
    for (const [, command] of text.matchAll(/smartme-connect\.mjs ([a-z-]+)/g))
      if (!cli.includes(`'${command}'`)) missing.push(client + ': ' + command);
    for (const [, option] of text.matchAll(/(?<![\w-])--([a-z][a-z-]*)/g))
      if (
        !['input-type', 'dangerously-load-development-channels'].includes(option) &&
        !cli.includes(`'${option}'`) &&
        !cli.includes(`  ${option}: {`)
      )
        missing.push(client + ': --' + option);
  }
  assert.deepEqual(missing, []);
});

test('o exemplo sem MCP é JavaScript válido e usa funções que o conector exporta', () => {
  const AsyncFunction = (async () => {}).constructor;
  for (const language of ['pt-BR', 'en']) {
    const snippet = /node --input-type=module -e '\n([\s\S]*?)\n'\n/.exec(skillText('other', language));
    assert(snippet, language + ': exemplo presente');
    assert.doesNotThrow(() => new AsyncFunction(snippet[1]));
    assert.match(snippet[1], /await import\(/);
  }
  assert.equal(typeof readState, 'function');
  assert.equal(typeof callTool, 'function');
});

test('install-on-demand do Codex substitui a skill pública, mas não uma alheia', t => {
  const home = mkdtempSync(join(tmpdir(), 'smartme-skill-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, 'skills', 'smartme', 'SKILL.md'),
    deps = {
      script: '/opt/smartme/smartme-connect.mjs',
      node: '/usr/bin/node',
      log: () => {},
      register: () => ({ status: 0 }),
    },
    options = { client: 'codex', url: 'https://smartme.example', 'codex-home': home };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, skillText('codex'));
  const out = installCodexOnDemand(options, deps);
  assert.equal(out.skillChanged, true);
  assert.match(
    readFileSync(file, 'utf8'),
    /Conectar esta sessão do Codex ao smartme\.sh em https:\/\/smartme\.example /,
  );
  assert.equal(statSync(file).mode & 0o777, 0o600);
  // A versão em inglês guarda a mesma marca da skill pública: também é substituída.
  writeFileSync(file, skillText('codex', 'en'));
  assert.equal(installCodexOnDemand(options, deps).skillChanged, true);
  writeFileSync(file, skillText('claude'));
  assert.throws(() => installCodexOnDemand(options, deps), /outra skill smartme/);
  assert.equal(readFileSync(file, 'utf8'), skillText('claude'));
});
