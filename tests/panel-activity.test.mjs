import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';
import { Store } from '../src/store.mjs';
const source = readFileSync(new URL('../public/panel-activity.js', import.meta.url), 'utf8');
// 1.17: o catálogo bilíngue (public/i18n.js) carrega antes, como na página; os textos esperados são os do pt-BR.
const i18nSource = readFileSync(new URL('../public/i18n.js', import.meta.url), 'utf8');
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const deferred = () => {
  let resolve;
  const promise = new Promise(r => (resolve = r));
  return { promise, resolve };
};
function fixture(t, { storageBlocked = false, audioFails = false } = {}) {
  let time = 0,
    nextTimer = 0,
    pins = 0,
    holdGet = null,
    holdStart = null;
  const timers = new Map(),
    posts = [],
    nodes = new Map(),
    storage = new Map();
  const store = new Store(':memory:', { clock: () => 1800000000000 + time });
  t.after(() => store.close());
  store.run(
    "INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Chefe','human','admin',?)",
    store.clock(),
  );
  const admin = store.principal('admin'),
    room = store.createRoom(admin, {
      title: 'Implantação',
      objective: 'Teste',
      room_type: 'fixed',
      participation_mode: 'open',
    });
  function node(id) {
    if (!nodes.has(id))
      nodes.set(id, {
        textContent: '',
        listeners: {},
        setAttribute() {},
        addEventListener(type, fn) {
          this.listeners[type] = fn;
        },
        replaceChildren(...rows) {
          this.rows = rows;
          this.textContent = rows.map(r => r.textContent).join('\n');
        },
      });
    return nodes.get(id);
  }
  const browserStorage = { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) };
  const window = {
    addEventListener() {},
    sessionStorage: browserStorage,
    AudioContext: class {
      constructor() {
        if (audioFails) throw Error('Audio unavailable');
        this.state = 'suspended';
        this.currentTime = 0;
      }
      async resume() {
        this.state = 'running';
      }
      createOscillator() {
        return {
          frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
          connect() {},
          start() {
            pins++;
          },
          stop() {},
        };
      }
      createGain() {
        return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} };
      }
    },
  };
  Object.defineProperty(window, 'localStorage', {
    get() {
      if (storageBlocked) throw Error('Storage denied');
      return browserStorage;
    },
  });
  const fetch = async (url, options = {}) => {
    const roomId = url.split('/')[3];
    if (options.method === 'POST') {
      const data = JSON.parse(options.body);
      posts.push({ ...data, room_id: roomId });
      let snapshot;
      try {
        snapshot = store.activitySignals.update(admin, { room_id: roomId, ...data });
      } catch (error) {
        return { ok: false, status: error.status, json: async () => ({ error: error.message }) };
      }
      if (data.action === 'start' && holdStart) {
        const held = holdStart;
        holdStart = null;
        await held.promise;
      }
      return { ok: true, status: 200, json: async () => snapshot };
    }
    const snapshot = store.activitySignals.snapshot(admin, roomId);
    if (holdGet) {
      const held = holdGet;
      holdGet = null;
      await held.promise;
    }
    return { ok: true, status: 200, json: async () => snapshot };
  };
  const context = vm.createContext({
    navigator: { languages: ['pt-BR'] },
    window,
    document: {
      getElementById: node,
      createElement: () => ({ textContent: '' }),
      addEventListener() {},
      visibilityState: 'visible',
    },
    performance: { now: () => time },
    crypto: { randomUUID },
    fetch,
    setTimeout(fn, ms) {
      const id = ++nextTimer;
      timers.set(id, { fn, when: time + ms });
      return id;
    },
    clearTimeout: id => timers.delete(id),
    setInterval(fn, ms) {
      const id = ++nextTimer;
      timers.set(id, { fn, when: time + ms, interval: ms });
      return id;
    },
    clearInterval: id => timers.delete(id),
  });
  vm.runInContext(i18nSource, context);
  vm.runInContext(source, context);
  const panel = window.SmartmePanel;
  panel.install({ me: () => admin, csrf: () => 'fixture-csrf' });
  t.after(() => panel.stop());
  return {
    store,
    admin,
    room,
    panel,
    posts,
    storage,
    node,
    pins: () => pins,
    holdGet() {
      return (holdGet = deferred());
    },
    holdStart() {
      return (holdStart = deferred());
    },
    async enter() {
      await panel.enterRoom(room);
      await flush();
    },
    async advance(ms) {
      const target = time + ms;
      for (;;) {
        const due = [...timers].filter(([, x]) => x.when <= target).sort((a, b) => a[1].when - b[1].when)[0];
        if (!due) break;
        const [id, item] = due;
        time = item.when;
        if (item.interval) item.when += item.interval;
        else timers.delete(id);
        item.fn();
        await flush();
      }
      time = target;
      await flush();
    },
  };
}

test('digitação contínua renova apesar de teclas frequentes e termina após inatividade', async t => {
  const f = fixture(t);
  await f.enter();
  for (let i = 0; i < 16; i++) {
    await f.panel.noteTyping();
    await flush();
    await f.advance(400);
  }
  assert.equal(f.posts.filter(p => p.action === 'start').length, 1);
  assert(f.posts.filter(p => p.action === 'renew').length >= 4);
  const snapshot = f.store.activitySignals.snapshot(f.admin, f.room.id);
  assert.equal(snapshot.activities[0].state, 'active');
  assert(f.posts.every(p => !('body' in p) && !('text' in p)));
  await f.advance(5001);
  assert.equal(f.posts.at(-1).action, 'end');
  assert.equal(f.store.activitySignals.snapshot(f.admin, f.room.id).activities.length, 0);
});

test('end espera o start lento e mantém sequência; troca de sala rejeita a foto antiga', async t => {
  const f = fixture(t);
  await f.enter();
  const held = f.holdStart();
  await f.panel.noteTyping();
  await flush();
  const next = f.store.createRoom(f.admin, {
    title: 'Outra',
    objective: 'Teste',
    room_type: 'fixed',
    participation_mode: 'open',
  });
  await f.panel.enterRoom(next);
  await flush();
  assert.deepEqual(
    f.posts.map(p => p.action),
    ['start'],
  );
  held.resolve();
  await flush();
  assert.deepEqual(
    f.posts.map(p => p.action),
    ['start', 'end'],
  );
  assert(f.posts[1].seq > f.posts[0].seq);
  assert.equal(f.node('activity-line').textContent, '');
  assert.equal(f.store.activitySignals.snapshot(f.admin, f.room.id).activities.length, 0);
});

test('limpar enquanto a leitura inicial está pendente não inicia digitação atrasada', async t => {
  const f = fixture(t),
    held = f.holdGet(),
    enter = f.panel.enterRoom(f.room),
    input = f.panel.noteTyping();
  f.panel.endTyping();
  held.resolve();
  await enter;
  await input;
  await flush();
  assert.equal(f.posts.length, 0);
});

test('snapshot_seq ordena fotos no mesmo milissegundo e geração anterior não reaparece', async t => {
  const f = fixture(t);
  await f.enter();
  const current = f.store.activitySignals.snapshot(f.admin, f.room.id);
  const working = {
    activity_id: randomUUID(),
    participant_id: 'agent',
    name: 'Codex',
    kind: 'agent',
    phase: 'working',
    state: 'active',
    started_at: current.server_now,
    expires_at: current.server_now + 30000,
  };
  f.panel.onActivity({ ...current, snapshot_seq: 100, activities: [working] });
  f.panel.onActivity({ ...current, snapshot_seq: 101, activities: [] });
  f.panel.onActivity({ ...current, snapshot_seq: 100, activities: [working] });
  assert.equal(f.node('activity-line').textContent, '');
  f.panel.onActivity({ ...current, generation: 'new-generation', snapshot_seq: 1, activities: [] });
  f.panel.onActivity({ ...current, snapshot_seq: 102, activities: [working] });
  assert.equal(f.node('activity-line').textContent, '');
});

test('atividade ativa prevalece sobre stale do mesmo agente e expira sem novo SSE', async t => {
  const f = fixture(t);
  await f.enter();
  const snap = f.store.activitySignals.snapshot(f.admin, f.room.id),
    now = snap.server_now;
  const base = { participant_id: 'agent', name: 'Codex', kind: 'agent', phase: 'working' };
  f.panel.onActivity({
    ...snap,
    activities: [
      { ...base, activity_id: randomUUID(), state: 'stale', started_at: now - 40000, expires_at: now - 1000 },
      { ...base, activity_id: randomUUID(), state: 'active', started_at: now, expires_at: now + 30000 },
    ],
  });
  assert.match(f.node('activity-line').textContent, /está pensando/);
  assert.doesNotMatch(f.node('activity-line').textContent, /sem sinal/);
  assert.equal(f.panel.participantStatus('agent').state, 'active');
  await f.advance(0.5);
  assert(Number.isSafeInteger(f.panel.participantStatus('agent').elapsed_ms));
  await f.advance(31000);
  assert.match(f.node('activity-line').textContent, /sem sinal recente/);
  assert.equal(f.panel.participantStatus('agent').state, 'stale');
  await f.advance(61000);
  assert.equal(f.node('activity-line').textContent, '');
  assert.equal(f.panel.participantStatus('agent').state, 'unknown');
});

test('som exige ativação, não repete notificações e respeita mute', async t => {
  const f = fixture(t);
  await f.enter();
  const note = id => ({ notification: { id, kind: 'room', author_id: 'other', initial_replay: false } });
  await f.node('toggle-sound').listeners.click();
  f.panel.onUpdate(note('new'));
  f.panel.onUpdate(note('new'));
  f.panel.onUpdate({ notification: { ...note('own').notification, author_id: 'admin' } });
  f.panel.onUpdate({ notification: { ...note('old').notification, initial_replay: true } });
  await flush();
  assert.equal(f.pins(), 1);
  await f.node('toggle-sound').listeners.click();
  f.panel.onUpdate(note('muted'));
  await flush();
  assert.equal(f.pins(), 1);
  assert.equal(f.storage.get('smartme-message-sound'), 'off');
});

test('storage bloqueado e erro ao abrir áudio preservam o painel e permitem desligar', async t => {
  const f = fixture(t, { storageBlocked: true, audioFails: true });
  await f.enter();
  await f.node('toggle-sound').listeners.click();
  assert.equal(f.node('toggle-sound').textContent, 'Desligar som');
  await f.node('test-sound').listeners.click();
  await flush();
  assert.equal(f.pins(), 0);
  await f.node('toggle-sound').listeners.click();
  assert.equal(f.node('toggle-sound').textContent, 'Ativar som');
});

// B22 (1.20): a fase blocked aparece com o motivo; motivo fora da lista não vira texto cru.
test('agente bloqueado: a linha diz o motivo, e motivo desconhecido não aparece cru', async t => {
  const f = fixture(t);
  await f.enter();
  const snap = f.store.activitySignals.snapshot(f.admin, f.room.id),
    now = snap.server_now;
  const blocked = reason => ({
    activity_id: randomUUID(),
    participant_id: 'agent',
    name: 'Codex',
    kind: 'agent',
    phase: 'blocked',
    blocked_reason: reason,
    state: 'active',
    started_at: now,
    expires_at: now + 30000,
  });
  f.panel.onActivity({ ...snap, snapshot_seq: 200, activities: [blocked('waiting_human')] });
  assert.match(f.node('activity-line').textContent, /^Codex está bloqueado: aguardando uma pessoa · há 0 s$/);
  f.panel.onActivity({ ...snap, snapshot_seq: 201, activities: [blocked('constructor')] });
  assert.match(f.node('activity-line').textContent, /^Codex está bloqueado: motivo não reconhecido/);
  assert.doesNotMatch(f.node('activity-line').textContent, /constructor/);
});
