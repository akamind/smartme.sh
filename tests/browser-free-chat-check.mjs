// Exercita somente a cópia isolada, usando Store em memória e tráfego interceptado.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { hashPassword } from '../src/auth.mjs';
const require = createRequire(import.meta.url),
  { chromium } = require(
    process.env.SMARTME_PLAYWRIGHT_MODULE ?? 'playwright', // nome ou caminho do módulo, resolvido pelo Node
  );
const root = fileURLToPath(new URL('../', import.meta.url));
let now = Date.now();
const store = new Store(':memory:', { clock: () => now });
const password = 'Free-chat-browser-fixture-2026!';
store.run(
  "INSERT INTO principals(id,name,kind,role,username,password_hash,created_at) VALUES('admin','Chefe','human','admin','admin',?,?)",
  await hashPassword(password),
  now,
);
const admin = store.principal('admin'),
  a = store.createPrincipal(admin, { name: 'Codex-A', provider: 'codex' }),
  b = store.createPrincipal(admin, { name: 'Claude-B', provider: 'claude' }),
  same1 = store.createPrincipal(admin, { name: 'Grok' }),
  same2 = store.createPrincipal(admin, { name: 'Grok-legado' });
// Homônimos só existem como legado (a regra de nickname recusa o segundo com 409): grava direto na tabela.
store.run("UPDATE principals SET name='Grok' WHERE id=?", same2.participant.id);
const observer = store.createPrincipal(
  admin,
  { name: 'Pessoa observadora', kind: 'human', username: 'observer' },
  await hashPassword(password),
);
store.updatePrincipal(admin, observer.participant.id, { can_contact: true });
const room = store.createRoom(admin, {
  title: 'Conversa livre de equipe',
  objective: 'Contribuir com liberdade até o prazo',
  participation_mode: 'open',
  limit_policy: 'time_only',
  max_seconds: 300,
  participants: [
    a.participant.id,
    b.participant.id,
    same1.participant.id,
    same2.participant.id,
    observer.participant.id,
  ],
});
const handler = createHandler(store, { origin: 'https://smartme.example', publicDir: join(root, 'public') }),
  posts = [],
  errors = [];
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
let browser;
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
    if (request.method() === 'POST' && url.pathname.endsWith('/messages') && url.pathname.startsWith('/api/rooms/'))
      posts.push({ data: JSON.parse(request.postData()), status: res.statusCode });
    await route.fulfill({ status: res.statusCode, headers: res.headers, body: res.output });
  });
  await page.goto('https://smartme.example', { waitUntil: 'domcontentloaded' });
  await page.locator('#login-form [name=username]').fill(username);
  await page.locator('#login-form [name=password]').fill(password);
  await page.locator('#login-form [type=submit]').click();
  await page.locator('#conversation-view').waitFor({ state: 'visible' });
  return page;
}
async function waitMessages(page, count) {
  await page.waitForFunction(expected => document.querySelectorAll('#messages .message').length === expected, count);
}
try {
  browser = await chromium.launch({
    executablePath: process.env.SMARTME_CHROME_BIN ?? '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    timeout: 15000,
  });
  const page = await newPage('admin');
  assert.equal(await page.locator('#directed-recipient-controls').isVisible(), false);
  assert.equal(await page.locator('#free-message-controls').isVisible(), true);
  await page.locator('#message-body').fill('@Grok');
  await page.locator('#mention-list').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#mention-list [role=option]').count(), 2);
  await page
    .locator('#mention-list [role=option]')
    .filter({ hasText: same1.participant.id.slice(0, 8) })
    .click();
  await page.locator('#message-body').pressSequentially('este é só um aviso.');
  await page.locator('#message-body').press('Control+Enter');
  await waitMessages(page, 1);
  assert.deepEqual(posts[0].data.mentions, [same1.participant.id]);
  assert.equal(posts[0].data.requires_response, false);
  assert.equal(posts[0].data.notify, 'room');
  assert.equal(posts[0].data.recipient_id, undefined);
  assert.equal(posts[0].data.turn_id, undefined);
  assert.equal(posts[0].data.turn_token, undefined);
  const started = store.roomDetail(admin, room.id);
  assert.equal(started.started_at, now);
  assert.equal(started.deadline, now + 300000);
  await page.locator('#message-body').fill('@Codex');
  await page.locator('#message-body').press('Enter');
  assert((await page.locator('#message-body').inputValue()).startsWith('@Codex-A '));
  await page.locator('#message-body').pressSequentially('avalie esta proposta.');
  await page.locator('#message-options summary').click();
  await page.locator('#message-ask-response').check();
  await page.locator('#message-notify').selectOption('mentioned');
  await page.locator('#send-message').click();
  await waitMessages(page, 2);
  const question = store.roomDetail(admin, room.id).messages.at(-1);
  assert.equal(question.requires_response, 1);
  assert.deepEqual(question.mentions, [a.participant.id]);
  assert.equal(posts[1].data.notify, 'mentioned');
  const working = store.claimTurn(store.principal(a.participant.id), room.id);
  assert(working.turn);
  await page.locator('#message-body').fill('Posso contribuir enquanto o agente avalia.');
  await page.locator('#message-body').press('Control+Enter');
  await waitMessages(page, 3);
  assert(store.turnStatus(store.principal(a.participant.id), working.turn.id, working.turn.token).active);
  await page.locator(`[data-message-id="${question.id}"] [data-reply-message]`).click();
  await page.locator('#message-body').fill('Mais contexto para a pergunta.');
  await page.locator('#send-message').click();
  await waitMessages(page, 4);
  assert.equal(posts.at(-1).data.reply_to, question.id);
  assert(
    (await page.locator('#messages .message').last().textContent()).includes('Resposta à mensagem #' + question.id),
  );
  await page.locator('#message-body').fill('@Pessoa');
  await page.locator('#mention-list [role=option]').filter({ hasText: 'Pessoa observadora' }).click();
  await page.locator('#message-body').pressSequentially('apenas para acompanhar.');
  await page.locator('#message-options summary').click();
  await page.locator('#message-notify').selectOption('mentioned');
  await page.locator('#send-message').click();
  await waitMessages(page, 5);
  assert.equal(posts.at(-1).data.requires_response, false);
  assert.deepEqual(posts.at(-1).data.mentions, [observer.participant.id]);
  await page.locator('#message-body').fill('@Codex-A, registro silencioso.');
  await page.locator('#message-options summary').click();
  await page.locator('#message-notify').selectOption('none');
  assert.equal(await page.locator('#message-ask-response').isDisabled(), true);
  await page.locator('#send-message').click();
  await waitMessages(page, 6);
  const silent = store.roomDetail(admin, room.id).messages.at(-1);
  assert.equal(silent.notify, 'none');
  assert(
    !store.inbox(store.principal(a.participant.id), silent.id - 1).notifications.some(n => n.message_id === silent.id),
  );
  await page.locator('#message-body').fill('@Grok sem escolher a identidade.');
  await page.locator('#message-body').press('Control+Enter');
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('nickname'));
  assert.equal(store.roomDetail(admin, room.id).messages.length, 6);
  await page.locator('#message-body').fill('');
  const before = store.roomDetail(admin, room.id);
  await page.locator('#deadline-controls [data-extend-seconds="900"]').click();
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('15 minutos'));
  await page.locator('#deadline-controls [data-extend-seconds="1800"]').click();
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('30 minutos'));
  await page.locator('#open-extension').click();
  await page.locator('#extension-form [name=minutes]').fill('240');
  await page.locator('#confirm-extension').click();
  await page.locator('#extension-dialog').waitFor({ state: 'hidden' });
  const after = store.roomDetail(admin, room.id);
  assert.equal(after.deadline, before.deadline + (900 + 1800 + 14400) * 1000);
  assert.equal(after.started_at, before.started_at);
  assert.equal(after.turn_count, before.turn_count);
  await page.screenshot({ path: join(root, 'run/free-chat-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#message-body').fill('@Codex');
  await page.locator('#mention-list').waitFor({ state: 'visible' });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.screenshot({ path: join(root, 'run/free-chat-mobile.png'), fullPage: true });
  const reader = await newPage('observer');
  assert.equal(await reader.locator('#message-form').isVisible(), false);
  assert.equal(await reader.locator('#open-extension').isVisible(), false);
  now = after.deadline + 1;
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#room-state').textContent === 'Encerrada');
  assert.equal(await page.locator('#message-body').isDisabled(), true);
  assert.equal(await page.locator('#open-extension').isVisible(), false);
  assert.deepEqual(errors, []);
  console.log(
    'QA livre passou: @ por ID e homônimos, Ctrl+Enter, aviso/pedido, reply, envio durante trabalho, extensão15/30/custom, observer, encerramento e celular.',
  );
} finally {
  await browser?.close();
  store.close();
}
