// QA independente: servidor HTTP/Store/SSE reais em loopback e identidades fictícias.
// Não acessa produção, não inicia workers e não chama modelos.
// Executar serialmente com os outros QAs de navegador, após integrar a UI:
// node tests/browser-activity-review.mjs --run
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';
import { hashPassword } from '../src/auth.mjs';

// Ajustar somente os seletores após integrar a entrega da UI. As verificações
// abaixo observam DOM, requests e SSE reais, sem testar presença de código-fonte.
const UI = {
  activity: '#activity-line',
  sound: '#toggle-sound',
  soundTest: '#test-sound',
  composer: '#message-body',
  members: '#room-members',
  memberList: '#room-member-controls',
};
const require = createRequire(import.meta.url);
const project = fileURLToPath(new URL('../', import.meta.url));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function instrumentBrowser({ storageUnavailable = false } = {}) {
  const qa = (window.__activityReview = { frames: [], sources: [], audio: [], audioBlocked: false });
  const NativeEventSource = window.EventSource;
  window.EventSource = class extends NativeEventSource {
    constructor(url, options) {
      super(url, options);
      qa.sources.push(this);
      for (const event of ['update', 'activity'])
        super.addEventListener(event, e => {
          try {
            qa.frames.push({ event, data: JSON.parse(e.data), lastEventId: e.lastEventId });
          } catch {
            qa.frames.push({ event, invalid: true });
          }
        });
    }
  };
  const param = () => ({
    value: 0,
    setValueAtTime() {},
    linearRampToValueAtTime() {},
    exponentialRampToValueAtTime() {},
    cancelScheduledValues() {},
  });
  class ReviewAudioContext {
    constructor() {
      this.state = 'suspended';
      this.destination = {};
      qa.audio.push({ event: 'construct', gesture: navigator.userActivation?.isActive ?? false });
    }
    get currentTime() {
      return performance.now() / 1000;
    }
    async resume() {
      qa.audio.push({ event: 'resume', gesture: navigator.userActivation?.isActive ?? false });
      if (qa.audioBlocked) throw new Error('Audio bloqueado no QA');
      this.state = 'running';
    }
    async close() {
      this.state = 'closed';
    }
    createGain() {
      return { gain: param(), connect() {}, disconnect() {} };
    }
    createOscillator() {
      return {
        frequency: param(),
        type: 'sine',
        connect() {},
        disconnect() {},
        start() {
          qa.audio.push({ event: 'tone', at: performance.now() });
        },
        stop() {
          this.onended?.();
        },
      };
    }
  }
  window.AudioContext = ReviewAudioContext;
  window.webkitAudioContext = ReviewAudioContext;
  HTMLMediaElement.prototype.play = async function () {
    qa.audio.push({ event: 'media', at: performance.now() });
    if (qa.audioBlocked) throw new Error('Audio bloqueado no QA');
  };
  if (storageUnavailable) {
    Storage.prototype.getItem = function () {
      throw new DOMException('Storage indisponível no QA', 'SecurityError');
    };
    Storage.prototype.setItem = function () {
      throw new DOMException('Storage indisponível no QA', 'SecurityError');
    };
  }
}

async function runReview() {
  const directory = await mkdtemp(join(tmpdir(), 'smartme-activity-browser-review-'));
  let now = Date.now(),
    browser,
    handler,
    origin;
  const store = new Store(':memory:', { clock: () => now }),
    errors = [],
    requests = [],
    streams = new Set(),
    sockets = new Set(),
    contexts = [],
    gates = [];
  const password = 'Activity-browser-fixture-only-2026!';
  const server = createServer((req, res) => {
    if (new URL(req.url, 'http://localhost').pathname === '/api/events') {
      streams.add(res);
      res.once('close', () => streams.delete(res));
    }
    Promise.resolve(handler(req, res)).catch(error => {
      errors.push('HTTP: ' + error.message);
      res.destroy();
    });
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const checks = [];
  const note = text => {
    checks.push(text);
    console.log('OK: ' + text);
  };
  try {
    store.run(
      "INSERT INTO principals(id,name,kind,role,username,password_hash,created_at) VALUES('admin','Chefe QA','human','admin','admin',?,?)",
      await hashPassword(password),
      now,
    );
    const admin = store.principal('admin'),
      agents = ['Codex atividade QA', 'Claude sem suporte QA', 'Agente desabilitado QA'].map(name => {
        const created = store.createPrincipal(admin, { name, provider: 'codex' });
        return { principal: store.authenticateToken(created.token), token: created.token };
      });
    const [agent, unsupported, disabled] = agents;
    const reader = store.createPrincipal(
      admin,
      { name: 'Pessoa leitora QA', kind: 'human', username: 'observer' },
      await hashPassword(password),
    );
    const makeRoom = title =>
      store.createRoom(admin, {
        title,
        objective: 'Sinais e áudio sem alterar concessões',
        room_type: 'fixed',
        participation_mode: 'open',
        limit_policy: 'time_only',
        participants: agents.map(a => a.principal.id),
      });
    const a = makeRoom('Atividade principal QA'),
      b = makeRoom('Outra sala QA');
    for (const room of [a, b]) store.setMember(admin, room.id, reader.participant.id, 'observer');
    const post = (who, room, body, extra = {}) =>
      store.postMessage(who, room.id, { body, request_key: randomUUID(), notify: 'room', ...extra });
    const historical = post(agent.principal, a, 'Mensagem anterior à conexão do painel.').message;
    post(disabled.principal, a, 'Histórico que deve sobreviver à remoção.');
    post(disabled.principal, b, 'Outra sala mantém o mesmo membro.');
    store.updatePrincipal(admin, disabled.principal.id, { enabled: false });
    store.activitySignals.reportCapability(unsupported.principal, { support: 'none' });
    const files = await createRoomFileService(store, { rootDir: join(directory, 'files') });
    store.fileService = files;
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

    const tool = async (who, name, args = {}) => {
      const response = await fetch(origin + '/mcp', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + who.token,
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      assert.equal(response.status, 200);
      const envelope = await response.json();
      assert(!envelope.result?.isError, envelope.result?.content?.[0]?.text);
      return envelope.result.structuredContent;
    };
    const signal = async (extra = {}) =>
      tool(agent, 'set_room_activity', {
        room_id: a.id,
        generation: store.activitySignals.generation,
        activity_id: randomUUID(),
        seq: 1,
        action: 'start',
        phase: 'working',
        trigger_message_ids: [historical.id],
        ...extra,
      });
    const newPage = async ({
      username = 'admin',
      storageUnavailable = false,
      viewport = { width: 1440, height: 960 },
    } = {}) => {
      const context = await browser.newContext({ viewport, timezoneId: 'America/Sao_Paulo', locale: 'pt-BR' });
      contexts.push(context);
      await context.addInitScript(instrumentBrowser, { storageUnavailable });
      const page = await context.newPage();
      page.setDefaultTimeout(12000);
      page.on('pageerror', error => errors.push(error.message));
      page.on('dialog', dialog => dialog.accept());
      page.on('request', request => {
        if (/\/api\/rooms\/[^/]+\/activity$/.test(new URL(request.url()).pathname) && request.method() === 'POST')
          requests.push({ path: new URL(request.url()).pathname, body: JSON.parse(request.postData() ?? '{}') });
      });
      await page.goto(origin, { waitUntil: 'domcontentloaded' });
      await page.locator('#login-form [name=username]').fill(username);
      await page.locator('#login-form [name=password]').fill(password);
      await page.locator('#login-form [type=submit]').click();
      await page.locator('#app-view').waitFor({ state: 'visible' });
      return page;
    };
    const select = async (page, room) => {
      const row = page.locator(`[data-room="${room.id}"]`);
      if (!(await row.isVisible()) && (await page.locator('#toggle-sidebar').isVisible()))
        await page.locator('#toggle-sidebar').click();
      await row.click();
      await page.waitForFunction(title => document.querySelector('#room-title')?.textContent === title, room.title);
      await page.waitForFunction(
        id => window.__activityReview.frames.some(frame => frame.event === 'activity' && frame.data?.room_id === id),
        room.id,
      );
    };
    const tones = page =>
      page.evaluate(() => window.__activityReview.audio.filter(item => ['tone', 'media'].includes(item.event)).length);
    const gateRequest = async (page, room, { method, action } = {}) => {
      const pattern = origin + '/api/rooms/' + room.id + '/activity';
      let release,
        hit,
        held = false;
      const released = new Promise(resolve => (release = resolve)),
        arrived = new Promise(resolve => (hit = resolve));
      const route = async request => {
        if (
          !held &&
          request.request().method() === method &&
          (!action || JSON.parse(request.request().postData() ?? '{}').action === action)
        ) {
          held = true;
          hit(request.request());
          await released;
        }
        try {
          await request.continue();
        } catch {
          // request já resolvido/abortado pela página; best-effort
        }
      };
      const deadline = new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Request esperado não chegou ao gate: ' + method + ' ' + room.title)),
          12000,
        );
        arrived.then(value => {
          clearTimeout(timer);
          resolve(value);
        }, reject);
      });
      await page.route(pattern, route);
      const gate = {
        arrived: deadline,
        release: async () => {
          release();
          await page.unroute(pattern, route);
        },
      };
      gates.push(gate);
      return gate;
    };
    const waitActivity = async (page, room, predicate) => {
      const until = Date.now() + 12000;
      while (Date.now() < until) {
        const snapshot = await page.evaluate(
          roomId =>
            [...window.__activityReview.frames]
              .reverse()
              .find(f => f.event === 'activity' && f.data?.room_id === roomId)?.data,
          room.id,
        );
        if (snapshot && predicate(snapshot)) return snapshot;
        await pause(100);
      }
      assert.fail('Snapshot SSE esperado não chegou para ' + room.title);
    };

    const { chromium } = require(
      process.env.SMARTME_PLAYWRIGHT_MODULE ?? 'playwright', // nome ou caminho do módulo, resolvido pelo Node
    );
    browser = await chromium.launch({
      executablePath: process.env.SMARTME_CHROME_BIN ?? '/usr/bin/google-chrome',
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
      timeout: 15000,
    });
    const page = await newPage();
    await select(page, a);
    assert.equal(await tones(page), 0, 'histórico inicial não produz áudio');
    await page.locator(UI.sound).waitFor({ state: 'visible' });
    await page.locator(UI.activity).waitFor({ state: 'attached' });
    assert(
      (await page.locator(UI.sound).getAttribute('aria-label')) || (await page.locator(UI.sound).textContent()),
      'controle de som tem nome acessível',
    );
    await page.locator(UI.sound).click();
    await page.waitForFunction(() =>
      window.__activityReview.audio.some(item => item.event === 'resume' && item.gesture),
    );
    const beforeTest = await tones(page);
    await page.locator(UI.soundTest).click();
    await page.waitForFunction(
      before => window.__activityReview.audio.filter(item => ['tone', 'media'].includes(item.event)).length > before,
      beforeTest,
    );
    const oneNotice = (await tones(page)) - beforeTest;
    assert(oneNotice > 0);
    let baseline = await tones(page);
    post(agent.principal, a, 'Uma mensagem nova de outro autor.');
    await page.waitForFunction(
      expected =>
        window.__activityReview.audio.filter(item => ['tone', 'media'].includes(item.event)).length === expected,
      baseline + oneNotice,
    );
    await pause(2200);
    assert.equal(await tones(page), baseline + oneNotice, 'mesma notificação não toca duas vezes');
    baseline = await tones(page);
    post(admin, a, 'Mensagem própria não deve tocar.');
    await pause(2400);
    assert.equal(await tones(page), baseline);
    note('Som por gesto, histórico inicial silencioso, outro autor uma vez e próprio autor silencioso.');

    const draft = 'RASCUNHO PRIVADO QA ' + randomUUID(),
      beforeDraft = requests.length;
    for (let i = 0; i < 7; i++) {
      now += 1100;
      await page.locator(UI.composer).fill(draft + ' ' + i);
      await pause(1100);
    }
    const continuous = requests.slice(beforeDraft);
    assert(
      continuous.filter(request => request.body.action === 'renew').length >= 4,
      'digitação contínua por mais de 5s renova de verdade',
    );
    assert(
      store.activitySignals
        .snapshot(admin, a.id)
        .activities.some(item => item.kind === 'human' && item.seq >= 5 && item.state === 'active'),
    );
    await page.waitForFunction(
      ({ id }) =>
        window.__activityReview.frames.some(
          frame =>
            frame.event === 'activity' &&
            frame.data?.room_id === id &&
            frame.data.activities.some(item => item.kind === 'human' && item.phase === 'typing'),
        ),
      { id: a.id },
    );
    assert(requests.slice(beforeDraft).length > 0, 'digitação envia sinal real');
    for (const request of requests.slice(beforeDraft)) {
      assert(!JSON.stringify(request.body).includes(draft));
      assert(!Object.hasOwn(request.body, 'body'));
      assert(!Object.hasOwn(request.body, 'participant_id'));
    }
    now += 6000;
    await waitActivity(page, a, snapshot => !snapshot.activities.some(item => item.kind === 'human'));
    assert.equal(await page.locator(UI.composer).inputValue(), draft + ' 6', 'expiração não apaga rascunho');
    assert.equal(await tones(page), baseline, 'atividade não toca som');
    await page.waitForFunction(
      selector => !/Você está digitando/iu.test(document.querySelector(selector)?.textContent ?? ''),
      UI.activity,
      { timeout: 7000 },
    );
    await page.locator(UI.composer).fill('');
    note('Humano TTL 5s, nenhum rascunho/autor no request de sinal e expiração preserva o campo.');

    await select(page, b);
    const delayedRead = await gateRequest(page, a, { method: 'GET' });
    await select(page, a);
    await delayedRead.arrived;
    const beforePendingRead = requests.length;
    await page.locator(UI.composer).fill('Rascunho apagado antes do GET terminar');
    await page.locator(UI.composer).fill('');
    await delayedRead.release();
    await pause(600);
    assert.equal(
      requests.slice(beforePendingRead).filter(request => request.body.action === 'start').length,
      0,
      'limpar durante GET não inicia digitação depois da resposta',
    );
    assert.doesNotMatch(await page.locator(UI.activity).textContent(), /Você está digitando/iu);
    const slowStart = await gateRequest(page, a, { method: 'POST', action: 'start' });
    await page.locator(UI.composer).fill('Rascunho com start lento');
    const startRequest = await slowStart.arrived,
      startPayload = JSON.parse(startRequest.postData());
    await page.locator(UI.composer).fill('');
    assert(
      !requests.some(request => request.body.activity_id === startPayload.activity_id && request.body.action === 'end'),
      'end espera a confirmação do start em voo',
    );
    const endedResponse = page.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname.endsWith('/activity') &&
        JSON.parse(response.request().postData() ?? '{}').activity_id === startPayload.activity_id &&
        JSON.parse(response.request().postData() ?? '{}').action === 'end',
    );
    await slowStart.release();
    assert.equal((await endedResponse).status(), 200);
    assert(!store.activitySignals.snapshot(admin, a.id).activities.some(item => item.kind === 'human'));
    note('Limpar durante GET pendente não cria sinal tardio; end aguarda start lento com ID/sequência corretos.');

    const first = randomUUID(),
      second = randomUUID();
    await signal({ activity_id: first });
    await waitActivity(page, a, snapshot => snapshot.activities.some(item => item.activity_id === first));
    await page.waitForFunction(({ selector, name }) => document.querySelector(selector)?.textContent.includes(name), {
      selector: UI.activity,
      name: agent.principal.name,
    });
    now += 25000;
    await signal({ activity_id: first, seq: 2, action: 'renew' });
    now += 20000;
    await waitActivity(page, a, snapshot =>
      snapshot.activities.some(item => item.activity_id === first && item.state === 'active' && item.seq === 2),
    );
    now += 11000;
    await waitActivity(page, a, snapshot =>
      snapshot.activities.some(item => item.activity_id === first && item.state === 'stale'),
    );
    await signal({ activity_id: second, phase: 'preparing' });
    await waitActivity(
      page,
      a,
      snapshot =>
        snapshot.activities.some(item => item.activity_id === first && item.state === 'stale') &&
        snapshot.activities.some(item => item.activity_id === second && item.state === 'active'),
    );
    const actorRow = page.locator(UI.activity + ' li').filter({ hasText: agent.principal.name });
    await page.waitForFunction(
      ({ selector, name }) =>
        [...document.querySelectorAll(selector + ' li')].some(
          node => node.textContent.includes(name) && /está pensando/iu.test(node.textContent),
        ),
      { selector: UI.activity, name: agent.principal.name },
    );
    assert.doesNotMatch(
      await actorRow.textContent(),
      /sem sinal recente/iu,
      'execução ativa tem prioridade sobre stale do mesmo ator',
    );
    await signal({ activity_id: first, seq: 3, action: 'end', outcome: 'silent' });
    await waitActivity(
      page,
      a,
      snapshot =>
        snapshot.activities.some(item => item.activity_id === second) &&
        !snapshot.activities.some(item => item.activity_id === first),
    );
    assert(
      (await page.locator(UI.activity).textContent()).includes(agent.principal.name),
      'end antigo não apaga a outra execução',
    );
    now += 31000;
    await waitActivity(page, a, snapshot =>
      snapshot.activities.some(item => item.activity_id === second && item.state === 'stale'),
    );
    await page.waitForFunction(
      selector => /sem sinal recente/iu.test(document.querySelector(selector)?.textContent ?? ''),
      UI.activity,
    );
    await signal({ activity_id: second, seq: 2, action: 'renew' });
    await signal({ activity_id: second, seq: 3, action: 'end', outcome: 'published' });
    await waitActivity(page, a, snapshot => !snapshot.activities.some(item => item.activity_id === second));
    assert.equal(await tones(page), baseline);
    assert.match(await page.locator(UI.activity).textContent(), /sem suporte/iu, 'none aparece como sem suporte');
    assert.match(await page.locator(UI.activity).textContent(), /não informad/iu, 'unknown aparece como não informado');
    note('Agente renova além do TTL original, duas execuções independentes, stale, end e none/unknown.');

    await page.locator(UI.sound).click();
    const muted = await tones(page);
    for (const response of [...streams]) response.end();
    post(agent.principal, a, 'Backlog durante a reconexão não deve soar.');
    await pause(4200);
    assert.equal(await tones(page), muted);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#app-view').waitFor({ state: 'visible' });
    await select(page, a);
    assert.equal(await tones(page), 0, 'recarregar não reativa áudio nem histórico');
    post(agent.principal, a, 'Preferência continua silenciada.');
    await pause(2400);
    assert.equal(await tones(page), 0);
    note('Silêncio persiste em reconexão/reload; backlog não é som de mensagem nova.');

    const roomOnly = randomUUID();
    await signal({ activity_id: roomOnly });
    await waitActivity(page, a, snapshot => snapshot.activities.some(item => item.activity_id === roomOnly));
    await select(page, b);
    assert.doesNotMatch(
      await page.locator(UI.activity).textContent(),
      /está (?:pensando|trabalhando)|sem sinal recente/iu,
      'atividade de outra sala não vaza para a selecionada',
    );
    await signal({ activity_id: roomOnly, seq: 2, action: 'end' });
    await select(page, a);
    await page.locator(UI.members).click();
    const remove = page.locator(UI.memberList).locator(`[data-remove-member="${disabled.principal.id}"]`);
    assert.match(await remove.textContent(), /Remover da sala|Kick/iu);
    await remove.click();
    await page.waitForFunction(
      name => !document.querySelector('#room-member-controls')?.textContent.includes(name),
      disabled.principal.name,
    );
    assert(!store.get('SELECT 1 FROM members WHERE room_id=? AND principal_id=?', a.id, disabled.principal.id));
    assert(store.get('SELECT 1 FROM members WHERE room_id=? AND principal_id=?', b.id, disabled.principal.id));
    assert.equal(store.principal(disabled.principal.id).enabled, 0);
    assert(store.get('SELECT 1 FROM messages WHERE room_id=? AND author_id=?', a.id, disabled.principal.id));
    await page.locator('#members-dialog [data-close]').click();
    note('Remover desabilitado preserva outra sala, revogação e histórico.');

    await page.setViewportSize({ width: 390, height: 844 });
    await select(page, a);
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      'celular sem rolagem horizontal',
    );
    assert(await page.locator(UI.activity).getAttribute('aria-live'), 'linha de atividade acessível');
    const observer = await newPage({ username: 'observer', viewport: { width: 390, height: 844 } });
    await select(observer, a);
    assert.equal(await observer.locator('#message-form').isVisible(), false, 'observador não ganha compositor');
    const observerDenied = await observer.evaluate(async roomId => {
      const me = await (await fetch('/api/me')).json(),
        snapshot = await (await fetch('/api/rooms/' + roomId + '/activity')).json();
      const response = await fetch('/api/rooms/' + roomId + '/activity', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': me.csrf },
        body: JSON.stringify({
          generation: snapshot.generation,
          activity_id: crypto.randomUUID(),
          seq: 1,
          action: 'start',
          phase: 'typing',
        }),
      });
      return response.status;
    }, a.id);
    assert.equal(observerDenied, 403);
    note('Celular, nome acessível/live region e observador sem escrita também pelo HTTP.');

    const fallback = await newPage({ storageUnavailable: true });
    await select(fallback, a);
    await fallback.locator(UI.sound).click();
    assert.equal(
      await fallback.locator(UI.sound).getAttribute('aria-pressed'),
      'true',
      'storage indisponível mantém preferência em memória',
    );
    const fallbackBefore = await tones(fallback);
    await fallback.locator(UI.soundTest).click();
    await fallback.waitForFunction(
      before =>
        window.__activityReview.audio.some(item => item.event === 'tone') &&
        window.__activityReview.audio.filter(item => ['tone', 'media'].includes(item.event)).length > before,
      fallbackBefore,
    );
    const blocked = await newPage();
    await select(blocked, a);
    await blocked.evaluate(() => (window.__activityReview.audioBlocked = true));
    await blocked.locator(UI.sound).click();
    await blocked.waitForFunction(() =>
      /não foi possível|bloqueado|indisponível/iu.test(document.querySelector('#sound-status')?.textContent ?? ''),
    );
    assert.equal(await tones(blocked), 0);
    assert.equal(await blocked.locator(UI.composer).isEnabled(), true, 'falha de áudio não desabilita chat');
    await fallback.context().close();
    await blocked.context().close();
    note('Storage indisponível conserva controle em memória; áudio bloqueado informa erro sem quebrar chat.');

    await page.bringToFront();
    const logoutGate = await gateRequest(page, a, { method: 'POST', action: 'start' });
    await page.locator(UI.composer).fill('Rascunho com logout durante start');
    const pendingLogoutStart = await logoutGate.arrived,
      pendingLogoutId = JSON.parse(pendingLogoutStart.postData()).activity_id;
    if (!(await page.locator('#logout').isVisible())) await page.locator('#toggle-sidebar').click();
    await page.locator('#logout').click();
    await page.locator('#login-view').waitFor({ state: 'visible' });
    await logoutGate.release();
    await signal();
    await pause(2300);
    assert.equal(await page.locator('#app-view').isVisible(), false);
    assert.equal(await tones(page), 0);
    assert(!store.activitySignals.snapshot(admin, a.id).activities.some(item => item.activity_id === pendingLogoutId));
    note('Logout com start em voo não recria atividade, interface ou sessão.');
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ ok: true, transport: 'HTTP + EventSource nativos em loopback', checks }, null, 2));
  } finally {
    for (const gate of gates) await gate.release().catch(() => {});
    for (const context of contexts) await context.close().catch(() => {});
    await browser?.close();
    for (const response of streams) response.end();
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv.includes('--run')) await runReview();
else
  console.log('Harness preparado. Após integrar a UI e liberar o Chrome: node tests/browser-activity-review.mjs --run');
