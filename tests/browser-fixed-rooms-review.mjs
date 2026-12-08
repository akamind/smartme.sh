// QA independente da UI: Store/HTTP reais, identidades fictícias e storage temporário.
// Não acessa produção, não inicia workers e não chama modelos.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { PassThrough, Writable } from 'node:stream';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';
import { hashPassword } from '../src/auth.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(
  process.env.SMARTME_PLAYWRIGHT_MODULE ?? 'playwright', // nome ou caminho do módulo, resolvido pelo Node
);
const root = fileURLToPath(new URL('../', import.meta.url));
const directory = await mkdtemp(join(tmpdir(), 'smartme-fixed-browser-review-'));
const now = Date.now(),
  store = new Store(':memory:', { clock: () => now });
const password = 'Fixed-room-browser-fixture-2026!';
store.run(
  "INSERT INTO principals(id,name,kind,role,username,password_hash,created_at) VALUES('admin','Chefe','human','admin','admin',?,?)",
  await hashPassword(password),
  now,
);
const admin = store.principal('admin');
const agent = store.createPrincipal(admin, { name: 'Codex-QA-salas', provider: 'codex' });
const reader = store.createPrincipal(
  admin,
  { name: 'Pessoa observadora QA', kind: 'human', username: 'observer' },
  await hashPassword(password),
);
const legacy = store.createRoom(admin, {
  title: 'Temporária anterior ainda não iniciada',
  objective: 'Preservar o comportamento anterior',
  participation_mode: 'open',
  max_seconds: 3600,
  participants: [agent.participant.id, reader.participant.id],
});
const files = await createRoomFileService(store, { rootDir: join(directory, 'files') });
store.fileService = files;
const handler = createHandler(store, {
  origin: 'https://smartme.example',
  publicDir: join(root, 'public'),
  fileService: files,
});
const calls = [],
  errors = [];
let browser;

class Response extends Writable {
  constructor() {
    super();
    this.headers = {};
    this.statusCode = 200;
    this.headersSent = false;
    this.parts = [];
  }
  setHeader(name, value) {
    this.headers[name.toLowerCase()] = value;
  }
  writeHead(status, headers = {}) {
    this.statusCode = status;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
    this.headersSent = true;
    return this;
  }
  _write(chunk, encoding, callback) {
    this.parts.push(Buffer.from(chunk));
    callback();
  }
}

async function newPage(username) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 960 },
    timezoneId: 'America/Sao_Paulo',
    locale: 'pt-BR',
  });
  await context.addInitScript(() => {
    window.EventSource = class {
      constructor() {
        this.listeners = {};
        window.__smartmeReviewEvents = this;
        queueMicrotask(() => this.onopen?.());
      }
      addEventListener(name, callback) {
        this.listeners[name] = callback;
      }
      close() {}
    };
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => dialog.accept());
  await page.route('https://smartme.example/**', async route => {
    const request = route.request(),
      url = new URL(request.url()),
      req = new PassThrough();
    Object.assign(req, {
      method: request.method(),
      url: url.pathname + url.search,
      headers: await request.allHeaders(),
      socket: { remoteAddress: '127.0.0.1' },
    });
    const res = new Response(),
      finished = new Promise(resolve => res.once('finish', resolve));
    req.end(request.postDataBuffer() ?? undefined);
    await handler(req, res);
    await finished;
    if (url.pathname.startsWith('/api/rooms') && ['POST', 'PATCH'].includes(req.method)) {
      calls.push({
        method: req.method,
        path: url.pathname,
        data: JSON.parse(request.postData() ?? '{}'),
        status: res.statusCode,
      });
    }
    await route.fulfill({ status: res.statusCode, headers: res.headers, body: Buffer.concat(res.parts) });
  });
  await page.goto('https://smartme.example', { waitUntil: 'domcontentloaded' });
  await page.locator('#login-form [name=username]').fill(username);
  await page.locator('#login-form [name=password]').fill(password);
  await page.locator('#login-form [type=submit]').click();
  await page.locator('#app-view').waitFor({ state: 'visible' });
  return page;
}

async function selectRoom(page, id) {
  const row = page.locator(`[data-room="${id}"]`);
  if (!(await row.isVisible())) {
    if (await page.locator('#toggle-sidebar').isVisible()) await page.locator('#toggle-sidebar').click();
  }
  await row.click();
  await page.locator('#conversation-view').waitFor({ state: 'visible' });
  await page.waitForFunction(
    title => document.querySelector('#room-title').textContent === title,
    store.roomDetail(admin, id).title,
  );
}

async function reloadRoom(page, id) {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#app-view').waitFor({ state: 'visible' });
  await selectRoom(page, id);
}

async function editor(page) {
  await page.getByRole('button', { name: /^Editar sala$/u }).click();
  const form = page.locator('dialog[open] form').filter({ has: page.locator('[name=room_type]') });
  await form.waitFor({ state: 'visible' });
  assert.equal(await form.count(), 1, 'o editor aberto deve identificar uma única sala');
  return form;
}

async function submitEdit(page, form, expectedStatus = 200) {
  const response = page.waitForResponse(
    response =>
      response.request().method() === 'PATCH' && /^\/api\/rooms\/[^/]+$/.test(new URL(response.url()).pathname),
  );
  const reread = page.waitForResponse(
    response => response.request().method() === 'GET' && /^\/api\/rooms\/[^/]+$/.test(new URL(response.url()).pathname),
  );
  await form.locator('[type=submit]').click();
  assert.equal((await response).status(), expectedStatus);
  if (expectedStatus === 200) await form.waitFor({ state: 'hidden' });
  const current = await (await reread).json();
  await page.waitForFunction(
    room =>
      document.querySelector('#room-title').textContent === room.title &&
      document.querySelector('#room-objective').textContent === room.objective &&
      document.querySelector('#room-kind').hidden === (room.room_type !== 'fixed'),
    current,
  );
  return calls.filter(call => call.method === 'PATCH').at(-1);
}

function changedFields(call, expected, { optional = {} } = {}) {
  assert(Number.isSafeInteger(call.data.expected_revision), 'a edição deve enviar a revisão que foi lida');
  for (const [key, value] of Object.entries(optional))
    if (Object.hasOwn(call.data, key)) assert.deepEqual(call.data[key], value);
  assert.deepEqual(
    Object.keys(call.data)
      .filter(key => !Object.hasOwn(optional, key))
      .sort(),
    ['expected_revision', ...expected].sort(),
    'o PATCH deve conter somente a intenção editada, sem reenviar campos antigos',
  );
}

function preserved(id) {
  const room = store.roomDetail(admin, id);
  return {
    id: room.id,
    state: room.state,
    started_at: room.started_at,
    turn_count: room.turn_count,
    chars_used: room.chars_used,
    messages: room.messages,
    members: store.all('SELECT * FROM members WHERE room_id=? ORDER BY principal_id', id),
    files: files.listFiles(admin, id).files,
  };
}

async function assertFixedPresentation(page) {
  assert.match(await page.locator('#time-left').textContent(), /sem prazo|sem expiraç|fixa/iu);
  assert.doesNotMatch(await page.locator('#time-left').textContent(), /ao iniciar|NaN|null/iu);
  assert.equal(await page.locator('#open-extension').isVisible(), false, 'fixa não oferece extensão de prazo');
  assert.equal(await page.locator('#deadline-controls').isVisible(), false);
}

async function forbiddenEdit(page, id) {
  return page.evaluate(async roomId => {
    const me = await (await fetch('/api/me')).json();
    const response = await fetch('/api/rooms/' + roomId, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf },
      body: JSON.stringify({ title: 'Tentativa sem autorização' }),
    });
    return response.status;
  }, id);
}

try {
  browser = await chromium.launch({
    executablePath: process.env.SMARTME_CHROME_BIN ?? '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    timeout: 15000,
  });
  const page = await newPage('admin');
  await selectRoom(page, legacy.id);
  assert.equal(store.roomDetail(admin, legacy.id).deadline, null);
  assert.match(
    await page.locator('#time-left').textContent(),
    /ao iniciar/iu,
    'temporária sem primeira mensagem não deve ser confundida com fixa',
  );
  assert.equal(await page.locator('#open-extension').isVisible(), true);

  await page.locator('#new-room').click();
  const create = page.locator('#room-form');
  assert.equal(
    await create.locator('[name=room_type]').inputValue(),
    'temporary',
    'o padrão legado continua temporário',
  );
  await create.locator('[name=title]').fill('Sala fixa em revisão independente');
  await create.locator('[name=objective]').fill('Tema inicial\nEspecificações preservadas em conversões');
  await create.locator('[name=room_type]').selectOption('fixed');
  if (await create.locator('[name=minutes]').count())
    assert.equal(await create.locator('[name=minutes]').isVisible(), false);
  await create.locator(`[name=participant][value="${reader.participant.id}"]`).check();
  const createdResponse = page.waitForResponse(
    response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/rooms',
  );
  await create.getByRole('button', { name: /^Criar sala/u }).click();
  const created = await createdResponse;
  assert.equal(created.status(), 201);
  const room = await created.json(),
    roomId = room.id,
    creation = calls.find(call => call.path === '/api/rooms');
  assert.equal(room.room_type, 'fixed');
  assert.equal(room.deadline, null);
  assert.equal(creation.data.room_type, 'fixed');
  for (const key of ['minutes', 'max_seconds', 'deadline'])
    assert(!Object.hasOwn(creation.data, key), 'criação fixa não deve enviar duração: ' + key);
  await page.waitForFunction(title => document.querySelector('#room-title').textContent === title, room.title);
  await assertFixedPresentation(page);

  let form = await editor(page);
  await form.locator('[name=title]').fill('Implantação · QA independente');
  await form.locator('[name=objective]').fill('Tema editado\nEspecificações editadas sem trocar a sala');
  let patch = await submitEdit(page, form);
  changedFields(patch, ['title', 'objective']);
  assert.equal(patch.data.expected_revision, room.config_revision);
  assert.equal(store.roomDetail(admin, roomId).title, 'Implantação · QA independente');

  const bytes = Buffer.from('Arquivo preservado pelas conversões da sala.');
  const upload = files.beginUpload(admin, {
    room_id: roomId,
    name: 'especificacao.txt',
    size_bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    request_key: 'fixed-browser-upload',
  }).upload;
  await files.receive(admin, upload.id, [bytes]);
  const published = await files.publish(admin, {
    upload_id: upload.id,
    request_key: 'fixed-browser-publish',
    notify: 'none',
  });
  await reloadRoom(page, roomId);
  await page.locator(`[data-file-id="${published.file.id}"]`).first().waitFor({ state: 'attached' });
  const beforePause = store.roomDetail(admin, roomId);
  await page.getByRole('button', { name: /Pausar/u }).click();
  await page.waitForFunction(() => document.querySelector('#room-state').textContent === 'Pausada');
  const pause = calls.filter(call => call.path === `/api/rooms/${roomId}/control`).at(-1);
  assert.equal(pause.data.expected_revision, beforePause.config_revision);
  const saved = preserved(roomId);

  form = await editor(page);
  await form.locator('[name=room_type]').selectOption('temporary');
  const deadlineInput = form.locator('input[type=datetime-local]');
  await deadlineInput.waitFor({ state: 'visible' });
  const deadline = Math.ceil((now + 3600000) / 60000) * 60000;
  const local = await page.evaluate(value => {
    const date = new Date(value),
      pad = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }, deadline);
  assert.equal(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone), 'America/Sao_Paulo');
  assert.notEqual(new Date(local + 'Z').getTime(), deadline, 'o caso de teste deve distinguir horário local de UTC');
  await deadlineInput.fill(local);
  patch = await submitEdit(page, form);
  changedFields(patch, ['room_type', 'deadline']);
  assert.equal(patch.data.deadline, deadline, 'datetime-local deve virar epoch em ms no fuso do navegador');
  assert.deepEqual(preserved(roomId), saved);
  assert.equal(store.roomDetail(admin, roomId).deadline, deadline);
  assert.equal(await page.locator('#open-extension').isVisible(), true);

  form = await editor(page);
  await form.locator('[name=room_type]').selectOption('fixed');
  patch = await submitEdit(page, form);
  changedFields(patch, ['room_type'], { optional: { deadline: null } });
  assert.deepEqual(preserved(roomId), saved);
  assert.equal(store.roomDetail(admin, roomId).deadline, null);
  await assertFixedPresentation(page);
  await page.getByRole('button', { name: /Retomar/u }).click();
  await page.waitForFunction(() => document.querySelector('#room-state').textContent === 'Ativa');

  form = await editor(page);
  const oldObjective = await form.locator('[name=objective]').inputValue();
  const stale = store.roomDetail(admin, roomId).config_revision;
  await form.locator('[name=title]').fill('Rascunho local que precisa sobreviver ao conflito');
  store.configureRoom(admin, roomId, {
    objective: 'Especificação concorrente mantida no servidor',
    expected_revision: stale,
  });
  patch = await submitEdit(page, form, 409);
  changedFields(patch, ['title']);
  assert.equal(patch.data.expected_revision, stale);
  assert.equal(await form.isVisible(), true, 'o conflito não fecha nem descarta o editor');
  assert.equal(await form.locator('[name=title]').inputValue(), 'Rascunho local que precisa sobreviver ao conflito');
  assert.equal(await form.locator('[name=objective]').inputValue(), oldObjective);
  assert.equal(store.roomDetail(admin, roomId).objective, 'Especificação concorrente mantida no servidor');
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /Fechar|Cancelar/u })
    .first()
    .click();
  await reloadRoom(page, roomId);
  form = await editor(page);
  await form.locator('[name=title]').fill('Implantação · intenção reaplicada após releitura');
  patch = await submitEdit(page, form);
  changedFields(patch, ['title']);
  assert.equal(
    store.roomDetail(admin, roomId).objective,
    'Especificação concorrente mantida no servidor',
    'reaplicar o título não sobrescreve o campo concorrente',
  );

  const observer = await newPage('observer');
  await selectRoom(observer, roomId);
  for (const name of [/^Editar sala$/u, /^Encerrar$/u, /Pausar|Retomar/u, /Estender prazo/u])
    assert.equal(await observer.getByRole('button', { name }).isVisible(), false);
  assert.equal(await observer.locator('#message-form').isVisible(), false);
  assert.equal(await forbiddenEdit(observer, roomId), 403, 'esconder o editor não substitui autorização no servidor');
  assert.equal(store.roomDetail(admin, roomId).title, 'Implantação · intenção reaplicada após releitura');

  await mkdir(join(root, 'run'), { recursive: true });
  await page.screenshot({ path: join(root, 'run/fixed-rooms-independent-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    'painel móvel sem rolagem horizontal',
  );
  form = await editor(page);
  assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    'editor móvel sem rolagem horizontal',
  );
  await page.screenshot({ path: join(root, 'run/fixed-rooms-independent-mobile.png'), fullPage: true });
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /Fechar|Cancelar/u })
    .first()
    .click();
  await page.setViewportSize({ width: 1440, height: 960 });

  const beforeClose = store.roomDetail(admin, roomId);
  await page.getByRole('button', { name: /^Encerrar$/u }).click();
  await page.waitForFunction(() => document.querySelector('#room-state').textContent === 'Encerrada');
  const closed = calls.filter(call => call.path === `/api/rooms/${roomId}/control`).at(-1);
  assert.equal(closed.data.expected_revision, beforeClose.config_revision);
  assert.equal(await page.getByRole('button', { name: /^Editar sala$/u }).isVisible(), false);
  assert.equal(await page.getByRole('button', { name: /Pausar|Retomar/u }).isVisible(), false);
  assert.equal(await page.locator('#open-extension').isVisible(), false);
  assert.equal(await page.locator('#message-body').isDisabled(), true);
  const denied = await page.evaluate(
    async ({ id, deadline, revision }) => {
      const me = await (await fetch('/api/me')).json();
      const response = await fetch('/api/rooms/' + id, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf },
        body: JSON.stringify({ room_type: 'temporary', deadline, expected_revision: revision }),
      });
      return response.status;
    },
    { id: roomId, deadline, revision: store.roomDetail(admin, roomId).config_revision },
  );
  assert.equal(denied, 409);
  assert.equal(store.roomDetail(admin, roomId).state, 'closed');
  assert.equal(files.listFiles(admin, roomId).files[0].id, published.file.id);
  assert.deepEqual(errors, []);
  console.log(
    'QA independente de salas fixas passou: criação, edição mínima, conversões, fuso, preservação de dados, conflito 409 com rascunho, observer, desktop/celular e encerramento.',
  );
} finally {
  await browser?.close();
  store.close();
  await rm(directory, { recursive: true, force: true });
}
