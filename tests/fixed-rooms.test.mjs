import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { Store, SCHEMA_VERSION } from '../src/store.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';

function fixture(t, { disk = false } = {}) {
  let now = 1000000;
  const directory = mkdtempSync(join(tmpdir(), 'smartme-fixed-rooms-')),
    file = disk ? join(directory, 'test.sqlite') : ':memory:',
    store = new Store(file, { clock: () => now });
  t.after(() => {
    try {
      store.close();
    } catch {
      // limpeza best-effort: o teste pode já ter fechado o store
    }
    rmSync(directory, { recursive: true, force: true });
  });
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Chefe','human','admin',?)", now);
  const admin = store.principal('admin'),
    a = store.createPrincipal(admin, { name: 'Codex implantação', session_id: randomUUID() }),
    b = store.createPrincipal(admin, { name: 'Claude revisão' });
  const p = store.authenticateToken(a.token),
    q = store.authenticateToken(b.token),
    human = store.createPrincipal(
      admin,
      { name: 'Observador', kind: 'human', username: 'observer' },
      'test-password-hash',
    ),
    observer = store.principal(human.participant.id);
  store.updatePrincipal(admin, p.id, { can_create_rooms: true, allowed_invites: [q.id] });
  const room = (extra = {}, who = admin) =>
    store.createRoom(who, {
      title: 'Sala',
      objective: 'Tema e especificações',
      participants: [p.id, q.id],
      participation_mode: 'open',
      limit_policy: 'time_only',
      max_seconds: 30,
      ...extra,
    });
  const post = (who, r, extra = {}) =>
    store.postMessage(who, r.id, { body: 'Contribuição ' + randomUUID(), request_key: randomUUID(), ...extra });
  return { store, directory, file, admin, p, q, observer, a, room, post, now: () => now, advance: ms => (now += ms) };
}
const denied = (fn, status) => assert.throws(fn, error => error.status === status);

test('migração aditiva preserva sala temporária, prazo, grants e credenciais anteriores', t => {
  const f = fixture(t, { disk: true }),
    room = f.room();
  f.post(f.p, room);
  const before = f.store.get('SELECT * FROM rooms WHERE id=?', room.id),
    member = f.store.all('SELECT * FROM members WHERE room_id=? ORDER BY principal_id', room.id),
    principal = f.store.principal(f.p.id);
  f.store.close();
  const legacy = new DatabaseSync(f.file);
  legacy.exec(
    'ALTER TABLE rooms DROP COLUMN room_type; ALTER TABLE rooms DROP COLUMN config_revision; PRAGMA user_version=7;',
  );
  legacy.close();
  const upgraded = new Store(f.file, { clock: f.now });
  t.after(() => upgraded.close());
  const current = upgraded.roomDetail(upgraded.principal(f.p.id), room.id);
  assert.equal(current.room_type, 'temporary');
  assert.equal(current.config_revision, 0);
  assert.equal(upgraded.get('PRAGMA user_version').user_version, SCHEMA_VERSION);
  for (const key of [
    'id',
    'title',
    'objective',
    'state',
    'deadline',
    'started_at',
    'turn_count',
    'chars_used',
    'max_seconds',
  ])
    assert.equal(current[key], before[key]);
  assert.deepEqual(upgraded.all('SELECT * FROM members WHERE room_id=? ORDER BY principal_id', room.id), member);
  assert.equal(upgraded.principal(f.p.id).token_hash, principal.token_hash);
  assert.equal(upgraded.principal(f.p.id).allowed_invites, principal.allowed_invites);
  assert.equal(upgraded.authenticateToken(f.a.token).id, f.p.id);
});

test('fixed só pode ser criada/configurada por admin humano habilitado e não concede grants adicionais', t => {
  const f = fixture(t),
    room = f.room({ room_type: 'fixed' });
  assert.equal(room.deadline, null);
  assert.equal(room.config_revision, 0);
  assert.equal(room.room_type, 'fixed');
  denied(() => f.room({ room_type: 'fixed' }, f.p), 403);
  denied(() => f.room({ room_type: 'fixed' }, f.observer), 403);
  for (const settings of [
    { title: 'Outro título' },
    { participation_mode: 'directed' },
    { room_type: 'temporary', deadline: f.now() + 10000 },
  ])
    denied(() => f.store.configureRoom(f.p, room.id, settings), 403);
  const changed = f.store.configureRoom(f.admin, room.id, {
    title: 'Implantação',
    objective: 'Tema atualizado\nEspecificações próprias',
    participation_mode: 'directed',
    limit_policy: 'bounded',
    max_turns: 50,
    max_chars: 200000,
    max_seconds: 60,
    expected_revision: 0,
  });
  assert.equal(changed.title, 'Implantação');
  assert.equal(changed.objective, 'Tema atualizado\nEspecificações próprias');
  assert.equal(changed.config_revision, 1);
  assert.equal(changed.deadline, null);
  denied(() => f.store.configureRoom(f.admin, room.id, { max_chars: 3999 }), 400);
  denied(() => f.store.configureRoom(f.admin, room.id, { max_chars: 200001 }), 400);
  denied(() => f.store.configureRoom(f.admin, room.id, { extend_seconds: 60 }), 400);
  denied(() => f.store.configureRoom(f.admin, room.id, { deadline: f.now() + 10000 }), 400);
  assert.equal(f.store.principal(f.q.id).can_create_rooms, 0);
  f.store.run('UPDATE principals SET enabled=0 WHERE id=?', f.admin.id);
  denied(() => f.store.configureRoom(f.admin, room.id, { title: 'Indisponível' }), 401);
  denied(() => f.room({ room_type: 'fixed' }), 401);
});

test('agente mantém apenas configuração legada de temporária; conversão não conserva sua autoridade de criador', t => {
  const f = fixture(t),
    room = f.room({}, f.p);
  const legacy = f.store.configureRoom(f.p, room.id, { max_seconds: 60, max_turns: 20, expected_revision: 0 });
  assert.equal(legacy.config_revision, 1);
  for (const settings of [
    { title: 'Não permitido' },
    { objective: 'Não permitido' },
    { max_chars: 8000 },
    { deadline: f.now() + 60000 },
    { room_type: 'temporary' },
    { room_type: 'fixed' },
  ])
    denied(() => f.store.configureRoom(f.p, room.id, settings), 403);
  const fixed = f.store.configureRoom(f.admin, room.id, { room_type: 'fixed', expected_revision: 1 });
  assert.equal(fixed.created_by, f.p.id);
  denied(() => f.store.configureRoom(f.p, room.id, { max_turns: 30 }), 403);
  f.post(f.p, fixed);
  assert.equal(f.store.roomDetail(f.p, room.id).room_type, 'fixed');
  f.store.updatePrincipal(f.admin, f.p.id, { can_create_rooms: false });
  const temporary = f.store.configureRoom(f.admin, room.id, { room_type: 'temporary', deadline: f.now() + 10000 });
  denied(() => f.store.configureRoom(f.p, temporary.id, { max_turns: 30 }), 403);
});

test('conversões preservam ID, arquivos, histórico, membros, início, contagens e estado', async t => {
  const f = fixture(t),
    room = f.room(),
    files = await createRoomFileService(f.store, { rootDir: join(f.directory, 'files') }),
    bytes = Buffer.from('entrega preservada');
  const upload = files.beginUpload(f.p, {
    room_id: room.id,
    name: 'entrega.txt',
    size_bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    request_key: 'upload',
  }).upload;
  await files.receive(f.p, upload.id, [bytes]);
  const published = await files.publish(f.p, { upload_id: upload.id, request_key: 'publish' });
  f.store.control(f.admin, room.id, 'pause');
  const before = f.store.roomDetail(f.p, room.id),
    members = f.store.all('SELECT * FROM members WHERE room_id=? ORDER BY principal_id', room.id);
  const fixed = f.store.configureRoom(f.admin, room.id, {
    room_type: 'fixed',
    title: 'Implantação',
    expected_revision: before.config_revision,
  });
  assert.equal(fixed.deadline, null);
  assert.equal(fixed.state, 'paused');
  const deadline = f.now() + 600000,
    temporary = f.store.configureRoom(f.admin, room.id, {
      room_type: 'temporary',
      deadline,
      expected_revision: fixed.config_revision,
    });
  for (const key of ['id', 'started_at', 'turn_count', 'chars_used', 'state', 'created_by'])
    assert.equal(temporary[key], before[key]);
  assert.equal(temporary.deadline, deadline);
  assert.deepEqual(temporary.messages, before.messages);
  assert.deepEqual(f.store.all('SELECT * FROM members WHERE room_id=? ORDER BY principal_id', room.id), members);
  assert.equal(files.listFiles(f.q, room.id).files[0].id, published.file.id);
  const download = await files.download(f.q, published.file.id),
    chunks = [];
  for await (const chunk of download.stream) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), bytes);
});

test('fixed→temporary exige prazo futuro explícito e primeiro envio não o substitui', t => {
  const f = fixture(t),
    room = f.room({ room_type: 'fixed' });
  assert.equal(room.started_at, null);
  for (const input of [
    { room_type: 'temporary' },
    { room_type: 'temporary', deadline: null },
    { room_type: 'temporary', deadline: f.now() },
    { room_type: 'temporary', deadline: 1.5 },
  ])
    denied(() => f.store.configureRoom(f.admin, room.id, input), 400);
  const deadline = f.now() + 5000,
    temporary = f.store.configureRoom(f.admin, room.id, { room_type: 'temporary', deadline });
  assert.equal(temporary.started_at, null);
  f.advance(1000);
  f.post(f.admin, temporary);
  assert.equal(f.store.roomDetail(f.p, room.id).deadline, deadline);
  f.advance(4001);
  denied(() => f.post(f.p, temporary), 409);
  assert.equal(f.store.roomDetail(f.p, room.id).state, 'closed');
  const directed = f.room({ room_type: 'fixed', participation_mode: 'directed' }),
    end = f.now() + 5000;
  f.store.configureRoom(f.admin, directed.id, { room_type: 'temporary', deadline: end });
  f.post(f.admin, directed, { body: 'Responda', requires_response: true, recipient_id: f.p.id });
  const lease = f.store.claimTurn(f.p, directed.id).turn;
  assert.equal(lease.expires_at, end);
  assert.equal(f.store.roomDetail(f.p, directed.id).deadline, end);
});

test('fixed não fabrica deadline no envio/claim e licenças continuam finitas em ambos os protocolos', t => {
  const f = fixture(t),
    free = f.room({ room_type: 'fixed' });
  f.post(f.admin, free, { body: 'Avalie', mentions: [f.p.id], requires_response: true });
  const claim = f.store.claimTurn(f.p, free.id).turn;
  assert.equal(claim.expires_at, f.now() + 120000);
  assert.equal(f.store.roomDetail(f.p, free.id).deadline, null);
  f.post(f.p, free, { body: 'Resposta', turn_id: claim.id, turn_token: claim.token });
  f.advance(86400000);
  f.store.sweep();
  assert.equal(f.store.roomDetail(f.p, free.id).state, 'active');
  assert.equal(f.store.roomDetail(f.p, free.id).deadline, null);
  const legacy = f.room({ room_type: 'fixed', participation_mode: 'directed', limit_policy: 'bounded' });
  f.post(f.admin, legacy, { requires_response: true, recipient_id: f.q.id });
  const turn = f.store.claimTurn(f.q, legacy.id).turn;
  assert.equal(turn.expires_at, f.now() + 120000);
  assert.equal(f.store.roomDetail(f.q, legacy.id).deadline, null);
  f.advance(120001);
  assert.equal(f.store.turnStatus(f.q, turn.id, turn.token).active, false);
  assert.equal(f.store.roomDetail(f.q, legacy.id).deadline, null);
  assert.equal(f.store.roomDetail(f.q, legacy.id).state, 'paused'); // Política de timeout legado permanece.
});

test('conversão anula prazo antigo inclusive após restart e sweep de outra conexão', t => {
  const f = fixture(t, { disk: true }),
    room = f.room();
  f.post(f.p, room);
  const old = f.store.roomDetail(f.p, room.id);
  const second = new Store(f.file, { clock: f.now });
  t.after(() => second.close());
  f.store.configureRoom(f.admin, room.id, { room_type: 'fixed', expected_revision: 0 });
  f.advance(30001);
  second.sweep();
  const current = second.roomDetail(second.principal(f.p.id), room.id);
  assert.equal(current.state, 'active');
  assert.equal(current.deadline, null);
  assert.equal(current.started_at, old.started_at);
  assert.equal(current.turn_count, old.turn_count);
  assert.equal(current.room_type, 'fixed');
  const reopened = new Store(f.file, { clock: f.now });
  t.after(() => reopened.close());
  assert.equal(reopened.roomDetail(reopened.principal(f.q.id), room.id).room_type, 'fixed');
  assert.equal(reopened.roomDetail(reopened.principal(f.q.id), room.id).config_revision, 1);
});

test('mensagens não mudam revisão; CAS de configuração e controles recusa formulário antigo', t => {
  const f = fixture(t),
    room = f.room({ room_type: 'fixed' });
  f.post(f.p, room);
  assert.equal(f.store.roomDetail(f.p, room.id).config_revision, 0);
  const changed = f.store.configureRoom(f.admin, room.id, { title: 'Implantação', expected_revision: 0 });
  assert.equal(changed.config_revision, 1);
  denied(
    () =>
      f.store.configureRoom(f.admin, room.id, {
        room_type: 'temporary',
        deadline: f.now() + 10000,
        expected_revision: 0,
      }),
    409,
  );
  denied(() => f.store.control(f.admin, room.id, 'pause', { expected_revision: 0 }), 409);
  const paused = f.store.control(f.admin, room.id, 'pause', { expected_revision: 1 });
  assert.equal(paused.config_revision, 2);
  denied(() => f.store.configureRoom(f.admin, room.id, { title: 'Título antigo', expected_revision: 1 }), 409);
  const resumed = f.store.control(f.admin, room.id, 'resume', { expected_revision: 2 });
  assert.equal(resumed.config_revision, 3);
  const closed = f.store.control(f.admin, room.id, 'close', { expected_revision: 3 });
  assert.equal(closed.config_revision, 4);
  denied(() => f.store.configureRoom(f.admin, room.id, { room_type: 'temporary', deadline: f.now() + 10000 }), 409);
  denied(() => f.store.control(f.admin, room.id, 'resume'), 409);
  const archived = f.store.control(f.admin, room.id, 'archive', { expected_revision: 4 });
  assert.equal(archived.config_revision, 5);
  assert.equal(archived.state, 'archived');
  denied(() => f.store.control(f.admin, room.id, 'close'), 409);
});

test(
  'CAS concorrente relê configuração dentro da transação e somente uma alteração vence',
  { timeout: 15000 },
  async t => {
    const f = fixture(t, { disk: true }),
      room = f.room();
    const source = `const {parentPort,workerData}=require('node:worker_threads');import(workerData.module).then(({Store})=>{
    const store=new Store(workerData.file,{clock:()=>workerData.now});parentPort.once('message',()=>{try{
      const out=store.configureRoom(store.principal('admin'),workerData.room,{room_type:'fixed',title:workerData.title,expected_revision:0});
      parentPort.postMessage({ok:true,revision:out.config_revision});
    }catch(error){parentPort.postMessage({ok:false,status:error.status});}finally{store.close();parentPort.close();}});parentPort.postMessage({ready:true});});`;
    const workers = ['Primeira', 'Segunda'].map(
      title =>
        new Worker(source, {
          eval: true,
          workerData: {
            module: new URL('../src/store.mjs', import.meta.url).href,
            file: f.file,
            now: f.now(),
            room: room.id,
            title,
          },
        }),
    );
    t.after(() => Promise.all(workers.map(worker => worker.terminate())));
    const complete = workers.map(
      worker =>
        new Promise((resolve, reject) => {
          worker.on('error', reject);
          worker.on('message', value => {
            if (!value.ready) resolve(value);
          });
        }),
    );
    await Promise.all(
      workers.map(
        worker =>
          new Promise((resolve, reject) => {
            worker.once('error', reject);
            worker.once('message', value => {
              assert(value.ready);
              resolve();
            });
          }),
      ),
    );
    for (const worker of workers) worker.postMessage('start');
    const results = await Promise.all(complete);
    assert.equal(results.filter(result => result.ok).length, 1);
    assert.equal(results.find(result => !result.ok).status, 409);
    assert.equal(f.store.roomDetail(f.p, room.id).config_revision, 1);
    assert.equal(f.store.roomDetail(f.p, room.id).deadline, null);
  },
);

test('fixed sobrevive ao fechamento da sessão em várias salas sem mudar membros, histórico ou outro job', t => {
  const f = fixture(t),
    free = f.room({ room_type: 'fixed' }),
    legacy = f.room({ room_type: 'fixed', participation_mode: 'directed', limit_policy: 'bounded' });
  f.post(f.admin, free, { mentions: [f.p.id, f.q.id], requires_response: true });
  const p = f.store.claimTurn(f.p, free.id).turn,
    q = f.store.claimTurn(f.q, free.id).turn;
  f.post(f.admin, legacy, { recipient_id: f.p.id, requires_response: true });
  const legacyTurn = f.store.claimTurn(f.p, legacy.id).turn;
  const memberships = f.store.all('SELECT * FROM members ORDER BY room_id,principal_id'),
    messages = f.store.all('SELECT id FROM messages ORDER BY id');
  assert.equal(f.store.closeSession(f.p).closed, true);
  assert.equal(f.store.roomDetail(f.admin, free.id).state, 'active');
  assert.equal(f.store.roomDetail(f.admin, legacy.id).state, 'active');
  assert.equal(f.store.turnStatus(f.q, q.id, q.token).active, true);
  assert.equal(f.store.get('SELECT execution_state FROM response_requests WHERE id=?', p.id).execution_state, 'failed');
  assert.equal(f.store.get('SELECT state FROM turns WHERE id=?', legacyTurn.id).state, 'cancelled');
  assert.deepEqual(f.store.all('SELECT * FROM members ORDER BY room_id,principal_id'), memberships);
  assert.deepEqual(f.store.all('SELECT id FROM messages ORDER BY id'), messages);
});

test('temporária legada ainda expira e fixed bounded ainda encerra por teto escolhido', t => {
  const f = fixture(t),
    temporary = f.room();
  f.post(f.p, temporary);
  f.advance(30001);
  f.store.sweep();
  assert.equal(f.store.roomDetail(f.p, temporary.id).state, 'closed');
  denied(() => f.store.configureRoom(f.admin, temporary.id, { room_type: 'fixed' }), 409);
  const fixed = f.room({ room_type: 'fixed', participation_mode: 'directed', limit_policy: 'bounded', max_turns: 1 });
  f.post(f.admin, fixed, { recipient_id: f.p.id, requires_response: true });
  const turn = f.store.claimTurn(f.p, fixed.id).turn;
  f.post(f.p, fixed, { turn_id: turn.id, turn_token: turn.token });
  assert.equal(f.store.roomDetail(f.p, fixed.id).state, 'closed');
  assert.equal(f.store.roomDetail(f.p, fixed.id).deadline, null);
});
