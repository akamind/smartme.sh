// 1.18: servidor bilíngue. O catálogo (src/messages/*.mjs, lido por src/i18n.mjs) tem en e pt-BR lado a
// lado; aqui se confere que andam juntas (mesmos campos, chave no catálogo da própria área, toda chave
// usada registrada e toda registrada usada) e que a língua chega certa a cada destino: a instalação
// (SMARTME_LANG) para agentes e registros, o Accept-Language para o painel e quem ainda não fez login.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  catalogEntries,
  catalogFiles,
  localize,
  msg,
  pickLanguage,
  normalizeLanguage,
  serverLanguage,
  setServerLanguage,
  translate,
} from '../src/i18n.mjs';
import { AppError } from '../src/errors.mjs';
import { languageFromEnv, ConfigError } from '../src/config.mjs';
import { createIo, responseLanguage } from '../src/http/io.mjs';
import { createPublicRoutes } from '../src/http/public.mjs';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
function walk(directory) {
  return readdirSync(new URL(directory, root), { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory()
      ? walk(directory + entry.name + '/')
      : entry.name.endsWith('.mjs')
        ? [directory + entry.name]
        : [],
  );
}
const code = ['server.mjs', 'scripts/bootstrap.mjs', ...walk('src/').filter(path => !path.startsWith('src/messages/'))];
const fields = text => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
const forms = value => (typeof value === 'string' ? { text: value } : value);

// Troca a língua do servidor só dentro de fn: a suíte roda num processo só.
async function withLanguage(language, fn) {
  const before = serverLanguage();
  setServerLanguage(language);
  try {
    return await fn();
  } finally {
    setServerLanguage(before);
  }
}

test('catálogo do servidor: en e pt-BR em toda chave, mesmos campos e chave na área do próprio arquivo', () => {
  for (const [file, keys] of catalogFiles())
    for (const key of keys) assert.ok(key.startsWith(file + '.'), file + ': chave de outra área: ' + key);
  for (const [key, entry] of catalogEntries()) {
    assert.match(key, /^[a-z][\w-]*(?:\.[\w-]+)+$/, key);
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

test('catálogo do servidor: toda chave usada existe e toda chave registrada é usada', () => {
  const used = new Set(code.map(read).flatMap(source => [...source.matchAll(/\bmsg\(\s*'([^']+)'/g)].map(m => m[1])));
  const registered = new Set(catalogEntries().map(([key]) => key));
  for (const key of used) assert.ok(registered.has(key), 'chave usada sem registro: ' + key);
  for (const key of registered) assert.ok(used.has(key), 'chave registrada sem uso: ' + key);
});

test('msg(): adiado, na língua do servidor como texto; localize() em qualquer língua; rótulo como campo', async () => {
  const label = msg('core.http.notFound'),
    error = new AppError(404, msg('core.validation.length', { field: label, min: 1, max: 80 }));
  await withLanguage('pt-BR', () => {
    assert.equal(String(label), 'Página não encontrada.');
    assert.equal(error.status, 404);
    assert.equal(localize(error, 'en'), 'Page not found.: enter between 1 and 80 characters.');
    assert.equal(localize(error, 'pt-BR'), 'Página não encontrada.: informe entre 1 e 80 caracteres.');
  });
  await withLanguage('en', () => assert.equal(String(label), 'Page not found.'));
  assert.equal(localize(new AppError(400, 'texto solto'), 'en'), 'texto solto');
  assert.equal(translate('x.missing'), 'x.missing');
  assert.equal(
    translate('core.validation.range', { field: 'Limite' }, 'en'),
    'Limite: value out of range {min}–{max}.',
  );
});

test('língua do pedido: Accept-Language por preferência; Bearer fica com a da instalação', async () => {
  for (const [header, expected] of [
    ['en-US,en;q=0.9', 'en'],
    ['pt-BR,pt;q=0.9,en;q=0.8', 'pt-BR'],
    ['fr-FR,en;q=0.5', 'en'],
    ['en;q=0.2, pt-PT;q=0.8', 'pt-BR'],
    ['en;q=0, pt', 'pt-BR'],
    ['de, fr', null],
    ['', null],
    [undefined, null],
    ['x'.repeat(600), null],
  ])
    assert.equal(pickLanguage(header), expected, String(header).slice(0, 30));
  assert.equal(normalizeLanguage('pt_BR.UTF-8'), 'pt-BR');
  await withLanguage('pt-BR', () => {
    assert.equal(responseLanguage({ headers: { 'accept-language': 'en' } }), 'en');
    assert.equal(responseLanguage({ headers: { 'accept-language': 'en', authorization: 'Bearer x' } }), 'pt-BR');
    assert.equal(responseLanguage({ headers: {} }), 'pt-BR');
  });
});

test('io.json: msg() em qualquer ponto do corpo sai na língua do pedido', () => {
  const io = createIo(null, { cookieName: 'c', secureCookies: true, trustUnixProxy: false, bodyTimeoutMs: 1000 });
  const send = headers => {
    let body = '';
    const res = { req: { headers, complete: true }, writeHead() {}, end: text => (body = text) };
    io.json(res, 404, { error: msg('core.http.notFound'), nested: [{ hint: msg('core.http.loginRequired') }] });
    return JSON.parse(body);
  };
  assert.deepEqual(send({ 'accept-language': 'en' }), {
    error: 'Page not found.',
    nested: [{ hint: 'Sign in to continue.' }],
  });
  assert.equal(send({ 'accept-language': 'en', authorization: 'Bearer x' }).error, localize(msg('core.http.notFound')));
});

test('SMARTME_LANG: en ou pt-BR; ausente ou vazia é pt-BR; outro valor recusa a configuração', () => {
  assert.equal(languageFromEnv({}), 'pt-BR');
  assert.equal(languageFromEnv({ SMARTME_LANG: '' }), 'pt-BR');
  assert.equal(languageFromEnv({ SMARTME_LANG: 'en' }), 'en');
  assert.equal(languageFromEnv({ SMARTME_LANG: 'pt-BR' }), 'pt-BR');
  for (const value of ['pt', 'EN', 'fr', 'pt_BR'])
    assert.throws(() => languageFromEnv({ SMARTME_LANG: value }), ConfigError, value);
  assert.throws(() => setServerLanguage('fr'));
});

test('estáticos: lidos na subida, /llms.txt e skills na língua da instalação, ausente é 404', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-public-'));
  try {
    writeFileSync(join(dir, 'llms.txt'), 'pt');
    writeFileSync(join(dir, 'llms.en.txt'), 'en');
    writeFileSync(join(dir, 'index.html'), 'v1');
    const serve = (routes, path) => {
      const found = routes.find(route => route.method === 'GET' && route.path === path);
      let status = null,
        out = null;
      const res = { writeHead: code => (status = code), end: body => (out = String(body ?? '')) };
      try {
        found.handler({ req: { method: 'GET', headers: {} }, res, path });
      } catch (error) {
        return [error.status, null];
      }
      return [status, out];
    };
    const io = { json() {} };
    const en = await withLanguage('en', () => createPublicRoutes({ io, origin: 'https://x.test', publicDir: dir })),
      pt = await withLanguage('pt-BR', () => createPublicRoutes({ io, origin: 'https://x.test', publicDir: dir }));
    assert.deepEqual(serve(en, '/llms.txt'), [200, 'en']);
    assert.deepEqual(serve(pt, '/llms.txt'), [200, 'pt']);
    writeFileSync(join(dir, 'index.html'), 'v2');
    assert.deepEqual(serve(pt, '/'), [200, 'v1'], 'o processo serve a versão que leu na subida');
    assert.deepEqual(serve(pt, '/connect'), [404, null]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
