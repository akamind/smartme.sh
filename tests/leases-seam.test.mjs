// Costura da licença de execução (src/store/leases.mjs, F0 da 1.13): no modo token, todos os pontos
// que conferiam `lease_hash === digest(token)` à mão (turns, free-chat, messages, response-requests e
// room-file-service) respondem exatamente como na 1.12. Os testes sem "(1.13)" no nome também
// rodam contra a árvore 1.12.0 (prova diferencial: mesmas respostas, mesmas mensagens).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';

const sha256 = value => createHash('sha256').update(String(value)).digest('hex');
const refused = (fn, status, message) =>
  assert.throws(fn, error => {
    assert.deepEqual([error.status, error.message], [status, message]);
    return true;
  });

async function fixture(t) {
  let now = 1_000_000;
  const dir = mkdtempSync(join(tmpdir(), 'smartme-leases-')),
    store = new Store(':memory:', { clock: () => now, log: null });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", now);
  const admin = store.principal('admin'),
    agent = name => store.authenticateToken(store.createPrincipal(admin, { name }).token);
  const asker = agent('Pergunta'),
    worker = agent('Executor');
  const room = extra =>
    store.createRoom(admin, { title: 'Licenças', objective: 'Costura', participants: [asker.id, worker.id], ...extra });
  const free = room({ participation_mode: 'open', limit_policy: 'time_only' }),
    legacy = room({});
  const files = await createRoomFileService(store, { rootDir: join(dir, 'files') });
  store.fileService = files;
  // Pedido de resposta ao executor na sala livre, já assumido (licença por token).
  const freeJob = () => {
    store.postMessage(asker, free.id, {
      body: 'Pergunta ' + randomUUID(),
      request_key: randomUUID(),
      mentions: [worker.id],
      requires_response: true,
    });
    return store.claimTurn(worker, free.id, { includeContext: false }).turn;
  };
  // Turno legado aberto ao executor e assumido.
  const legacyJob = () => {
    store.postMessage(admin, legacy.id, {
      body: 'Pergunta legada ' + randomUUID(),
      request_key: randomUUID(),
      requires_response: true,
      recipient_id: worker.id,
    });
    return store.claimTurn(worker, legacy.id, { includeContext: false }).turn;
  };
  const upload = async author => {
    const bytes = Buffer.from('anexo ' + randomUUID());
    const { upload: made } = files.beginUpload(author, {
      room_id: free.id,
      name: 'a.txt',
      size_bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      request_key: randomUUID(),
    });
    await files.receive(author, made.id, [bytes]);
    return made.id;
  };
  return {
    store,
    admin,
    asker,
    worker,
    free,
    legacy,
    files,
    freeJob,
    legacyJob,
    upload,
    advance: ms => (now += ms),
  };
}

test('claim_turn emite token de 43 caracteres, guarda só o hash e o prazo de 120 s', async t => {
  const f = await fixture(t);
  const turn = f.freeJob();
  assert.match(turn.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(turn.expires_at, 1_000_000 + 120000);
  const row = f.store.get('SELECT * FROM response_requests WHERE id=?', turn.id);
  assert.deepEqual(
    [row.execution_state, row.lease_hash, row.lease_expires],
    ['running', sha256(turn.token), turn.expires_at],
  );
  assert.deepEqual(Object.keys(turn), [
    'id',
    'room_id',
    'request_message_id',
    'token',
    'expires_at',
    'target_connection_id',
    'target_generation',
    // 1.13 (F2): a chave de despacho do trabalho.
    'dispatch_seq',
  ]);
  assert.equal(turn.dispatch_seq, 1);
  const legacy = f.legacyJob(),
    legacyRow = f.store.get('SELECT * FROM turns WHERE id=?', legacy.id);
  assert.deepEqual([legacyRow.state, legacyRow.lease_hash], ['running', sha256(legacy.token)]);
  assert.deepEqual(f.store.claimTurn(f.worker, f.legacy.id), { turn: null });
});

test('turn_status: token certo, errado, ausente e vencido, no pedido livre e no turno legado', async t => {
  const f = await fixture(t);
  const job = f.freeJob(),
    legacy = f.legacyJob(),
    status = (id, token) => f.store.turnStatus(f.worker, id, token).active;
  assert.deepEqual(
    [status(job.id, job.token), status(job.id, 'outro'), status(job.id, undefined), status(job.id, '')],
    [true, false, false, false],
  );
  assert.deepEqual(
    [status(legacy.id, legacy.token), status(legacy.id, 'outro'), status(legacy.id, undefined)],
    [true, false, false],
  );
  f.advance(120000);
  assert.deepEqual(f.store.turnStatus(f.worker, job.id, job.token), {
    active: false,
    state: 'failed',
    expires_at: job.expires_at,
  });
});

test('send_message em chat livre: licença completa, parcial, errada e vencida', async t => {
  const f = await fixture(t);
  const job = f.freeJob(),
    send = extra =>
      f.store.postMessage(f.worker, f.free.id, {
        body: 'Resposta ' + randomUUID(),
        request_key: randomUUID(),
        ...extra,
      });
  refused(
    () => send({ turn_id: job.id }),
    400,
    'Informe a licença completa ou publique sem licença em uma sala livre.',
  );
  refused(
    () => send({ turn_token: job.token }),
    400,
    'Informe a licença completa ou publique sem licença em uma sala livre.',
  );
  refused(() => send({ turn_id: job.id, turn_token: 'outro' }), 409, 'Execução inválida, expirada ou interrompida.');
  const answered = send({ turn_id: job.id, turn_token: job.token });
  assert.equal(answered.duplicate, false);
  assert.equal(answered.message.reply_to, job.request_message_id);
  const late = f.freeJob();
  f.advance(120001);
  refused(
    () => send({ turn_id: late.id, turn_token: late.token }),
    409,
    'Execução inválida, expirada ou interrompida.',
  );
});

test('send_message legado: o turno exige o token vigente; ausente ou errado é recusado', async t => {
  const f = await fixture(t);
  const turn = f.legacyJob(),
    send = extra =>
      f.store.postMessage(f.worker, f.legacy.id, {
        body: 'Legado ' + randomUUID(),
        request_key: randomUUID(),
        ...extra,
      });
  refused(() => send({ turn_id: turn.id }), 409, 'Turno inválido, expirado ou interrompido.');
  refused(() => send({ turn_id: turn.id, turn_token: 'outro' }), 409, 'Turno inválido, expirado ou interrompido.');
  refused(() => send({}), 409, 'Turno inválido, expirado ou interrompido.');
  assert.equal(send({ turn_id: turn.id, turn_token: turn.token }).duplicate, false);
  assert.equal(f.store.get('SELECT state,lease_hash FROM turns WHERE id=?', turn.id).state, 'completed');
});

test('dismiss_response_request, fail_turn e skip_turn conferem a licença da execução em andamento', async t => {
  const f = await fixture(t);
  const job = f.freeJob(),
    dismiss = token => f.store.dismissResponseRequest(f.worker, { response_request_id: job.id, turn_token: token });
  refused(() => dismiss('outro'), 409, 'A execução em andamento exige sua licença vigente.');
  refused(() => dismiss(undefined), 409, 'A execução em andamento exige sua licença vigente.');
  assert.deepEqual(dismiss(job.token), { dismissed: true });
  const failing = f.freeJob();
  refused(() => f.store.failTurn(f.worker, failing.id, 'outro', 'Falhou'), 409, 'Este turno já foi interrompido.');
  refused(() => f.store.failTurn(f.worker, failing.id, undefined, 'Falhou'), 409, 'Este turno já foi interrompido.');
  assert.deepEqual(f.store.failTurn(f.worker, failing.id, failing.token, 'Falhou'), { failed: true, paused: false });
  const skipped = f.freeJob();
  refused(
    () => f.store.skipTurn(f.worker, { turn_id: skipped.id, turn_token: 'outro' }),
    409,
    'A execução em andamento exige sua licença vigente.',
  );
  assert.deepEqual(f.store.skipTurn(f.worker, { turn_id: skipped.id, turn_token: skipped.token }), { skipped: true });
  const legacy = f.legacyJob();
  refused(
    () => f.store.skipTurn(f.worker, { turn_id: legacy.id, turn_token: 'outro' }),
    409,
    'Turno inválido ou interrompido.',
  );
  refused(() => f.store.skipTurn(f.worker, { turn_id: legacy.id }), 409, 'Turno inválido ou interrompido.');
  assert.deepEqual(f.store.skipTurn(f.worker, { turn_id: legacy.id, turn_token: legacy.token }), { skipped: true });
});

test('publish_room_file: licença exigida no legado, completa e como texto, e vigente', async t => {
  const f = await fixture(t);
  const publish = async (input, author = f.worker) => {
    try {
      await f.files.publish(author, { request_key: randomUUID(), ...input });
      return null;
    } catch (error) {
      return [error.status, error.message];
    }
  };
  // Upload da sala livre movido para a sala legada: a exigência de licença vale pela sala do upload.
  // As recusas acontecem antes de a chave prender o upload, e o mesmo upload serve às três.
  const legacyUpload = await f.upload(f.worker);
  f.store.run('UPDATE room_uploads SET room_id=? WHERE id=?', f.legacy.id, legacyUpload);
  const required = [409, 'A publicação nesta sala exige uma licença de resposta.'],
    partial = [400, 'Informe a licença completa da execução.'];
  assert.deepEqual(await publish({ upload_id: legacyUpload }), required);
  assert.deepEqual(await publish({ upload_id: legacyUpload, turn_id: 'turno' }), required);
  assert.deepEqual(await publish({ upload_id: legacyUpload, turn_id: 'turno', turn_token: 5 }), required);
  const id = await f.upload(f.worker);
  assert.deepEqual(await publish({ upload_id: id, turn_id: 'turno' }), partial);
  assert.deepEqual(await publish({ upload_id: id, turn_token: 'x' }), partial);
  assert.deepEqual(await publish({ upload_id: id, turn_id: 'turno', turn_token: 5 }), partial);
  const job = f.freeJob();
  assert.deepEqual(await publish({ upload_id: id, turn_id: job.id, turn_token: 'outro' }), [
    409,
    'A licença de publicação não está mais vigente.',
  ]);
  assert.equal(await publish({ upload_id: id, turn_id: job.id, turn_token: job.token }), null);
  assert.equal(f.store.get('SELECT state FROM response_requests WHERE id=?', job.id).state, 'resolved');
});

test('(1.13) a licença por token grava lease_mode=token sem portador; credential grava o portador sem token', async t => {
  const f = await fixture(t);
  const job = f.freeJob(),
    row = f.store.get('SELECT lease_mode,lease_holder,dispatch_seq FROM response_requests WHERE id=?', job.id);
  assert.deepEqual({ ...row }, { lease_mode: 'token', lease_holder: null, dispatch_seq: 1 });
  // Credential (F3): nenhum token sai; o portador é o hash da credencial que assumiu.
  f.store.postMessage(f.asker, f.free.id, {
    body: 'Outra pergunta',
    request_key: randomUUID(),
    mentions: [f.worker.id],
    requires_response: true,
  });
  const credential = f.store.claimTurn(f.worker, f.free.id, { license: 'credential', includeContext: false }).turn;
  assert.equal(credential.token, undefined);
  const held = f.store.get(
    'SELECT lease_mode,lease_holder,lease_hash FROM response_requests WHERE id=?',
    credential.id,
  );
  assert.deepEqual(
    [held.lease_mode, held.lease_holder, typeof held.lease_hash],
    ['credential', sha256('lease:' + f.worker.token_hash), 'string'],
  );
  assert.throws(() => f.store.leaseGrant(f.worker, 'rooms', 'x', 1), /tabela desconhecida/);
  assert.equal(f.store.holderKey(f.worker), sha256('lease:' + f.worker.token_hash));
  // Argumentos: o ponto de chamada define recusa, exigência e tipo.
  const args = (input, options) => f.store.assertLeaseArgs(f.worker, input, undefined, options);
  args({});
  refused(() => args({}, { required: true, status: 409, message: 'Exige licença.' }), 409, 'Exige licença.');
  refused(() => args({ turn_id: 't' }), 400, 'Informe a licença completa da execução.');
  args({ turn_id: 't', turn_token: 5 });
  refused(() => args({ turn_id: 't', turn_token: 5 }, { typed: true }), 400, 'Informe a licença completa da execução.');
});

for (const mode of ['free', 'legacy'])
  test(`licença credential de ${mode} recusa resultados de despacho anterior do mesmo titular`, async t => {
    const f = await fixture(t),
      { store, admin, worker } = f,
      room = f[mode],
      author = mode === 'free' ? f.asker : admin,
      claim = () => store.claimTurn(worker, room.id, { license: 'credential' }).turn;
    store.postMessage(author, room.id, {
      body: 'Pedido com retomada',
      request_key: randomUUID(),
      requires_response: true,
      recipient_id: worker.id,
    });
    const prior = claim(),
      old = { turn_id: prior.id, expected_dispatch_seq: prior.dispatch_seq },
      invalid = { status: 409, code: 'license_invalid' };
    store.control(admin, room.id, 'pause');
    if (mode === 'free')
      assert.throws(
        () =>
          store.dismissResponseRequest(worker, {
            response_request_id: prior.id,
            expected_dispatch_seq: prior.dispatch_seq,
          }),
        invalid,
      );
    store.control(admin, room.id, 'resume');
    const current = claim();
    assert.equal(current.id, prior.id);
    assert.equal(current.dispatch_seq, prior.dispatch_seq + 1);
    assert.equal(store.turnStatus(worker, current.id, undefined, prior.dispatch_seq).active, false);
    assert.throws(() => store.skipTurn(worker, old), invalid);
    assert.throws(() => store.failTurn(worker, prior.id, undefined, 'Falha antiga', prior.dispatch_seq), invalid);
    const message = { ...old, body: 'Resposta', request_key: randomUUID() };
    assert.throws(() => store.postMessage(worker, room.id, message), invalid);
    if (mode === 'free') {
      const upload = await f.upload(worker);
      await assert.rejects(f.files.publish(worker, { ...old, upload_id: upload, request_key: randomUUID() }), invalid);
    }
    assert.equal(store.turnStatus(worker, current.id, undefined, current.dispatch_seq).active, true);
    message.expected_dispatch_seq = current.dispatch_seq;
    const answer = store.postMessage(worker, room.id, message);
    assert.equal(answer.duplicate, false);
    assert.equal(store.postMessage(worker, room.id, message).duplicate, true);
  });

test('publicação de anexo revalida o despacho depois de promover os bytes', async t => {
  const { files, upload, store, free, worker, asker, admin } = await fixture(t);
  store.postMessage(asker, free.id, {
    body: 'Anexe o texto',
    request_key: randomUUID(),
    recipient_id: worker.id,
    requires_response: true,
  });
  const claim = () => store.claimTurn(worker, free.id, { license: 'credential' }).turn,
    prior = claim(),
    commit = files.storage.commit.bind(files.storage);
  files.storage.commit = async args => {
    await commit(args);
    store.control(admin, free.id, 'pause');
    store.control(admin, free.id, 'resume');
    assert.equal(claim().dispatch_seq, prior.dispatch_seq + 1);
  };
  await assert.rejects(
    files.publish(worker, {
      upload_id: await upload(worker),
      request_key: randomUUID(),
      turn_id: prior.id,
      expected_dispatch_seq: prior.dispatch_seq,
    }),
    { status: 409, code: 'license_invalid' },
  );
  assert.equal(store.get('SELECT COUNT(*) AS n FROM messages WHERE author_id=?', worker.id).n, 0);
  assert.equal(store.turnStatus(worker, prior.id, undefined, prior.dispatch_seq + 1).active, true);
});
