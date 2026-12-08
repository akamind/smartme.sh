// Exerce upload/download reais sobre a cópia isolada, com sessão e storage temporários.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { PassThrough, Writable } from 'node:stream';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';
import { hashPassword } from '../src/auth.mjs';

const require = createRequire(import.meta.url),
  { chromium } = require(
    process.env.SMARTME_PLAYWRIGHT_MODULE ?? 'playwright', // nome ou caminho do módulo, resolvido pelo Node
  );
const root = fileURLToPath(new URL('../', import.meta.url)),
  directory = await mkdtemp(join(tmpdir(), 'smartme-browser-files-')),
  store = new Store(':memory:');
const password = 'Browser-files-fixture-2026!';
store.run(
  "INSERT INTO principals(id,name,kind,role,username,password_hash,created_at) VALUES('admin','Chefe','human','admin','admin',?,?)",
  await hashPassword(password),
  Date.now(),
);
const admin = store.principal('admin'),
  agent = store.createPrincipal(admin, { name: 'Codex-Arquivos' });
const observer = store.createPrincipal(
  admin,
  { name: 'Pessoa observadora', kind: 'human', username: 'observer' },
  await hashPassword(password),
);
store.updatePrincipal(admin, observer.participant.id, { can_contact: true });
const room = store.createRoom(admin, {
  title: 'Entregas da equipe',
  objective: 'Compartilhar arquivos com os participantes autorizados',
  participation_mode: 'open',
  limit_policy: 'time_only',
  max_seconds: 7200,
  participants: [agent.participant.id, observer.participant.id],
});
const files = await createRoomFileService(store, { rootDir: directory });
store.fileService = files;
const errors = [],
  calls = [],
  catalogCalls = [];
let browser,
  handler,
  origin,
  losePublish = true,
  textReads = 0;
class Response extends Writable {
  constructor() {
    super();
    this.headers = {};
    this.statusCode = 200;
    this.headersSent = false;
    this.parts = [];
  }
  setHeader(k, v) {
    this.headers[k.toLowerCase()] = v;
  }
  writeHead(status, headers = {}) {
    this.statusCode = status;
    for (const [k, v] of Object.entries(headers)) this.setHeader(k, v);
    this.headersSent = true;
    return this;
  }
  _write(chunk, encoding, callback) {
    this.parts.push(Buffer.from(chunk));
    callback();
  }
}
const server = createServer(async (req, res) => {
  const url = new URL(req.url, origin),
    parts = [];
  for await (const chunk of req) parts.push(Buffer.from(chunk));
  const incoming = Buffer.concat(parts),
    forward = new PassThrough();
  Object.assign(forward, { url: req.url, method: req.method, headers: req.headers, socket: req.socket });
  forward.end(incoming);
  const response = new Response(),
    finished = new Promise(resolve => response.once('finish', resolve));
  await handler(forward, response);
  await finished;
  if (url.pathname.startsWith('/api/files/'))
    calls.push({
      path: url.pathname,
      method: req.method,
      data: (req.headers['content-type'] ?? '').startsWith('application/json') ? JSON.parse(incoming) : null,
      status: response.statusCode,
    });
  if (/^\/api\/rooms\/[^/]+\/files$/.test(url.pathname))
    catalogCalls.push({
      room_id: url.pathname.split('/')[3],
      cursor: url.searchParams.get('cursor'),
      status: response.statusCode,
    });
  if (url.pathname.endsWith('/text')) textReads++;
  if (losePublish && url.pathname.endsWith('/publish') && response.statusCode === 201) {
    losePublish = false;
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Resposta perdida depois da publicação; retome o mesmo envio.' }));
    return;
  }
  res.writeHead(response.statusCode, response.headers);
  res.end(Buffer.concat(response.parts));
});
async function newPage(username) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, acceptDownloads: true });
  await context.addInitScript(() => {
    window.EventSource = class {
      constructor() {
        this.listeners = {};
        window.__smartmeEvents = this;
        queueMicrotask(() => this.onopen?.());
      }
      addEventListener(name, callback) {
        this.listeners[name] = callback;
      }
      close() {}
    };
  });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.locator('#login-form [name=username]').fill(username);
  await page.locator('#login-form [name=password]').fill(password);
  const [login] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/login'),
    page.locator('#login-form [type=submit]').click(),
  ]);
  assert.equal(login.status(), 200, 'login local: ' + (await page.locator('#login-error').textContent()));
  await page.locator('#conversation-view').waitFor({ state: 'visible', timeout: 10000 });
  return page;
}
function seedFiles(count) {
  // Catálogo sintético: blobs reais e SHA são verificados nos cenários de transferência acima.
  const created = Date.now() - 2 * 3600000,
    sha256 = createHash('sha256').update('x').digest('hex');
  return store.tx(() =>
    Array.from({ length: count }, () => {
      const uploadId = randomUUID(),
        fileId = randomUUID(),
        messageId = Number(
          store.run(
            "INSERT INTO messages(room_id,author_id,body,kind,request_key,created_at) VALUES(?,?,?,'message',?,?)",
            room.id,
            admin.id,
            'Entrega antiga',
            randomUUID(),
            created,
          ).lastInsertRowid,
        );
      store.run(
        `INSERT INTO room_uploads(id,room_id,author_id,request_key,fingerprint,stage_id,file_id,name,size_bytes,sha256,description,version,state,created_at,updated_at,expires_at,message_id,published_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        uploadId,
        room.id,
        admin.id,
        randomUUID(),
        'fixture',
        randomUUID(),
        fileId,
        'entrega-' + messageId + '.txt',
        1,
        sha256,
        'Descrição ' + messageId,
        'v' + messageId,
        'published',
        created,
        created,
        created + 900000,
        messageId,
        created,
      );
      return fileId;
    }),
  );
}
const fileIds = page =>
  page.locator('#room-files-list .room-file-card').evaluateAll(cards => cards.map(card => card.dataset.fileId));
const waitFileCount = (page, count) =>
  page.waitForFunction(
    expected => document.querySelectorAll('#room-files-list .room-file-card').length === expected,
    count,
  );
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  handler = createHandler(store, { origin, secureCookies: false, publicDir: join(root, 'public'), fileService: files });
  browser = await chromium.launch({
    executablePath: process.env.SMARTME_CHROME_BIN ?? '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    timeout: 15000,
  });
  const page = await newPage('admin');
  await page.locator('#open-files').click();
  await page.locator('#files-dialog').waitFor({ state: 'visible' });
  await page.locator('#file-upload-controls summary').click();
  const bytes = Buffer.from(
      '<script>window.__fileRan=true</script>\n' + 'Revisão de arquivo <sem execução>.\n'.repeat(3500),
    ),
    sha256 = createHash('sha256').update(bytes).digest('hex');
  await page.locator('#room-file-input').setInputFiles({ name: 'entrega.html', mimeType: 'text/html', buffer: bytes });
  await page.locator('#room-file-version').fill('v2');
  await page.locator('#room-file-description').fill('<img src=x onerror="window.__fileRan=true"> Revisão da equipe.');
  await page.locator('#send-room-file').click();
  await page.waitForFunction(() =>
    document.querySelector('#file-upload-status').textContent.includes('Resposta perdida'),
  );
  assert.equal(store.get('SELECT count(*) AS n FROM room_uploads').n, 1);
  assert.equal(store.get('SELECT count(*) AS n FROM messages').n, 1);
  assert.equal(await page.locator('#room-file-input').evaluate(input => input.files[0]?.name), 'entrega.html');
  await page.locator('#send-room-file').click();
  await page.waitForFunction(() =>
    document.querySelector('#file-upload-status').textContent.includes('Arquivo publicado: entrega.html'),
  );
  await page.locator('#room-files-list .room-file-card').waitFor({ state: 'visible' });
  assert.equal(store.get('SELECT count(*) AS n FROM room_uploads').n, 1);
  assert.equal(store.get('SELECT count(*) AS n FROM messages').n, 1);
  assert.equal(calls.filter(call => call.path === '/api/files/uploads' && call.method === 'POST').length, 1);
  assert.equal(calls.filter(call => call.path.endsWith('/content') && call.method === 'PUT').length, 1);
  const publishes = calls.filter(call => call.path.endsWith('/publish'));
  assert.equal(publishes.length, 2);
  assert.equal(publishes[0].data.request_key, publishes[1].data.request_key);
  assert.equal(textReads, 0);
  assert.equal(await page.evaluate(() => window.__fileRan), undefined);
  const card = page.locator('#room-files-list .room-file-card');
  assert((await card.textContent()).includes('Chefe · v2'));
  assert((await card.textContent()).includes(sha256));
  assert.equal(await card.locator('img').count(), 0);
  assert.equal(await page.locator('#messages .message-files .room-file-card').count(), 1);
  await card.locator('[data-file-text]').click();
  await page.locator('#file-text-dialog').waitFor({ state: 'visible' });
  const first = await page.locator('#file-text-content').textContent();
  assert(first.startsWith('<script>window.__fileRan=true</script>'));
  assert(Buffer.byteLength(first) <= 16384);
  assert.equal(textReads, 1);
  assert.equal(await page.locator('#file-text-content script').count(), 0);
  assert.equal(await page.evaluate(() => window.__fileRan), undefined);
  await page.locator('#file-text-next').click();
  await page.waitForFunction(old => document.querySelector('#file-text-content').textContent !== old, first);
  assert.equal(textReads, 2);
  await page.locator('#file-text-dialog [data-close]').click();
  await page.locator('#file-text-dialog').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelector('#file-text-content').textContent === '');
  const [download] = await Promise.all([page.waitForEvent('download'), card.locator('a[download]').click()]);
  assert.equal(
    calls.filter(call => call.path.endsWith('/content') && call.method === 'GET').at(-1)?.status,
    200,
    'download autenticado deve responder bytes',
  );
  assert.equal(download.suggestedFilename(), 'entrega.html');
  assert.deepEqual(await readFile(await download.path()), bytes);
  await page.locator('#room-file-description').fill('Rascunho preservado.');
  await page.locator('#files-dialog [data-close]').click();
  await page.locator('#room-files-home #room-files-panel').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#room-file-description').inputValue(), 'Rascunho preservado.');
  await page.screenshot({ path: join(root, 'run/files-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#open-files').click();
  await page.locator('#files-dialog').waitFor({ state: 'visible' });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  assert(await page.locator('#room-files-list .room-file-card').isVisible());
  await page.screenshot({ path: join(root, 'run/files-mobile.png'), fullPage: true });
  const reader = await newPage('observer');
  await reader.locator('#open-files').click();
  await reader.locator('#room-files-list .room-file-card').waitFor({ state: 'visible' });
  assert.equal(await reader.locator('#file-upload-controls').isVisible(), false);
  assert.equal(await reader.locator('#message-form').isVisible(), false);
  const [observerDownload] = await Promise.all([
    reader.waitForEvent('download'),
    reader.locator('#room-files-list a[download]').click(),
  ]);
  assert.deepEqual(await readFile(await observerDownload.path()), bytes);
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.locator('#files-dialog [data-close]').click();
  const originalId = store.get("SELECT file_id FROM room_uploads WHERE state='published'").file_id,
    seeded = seedFiles(200),
    originalSequence = [...seeded].reverse().concat(originalId);
  files.beginUpload(admin, {
    room_id: room.id,
    name: 'nome-privado-em-preparo.txt',
    size_bytes: 3,
    sha256: createHash('sha256').update('abc').digest('hex'),
    request_key: 'catalog-reserved',
  });
  await page.locator('#open-files').click();
  await page.locator('#refresh-room-files').click();
  await waitFileCount(page, 200);
  assert.deepEqual(await fileIds(page), originalSequence.slice(0, 200));
  assert.equal(await page.locator('#more-room-files').isVisible(), true);
  assert((await page.locator('#room-files-quota').textContent()).includes('reservado para envios: 3 B'));
  assert(!(await page.locator('#room-files-panel').textContent()).includes('nome-privado-em-preparo'));
  const newBytes = Buffer.from('Uma entrega publicada durante a navegação.'),
    pending = files.beginUpload(admin, {
      room_id: room.id,
      name: 'nova-durante-paginacao.txt',
      size_bytes: newBytes.length,
      sha256: createHash('sha256').update(newBytes).digest('hex'),
      request_key: 'catalog-new-between-pages',
    }).upload;
  await files.receive(admin, pending.id, [newBytes]);
  const later = await files.publish(admin, { upload_id: pending.id, request_key: 'catalog-publish-between-pages' });
  const callsBefore = catalogCalls.length;
  await page.evaluate(() => window.__smartmeEvents.listeners.update());
  await page.locator(`#messages [data-file-id="${later.file.id}"]`).waitFor({ state: 'attached' });
  assert.deepEqual(await fileIds(page), originalSequence.slice(0, 200));
  assert.equal(catalogCalls.length, callsBefore, 'SSE preserva a sequência de arquivos já aberta');
  await page.locator('#more-room-files').click();
  await waitFileCount(page, 201);
  assert.deepEqual(await fileIds(page), originalSequence);
  assert.equal(await page.locator('#more-room-files').isVisible(), false);
  assert.equal(new Set(await fileIds(page)).size, 201);
  assert((await page.locator('#room-files-status').textContent()).includes('201 arquivos carregados'));
  await page.locator('#refresh-room-files').click();
  await waitFileCount(page, 200);
  assert.equal((await fileIds(page))[0], later.file.id);
  await page.locator('#more-room-files').click();
  await waitFileCount(page, 202);
  assert.equal(new Set(await fileIds(page)).size, 202);
  await reader.locator('#refresh-room-files').click();
  await waitFileCount(reader, 200);
  await reader.locator('#more-room-files').click();
  await waitFileCount(reader, 202);
  assert.equal(await reader.locator('#file-upload-controls').isVisible(), false);
  assert((await reader.locator('#room-files-quota').textContent()).includes('reservado para envios: 3 B'));
  await page.locator('#files-dialog [data-close]').click();
  await page.locator('#refresh-room-files').click();
  await waitFileCount(page, 200);
  const other = store.createRoom(admin, {
    title: 'Outra sala para arquivos',
    objective: 'Não reutilizar cursor de outra sala',
    participation_mode: 'open',
    limit_policy: 'time_only',
    participants: [observer.participant.id],
  });
  await page.evaluate(() => window.__smartmeEvents.listeners.update());
  await page.locator(`[data-room="${other.id}"]`).waitFor({ state: 'visible' });
  await page.locator(`[data-room="${other.id}"]`).click();
  await page.waitForFunction(() => document.querySelector('#room-title').textContent === 'Outra sala para arquivos');
  await waitFileCount(page, 0);
  assert.equal(await page.locator('#more-room-files').isVisible(), false);
  assert.equal(catalogCalls.at(-1).room_id, other.id);
  assert.equal(catalogCalls.at(-1).cursor, null);
  await page.locator(`[data-room="${room.id}"]`).click();
  await waitFileCount(page, 200);
  assert.equal(catalogCalls.at(-1).cursor, null);
  assert.equal((await fileIds(page))[0], later.file.id);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#open-files').click();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.screenshot({ path: join(root, 'run/files-catalog-mobile.png'), fullPage: true });
  assert.equal(textReads, 2);
  assert.deepEqual(errors, []);
  console.log(
    'QA Arquivos passou: upload/SHA256/retry/download/texto explícito,201 metadados sem perda após nova entrega+SSE, atualização, quota, observer, troca de sala e celular.',
  );
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
  store.close();
  await rm(directory, { recursive: true, force: true });
}
