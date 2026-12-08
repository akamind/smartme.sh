// QA do som, da linha de atividade e do botão Remover. A API de atividade é simulada.
import { createRequire } from 'node:module';
import { PassThrough, Writable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { hashPassword } from '../src/auth.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.SMARTME_PLAYWRIGHT_MODULE ?? 'playwright'); // nome ou caminho, resolvido pelo Node
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const store = new Store(':memory:');
store.run(
  "INSERT INTO principals(id,name,kind,role,username,password_hash,created_at) VALUES('admin','Administrador','human','admin','admin',?,?)",
  await hashPassword('Browser-QA-only-2026!'),
  Date.now(),
);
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
const activityPosts = [];
const removals = [];
let roomGets = 0;
const snapshot = {
  room_id: null,
  generation: 'gen-1',
  server_now: 1_000_000,
  activities: [],
  capabilities: [
    { participant_id: 'quiet', support: 'none', reported_at: 1_000_000 },
    { participant_id: 'later', support: 'unknown', reported_at: 1_000_000 },
  ],
};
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
    executablePath: process.env.SMARTME_CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    timeout: 15000,
  });
  // 1.17: painel bilíngue; as asserções abaixo conferem o português (/i18n.js vem do handler real).
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: 'pt-BR' });
  await context.addInitScript(() => {
    window.__pins = 0;
    window.AudioContext = class {
      constructor() {
        this.state = 'running';
        this.currentTime = 0;
      }
      resume() {
        this.state = 'running';
        return Promise.resolve();
      }
      createOscillator() {
        return {
          type: 'sine',
          frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
          connect() {},
          start() {
            window.__pins += 1;
          },
          stop() {},
        };
      }
      createGain() {
        return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} };
      }
    };
    window.EventSource = class {
      constructor() {
        window.__sse = this;
        this.listeners = {};
        queueMicrotask(() => this.onopen?.());
      }
      addEventListener(type, fn) {
        this.listeners[type] = fn;
      }
      close() {}
    };
  });
  const page = await context.newPage(),
    errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('https://smartme.example/**', async route => {
    const request = route.request(),
      url = new URL(request.url());
    if (url.pathname === '/panel-activity.js')
      return route.fulfill({
        status: 200,
        contentType: 'text/javascript; charset=utf-8',
        body: readFileSync(join(root, 'public/panel-activity.js')),
      });
    if (request.method() === 'GET' && url.pathname === '/api/rooms') roomGets += 1;
    if (/\/api\/rooms\/[^/]+\/activity$/.test(url.pathname)) {
      const id = url.pathname.split('/')[3];
      snapshot.room_id = id;
      if (request.method() === 'POST') {
        const body = JSON.parse(request.postData() || '{}');
        activityPosts.push(body);
        const now = snapshot.server_now + 1000;
        snapshot.server_now = now;
        if (body.action === 'end')
          snapshot.activities = snapshot.activities.filter(item => item.activity_id !== body.activity_id);
        else
          snapshot.activities = [
            {
              activity_id: body.activity_id,
              participant_id: 'admin',
              name: 'Administrador',
              kind: 'human',
              phase: body.phase,
              seq: body.seq,
              started_at: now,
              updated_at: now,
              expires_at: now + 5000,
              state: 'active',
              trigger_message_ids: [],
              response_request_ids: [],
            },
          ];
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(snapshot) });
    }
    if (request.method() === 'PUT' && /\/api\/rooms\/[^/]+\/members$/.test(url.pathname)) {
      const body = JSON.parse(request.postData() || '{}');
      if (body.role === 'removed') {
        removals.push(body);
        store.run(
          'DELETE FROM members WHERE room_id=? AND principal_id=?',
          url.pathname.split('/')[3],
          body.participant_id,
        );
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      }
    }
    const res = await call(request);
    await route.fulfill({ status: res.statusCode, headers: res.headers, body: res.output });
  });
  await page.goto('https://smartme.example', { waitUntil: 'domcontentloaded' });
  await page.locator('#login-form [name=username]').fill('admin');
  await page.locator('#login-form [name=password]').fill('Browser-QA-only-2026!');
  await page.locator('#login-form [type=submit]').click();
  await page.locator('#app-view').waitFor({ state: 'visible' });
  await page.locator('#new-room').click();
  await page.locator('#room-dialog').waitFor({ state: 'visible' });
  await page.locator('#room-form [name=title]').fill('Implantação');
  await page.locator('#room-form [name=objective]').fill('Sala para o aviso sonoro.');
  await page.locator('#room-form [name=room_type]').selectOption('fixed');
  await page.locator('#room-form [type=submit]').click();
  try {
    await page.locator('#conversation-view').waitFor({ state: 'visible', timeout: 8000 });
  } catch (error) {
    const info = await page.evaluate(() => ({
      toast: document.querySelector('#toast')?.textContent,
      dialog: document.querySelector('#room-dialog')?.open,
      errors: window.__errs || null,
    }));
    throw new Error(JSON.stringify(info) + ' ' + errors.join(' | '), { cause: error });
  }
  assert.equal(await page.locator('#edit-room').isVisible(), true);
  assert.equal(await page.locator('#toggle-sound').textContent(), 'Ativar som');
  const emit = data => page.evaluate(payload => window.__sse.listeners.update({ data: JSON.stringify(payload) }), data);
  const emitActivity = data =>
    page.evaluate(payload => window.__sse.listeners.activity({ data: JSON.stringify(payload) }), data);
  const roomId = store.roomList(store.principal('admin'))[0].id;
  await emit({ room_id: roomId, type: 'message' });
  await emit({
    room_id: roomId,
    type: 'message',
    notification: { id: 'old', author_id: 'other', kind: 'room', initial_replay: true },
  });
  await emit({
    room_id: roomId,
    type: 'message',
    notification: { id: 'mine', author_id: 'admin', kind: 'room', initial_replay: false },
  });
  assert.equal(await page.evaluate(() => window.__pins), 0);
  await page.locator('#test-sound').click();
  assert.equal(await page.evaluate(() => window.__pins), 1);
  await page.locator('#toggle-sound').click();
  assert.equal(await page.locator('#toggle-sound').textContent(), 'Desligar som');
  assert.equal(await page.evaluate(() => localStorage.getItem('smartme-message-sound')), 'on');
  await emit({
    room_id: roomId,
    type: 'message',
    notification: { id: 'new-1', author_id: 'other', kind: 'room', initial_replay: false },
  });
  await emit({
    room_id: roomId,
    type: 'message',
    notification: { id: 'new-1', author_id: 'other', kind: 'direct', initial_replay: false },
  });
  await page.waitForTimeout(50);
  assert.equal(await page.evaluate(() => window.__pins), 2);
  const before = roomGets;
  await emitActivity({
    room_id: roomId,
    generation: 'gen-1',
    server_now: 5_000_000,
    activities: [
      {
        activity_id: 'a1',
        participant_id: 'codex',
        name: 'Codex',
        kind: 'agent',
        phase: 'working',
        seq: 2,
        started_at: 4_900_000,
        updated_at: 5_000_000,
        expires_at: 5_030_000,
        state: 'active',
        trigger_message_ids: [],
        response_request_ids: [],
      },
      {
        activity_id: 'old-human',
        participant_id: 'human',
        name: 'Visitante',
        kind: 'human',
        phase: 'typing',
        seq: 2,
        started_at: 1,
        updated_at: 1,
        expires_at: 2,
        state: 'active',
        trigger_message_ids: [],
        response_request_ids: [],
      },
    ],
    capabilities: snapshot.capabilities,
  });
  await emitActivity({ room_id: roomId, generation: 'gen-1', server_now: 4_000_000, activities: [], capabilities: [] });
  await page.waitForTimeout(50);
  assert.equal(roomGets, before);
  assert.equal(await page.evaluate(() => window.__pins), 2);
  const line = await page.locator('#activity-line').innerText();
  assert.match(line, /Codex está pensando/);
  assert.match(line, /sem suporte a atividade/);
  assert.match(line, /atividade não informada/);
  assert.equal(/Visitante/.test(line), false);
  await page.locator('#message-body').fill('olha só');
  await page.waitForFunction(() => document.querySelector('#activity-line').textContent.includes('digitando'));
  const start = activityPosts.find(item => item.action === 'start');
  assert.equal(start.phase, 'typing');
  assert.equal(start.seq, 1);
  assert.equal('body' in start, false);
  await page.waitForTimeout(5400);
  assert.equal(
    activityPosts.some(item => item.action === 'end' && item.outcome === 'silent'),
    true,
  );
  assert.equal(/Você está digitando/.test(await page.locator('#activity-line').innerText()), false);
  store.run(
    "INSERT INTO principals(id,name,kind,provider,role,enabled,created_at) VALUES('off-agent','Agente Desligado','agent','external','observer',0,?)",
    Date.now(),
  );
  store.run('INSERT INTO members(room_id,principal_id,role) VALUES(?,?,?)', roomId, 'off-agent', 'speaker');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#conversation-view').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#toggle-sound').textContent(), 'Desligar som');
  assert.equal(await page.evaluate(() => window.__pins), 0);
  await page.locator('#room-members').click();
  await page.locator('#members-dialog').waitFor({ state: 'visible' });
  const members = await page.locator('#room-member-controls').innerText();
  assert.match(members, /Agente Desligado/);
  assert.match(members, /Acesso revogado/);
  page.once('dialog', dialog => dialog.accept());
  await page.locator('[data-remove-member="off-agent"]').click();
  await page.locator('#room-member-controls').waitFor();
  await page.waitForFunction(
    () => !document.querySelector('#room-member-controls').textContent.includes('Agente Desligado'),
  );
  assert.equal(removals.at(-1).role, 'removed');
  assert.equal(removals.at(-1).participant_id, 'off-agent');
  await page.locator('#members-dialog [data-close]').click();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  assert.deepEqual(errors, []);
  console.log('QA de som, atividade e remoção passou.');
} finally {
  await browser?.close();
}
