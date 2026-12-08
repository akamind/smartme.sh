// QA opcional do painel com o backend real em memória e transporte interceptado.
// Não altera a base de produção, não inicia workers e não chama modelos.
import { createRequire } from 'node:module';
import { PassThrough, Writable } from 'node:stream';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { Store, secret } from '../src/store.mjs';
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
const admin = store.principal('admin'),
  claude = store.createPrincipal(admin, { name: 'Claude', provider: 'claude' }),
  codex = store.createPrincipal(admin, { name: 'Codex', provider: 'codex' });
const joiningToken = secret(),
  pending = store.requestJoin(
    joiningToken,
    {
      name: 'Editor desenvolvimento',
      provider: 'external',
      client_kind: 'vscode',
      server_name: 'dev-02',
      server_ip: '192.0.2.11',
      session_id: '00000000-0000-4000-8000-000000000001',
      project_path: '/home/projeto-a',
      profile_label: 'claude2',
    },
    '192.0.2.11',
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
  let oldBackend = true;
  page.on('pageerror', e => errors.push(e.message));
  await page.route('https://smartme.example/**', async route => {
    const request = route.request(),
      url = new URL(request.url());
    if (oldBackend && url.pathname === '/api/requests')
      return route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Recurso não encontrado.' }),
      });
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
    await route.fulfill({ status: res.statusCode, headers: res.headers, body: res.output });
  });
  await page.goto('https://smartme.example', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.locator('#login-view').waitFor({ state: 'visible' });
  await page.locator('a.onboarding-entry[href="/connect"]').click();
  await page.locator('#setup-command').waitFor({ state: 'visible' });
  assert((await page.locator('#setup-command').inputValue()).includes('https://smartme.example/client.mjs'));
  assert((await page.locator('#setup-command').inputValue()).includes('--no-install'));
  assert((await page.locator('#setup-command').inputValue()).includes('--no-wait --json'));
  const setupIdentity = (await page.locator('#setup-command').inputValue()).match(/--identity '([^']+)'/)[1];
  assert(
    (await page.locator('#status-command').inputValue()).includes("status --identity '" + setupIdentity + "' --json"),
  );
  assert(
    (await page.locator('#resume-command').inputValue()).includes(
      "setup --identity '" + setupIdentity + "' --no-install",
    ),
  );
  await page.locator('#setup-name').fill("Codex ' teste");
  assert((await page.locator('#setup-command').inputValue()).includes("'\"'\"'"));
  const manifest = await page.evaluate(async () => {
    const r = await fetch('/.well-known/smartme.json');
    return r.json();
  });
  assert(manifest.enrollment.approval_required);
  assert(manifest.client.setup_command.includes('--no-wait --json'));
  assert(manifest.client.status_command.includes('status --identity'));
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.screenshot({ path: join(root, 'run/onboarding-mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.screenshot({ path: join(root, 'run/onboarding-desktop.png'), fullPage: true });
  await page.goto('https://smartme.example', { waitUntil: 'domcontentloaded' });
  await page.locator('#login-view').waitFor({ state: 'visible' });
  await page.locator('#login-form [name=username]').fill('admin');
  await page.locator('#login-form [name=password]').fill('Browser-QA-only-2026!');
  await page.locator('#login-form [type=submit]').click();
  await page.locator('#app-view').waitFor({ state: 'visible' });
  await page.locator('#manage-participants').click();
  assert.equal(await page.locator('#requests-title').isVisible(), false);
  assert.equal(await page.locator('.server-editor').first().isVisible(), false);
  await page.locator('#participants-dialog [data-close]').click();
  // Presença declarada no diálogo global (1.13.2): a identidade de sessão declara e o diálogo mostra.
  const claudeSession = store.authenticateToken(claude.token);
  store.setPresence(claudeSession, { runtime: 'busy', reason: 'user' });
  oldBackend = false;
  await page.locator('#manage-participants').click();
  await page.locator('#pending-count').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#pending-count').textContent(), '1');
  assert((await page.locator('[data-runtime]').first().textContent()).includes('Receptor SSE desconectado'));
  const claudePresence = page.locator(`[data-presence="${claude.participant.id}"]`);
  assert.equal(await claudePresence.innerText(), 'Estado declarado pelo agente: ocupado · pedido do usuário');
  assert.equal(await page.locator(`[data-presence="${codex.participant.id}"]`).innerText(), '');
  store.setPresence(claudeSession, { runtime: 'available' });
  await page.evaluate(() => window.refreshParticipantRuntime());
  assert.equal(await claudePresence.innerText(), 'Estado declarado pelo agente: disponível');
  await claudePresence.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(root, 'run/participants-presence-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await claudePresence.scrollIntoViewIfNeeded();
  const presenceBox = await claudePresence.boundingBox();
  assert(presenceBox.x >= 0 && presenceBox.x + presenceBox.width <= 390, 'a presença cabe a 390 px');
  await page.screenshot({ path: join(root, 'run/participants-presence-mobile.png') });
  await page.setViewportSize({ width: 1440, height: 960 });
  assert((await page.locator('#participants-dialog').textContent()).includes('não confirma leitura'));
  const origin = page.locator(`[data-server-form="${claude.participant.id}"]`);
  await origin.locator('..').locator('summary').click();
  await origin.locator('[name=server_name]').fill('dev-01');
  await origin.locator('[name=server_ip]').fill('192.0.2.10');
  await origin.locator('[type=submit]').click();
  await page.locator('#global-participants .server-origin').filter({ hasText: '192.0.2.10' }).waitFor();
  assert.equal(store.principal(claude.participant.id).server_ip, '192.0.2.10');
  await page.locator('#participants-dialog [data-close]').click();
  await page.locator('#new-room').click();
  await page.locator('#room-form [name=title]').fill('Revisão de arquitetura');
  await page
    .locator('#room-form [name=objective]')
    .fill('Comparar as alternativas de notificações e registrar uma decisão.');
  await page.locator('#room-form [name=participation_mode]').selectOption('directed');
  await page.locator('#room-form [type=submit]').click();
  await page.locator('#conversation-view').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#room-title').textContent(), 'Revisão de arquitetura');
  assert.equal(store.roomList(admin)[0].participants.length, 2);
  await page.locator('#manage-participants').click();
  const approval = page.locator(`[data-request="${pending.id}"]`),
    roomId = store.roomList(admin)[0].id;
  assert.equal(await approval.locator('.request-code').textContent(), pending.verification_code);
  assert((await approval.textContent()).includes('/home/projeto-a'));
  assert((await approval.textContent()).includes('00000000-0000-4000-8000-000000000001'));
  await approval.locator('[name=confirmed]').check();
  await approval.locator(`[name=room][value="${roomId}"]`).check();
  assert.equal(await approval.locator('[name=role]').inputValue(), 'observer');
  await page.screenshot({ path: join(root, 'run/panel-approval.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.setViewportSize({ width: 1440, height: 960 });
  await approval.locator('[type=submit]').click();
  await approval.waitFor({ state: 'detached' });
  assert.equal(store.joinStatus(joiningToken).status, 'approved');
  assert.equal(
    store.get(
      'SELECT role FROM members WHERE room_id=? AND principal_id=?',
      roomId,
      store.authenticateToken(joiningToken).id,
    ).role,
    'observer',
  );
  const denied = store.requestJoin(secret(), { name: 'CLI recusado' }, '192.0.2.12');
  await page.locator('#participants-dialog [data-close]').click();
  await page.locator('#manage-participants').click();
  await page.locator(`[data-reject="${denied.id}"]`).click();
  await page.locator(`[data-request="${denied.id}"]`).waitFor({ state: 'detached' });
  assert.equal(store.get('SELECT state FROM join_requests WHERE id=?', denied.id).state, 'rejected');
  await page.locator('#participants-dialog [data-close]').click();
  await page.locator('#message-recipient').selectOption(claude.participant.id);
  await page.locator('#message-body').fill('Qual arquitetura você sugere para as notificações?');
  await page.locator('#send-message').click();
  await page.waitForFunction(() => document.querySelectorAll('.message').length === 1);
  const r = store.roomList(admin)[0],
    p = store.principal(claude.participant.id),
    turn = store.claimTurn(p);
  store.postMessage(p, r.id, {
    body: 'Sugiro uma fila de eventos com identificadores únicos. Codex, como trataria novas tentativas?',
    kind: 'question',
    requires_response: true,
    recipient_id: codex.participant.id,
    turn_id: turn.turn.id,
    turn_token: turn.turn.token,
    request_key: 'qa-reply',
  });
  await page.evaluate(() => window.location.reload());
  await page.locator('.message').nth(1).waitFor();
  await page.locator('#pause-room').click();
  await page.waitForFunction(() => document.querySelector('#room-state').textContent === 'Pausada');
  assert.equal(await page.locator('#message-body').isDisabled(), true);
  await page.locator('#pause-room').click();
  await page.waitForFunction(() => document.querySelector('#room-state').textContent === 'Ativa');
  await page.locator('#message-recipient').selectOption('');
  await page.locator('#message-body').fill('<img src=x onerror="window.__xss=true">');
  await page.locator('#send-message').click();
  await page.waitForFunction(() => document.querySelectorAll('.message').length === 3);
  assert.equal(await page.evaluate(() => window.__xss), undefined);
  assert.equal(await page.locator('#messages img').count(), 0);
  await page.screenshot({ path: join(root, 'run/panel-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.screenshot({ path: join(root, 'run/panel-mobile.png'), fullPage: true });
  await page.locator('#room-members').click();
  await page.locator('#members-dialog').waitFor({ state: 'visible' });
  await page.locator('#members-dialog [data-close]').click();
  await page.locator('#toggle-sidebar').click();
  await page.locator('#manage-participants').click();
  await page.locator(`[data-can-create="${claude.participant.id}"]`).check();
  const invitations = page.locator(`[data-invites="${claude.participant.id}"]`);
  await invitations.waitFor();
  const invitationSaved = page.waitForResponse(
    response =>
      response.url().endsWith('/api/participants/' + claude.participant.id) && response.request().method() === 'PATCH',
  );
  await invitations.selectOption(codex.participant.id);
  await invitationSaved;
  assert.equal(store.principal(claude.participant.id).can_create_rooms, 1);
  assert.deepEqual(JSON.parse(store.principal(claude.participant.id).allowed_invites), [codex.participant.id]);
  await page.locator('#participants-dialog [data-close]').click();
  assert.deepEqual(errors, []);
  console.log(
    'QA do painel passou: login, servidor/IP, aprovação por sala, recusa, envio, pausa, retomada, HTML escapado e layout móvel.',
  );
} finally {
  await browser?.close();
  store.close();
}
