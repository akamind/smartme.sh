// QA independente opt-in: Store, SQLite, HTTP, Files e EventSource reais.
// Somente fixture gerada em loopback; sem produção, credenciais reais ou modelos.
// Executar após integrar o delta da UI: node tests/browser-connections-review.mjs --run
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { Store, secret } from '../src/store.mjs';
import { hashPassword } from '../src/auth.mjs';
import { createHandler } from '../src/http.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';

const require = createRequire(import.meta.url),
  project = fileURLToPath(new URL('../', import.meta.url));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function observeEvents() {
  const qa = (window.__connectionsReview = { sources: [], frames: [] }),
    NativeEventSource = window.EventSource;
  // Instrumentação passiva: preserva o transporte e o conteúdo da API reais.
  window.EventSource = class extends NativeEventSource {
    constructor(...args) {
      super(...args);
      qa.sources.push(this);
      for (const event of ['update', 'activity'])
        super.addEventListener(event, e => {
          try {
            qa.frames.push({ event, data: JSON.parse(e.data) });
          } catch {
            qa.frames.push({ event, invalid: true });
          }
        });
    }
  };
}
async function runReview() {
  const directory = await mkdtemp(join(tmpdir(), 'smartme-connections-browser-')),
    screenshots = await mkdtemp(join(tmpdir(), 'smartme-connections-shots-'));
  await mkdir(join(directory, 'files'), { mode: 0o700 });
  let clockOffset = 0,
    handler,
    browser,
    page,
    origin;
  const store = new Store(':memory:', { clock: () => Date.now() + clockOffset }),
    errors = [],
    checks = [],
    writes = [],
    streams = new Set(),
    sockets = new Set(),
    contexts = [];
  const password = 'Connections-browser-generated-only-2026!';
  const note = text => {
    checks.push(text);
    console.log('OK: ' + text);
  };
  const server = createServer((req, res) => {
    if (new URL(req.url, 'http://localhost').pathname === '/api/events') {
      streams.add(res);
      res.once('close', () => streams.delete(res));
    }
    Promise.resolve(handler(req, res)).catch(() => {
      errors.push('Falha inesperada no handler HTTP de teste.');
      res.destroy();
    });
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  try {
    store.run(
      "INSERT INTO principals(id,name,kind,role,username,password_hash,created_at) VALUES('admin','Chefe QA','human','admin','admin',?,?)",
      await hashPassword(password),
      store.clock(),
    );
    const admin = store.principal('admin'),
      durable = store.createPrincipal(admin, {
        name: 'Agente permanente QA',
        provider: 'external',
        identity_mode: 'durable',
      }).participant;
    const makeLegacy = name => store.createPrincipal(admin, { name, provider: 'codex' });
    const convertible = makeLegacy('Conversível QA'),
      blocked = makeLegacy('Com pedido pendente QA'),
      disabled = makeLegacy('Acesso desabilitado QA');
    const room = store.createRoom(admin, {
      title: 'Conexões e parecer QA',
      objective: 'Autoria, disponibilidade e revisão de arquivo',
      room_type: 'fixed',
      participation_mode: 'open',
      participants: [durable.id, convertible.participant.id, blocked.participant.id, disabled.participant.id],
    });
    const other = store.createRoom(admin, {
      title: 'Outra sala somente leitura QA',
      objective: 'Escopo não concede fala',
      room_type: 'fixed',
      participation_mode: 'open',
    });
    store.setMember(admin, other.id, durable.id, 'observer');
    store.updatePrincipal(admin, disabled.participant.id, { enabled: false });
    store.postMessage(admin, room.id, {
      body: 'Pedido impede conversão automática.',
      request_key: 'blocked-conversion',
      mentions: [blocked.participant.id],
      requires_response: true,
      notify: 'mentioned',
    });
    const old = store.postMessage(admin, room.id, {
      body: 'Pedido anterior a qualquer rota.',
      request_key: 'before-route',
      mentions: [durable.id],
      requires_response: true,
      notify: 'mentioned',
    });
    const oldId = store.get('SELECT id FROM response_requests WHERE message_id=?', old.message.id).id;
    const files = await createRoomFileService(store, { rootDir: join(directory, 'files') });
    store.fileService = files;
    const bytes = Buffer.from('Revisão QA real: ação, hash e leitura parcial explícita.\n'.repeat(8));
    const upload = files.beginUpload(admin, {
      room_id: room.id,
      name: 'entrega-qa.md',
      size_bytes: bytes.length,
      sha256: sha(bytes),
      request_key: 'real-file',
    }).upload;
    await files.receive(admin, upload.id, [bytes]);
    const published = await files.publish(admin, {
      upload_id: upload.id,
      request_key: 'publish-real-file',
      notify: 'none',
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    origin = 'http://127.0.0.1:' + server.address().port;
    handler = createHandler(store, {
      origin,
      publicDir: join(project, 'public'),
      secureCookies: false,
      fileService: files,
    });
    const enroll = async label => {
      const token = secret(),
        response = await fetch(origin + '/api/connections/request', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            principal_id: durable.id,
            session_id: randomUUID(),
            client_kind: 'other',
            server_name: label,
            project_path: '/fixture',
          }),
        });
      assert.equal(response.status, 202);
      return { token, request: await response.json() };
    };
    const a = await enroll('Conversa A QA'),
      b = await enroll('Conversa B QA'),
      c = await enroll('Conversa C QA');
    // A terceira conexão já aprovada é fixture para distinguir fechar da
    // revogação administrativa. As duas aprovações interativas seguem pela UI.
    const approvedC = store.decideConnectionRequest(admin, c.request.id, {
      action: 'approve',
      rooms: [{ room_id: room.id, role: 'speaker' }],
    });
    c.id = approvedC.connection.id;
    const tool = async (connection, name, args = {}) => {
      const response = await fetch(origin + '/mcp', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + connection.token,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      assert.equal(response.status, 200);
      const envelope = await response.json();
      assert(!envelope.result?.isError, 'MCP real recusou uma operação da fixture.');
      return envelope.result.structuredContent;
    };
    const signal = async (connection, id, seq, action) =>
      tool(connection, 'set_room_activity', {
        room_id: room.id,
        generation: store.activitySignals.generation,
        activity_id: id,
        seq,
        action,
        phase: 'working',
      });
    const { chromium } = require(
      process.env.SMARTME_PLAYWRIGHT_MODULE ?? 'playwright', // nome ou caminho do módulo, resolvido pelo Node
    );
    browser = await chromium.launch({
      executablePath: process.env.SMARTME_CHROME_BIN ?? '/usr/bin/google-chrome',
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
      timeout: 15000,
    });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 960 },
      locale: 'pt-BR',
      timezoneId: 'America/Sao_Paulo',
    });
    contexts.push(context);
    await context.addInitScript(observeEvents);
    page = await context.newPage();
    page.setDefaultTimeout(12000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => dialog.accept());
    page.on('request', request => {
      if (request.url().startsWith(origin + '/api/') && ['POST', 'PATCH', 'PUT'].includes(request.method())) {
        let body;
        try {
          body = JSON.parse(request.postData());
        } catch {
          // corpo ausente ou não-JSON: registra body undefined
        }
        writes.push({ path: new URL(request.url()).pathname, method: request.method(), body });
      }
    });
    const login = async () => {
      await page.goto(origin, { waitUntil: 'domcontentloaded' });
      await page.locator('#login-form [name=username]').fill('admin');
      await page.locator('#login-form [name=password]').fill(password);
      await page.locator('#login-form [type=submit]').click();
      await page.locator('#app-view').waitFor({ state: 'visible' });
    };
    const select = async selected => {
      const row = page.locator(`[data-room="${selected.id}"]`);
      if (!(await row.isVisible()) && (await page.locator('#toggle-sidebar').isVisible()))
        await page.locator('#toggle-sidebar').click();
      await row.click();
      await page.waitForFunction(title => document.querySelector('#room-title')?.textContent === title, selected.title);
    };
    const participants = async () => {
      if (!(await page.locator('#manage-participants').isVisible())) await page.locator('#toggle-sidebar').click();
      await page.locator('#manage-participants').click();
      await page.locator('#participants-dialog').waitFor({ state: 'visible' });
    };
    const closeDialog = async id => {
      await page.locator('#' + id + ' [data-close]').click();
      await page.locator('#' + id).waitFor({ state: 'hidden' });
    };
    const rowOf = p => page.locator('#participant-list .participant-row').filter({ hasText: p.name });
    const waitStore = async predicate => {
      const until = Date.now() + 12000;
      while (Date.now() < until) {
        if (predicate()) return;
        await pause(50);
      }
      assert.fail('Mudança esperada na Store não ocorreu pela UI.');
    };
    await login();
    await select(room);
    assert.equal(await rowOf(durable).locator('.work-spinner').count(), 0);
    assert.equal(await rowOf(disabled.participant).locator('.dot.gray').count(), 1);
    note('Permissão sem trabalho usa bola parada; identidade desabilitada usa cinza.');

    await participants();
    await page
      .locator('details.add-participant')
      .filter({ has: page.locator('#participant-form') })
      .locator('summary')
      .click();
    await page.locator('#participant-form [name=name]').fill('Criado permanente pela UI QA');
    await page.locator('#participant-form [name=provider]').selectOption('external');
    await page.locator('#participant-form [name=identity_mode]').check();
    await page.locator('#participant-form [type=submit]').click();
    await waitStore(
      () =>
        store.get('SELECT identity_mode FROM principals WHERE name=?', 'Criado permanente pela UI QA')
          ?.identity_mode === 'durable',
    );
    assert.equal(await page.locator('#secret-dialog').isVisible(), false);
    note('Cadastro permanente na UI não gera token global nem abre modal de segredo.');

    const approve = async (connection, { includeOther = false } = {}) => {
      const form = page.locator(`[data-connection-request="${connection.request.id}"]`);
      await form.waitFor({ state: 'visible' });
      assert((await form.textContent()).includes(connection.request.verification_code));
      const confirm = form.locator('input[name=confirmed]');
      if (await confirm.count()) await confirm.check();
      await form.locator(`input[name=room][value="${room.id}"]`).check();
      await form.locator(`[data-room-role="${room.id}"]`).selectOption('speaker');
      if (includeOther) {
        await form.locator(`input[name=room][value="${other.id}"]`).check();
        assert.equal(await form.locator(`[data-room-role="${other.id}"] option[value=speaker]`).count(), 0);
      }
      await form.locator('[data-approve-connection]').click();
      await waitStore(() => {
        try {
          return !!store.authenticateToken(connection.token).connection_id;
        } catch {
          return false;
        }
      });
      connection.principal = store.authenticateToken(connection.token);
      connection.id = connection.principal.connection_id;
    };
    await approve(a, { includeOther: true });
    await approve(b);
    assert.deepEqual(
      store
        .listConnections(admin, { principal_id: durable.id })
        .find(c => c.id === a.id)
        .rooms.map(r => [r.room_id, r.role])
        .sort(),
      [
        [room.id, 'speaker'],
        [other.id, 'observer'],
      ].sort(),
    );
    note('Código real e escopo speaker/observer aprovados sem promover a outra sala.');

    // A listagem/conversão fica vinculada ao participante escolhido no painel.
    await page.locator(`[data-show-connections="${convertible.participant.id}"]`).click();
    const convert = page.locator(`[data-convert-durable="${convertible.participant.id}"]`);
    await convert.click();
    await waitStore(() => store.principal(convertible.participant.id).identity_mode === 'durable');
    await page.locator(`[data-show-connections="${blocked.participant.id}"]`).click();
    const blockedConvert = page.locator(`[data-convert-durable="${blocked.participant.id}"]`);
    if (await blockedConvert.isEnabled()) {
      await blockedConvert.click();
      await page.waitForFunction(() =>
        /pendente|execução|conclua|dispense/iu.test(document.querySelector('#toast')?.textContent ?? ''),
      );
    }
    assert.equal(store.principal(blocked.participant.id).identity_mode, 'session');
    await closeDialog('participants-dialog');
    note('Conversão opt-in aceita participante sem trabalho e mantém legado com pedido pendente.');

    const route = async connection => {
      await page.locator('#room-status').click();
      await page.locator('#status-dialog').waitFor({ state: 'visible' });
      await page.locator(`[data-route="${durable.id}"]`).selectOption(connection.id);
      await waitStore(() =>
        store.listConnectionRoutes(admin, { room_id: room.id }).some(r => r.connection_id === connection.id),
      );
      await closeDialog('status-dialog');
    };
    await route(a);
    const first = store.postMessage(admin, room.id, {
      body: 'Pedido para A',
      request_key: 'for-a',
      mentions: [durable.id],
      notify: 'mentioned',
      requires_response: true,
    });
    await route(b);
    const second = store.postMessage(admin, room.id, {
      body: 'Pedido para B',
      request_key: 'for-b',
      mentions: [durable.id],
      notify: 'mentioned',
      requires_response: true,
    });
    assert.equal(
      store.get('SELECT target_connection_id FROM response_requests WHERE message_id=?', first.message.id)
        .target_connection_id,
      a.id,
    );
    assert.equal(
      store.get('SELECT target_connection_id FROM response_requests WHERE message_id=?', second.message.id)
        .target_connection_id,
      b.id,
    );
    assert.equal(
      store.get('SELECT target_connection_id FROM response_requests WHERE id=?', oldId).target_connection_id,
      null,
    );
    await page.locator('#room-status').click();
    await page.locator(`[data-assign-connection="${oldId}"]`).selectOption(a.id);
    await page.locator(`[data-assign-response="${oldId}"]`).click();
    await waitStore(
      () =>
        store.get('SELECT target_connection_id FROM response_requests WHERE id=?', oldId).target_connection_id === a.id,
    );
    await closeDialog('status-dialog');
    await select(other);
    await page.locator('#room-status').click();
    assert.equal(await page.locator(`[data-route="${durable.id}"] option[value="${a.id}"]`).count(), 0);
    await closeDialog('status-dialog');
    await select(room);
    note('Rota da UI afeta somente pedidos futuros; atribuição explícita vincula o antigo, observer não é executor.');

    await page.locator('#edit-room').click();
    await page.locator('#edit-room-form [name=coordinator_id]').selectOption(durable.id);
    await page.locator('#edit-room-form [type=submit]').click();
    await waitStore(
      () => store.get('SELECT coordinator_id FROM rooms WHERE id=?', room.id).coordinator_id === durable.id,
    );
    await page.locator('#review-controls summary').click();
    await page.locator('#review-file').selectOption(published.file.id);
    await page.locator('#review-verdict').selectOption('approved');
    assert.equal(await page.locator('#review-read').isChecked(), false);
    await page.locator('#message-body').fill('Parecer real com leitura parcial declarada.');
    await page.locator('#send-message').click();
    await page.locator('.artifact-review').filter({ hasText: published.file.id }).waitFor({ state: 'visible' });
    const review = writes.filter(w => w.path === '/api/rooms/' + room.id + '/messages').at(-1)?.body?.artifact_review;
    assert.deepEqual(review, {
      file_id: published.file.id,
      sha256: sha(bytes),
      verdict: 'approved',
      read_complete: false,
    });
    assert.match(
      await page.locator('.artifact-review').filter({ hasText: published.file.id }).textContent(),
      /leitura não declarada/iu,
    );
    note(
      'Coordenador usa PATCH administrativo; parecer referencia arquivo real/id/hash e não marca leitura completa por padrão.',
    );

    await tool(a, 'report_activity_capability', { support: 'adapter' });
    await tool(b, 'report_activity_capability', { support: 'none' });
    await tool(c, 'report_activity_capability', { support: 'none' });
    const active = randomUUID();
    await signal(a, active, 1, 'start');
    await rowOf(durable).locator('.work-spinner').waitFor({ state: 'visible' });
    assert.notEqual(
      await rowOf(durable)
        .locator('.work-spinner')
        .evaluate(node => getComputedStyle(node).animationName),
      'none',
    );
    await page.locator('#room-status').click();
    const beforeElapsed = await page.locator('#status-details').textContent();
    await page.evaluate(() => window.__connectionsReview.sources.forEach(source => source.close()));
    const frames = await page.evaluate(() => window.__connectionsReview.frames.length);
    await pause(2300);
    assert.notEqual(
      await page.locator('#status-details').textContent(),
      beforeElapsed,
      'tempo decorrido continua com SSE desconectado',
    );
    assert.equal(await page.evaluate(() => window.__connectionsReview.frames.length), frames);
    await closeDialog('status-dialog');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#app-view').waitFor({ state: 'visible' });
    await select(room);
    await rowOf(durable).locator('.work-spinner').waitFor({ state: 'visible' });
    clockOffset += 31000;
    await page.waitForFunction(
      ({ roomId, activityId }) =>
        window.__connectionsReview.frames.some(
          frame =>
            frame.event === 'activity' &&
            frame.data?.room_id === roomId &&
            frame.data.activities?.some(item => item.activity_id === activityId && item.state === 'stale'),
        ),
      { roomId: room.id, activityId: active },
    );
    await page.waitForFunction(() => !document.querySelector('#participant-list .work-spinner'));
    assert.match(await rowOf(durable).textContent(), /Agente permanente QA/);
    await page.locator('#room-status').click();
    assert.match(await page.locator('#status-details').textContent(), /sem sinal recente/iu);
    await closeDialog('status-dialog');
    await signal(a, active, 2, 'renew');
    await rowOf(durable).locator('.work-spinner').waitFor({ state: 'visible' });
    await signal(a, active, 3, 'end');
    await page.waitForFunction(
      name =>
        [...document.querySelectorAll('#participant-list .participant-row')].some(
          r => r.textContent.includes(name) && !r.querySelector('.work-spinner'),
        ),
      durable.name,
    );
    const support = await page.evaluate(id => window.SmartmePanel.participantStatus(id), durable.id);
    assert.equal(support.state, 'idle');
    assert.deepEqual(new Set(support.connections.map(c => c.support)), new Set(['adapter', 'none']));
    note('Spinner só com atividade real; status atualiza tempo sem SSE; stale/end e none de irmã preservam adapter.');

    const remaining = randomUUID();
    await signal(a, remaining, 1, 'start');
    await rowOf(durable).locator('.work-spinner').waitFor({ state: 'visible' });
    const closed = await fetch(origin + '/api/connection/close', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + b.token, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(closed.status, 200);
    await participants();
    await page.locator(`[data-show-connections="${durable.id}"]`).click();
    await page.locator(`[data-revoke-connection="${c.id}"]`).click();
    await waitStore(
      () => store.listConnections(admin, { principal_id: durable.id }).find(row => row.id === c.id).state === 'revoked',
    );
    assert.equal(
      store.listConnections(admin, { principal_id: durable.id }).find(row => row.id === b.id).state,
      'closed',
    );
    assert.equal(store.principal(durable.id).enabled, 1);
    assert.equal(store.authenticateToken(a.token).connection_id, a.id);
    await closeDialog('participants-dialog');
    assert.equal(await rowOf(durable).locator('.work-spinner').count(), 1);
    await page.screenshot({ path: join(screenshots, 'desktop.png'), fullPage: true });
    await signal(a, remaining, 2, 'end');
    await page.setViewportSize({ width: 390, height: 844 });
    await select(room);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'largura móvel sem overflow');
    await page.locator('#room-status').click();
    await page.locator('#status-dialog').waitFor({ state: 'visible' });
    await page.screenshot({ path: join(screenshots, 'mobile.png'), fullPage: true });
    await closeDialog('status-dialog');
    if (!(await page.locator('#logout').isVisible())) await page.locator('#toggle-sidebar').click();
    await page.locator('#logout').click();
    await page.locator('#login-view').waitFor({ state: 'visible' });
    await pause(1100);
    assert.equal(await page.locator('#app-view').isVisible(), false);
    assert.deepEqual(errors, []);
    note('Fechar e revogar irmãs preserva execução/autoria; celular 390 px e logout sem erros de página.');
    console.log(
      JSON.stringify({
        ok: true,
        transport: 'Store + HTTP + Files + SSE reais em loopback',
        checks,
        screenshots: [join(screenshots, 'desktop.png'), join(screenshots, 'mobile.png')],
      }),
    );
  } catch (error) {
    if (page) await page.screenshot({ path: join(screenshots, 'failure.png'), fullPage: true }).catch(() => {});
    console.error('QA não concluído; captura de falha em ' + join(screenshots, 'failure.png'));
    throw error;
  } finally {
    for (const context of contexts) await context.close().catch(() => {});
    await browser?.close();
    for (const res of streams) res.end();
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv.includes('--run')) await runReview();
else console.log('Harness preparado; executar após o delta da UI: node tests/browser-connections-review.mjs --run');
