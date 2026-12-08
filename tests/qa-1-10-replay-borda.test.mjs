// QA 1.10.0 (B06): replay_complete na borda da página. Com o backlog terminando exatamente no fim
// de uma página cheia (50 ou 100 candidatos), o cursor alcança a cabeça capturada no mesmo tick e o
// replay_complete sai nesse tick, sem esperar uma página vazia. Mata o mutante "cursor <= cabeça"
// (replay_complete atrasado um tick) nas duas trilhas.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';

const publicDir = fileURLToPath(new URL('../public', import.meta.url));

class Response extends Writable {
  constructor() {
    super();
    this.headers = {};
    this.statusCode = 200;
    this.headersSent = false;
    this.output = '';
  }
  setHeader(key, value) {
    this.headers[key.toLowerCase()] = value;
  }
  writeHead(status, headers = {}) {
    this.statusCode = status;
    for (const [key, value] of Object.entries(headers)) this.setHeader(key, value);
    this.headersSent = true;
    return this;
  }
  _write(chunk, _encoding, callback) {
    this.output += chunk.toString();
    callback();
  }
}
// Rótulos por tick: cada tick termina no heartbeat.
function ticks(text) {
  const out = [[]];
  for (const block of text.split('\n\n').filter(Boolean)) {
    if (block.startsWith(': heartbeat')) out.push([]);
    else if (block.startsWith('retry:')) out.at(-1).push('retry');
    else out.at(-1).push(/^event: (.*)$/m.exec(block)?.[1]);
  }
  return out.filter(tick => tick.length);
}

function fixture(t) {
  let now = 1800000000000;
  const intervals = [],
    responses = [];
  t.mock.method(globalThis, 'setInterval', (callback, ms) => {
    const handle = { callback, ms, unref() {} };
    intervals.push(handle);
    return handle;
  });
  t.mock.method(globalThis, 'clearInterval', handle => {
    if (handle) handle.cleared = true;
  });
  const store = new Store(':memory:', { clock: () => now, log: null });
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Admin','human','admin','admin',?)",
    now,
  );
  const admin = store.principal('admin'),
    made = store.createPrincipal(admin, { name: 'Agente borda', provider: 'external' }),
    agent = store.authenticateToken(made.token);
  store.updatePrincipal(admin, agent.id, { can_contact: true });
  const alice = store.principal(
    store.createPrincipal(admin, { name: 'Alice', kind: 'human', username: 'alice' }, 'hash-fixo').participant.id,
  );
  store.updatePrincipal(admin, alice.id, { can_contact: true });
  const room = store.createRoom(admin, {
    title: 'Borda',
    objective: 'Replay',
    room_type: 'fixed',
    participation_mode: 'open',
    limit_policy: 'time_only',
    participants: [agent.id],
  });
  const handler = createHandler(store, { origin: 'https://smartme.example', publicDir, agentEventsTickMs: 25 });
  t.after(async () => {
    for (const res of responses) res.destroy();
    await new Promise(resolve => setImmediate(resolve));
    store.close();
  });
  const say = count => {
    for (let i = 0; i < count; i++) {
      now += 2100;
      store.postMessage(admin, room.id, { body: 'Fundo ' + i, request_key: randomUUID() });
    }
  };
  const dms = count => {
    for (let i = 0; i < count; i++) {
      now += 2100;
      store.sendDirectMessage(alice, { recipient_id: agent.id, body: 'Privada ' + i, request_key: randomUUID() });
    }
  };
  const open = async (query = '?protocol=2') => {
    const req = new PassThrough();
    Object.assign(req, {
      method: 'GET',
      url: '/api/agent/events' + query,
      headers: { authorization: 'Bearer ' + made.token },
      socket: { remoteAddress: '127.0.0.1' },
    });
    const res = new Response(),
      before = intervals.length;
    responses.push(res);
    const handling = handler(req, res);
    req.end();
    await handling;
    const interval = intervals[before];
    return { res, tick: () => interval.callback(), ticks: () => ticks(res.output) };
  };
  const privateCount = () => store.get('SELECT COUNT(*) AS n FROM private_events WHERE principal_id=?', agent.id).n;
  const messageCount = () => store.get('SELECT COUNT(*) AS n FROM messages WHERE room_id=?', room.id).n;
  return { say, dms, open, privateCount, messageCount };
}

for (const total of [50, 100])
  test(`sala com exatamente ${total} candidatos: replay_complete no tick que alcança a cabeça`, async t => {
    const f = fixture(t);
    f.say(total);
    assert.equal(f.messageCount(), total);
    assert.equal(f.privateCount(), 0);
    const s = await f.open();
    for (let i = 1; i < total / 50; i++) await s.tick();
    const byTick = s.ticks();
    assert.equal(byTick.length, total / 50, 'um tick por página cheia');
    assert.deepEqual(byTick.at(-1).slice(-2), ['cursor', 'replay_complete'], JSON.stringify(byTick.at(-1)));
    assert.equal(byTick.flat().filter(name => name === 'replay_complete').length, 1);
    // Mais um tick sem novidade não repete o término.
    await s.tick();
    assert.equal(
      s
        .ticks()
        .flat()
        .filter(name => name === 'replay_complete').length,
      1,
    );
  });

test('trilha privada com exatamente 50 eventos: replay_complete no primeiro tick', async t => {
  const f = fixture(t);
  f.dms(50);
  assert.equal(f.privateCount(), 50);
  assert.equal(f.messageCount(), 0);
  const s = await f.open();
  const [first] = s.ticks();
  assert.equal(first.filter(name => name === 'notification').length, 50);
  assert.deepEqual(first.slice(-2), ['cursor', 'replay_complete'], JSON.stringify(first));
});

test('51 candidatos: a primeira página cheia não termina; o término sai no segundo tick', async t => {
  const f = fixture(t);
  f.say(51);
  const s = await f.open();
  assert.equal(s.ticks()[0].includes('replay_complete'), false);
  await s.tick();
  assert.deepEqual(s.ticks()[1].slice(-2), ['cursor', 'replay_complete']);
});
