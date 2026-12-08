// 1.30: estáticos com gzip calculado na subida, ETag por codificação e revalidação (304). As respostas de API
// continuam sem compressão e com no-store. Pedidos crus (node:http) para controlar o Accept-Encoding, que o
// fetch mandaria e desfaria sozinho.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';

const publicDir = join(dirname(fileURLToPath(import.meta.url)), '../public');

async function fixture(t) {
  const store = new Store(':memory:');
  const server = createServer(createHandler(store, { origin: 'https://smartme.example', publicDir }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  const port = server.address().port;
  const get = (path, headers = {}, method = 'GET') =>
    new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
  return { get };
}

test('1.30: app.js sai em gzip para quem aceita, com ETag próprio, no-cache e os cabeçalhos de segurança', async t => {
  const f = await fixture(t);
  const original = readFileSync(join(publicDir, 'app.js'));
  const gz = await f.get('/app.js', { 'accept-encoding': 'gzip, deflate, br' });
  assert.equal(gz.status, 200);
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.equal(Number(gz.headers['content-length']), gz.body.length);
  assert(gz.body.length < original.length / 2, `gzip de ${gz.body.length} bytes`);
  assert.deepEqual(gunzipSync(gz.body), original);
  assert.equal(gz.headers['cache-control'], 'private, no-cache');
  assert.equal(gz.headers.vary, 'Accept-Encoding');
  assert.match(gz.headers.etag, /^"[A-Za-z0-9_-]{27}-gz"$/);
  assert.equal(gz.headers['x-content-type-options'], 'nosniff');
  assert.match(gz.headers['content-security-policy'], /default-src 'self'/);

  const plain = await f.get('/app.js');
  assert.equal(plain.status, 200);
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.deepEqual(plain.body, original);
  assert.equal(Number(plain.headers['content-length']), original.length);
  assert.equal(plain.headers.etag, gz.headers.etag.replace('-gz"', '"'));
});

test('1.30: Accept-Encoding só vale com gzip explícito e q diferente de zero', async t => {
  const f = await fixture(t);
  const cases = [
    ['gzip;q=0', undefined],
    ['GZIP; Q=0.000', undefined],
    ['*', undefined],
    ['br', undefined],
    ['br, gzip;q=0.5', 'gzip'],
    ['Gzip', 'gzip'],
  ];
  for (const [header, expected] of cases) {
    const response = await f.get('/styles.css', { 'accept-encoding': header });
    assert.equal(response.status, 200, header);
    assert.equal(response.headers['content-encoding'], expected, header);
  }
});

test('1.30: If-None-Match com o ETag da mesma codificação devolve 304 sem corpo; outro ETag devolve o arquivo', async t => {
  const f = await fixture(t);
  const first = await f.get('/', { 'accept-encoding': 'gzip' });
  const etag = first.headers.etag;
  for (const header of [etag, `W/${etag}`, `"outro", ${etag}`, '*']) {
    const again = await f.get('/', { 'accept-encoding': 'gzip', 'if-none-match': header });
    assert.equal(again.status, 304, header);
    assert.equal(again.body.length, 0);
    assert.equal(again.headers.etag, etag);
    assert.equal(again.headers['cache-control'], 'private, no-cache');
  }
  // O ETag do gzip não serve para a versão sem compressão, e um ETag velho não serve para nenhuma.
  const identity = await f.get('/', { 'if-none-match': etag });
  assert.equal(identity.status, 200);
  assert.equal(identity.headers['content-encoding'], undefined);
  const stale = await f.get('/', { 'accept-encoding': 'gzip', 'if-none-match': '"velho"' });
  assert.equal(stale.status, 200);
  assert(stale.body.length > 0);
});

test('1.30: HEAD traz os cabeçalhos da representação sem corpo', async t => {
  const f = await fixture(t);
  const head = await f.get('/client.mjs', { 'accept-encoding': 'gzip' }, 'HEAD');
  const get = await f.get('/client.mjs', { 'accept-encoding': 'gzip' });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(head.headers['content-encoding'], 'gzip');
  assert.equal(head.headers['content-length'], get.headers['content-length']);
  assert.equal(head.headers.etag, get.headers.etag);
});

test('1.30: API e rota inexistente continuam sem compressão e com no-store', async t => {
  const f = await fixture(t);
  for (const path of ['/healthz', '/.well-known/smartme.json', '/nao-existe']) {
    const response = await f.get(path, { 'accept-encoding': 'gzip' });
    assert.equal(response.headers['content-encoding'], undefined, path);
    assert.equal(response.headers['cache-control'], 'no-store', path);
    assert.equal(response.headers.etag, undefined, path);
  }
});
