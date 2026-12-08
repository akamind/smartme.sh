// QA de navegador da 1.13 (F6) contra as APIs reais, para rodar na integração (F1, F2, F5 mescladas):
// aba Entregas (consumidor com aceite parcial e incerteza, resolver incerteza e parar consumidor) e
// retirada de arquivo (lápide, 410 e cobertura de busca cruzada com o parecer). Sessão, banco e
// armazenamento temporários; nenhuma rota é simulada. Capturas em run/.
//   node tests/browser-deliveries-check.mjs
// Variáveis: SMARTME_PLAYWRIGHT_MODULE (nome ou caminho do pacote Playwright; padrão playwright) e SMARTME_CHROME_BIN.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { PassThrough, Writable } from 'node:stream';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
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
  directory = await mkdtemp(join(tmpdir(), 'smartme-browser-deliveries-')),
  store = new Store(':memory:', { log: null });
await mkdir(join(root, 'run'), { recursive: true });
const password = 'Browser-deliveries-fixture-2026!';
store.run(
  "INSERT INTO principals(id,name,kind,role,username,password_hash,created_at) VALUES('admin','Chefe','human','admin','admin',?,?)",
  await hashPassword(password),
  Date.now(),
);
const admin = store.principal('admin'),
  agent = store.authenticateToken(store.createPrincipal(admin, { name: 'Codex-Entregas' }).token);
const room = store.createRoom(admin, {
  title: 'Diário da 1.13',
  objective: 'Conferir entregas e retirada pelo painel',
  participation_mode: 'open',
  limit_policy: 'time_only',
  max_seconds: 7200,
  participants: [agent.id],
});
const files = await createRoomFileService(store, { rootDir: directory });
store.fileService = files;
// Passo do diário pela API real da F1: falha aqui significa F1 ainda não mesclada (501 not_implemented).
const ledger = async (label, run) => {
  try {
    return await run();
  } catch (error) {
    throw new Error(`${label}: ${error.status ?? ''} ${error.code ?? ''} ${error.message}`, { cause: error });
  }
};
const seeded = {};
async function seedLedger() {
  // Consumidores começam na cabeça: abrir antes das mensagens que vão entrar no diário.
  const consumer = (
    await ledger('open_delivery_consumer', () =>
      store.openDeliveryConsumer(agent, { name: 'codex:browser-check', kind: 'codex' }),
    )
  ).consumer;
  const spare = (
    await ledger('open_delivery_consumer', () =>
      store.openDeliveryConsumer(agent, { name: 'inbox:browser-check', kind: 'inbox' }),
    )
  ).consumer;
  store.postMessage(admin, room.id, {
    body: '@Codex-Entregas menção informativa',
    request_key: randomUUID(),
    mentions: [agent.id],
  });
  store.postMessage(admin, room.id, {
    body: '@Codex-Entregas revise a nota, por favor',
    request_key: randomUUID(),
    mentions: [agent.id],
    requires_response: true,
  });
  const instance = randomUUID(),
    claim = await ledger('claim_deliveries', () =>
      store.claimDeliveries(agent, { consumer_id: consumer.id, instance_id: instance, max_items: 10, lease_ms: 60000 }),
    );
  assert(claim.attempt?.items?.length >= 2, 'o claim traz a menção e o pedido de resposta');
  const mention = claim.attempt.items.find(item => item.event === 'mention'),
    asked = claim.attempt.items.find(item => item.event === 'response_requested');
  assert(mention && asked, 'itens de menção e de pedido no mesmo lote');
  // Aceite parcial: a menção foi escrita localmente; do pedido não se sabe se saiu.
  await ledger('report_delivery_attempt', () =>
    store.reportDeliveryAttempt(agent, {
      attempt_id: claim.attempt.id,
      instance_id: instance,
      outcome: 'uncertain',
      evidence: 'local_write',
      accepted_ids: [mention.delivery_id],
      error_code: 'timeout',
    }),
  );
  // Mais dois consumidores (vazios): a lista de entregas fica abaixo da dobra do diálogo (UX-03).
  for (const name of ['inbox:browser-check-2', 'inbox:browser-check-3'])
    await ledger('open_delivery_consumer', () => store.openDeliveryConsumer(agent, { name, kind: 'inbox' }));
  Object.assign(seeded, { consumer, spare, mention: mention.delivery_id, uncertain: asked.delivery_id });
}
async function seedFile() {
  const bytes = Buffer.from('Nota da entrega 1.13.\n'.repeat(400)),
    sha256 = createHash('sha256').update(bytes).digest('hex'),
    upload = files.beginUpload(admin, {
      room_id: room.id,
      name: 'nota-entrega.md',
      size_bytes: bytes.length,
      sha256,
      request_key: randomUUID(),
    }).upload;
  await files.receive(admin, upload.id, [bytes]);
  const published = await files.publish(admin, { upload_id: upload.id, request_key: randomUUID() });
  // O agente lê só o começo e mesmo assim declara leitura completa no parecer.
  await files.readText(agent, { file_id: published.file.id, max_bytes: 512 });
  store.postMessage(agent, room.id, {
    body: 'Parecer: aprovado.',
    request_key: randomUUID(),
    artifact_review: { file_id: published.file.id, sha256, verdict: 'approved', read_complete: true },
  });
  Object.assign(seeded, { fileId: published.file.id, fileName: 'nota-entrega.md' });
}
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
const calls = [],
  errors = [];
let browser, handler, origin;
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
  if (req.method === 'POST' && /^\/api\/(deliveries|delivery-consumers|files)\//.test(url.pathname))
    calls.push({
      path: url.pathname,
      csrf: req.headers['x-csrf-token'] ?? null,
      data: incoming.length ? JSON.parse(incoming) : null,
      status: response.statusCode,
    });
  res.writeHead(response.statusCode, response.headers);
  res.end(Buffer.concat(response.parts));
});
const notReading = /(?<!\p{L})lid[oa]s?(?!\p{L})/iu;
async function adminPage() {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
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
  await page.locator('#login-form [name=username]').fill('admin');
  await page.locator('#login-form [name=password]').fill(password);
  await page.locator('#login-form [type=submit]').click();
  await page.locator('#conversation-view').waitFor({ state: 'visible', timeout: 10000 });
  return page;
}
async function fillAction(page, values) {
  await page.locator('#action-dialog').waitFor({ state: 'visible' });
  for (const [name, value] of Object.entries(values)) {
    const field = page.locator(`#action-fields [name=${name}]`);
    if (value === true) await field.check();
    else if ((await field.evaluate(node => node.tagName)) === 'SELECT') await field.selectOption(value);
    else await field.fill(value);
  }
  await page.locator('#action-submit').click();
  await page.locator('#action-dialog').waitFor({ state: 'hidden' });
}
try {
  await seedLedger();
  await seedFile();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  handler = createHandler(store, { origin, secureCookies: false, publicDir: join(root, 'public'), fileService: files });
  browser = await chromium.launch({
    executablePath: process.env.SMARTME_CHROME_BIN ?? '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    timeout: 15000,
  });
  const page = await adminPage();

  // Entregas: consumidor com aceite parcial e incerteza.
  await page.locator('#open-deliveries').click();
  const consumer = page.locator(`[data-consumer-id="${seeded.consumer.id}"]`);
  await consumer.waitFor({ state: 'visible' });
  assert.match(await consumer.innerText(), /Incerta: 1/);
  // A vista do consumidor (F1) traz só as contagens abertas (backlog), sem as terminais; o estágio dele
  // é de acesso e fluxo.
  assert.match(await consumer.innerText(), /estágio: (acesso aprovado|fluxo do receptor aberto)/);
  assert.equal(await page.locator('#deliveries-badge').isVisible(), true, 'selo de incerteza na barra lateral');
  await consumer.locator('[data-show-deliveries]').click();
  // A lista vem depois de todos os consumidores: o painel rola até ela e põe o foco no título.
  await page.waitForFunction(
    () => {
      const dialog = document.querySelector('#deliveries-dialog').getBoundingClientRect(),
        top = document.querySelector('#deliveries-items-section').getBoundingClientRect().top;
      return top >= dialog.top - 1 && top < dialog.bottom - 80;
    },
    null,
    { timeout: 5000 },
  );
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'deliveries-items-title');
  const uncertain = page.locator(`[data-delivery-id="${seeded.uncertain}"]`),
    accepted = page.locator(`[data-delivery-id="${seeded.mention}"]`);
  await uncertain.waitFor({ state: 'visible' });
  assert.match(await accepted.innerText(), /Aceita pelo destino · evidência: escrita local/);
  assert.match(await uncertain.innerText(), /Incerta: não se sabe se o destino recebeu/);
  assert(!notReading.test(await page.locator('#deliveries-dialog').innerText()), 'nenhum rótulo "lido"');
  await page.screenshot({ path: join(root, 'run/deliveries-desktop.png'), fullPage: false });
  // Teclado: o botão Resolver abre o diálogo com o foco na decisão.
  await uncertain.locator('[data-resolve-delivery]').focus();
  await page.keyboard.press('Enter');
  await page.locator('#action-dialog').waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => document.activeElement?.name), 'decision');
  await fillAction(page, { decision: 'abandon', reason: 'Receptor do teste descartou o turno.' });
  await page.waitForFunction(
    id => document.querySelector(`[data-delivery-id="${id}"]`)?.innerText.includes('Cancelada'),
    seeded.uncertain,
  );
  const resolved = store.get('SELECT state,state_reason,evidence FROM deliveries WHERE id=?', seeded.uncertain);
  assert.equal(resolved.state, 'cancelled');
  assert.equal(resolved.state_reason, 'abandoned_by_decision');
  assert.equal(
    store.get(
      'SELECT actor_id FROM delivery_transitions WHERE delivery_id=? ORDER BY id DESC LIMIT 1',
      seeded.uncertain,
    ).actor_id,
    'admin',
  );
  // Parar o consumidor reserva: motivo da lista e confirmação.
  await page.locator(`[data-consumer-id="${seeded.spare.id}"] [data-stop-consumer]`).click();
  await fillAction(page, { reason: 'user', confirmed: true });
  await page.waitForFunction(
    id => document.querySelector(`[data-consumer-id="${id}"]`)?.innerText.includes('Parado'),
    seeded.spare.id,
  );
  assert.equal(store.get('SELECT state FROM delivery_consumers WHERE id=?', seeded.spare.id).state, 'stopped');
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.screenshot({ path: join(root, 'run/deliveries-mobile.png'), fullPage: false });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.locator('#deliveries-dialog [data-close]').click();

  // Arquivo: cobertura de busca cruzada com o parecer, retirada, lápide e 410.
  await page.locator('#open-files').click();
  const card = page.locator(`#room-files-list [data-file-id="${seeded.fileId}"]`);
  await card.waitFor({ state: 'visible' });
  await card.locator('[data-file-fetches]').click();
  const coverage = page.locator(`#file-fetches-list [data-principal-id="${agent.id}"]`);
  await coverage.waitFor({ state: 'visible' });
  assert.match(await coverage.innerText(), /Revisor/);
  assert.match(await coverage.innerText(), /Declarou leitura completa sem busca registrada do arquivo inteiro/);
  await page.locator('#file-fetches-dialog').screenshot({ path: join(root, 'run/file-coverage.png') });
  await page.locator('#file-fetches-dialog [data-close]').click();
  await card.locator('[data-withdraw-file]').click();
  await fillAction(page, { reason: 'Publicado por engano no teste.', confirmed: true });
  await card.waitFor({ state: 'detached' });
  await page.locator('#show-withdrawn-files').check();
  const tomb = page.locator(`#room-files-list [data-file-id="${seeded.fileId}"][data-withdrawn="true"]`);
  await tomb.waitFor({ state: 'visible' });
  assert.match(await tomb.innerText(), /Arquivo retirado/);
  assert.match(await tomb.innerText(), /Motivo: “Publicado por engano no teste\.”/);
  assert.doesNotMatch(await tomb.innerText(), /undefined|NaN|SHA-256/, 'lápide sem nome, tamanho nem SHA');
  assert.equal(
    await tomb.locator('a[download], [data-file-text], [data-withdraw-file]').count(),
    0,
    'lápide sem download, leitura nem nova retirada',
  );
  assert.equal(await tomb.locator('[data-file-fetches]').count(), 1, 'cobertura também no arquivo retirado');
  // A mensagem que publicou o arquivo mostra a lápide (get_room, messages[].files) sem quebrar a conversa.
  await page.locator('#files-dialog [data-close]').click();
  await page.evaluate(() => window.__smartmeEvents.listeners.update?.({ data: '{}' }));
  const inMessage = page.locator(`#messages [data-file-id="${seeded.fileId}"][data-withdrawn="true"]`);
  await inMessage.waitFor({ state: 'visible' });
  assert.equal(await inMessage.locator('a, button').count(), 0);
  await page.locator('#open-files').click();
  const gone = await page.request.get(origin + '/api/files/' + seeded.fileId + '/content');
  assert.equal(gone.status(), 410);
  assert.equal((await gone.json()).code, 'file_withdrawn');
  await page.locator('#files-dialog').screenshot({ path: join(root, 'run/file-withdrawn.png') });

  const posts = calls.filter(call => call.status < 400);
  assert.deepEqual(
    posts.map(call => call.path),
    [
      `/api/deliveries/${seeded.uncertain}/resolve`,
      `/api/delivery-consumers/${seeded.spare.id}/stop`,
      `/api/files/${seeded.fileId}/withdraw`,
    ],
  );
  assert(
    posts.every(call => typeof call.csrf === 'string' && call.csrf.length > 0),
    'CSRF em toda ação',
  );
  assert.deepEqual(errors, []);
  console.log(
    'QA Entregas e retirada passou: aceite parcial e incerteza no diário, resolver e parar, selo, celular, cobertura x parecer, lápide e 410.',
  );
} finally {
  await browser?.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  store.close();
  await rm(directory, { recursive: true, force: true });
}
