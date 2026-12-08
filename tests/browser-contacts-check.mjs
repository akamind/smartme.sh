// QA de contatos com backend em memória e tráfego inteiramente interceptado.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { hashPassword } from '../src/auth.mjs';
const require = createRequire(import.meta.url);
const { chromium } = require(
  process.env.SMARTME_PLAYWRIGHT_MODULE ?? 'playwright', // nome ou caminho do módulo, resolvido pelo Node
);
const root = fileURLToPath(new URL('../', import.meta.url)),
  store = new Store(':memory:');
const password = 'Contacts-browser-fixture-2026!';
store.run(
  "INSERT INTO principals(id,name,kind,role,username,password_hash,created_at) VALUES('admin','Administrador','human','admin','admin',?,?)",
  await hashPassword(password),
  Date.now(),
);
const admin = store.principal('admin');
async function human(name, canContact = false) {
  const created = store.createPrincipal(
    admin,
    { name, kind: 'human', username: name.toLowerCase() },
    await hashPassword(password),
  );
  if (canContact) store.updatePrincipal(admin, created.participant.id, { can_contact: true });
  return store.principal(created.participant.id);
}
const alice = await human('Alice', true),
  bruno = await human('Bruno'),
  carla = await human('Carla');
const codex = store.createPrincipal(admin, { name: 'Codex projeto', provider: 'codex' });
const room = store.createRoom(admin, {
  title: 'Revisão privada',
  objective: 'Reunir participantes por aceite',
  participants: [],
});
const handler = createHandler(store, { origin: 'https://smartme.example', publicDir: join(root, 'public') });
class Response extends Writable {
  constructor() {
    super();
    this.headers = {};
    this.statusCode = 200;
    this.headersSent = false;
    this.output = '';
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
  _write(chunk, encoding, cb) {
    this.output += chunk.toString();
    cb();
  }
}
let browser,
  dropDirectReply = false;
const errors = [],
  directKeys = [];
async function newPage(username) {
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
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.route('https://smartme.example/**', async route => {
    const request = route.request(),
      url = new URL(request.url()),
      req = new PassThrough();
    req.method = request.method();
    req.url = url.pathname + url.search;
    req.headers = await request.allHeaders();
    req.socket = { remoteAddress: '127.0.0.1' };
    const res = new Response(),
      finished = new Promise(resolve => res.once('finish', resolve));
    req.end(request.postData() ?? undefined);
    await handler(req, res);
    await finished;
    if (url.pathname === '/api/direct/messages' && request.method() === 'POST') {
      directKeys.push(JSON.parse(request.postData()).request_key);
      if (dropDirectReply) {
        dropDirectReply = false;
        return route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Confirmação perdida na fixture; repita o envio.' }),
        });
      }
    }
    await route.fulfill({ status: res.statusCode, headers: res.headers, body: res.output });
  });
  await page.goto('https://smartme.example', { waitUntil: 'domcontentloaded' });
  await page.locator('#login-form [name=username]').fill(username);
  await page.locator('#login-form [name=password]').fill(password);
  await page.locator('#login-form [type=submit]').click();
  await page.locator('#app-view').waitFor({ state: 'visible' });
  return page;
}
try {
  browser = await chromium.launch({
    executablePath: process.env.SMARTME_CHROME_BIN ?? '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    timeout: 15000,
  });
  const page = await newPage('admin');
  await page.locator('#manage-participants').click();
  const nickname = page.locator(`[data-name-form="${codex.participant.id}"]`);
  await nickname.locator('[name=name]').fill('Codex-servidor-de-teste');
  const renamed = page.waitForResponse(
    response =>
      response.url().endsWith('/api/participants/' + codex.participant.id) && response.request().method() === 'PATCH',
  );
  await nickname.locator('[type=submit]').click();
  await renamed;
  await page.locator(`[data-name-form="${codex.participant.id}"] [name=name]`).waitFor();
  assert.equal(store.authenticateToken(codex.token).name, 'Codex-servidor-de-teste');
  assert.equal(await page.locator(`[data-can-contact="${bruno.id}"]`).isChecked(), false);
  assert.equal(await page.locator(`[data-can-contact="${codex.participant.id}"]`).isChecked(), false);
  await page.locator(`[data-can-contact="${bruno.id}"]`).check();
  await page.waitForFunction(id => document.querySelector(`[data-can-contact="${id}"]`)?.checked, bruno.id);
  assert.equal(store.principal(bruno.id).can_contact, 1);
  await page.locator(`[data-can-contact="${codex.participant.id}"]`).check();
  await page.waitForFunction(id => document.querySelector(`[data-can-contact="${id}"]`)?.checked, codex.participant.id);
  assert.equal(store.principal(codex.participant.id).can_contact, 1);
  assert.equal(store.principal(codex.participant.id).name, 'Codex-servidor-de-teste');
  await page.locator(`[data-can-create="${codex.participant.id}"]`).check();
  const allowed = page.locator(`[data-invites="${codex.participant.id}"]`);
  await allowed.waitFor();
  assert((await allowed.locator(`option[value="${carla.id}"]`).textContent()).includes('Observador'));
  const saved = page.waitForResponse(
    response =>
      response.url().endsWith('/api/participants/' + codex.participant.id) && response.request().method() === 'PATCH',
  );
  await allowed.selectOption(carla.id);
  await saved;
  assert.deepEqual(JSON.parse(store.principal(codex.participant.id).allowed_invites), [carla.id]);
  await page.locator('#participants-dialog [data-close]').click();
  store.sendDirectMessage(store.principal(alice.id), {
    recipient_id: bruno.id,
    body: 'Alice Bruno não deve aparecer para admin',
    request_key: 'pair-only',
  });
  await page.locator('#manage-contacts').click();
  assert.equal(await page.locator(`[data-direct-peer="${carla.id}"]`).count(), 0);
  await page.locator(`[data-direct-peer="${alice.id}"]`).click();
  const message = '<img src=x onerror="window.__privateXss=true"> Oi Alice';
  await page.locator('#direct-body').fill(message);
  dropDirectReply = true;
  await page.locator('#send-direct').click();
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('Confirmação perdida'));
  assert.equal(await page.locator('#direct-body').inputValue(), message);
  await page.locator('#send-direct').click();
  await page.locator('.direct-message').first().waitFor();
  assert.equal(directKeys.at(-1), directKeys.at(-2));
  assert.equal(store.get('SELECT COUNT(*) AS n FROM direct_messages WHERE author_id=?', admin.id).n, 1);
  assert.equal(await page.locator('#direct-messages img').count(), 0);
  assert.equal(await page.evaluate(() => window.__privateXss), undefined);
  assert(!(await page.locator('#direct-messages').textContent()).includes('Alice Bruno não deve aparecer'));
  await page.locator('#direct-body').fill('Rascunho preservado durante atualização');
  store.sendDirectMessage(store.principal(alice.id), {
    recipient_id: admin.id,
    body: 'Resposta privada de Alice',
    request_key: 'incoming-admin',
  });
  await page.locator('.direct-message').filter({ hasText: 'Resposta privada de Alice' }).waitFor({ timeout: 10000 });
  assert.equal(await page.locator('#direct-body').inputValue(), 'Rascunho preservado durante atualização');
  await page.screenshot({ path: join(root, 'run/contacts-desktop.png'), fullPage: true });
  await page.locator('#invitations-tab').click();
  await page.locator('#invite-compose summary').click();
  await page.locator('#invite-room').selectOption(room.id);
  await page.locator('#invite-recipient').selectOption(carla.id);
  assert.equal(await page.locator('#invite-role').isDisabled(), true);
  assert.equal(await page.locator('#invite-role').inputValue(), 'observer');
  await page.locator('#invite-note').fill('Acompanhe a revisão com leitura autorizada.');
  await page.locator('#invitation-form [type=submit]').click();
  const invitation = store.get('SELECT * FROM room_invitations WHERE recipient_id=?', carla.id);
  await page.locator(`[data-invitation="${invitation.id}"]`).waitFor();
  assert.equal(store.get('SELECT role FROM members WHERE room_id=? AND principal_id=?', room.id, carla.id), undefined);
  const carlaPage = await newPage('carla');
  await carlaPage.locator('#manage-contacts').click();
  await carlaPage.locator(`[data-invitation="${invitation.id}"]`).waitFor();
  assert.equal(await carlaPage.locator('#invitations-section').isVisible(), true);
  await carlaPage.locator('#direct-tab').click();
  assert.equal(await carlaPage.locator('#direct-unavailable').isVisible(), true);
  assert.equal(await carlaPage.locator('#direct-enabled').isVisible(), false);
  await carlaPage.locator('#invitations-tab').click();
  await carlaPage.locator(`[data-invitation-id="${invitation.id}"][data-invitation-decision=accept]`).click();
  await carlaPage.locator(`[data-invitation="${invitation.id}"] [data-state=accepted]`).waitFor();
  assert.equal(
    store.get('SELECT role FROM members WHERE room_id=? AND principal_id=?', room.id, carla.id).role,
    'observer',
  );
  assert.equal(store.principal(carla.id).can_contact, 0);
  assert.equal(await carlaPage.locator('#p2p-audit').isVisible(), false);
  await carlaPage.locator('#contacts-dialog [data-close]').click();
  await carlaPage.locator(`[data-room="${room.id}"]`).click();
  assert.equal(await carlaPage.locator('#message-form').isVisible(), false);
  assert.equal(await carlaPage.locator('#new-room').isVisible(), false);
  await carlaPage.setViewportSize({ width: 390, height: 844 });
  await carlaPage.locator('#toggle-sidebar').click();
  await carlaPage.locator('#manage-contacts').click();
  await carlaPage.locator('#contacts-dialog').waitFor({ state: 'visible' });
  assert(await carlaPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await carlaPage.screenshot({ path: join(root, 'run/contacts-mobile.png'), fullPage: true });
  const declined = store.inviteToRoom(admin, {
    room_id: room.id,
    recipient_id: alice.id,
    role: 'observer',
    request_key: 'decline-browser',
  }).invitation;
  const alicePage = await newPage('alice');
  await alicePage.locator('#manage-contacts').click();
  await alicePage.locator('#invitations-tab').click();
  await alicePage.locator(`[data-invitation-id="${declined.id}"][data-invitation-decision=decline]`).click();
  await alicePage.locator(`[data-invitation="${declined.id}"] [data-state=declined]`).waitFor();
  assert.equal(store.get('SELECT role FROM members WHERE room_id=? AND principal_id=?', room.id, alice.id), undefined);
  const cancelled = store.inviteToRoom(admin, {
    room_id: room.id,
    recipient_id: bruno.id,
    role: 'observer',
    request_key: 'cancel-browser',
  }).invitation;
  await page.locator('#contacts-dialog [data-close]').click();
  await page.locator('#manage-contacts').click();
  await page.locator('#invitations-tab').click();
  await page.locator(`[data-invitation-id="${cancelled.id}"][data-invitation-decision=cancel]`).click();
  await page.locator(`[data-invitation="${cancelled.id}"] [data-state=cancelled]`).waitFor();
  assert.equal(store.get('SELECT role FROM members WHERE room_id=? AND principal_id=?', room.id, bruno.id), undefined);
  await page.locator('#contacts-dialog [data-close]').click();
  const privateEventsBeforeAudit = store.get('SELECT COUNT(*) AS n FROM private_events').n;
  await page.locator('#p2p-audit').click();
  await page.locator('#audit-dialog').waitFor({ state: 'visible' });
  await page.locator('[data-audit-a]').filter({ hasText: 'Alice' }).filter({ hasText: 'Bruno' }).click();
  await page
    .locator('#audit-messages .direct-message')
    .filter({ hasText: 'Alice Bruno não deve aparecer para admin' })
    .waitFor();
  assert.equal(await page.locator('#audit-dialog form').count(), 0);
  assert(store.get('SELECT COUNT(*) AS n FROM direct_audit_access').n >= 2);
  assert.equal(store.get('SELECT COUNT(*) AS n FROM private_events').n, privateEventsBeforeAudit);
  await page.locator('#audit-dialog [data-close]').click();
  await page.locator('#new-room').click();
  assert.equal(await page.locator('#bounded-turns-field').isVisible(), false);
  await page.locator('#room-form [name=participation_mode]').selectOption('directed');
  assert.equal(await page.locator('#bounded-turns-field').isVisible(), true);
  await page.locator('#room-form [name=participation_mode]').selectOption('open');
  assert.equal(await page.locator('#bounded-turns-field').isVisible(), false);
  await page.locator('#room-form [name=title]').fill('Livre somente por tempo');
  await page.locator('#room-form [name=objective]').fill('Participar até o prazo sem teto de contribuições.');
  await page.locator('#room-form [name=minutes]').fill('2');
  await page.locator('#room-form [type=submit]').click();
  await page.waitForFunction(() => document.querySelector('#room-title').textContent === 'Livre somente por tempo');
  const free = store.roomList(admin).find(r => r.title === 'Livre somente por tempo');
  assert.equal(free.limit_policy, 'time_only');
  assert.equal(free.max_turns, null);
  assert.equal(free.max_chars, null);
  assert.equal(await page.locator('#turn-progress').isVisible(), false);
  assert(!(await page.locator('.details-pane').textContent()).includes('null'));
  assert.deepEqual(errors, []);
  console.log(
    'QA passou: nickname, concessões, DM/retry privado, HTML, rascunho, convites/observer, auditoria do Chefe separada, sala livre por tempo e celular.',
  );
} finally {
  await browser?.close();
  store.close();
}
