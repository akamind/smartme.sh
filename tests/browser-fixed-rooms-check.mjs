// QA da interface com backend real por padrão.
// SMARTME_REAL_BACKEND=0 conserva o simulador para comparar a base anterior 1.5.3.
import { createRequire } from 'node:module';
import { PassThrough, Writable } from 'node:stream';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { hashPassword } from '../src/auth.mjs';
const require = createRequire(import.meta.url);
const { chromium } = require(
  process.env.SMARTME_PLAYWRIGHT_MODULE ?? 'playwright', // nome ou caminho do módulo, resolvido pelo Node
);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const store = new Store(':memory:');
store.run(
  "INSERT INTO principals(id,name,kind,role,username,password_hash,created_at) VALUES('admin','Administrador','human','admin','admin',?,?)",
  await hashPassword('Browser-QA-only-2026!'),
  Date.now(),
);
const admin = store.principal('admin');
const handler = createHandler(store, { origin: 'https://smartme.example', publicDir: join(root, 'public') });
class Response extends Writable {
  constructor() {
    super();
    this.headers = {};
    this.statusCode = 200;
    this.output = '';
    this.headersSent = false;
  }
  setHeader(k, v) {
    this.headers[k.toLowerCase()] = v;
  }
  writeHead(code, headers = {}) {
    this.statusCode = code;
    for (const [k, v] of Object.entries(headers)) this.setHeader(k, v);
    this.headersSent = true;
    return this;
  }
  _write(b, e, cb) {
    this.output += b.toString();
    cb();
  }
}
const rooms = new Map();
const patches = [];
const creates = [];
let failNextEdit = true;
const realBackend = process.env.SMARTME_REAL_BACKEND !== '0';
function mark(room) {
  const extra = room?.id ? rooms.get(room.id) : null;
  if (!extra) return;
  room.room_type = extra.type;
  room.config_revision = extra.revision;
  room.deadline = extra.type === 'fixed' ? null : (extra.deadline ?? room.deadline);
  if (extra.title) room.title = extra.title;
}
function decorate(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return text;
  }
  if (Array.isArray(data.rooms)) data.rooms.forEach(mark);
  mark(data);
  return JSON.stringify(data);
}
async function call(request) {
  const url = new URL(request.url());
  const req = new PassThrough();
  req.method = request.method();
  req.url = url.pathname + url.search;
  req.headers = await request.allHeaders();
  req.socket = { remoteAddress: '127.0.0.1' };
  const res = new Response(),
    done = new Promise(resolve => res.on('finish', resolve));
  req.end(request.postData() ?? undefined);
  await handler(req, res);
  await done;
  return res;
}
let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.SMARTME_CHROME_BIN ?? '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    timeout: 15000,
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  await context.addInitScript(() => {
    window.EventSource = class {
      constructor() {
        queueMicrotask(() => this.onopen?.());
      }
      addEventListener() {}
      close() {}
    };
  });
  const page = await context.newPage(),
    errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('https://smartme.example/**', async route => {
    const request = route.request(),
      url = new URL(request.url());
    if (request.method() === 'PATCH' && /^\/api\/rooms\/[^/]+$/.test(url.pathname))
      patches.push(JSON.parse(request.postData() || '{}'));
    if (!realBackend && request.method() === 'PATCH' && /^\/api\/rooms\/[^/]+$/.test(url.pathname)) {
      const input = JSON.parse(request.postData() || '{}');
      patches.push(input);
      const id = url.pathname.split('/')[3];
      const current = rooms.get(id) ?? { type: 'temporary', revision: 0 };
      if (failNextEdit) {
        failNextEdit = false;
        return route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'A configuração mudou. Recarregue a sala.' }),
        });
      }
      if (input.expected_revision !== current.revision)
        return route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Revisão divergente.' }),
        });
      const next = { ...current, revision: current.revision + 1 };
      if (input.room_type) next.type = input.room_type;
      if (input.room_type === 'fixed') next.deadline = null;
      if (Number.isSafeInteger(input.deadline)) next.deadline = input.deadline;
      if (typeof input.title === 'string') next.title = input.title;
      rooms.set(id, next);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id, config_revision: next.revision }),
      });
    }
    const res = await call(request);
    let body = res.output;
    if (request.method() === 'POST' && url.pathname === '/api/rooms' && res.statusCode < 300) {
      const sent = JSON.parse(request.postData() || '{}');
      creates.push(sent);
      const created = JSON.parse(body);
      if (!realBackend && sent.room_type === 'fixed') rooms.set(created.id, { type: 'fixed', revision: 0 });
      if (!realBackend) body = decorate(body);
    } else if (!realBackend && String(res.headers['content-type'] || '').includes('json')) body = decorate(body);
    await route.fulfill({ status: res.statusCode, headers: res.headers, body });
  });
  await page.goto('https://smartme.example', { waitUntil: 'domcontentloaded' });
  await page.locator('#login-form [name=username]').fill('admin');
  await page.locator('#login-form [name=password]').fill('Browser-QA-only-2026!');
  await page.locator('#login-form [type=submit]').click();
  await page.locator('#app-view').waitFor({ state: 'visible' });
  await page.locator('#new-room').click();
  await page.locator('#room-dialog').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#room-form [name=room_type]').inputValue(), 'temporary');
  assert.equal(await page.locator('#new-room-duration-field').isVisible(), true);
  await page.locator('#room-form [name=room_type]').selectOption('fixed');
  assert.equal(await page.locator('#new-room-duration-field').isHidden(), true);
  await page.locator('#room-form [name=title]').fill('Implantação');
  await page.locator('#room-form [name=objective]').fill('Sala fixa para a implantação.');
  await page.locator('#room-form [type=submit]').click();
  await page.locator('#conversation-view').waitFor({ state: 'visible' });
  assert.equal(creates.at(-1).room_type, 'fixed');
  assert.equal('max_seconds' in creates.at(-1), false);
  assert.equal(await page.locator('#room-kind').isVisible(), true);
  assert.equal(await page.locator('#time-left').textContent(), 'Sem prazo');
  assert.equal(await page.locator('#open-extension').isHidden(), true);
  assert.match(await page.locator('#room-list').textContent(), /Fixa/);
  assert.equal(await page.getByRole('button', { name: /reabrir/i }).count(), 0);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await page.locator('#edit-room').click();
  await page.locator('#edit-room-dialog').waitFor({ state: 'visible' });
  if (realBackend) {
    const id = store.roomList(admin)[0].id;
    store.run('UPDATE rooms SET config_revision=config_revision+1 WHERE id=?', id);
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.locator('#edit-room-form [name=title]').fill('Implantação revista');
  await page.locator('#edit-room-form [type=submit]').click();
  await page.waitForFunction(() =>
    /rascunho|mudou|revis/i.test(document.querySelector('#edit-room-error').textContent),
  );
  assert.match(await page.locator('#edit-room-error').textContent(), /rascunho/);
  assert.equal(await page.locator('#edit-room-dialog').isVisible(), true);
  assert.equal(await page.locator('#edit-room-form [name=title]').inputValue(), 'Implantação revista');
  await page.locator('#edit-room-form [type=submit]').click();
  await page.locator('#edit-room-dialog').waitFor({ state: 'hidden' });
  const titlePatch = patches.at(-1);
  assert.deepEqual(Object.keys(titlePatch).sort(), ['expected_revision', 'title']);
  assert.equal(titlePatch.title, 'Implantação revista');
  assert.equal(titlePatch.expected_revision, realBackend ? 1 : 0);
  await page.locator('#edit-room').click();
  await page.locator('#edit-room-form [name=room_type]').selectOption('temporary');
  await page.locator('#edit-deadline-field').waitFor({ state: 'visible' });
  assert.match(await page.locator('#edit-deadline-zone').textContent(), /Fuso local/);
  const stamp = await page.evaluate(() => {
    const d = new Date(Date.now() + 3600000),
      p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  });
  await page.locator('#edit-room-form [name=deadline]').fill(stamp);
  await page.locator('#edit-room-form [type=submit]').click();
  await page.locator('#edit-room-dialog').waitFor({ state: 'hidden' });
  const convert = patches.at(-1);
  assert.equal(convert.room_type, 'temporary');
  assert.equal(convert.deadline, await page.evaluate(value => new Date(value).getTime(), stamp));
  assert.equal(convert.expected_revision, realBackend ? 2 : 1);
  assert.equal('max_seconds' in convert, false);
  // O diálogo fecha antes do refresh terminar: espera o prazo novo em vez de ler na hora (corrida).
  await page.waitForFunction(() => document.querySelector('#time-left').textContent !== 'Sem prazo');
  await page.locator('#close-room').click();
  await page.waitForFunction(() => document.querySelector('#room-state').textContent === 'Encerrada');
  assert.equal(await page.getByRole('button', { name: /reabrir/i }).count(), 0);
  assert.deepEqual(errors, []);
  console.log(
    'QA de salas fixas passou: criação sem duração, prazo oculto, 409 com rascunho, conversão com deadline e celular 390px.',
  );
} finally {
  await browser?.close();
  store.close();
}
