// QA 1.10.0 (B06): protocolo 1 em várias páginas igual ao da 1.9.1. Cenário semeado (relógio e
// sorteio fixos): três salas livres e uma legada, ~200 mensagens com perguntas do agente,
// respostas (algumas em sala onde o agente vira observador ou que é encerrada), menções, pedidos
// de resposta, turnos legados e DMs; 20 ticks manuais com uma mensagem nova no meio. A transcrição
// normalizada (IDs aleatórios viram <id-N>) tem o SHA-256 capturado em df86ec7 (1.9.1) com este
// mesmo cenário; sem parâmetro e com protocol=1 o alvo tem de produzir exatamente os mesmos bytes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';

const publicDir = fileURLToPath(new URL('../public', import.meta.url));
// Capturados de df86ec7 (1.9.1) por este cenário (QA_PRINT=1 imprime os valores calculados).
const expected = {
  sha256: 'e91c59ec82fcef130d41090607f0a4e8fc1478e0236c9f788033cdec3b13358a',
  summary:
    '{"status":200,"outcomes":99,"events":{"notification":137,"cursor":21,"n:response_requested":18,"n:turn":1,"n:consultation_result":38,"n:mention":22,"n:room_activity":10,"n:direct_message":48},"cursors":["107/48","219/48","273/48","274/48"]}',
};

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

async function transcript(t, query) {
  let seed = 7,
    keys = 0,
    now = 1800000000000;
  const rnd = () => {
    seed ^= seed << 13;
    seed >>>= 0;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    seed >>>= 0;
    return seed / 4294967296;
  };
  const pick = list => list[Math.floor(rnd() * list.length)];
  const key = () => 'k-' + ++keys;
  const intervals = [];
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
  const admin = store.principal('admin');
  const agentMade = store.createPrincipal(admin, { name: 'Agente A', provider: 'external' }),
    agent = store.authenticateToken(agentMade.token),
    helper = store.authenticateToken(store.createPrincipal(admin, { name: 'Ajudante H', provider: 'external' }).token),
    other = store.authenticateToken(store.createPrincipal(admin, { name: 'Outro B', provider: 'external' }).token);
  for (const x of [agent, helper, other]) store.updatePrincipal(admin, x.id, { can_contact: true });
  const aliceMade = store.createPrincipal(admin, { name: 'Alice', kind: 'human', username: 'alice' }, 'hash');
  store.updatePrincipal(admin, aliceMade.participant.id, { can_contact: true });
  const alice = store.principal(aliceMade.participant.id);
  const outcomes = [];
  const attempt = (label, fn) => {
    try {
      const out = fn();
      outcomes.push(label + ' ok');
      return out;
    } catch (error) {
      outcomes.push(label + ' ' + error.status);
      return null;
    }
  };
  const free = (title, participants) =>
    store.createRoom(admin, {
      title,
      objective: 'diff',
      room_type: 'fixed',
      participation_mode: 'open',
      limit_policy: 'time_only',
      participants,
    });
  const rooms = [
    free('R1', [agent.id, helper.id, other.id]),
    free('R2', [agent.id, helper.id]),
    free('R3', [agent.id, helper.id, other.id]),
  ];
  const legacy = store.createRoom(admin, {
    title: 'L',
    objective: 'legado',
    room_type: 'fixed',
    participants: [agent.id, helper.id],
  });
  const questions = [];
  const post = (author, room, extra = {}) => {
    now += 2100;
    return attempt('post ' + room.title, () =>
      store.postMessage(author, room.id, { body: 'm' + keys, request_key: key(), ...extra }),
    );
  };
  const steps = 420;
  for (let i = 0; i < steps; i++) {
    const r = rnd(),
      room = pick(rooms);
    if (r < 0.15) {
      const out = post(agent, room, { requires_response: true, mentions: [helper.id], notify: 'mentioned' });
      if (out) questions.push({ q: out.message, room });
    } else if (r < 0.45 && questions.length) {
      const { q, room: target } = pick(questions);
      post(pick([helper, admin, other]), target, { reply_to: q.id, ...(rnd() < 0.3 ? { notify: 'none' } : {}) });
    } else if (r < 0.6) post(helper, room, { mentions: [agent.id], notify: 'mentioned' });
    else if (r < 0.7) post(admin, room, { mentions: [agent.id], notify: 'mentioned', requires_response: true });
    else if (r < 0.8) {
      now += 2100;
      attempt('dm', () =>
        store.sendDirectMessage(pick([alice, helper]), { recipient_id: agent.id, body: 'dm', request_key: key() }),
      );
    } else if (r < 0.85)
      post(admin, legacy, { body: 'vez', kind: 'question', requires_response: true, recipient_id: agent.id });
    else post(pick([helper, other, admin]), room, rnd() < 0.3 ? { notify: 'none' } : {});
    if (i === Math.floor(steps * 0.6)) {
      attempt('observer R2', () => store.setMember(admin, rooms[1].id, agent.id, 'observer'));
      attempt('close R3', () => store.control(admin, rooms[2].id, 'close'));
    }
  }
  const handler = createHandler(store, { origin: 'https://smartme.example', publicDir });
  const req = new PassThrough();
  Object.assign(req, {
    method: 'GET',
    url: '/api/agent/events' + query,
    headers: { authorization: 'Bearer ' + agentMade.token },
    socket: { remoteAddress: '127.0.0.1' },
  });
  const res = new Response(),
    before = intervals.length;
  const handling = handler(req, res);
  req.end();
  await handling;
  const interval = intervals[before];
  for (let tick = 0; tick < 20; tick++) {
    if (tick === 5) post(helper, rooms[0], { mentions: [agent.id], notify: 'mentioned' });
    await interval.callback();
  }
  res.destroy();
  await new Promise(resolve => setImmediate(resolve));
  store.close();
  const ids = new Map();
  const normalized = res.output.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, id => {
    if (!ids.has(id)) ids.set(id, '<id-' + (ids.size + 1) + '>');
    return ids.get(id);
  });
  const events = {};
  for (const [, name] of normalized.matchAll(/^event: ([a-z_]+)$/gm)) events[name] = (events[name] ?? 0) + 1;
  for (const [, name] of normalized.matchAll(/"event":"([a-z_]+)"/g))
    events['n:' + name] = (events['n:' + name] ?? 0) + 1;
  const cursors = [...normalized.matchAll(/^data: \{"after_id":(\d+),"private_after_id":(\d+)\}$/gm)]
    .map(m => m[1] + '/' + m[2])
    .filter((value, i, all) => value !== all[i - 1]);
  const summary = JSON.stringify({
    status: res.statusCode,
    outcomes: outcomes.filter(o => !o.endsWith(' ok')).length,
    events,
    cursors,
  });
  return { sha256: createHash('sha256').update(normalized).digest('hex'), summary };
}

test('protocolo 1 (sem parâmetro e protocol=1) em várias páginas: mesmos bytes da 1.9.1', async t => {
  for (const query of ['', '?protocol=1']) {
    await t.test(query || '(sem parâmetro)', async st => {
      const out = await transcript(st, query);
      if (process.env.QA_PRINT) console.error(JSON.stringify(out));
      assert.equal(out.summary, expected.summary);
      assert.equal(out.sha256, expected.sha256);
    });
  }
});
