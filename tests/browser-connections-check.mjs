// QA da UI de conexões, status e parecer. As rotas novas são simuladas.
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
import { PassThrough, Writable } from 'node:stream';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { hashPassword } from '../src/auth.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.SMARTME_PLAYWRIGHT_MODULE ?? 'playwright'); // nome ou caminho, resolvido pelo Node
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const store = new Store(':memory:');
store.run(
  "INSERT INTO principals(id,name,kind,role,username,password_hash,created_at) VALUES('admin','Administrador','human','admin','admin',?,?)",
  await hashPassword('Browser-QA-only-2026!'),
  Date.now(),
);
const directory = await mkdtemp(join(tmpdir(), 'smartme-conn-'));
const files = await createRoomFileService(store, { rootDir: directory });
store.fileService = files;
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
const captured = { participants: [], approvals: [], messages: [], routes: [], revokes: [], assigns: [] };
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
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  // This harness fulfills finite HTTP responses, not streaming transports.
  // Live EventSource behavior is covered by browser-connections-review.mjs.
  await context.addInitScript(() => {
    window.EventSource = class {
      constructor() {
        queueMicrotask(() => this.onopen?.());
      }
      addEventListener() {}
      close() {}
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('https://smartme.example/**', async route => {
    const request = route.request(),
      url = new URL(request.url());
    const body = request.postData() ? JSON.parse(request.postData()) : null;
    if (request.method() === 'GET' && url.pathname === '/api/connection-requests') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          requests: [
            {
              id: 'req-1',
              verification_code: 'ABCDE-FGHIJ',
              principal_id: 'codex-ui',
              principal_name: 'Codex',
              client_kind: 'codex',
              session_id: 'sess-1',
            },
          ],
        }),
      });
    }
    if (request.method() === 'POST' && url.pathname === '/api/participants') captured.participants.push(body);
    if (request.method() === 'POST' && url.pathname === '/api/participants' && body?.identity_mode) {
      return route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ participant: { id: 'perm-1', name: body.name } }),
      });
    }
    if (request.method() === 'GET' && url.pathname === '/api/connections') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          connections: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              state: 'active',
              client_kind: 'codex',
              presence: {
                transport: { connected: true, last_signal_at: 1 },
                runtime: { state: 'busy', fresh: true, reported_at: 1 },
              },
              rooms: [{ room_id: url.searchParams.get('room') || 'room', role: 'speaker' }],
            },
            // Revogada logo depois de declarar: o servidor zera o estado e guarda a data.
            {
              id: '22222222-2222-4222-8222-222222222222',
              state: 'revoked',
              client_kind: 'codex',
              presence: {
                transport: { connected: false, last_signal_at: 1 },
                runtime: { state: 'unknown', reason: null, fresh: false, reported_at: Date.now() - 1000 },
              },
              rooms: [],
            },
          ],
        }),
      });
    }
    if (request.method() === 'POST' && /\/api\/connections\/[^/]+\/revoke$/.test(url.pathname)) {
      captured.revokes.push(url.pathname);
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    }
    if (request.method() === 'POST' && url.pathname === '/api/execution-connections') {
      captured.assigns.push(body);
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    }
    if (request.method() === 'POST' && url.pathname === '/api/connection-requests/req-1') {
      captured.approvals.push(body);
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    }
    if (request.method() === 'GET' && url.pathname === '/api/connection-routes')
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"routes":[]}' });

    if (request.method() === 'POST' && /\/api\/rooms\/[^/]+\/messages$/.test(url.pathname))
      captured.messages.push(body);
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
  await page.locator('#room-form [name=objective]').fill('Sala das conexões.');
  await page.locator('#room-form [name=room_type]').selectOption('fixed');
  await page.locator('#room-form [type=submit]').click();
  await page.locator('#conversation-view').waitFor({ state: 'visible' });
  const roomId = store.roomList(store.principal('admin'))[0].id;
  const now = Date.now();
  store.run(
    "INSERT INTO principals(id,name,kind,provider,role,enabled,created_at) VALUES('codex-ui','Codex','agent','codex','observer',1,?)",
    now,
  );
  store.run(
    "INSERT INTO principals(id,name,kind,provider,role,enabled,created_at) VALUES('old-ui','Velho','agent','external','observer',0,?)",
    now,
  );
  store.run('INSERT INTO members(room_id,principal_id,role) VALUES(?,?,?)', roomId, 'codex-ui', 'speaker');
  store.run('INSERT INTO members(room_id,principal_id,role) VALUES(?,?,?)', roomId, 'old-ui', 'observer');
  const admin = store.principal('admin'),
    bytes = Buffer.from('nota de parecer\n'),
    sha = createHash('sha256').update(bytes).digest('hex');
  const begun = files.beginUpload(admin, {
    room_id: roomId,
    name: 'nota.md',
    size_bytes: bytes.length,
    sha256: sha,
    description: 'nota',
    version: '1',
    request_key: 'qa-file',
  });
  await files.receive(admin, begun.upload.id, Readable.from([bytes]));
  await files.publish(admin, { upload_id: begun.upload.id, request_key: 'qa-pub' });
  const message = store.run(
    'INSERT INTO messages(room_id,author_id,body,kind,requires_response,request_key,created_at) VALUES(?,?,?,?,1,?,?)',
    roomId,
    'admin',
    'pedido',
    'message',
    'qa-req',
    Date.now(),
  );
  store.run(
    'INSERT INTO response_requests(id,room_id,message_id,recipient_id,state,execution_state,created_at) VALUES(?,?,?,?,?,?,?)',
    'rr-1',
    roomId,
    message.lastInsertRowid,
    'codex-ui',
    'pending',
    'pending',
    Date.now(),
  );
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#conversation-view').waitFor({ state: 'visible' });
  await page.evaluate(() => {
    window.SmartmePanel.participantStatus = id =>
      id === 'codex-ui' || id === 'old-ui'
        ? { state: 'active', label: 'Trabalhando', elapsed_ms: 125000 }
        : { state: 'idle', label: 'Sem atividade observada' };
    dispatchEvent(new CustomEvent('smartme:activity'));
  });
  const rows = await page.locator('#participant-list').innerText();
  assert.match(rows, /Codex/);
  assert.match(rows, /Velho/);
  assert.equal(await page.locator('#participant-list .work-spinner').count(), 1);
  assert.equal(await page.locator('#participant-list .dot.gray').count(), 1);
  await page.locator('#room-status').click();
  await page.locator('#status-dialog').waitFor({ state: 'visible' });
  const status = await page.locator('#status-details').innerText();
  assert.match(status, /Codex: Trabalhando… há 2 min/);
  assert.match(status, /Velho: Acesso revogado/);
  assert.equal(/conclu/.test(status), false);
  await page.locator('#status-dialog [data-close]').click();
  assert.equal(await page.locator('#review-read').isChecked(), false);
  await page.locator('#review-controls summary').click();
  await page.locator('#review-file').selectOption({ label: 'nota.md' });
  await page.locator('#review-read').check();
  await page.locator('#review-file').selectOption('');
  assert.equal(await page.locator('#review-read').isChecked(), false);
  await page.locator('#review-file').selectOption({ label: 'nota.md' });
  await page.locator('#message-body').fill('Parecer curto.');
  await page.locator('#message-form [type=submit]').click();
  await page.waitForTimeout(400);
  const sent = captured.messages.at(-1);
  assert.equal(sent?.artifact_review?.read_complete, false);
  assert.equal(sent?.artifact_review?.verdict, 'comment');
  assert.equal(sent?.artifact_review?.sha256, sha);
  // Parecer pelo nome e pela versão; identificador e SHA-256 só em "Detalhes técnicos" (1.13.2).
  const review = page.locator('.artifact-review').last();
  await review.waitFor();
  assert.equal(
    await review.locator('.artifact-review-text').innerText(),
    'Parecer Comentário · leitura não declarada: “nota.md 1”',
  );
  assert.equal(await review.locator('.artifact-review-tech small').first().isVisible(), false);
  await review.locator('.artifact-review-tech summary').click();
  assert.equal(await review.locator('.artifact-review-tech small').last().innerText(), 'SHA-256 ' + sha);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await review.scrollIntoViewIfNeeded();
  const reviewBox = await review.boundingBox();
  assert(reviewBox.x >= 0 && reviewBox.x + reviewBox.width <= 390, 'o parecer cabe a 390 px');
  await page.screenshot({ path: join(root, 'run/review-mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 960 });
  await review.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(root, 'run/review-desktop.png'), fullPage: true });
  assert.match(await page.locator('#route-details').innerText(), /Pedido sem executor/);
  await page.locator('#manage-participants').click();
  await page.locator('#participants-dialog').waitFor({ state: 'visible' });
  await page.locator('#connection-request-list').waitFor();
  const requestText = await page.locator('#connection-request-list').innerText();
  assert.match(requestText, /ABCDE-FGHIJ/);
  assert.match(requestText, /Implantação/);
  await page.locator('#connection-request-list input[name=room]').check();
  await page.locator('[data-approve-connection="req-1"]').click();
  await page.waitForTimeout(200);
  assert.deepEqual(captured.approvals.at(-1).rooms, [{ room_id: roomId, role: 'speaker' }]);
  page.once('dialog', dialog => dialog.accept());
  await page.locator('[data-show-connections="codex-ui"]').click();
  await page.locator('#connection-list').waitFor();
  assert.match(await page.locator('#connection-list').innerText(), /transporte observado/);
  assert.match(await page.locator('#connection-list').innerText(), /estado declarado: ocupado/);
  const revokedRow = page.locator('#connection-list > .status-row').filter({ hasText: 'Revogada' });
  assert.equal(await revokedRow.innerText(), 'Revogada · codex (declarado) · sem sinal de transporte');
  assert.doesNotMatch(await page.locator('#connection-list').innerText(), /declaração vencida/);
  await page.locator('[data-revoke-connection]').click();
  assert.equal(captured.revokes.length, 1);
  await page.getByText('Adicionar participante manualmente').click();
  await page.locator('#participant-form [name=identity_mode]').check();
  await page.locator('#participant-form [name=name]').fill('Permanente');
  await page.locator('#participant-form [type=submit]').click();
  await page.waitForTimeout(200);
  assert.equal(captured.participants.at(-1).identity_mode, 'durable');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  assert.deepEqual(errors, []);
  console.log('QA de conexões, status e parecer passou.');
} finally {
  await browser?.close();
  store.close();
  await rm(directory, { recursive: true, force: true });
}
