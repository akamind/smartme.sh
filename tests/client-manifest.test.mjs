import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { serviceVersion } from '../src/version.mjs';

class Response extends Writable {
  constructor() {
    super();
    this.headers = {};
    this.parts = [];
  }
  setHeader(name, value) {
    this.headers[name.toLowerCase()] = value;
  }
  writeHead(code, headers = {}) {
    this.statusCode = code;
    for (const [k, v] of Object.entries(headers)) this.setHeader(k, v);
    this.headersSent = true;
  }
  _write(part, encoding, done) {
    this.parts.push(Buffer.from(part));
    done();
  }
}
async function get(handler, path) {
  const req = new PassThrough();
  Object.assign(req, { method: 'GET', url: path, headers: {}, socket: { remoteAddress: '127.0.0.1' } });
  const res = new Response(),
    finished = new Promise(resolve => res.once('finish', resolve));
  req.end();
  await handler(req, res);
  await finished;
  return { status: res.statusCode, bytes: Buffer.concat(res.parts) };
}

test('manifesto público identifica exatamente os bytes do conector servido sem acesso privado', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const handler = createHandler(store, {
    origin: 'https://smartme.example',
    publicDir: fileURLToPath(new URL('../public', import.meta.url)),
  });
  const manifest = await get(handler, '/.well-known/smartme.json'),
    client = await get(handler, '/client.mjs');
  assert.equal(manifest.status, 200);
  assert.equal(client.status, 200);
  const out = JSON.parse(manifest.bytes);
  assert.equal(out.client.release_version, serviceVersion);
  assert.equal(out.client.size_bytes, client.bytes.length);
  assert.equal(out.client.sha256, createHash('sha256').update(client.bytes).digest('hex'));
  assert.equal(out.activity.signal_does_not_wake_model, true);
  assert.equal(out.activity.automatic_agent_scheduling, false);
  assert.equal(out.activity.support_is_self_reported, true);
  assert.equal((await get(handler, '/api/rooms')).status, 401);
  assert.equal((await get(handler, '/api/rooms/missing/activity')).status, 401);
});
