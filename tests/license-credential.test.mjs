// Licença por credencial (1.13, B07; F3): claim_turn({license:"credential"}) não emite token, prende a
// licença ao hash da credencial que assumiu e é aceita sem turn_token em turn_status, send_message,
// fail_turn, skip_turn, dismiss_response_request e publish_room_file. Rotação, revogação,
// encerramento, prazo e pausa invalidam; o modo token continua exigindo o token em todo caminho.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Store, secret } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';

const sha256 = value => createHash('sha256').update(String(value)).digest('hex');
const refused = (fn, status, message, code) =>
  assert.throws(fn, error => {
    assert.deepEqual([error.status, error.message, error.code], [status, message, code]);
    return true;
  });

async function fixture(t) {
  let now = 1_000_000;
  const dir = mkdtempSync(join(tmpdir(), 'smartme-license-')),
    store = new Store(':memory:', { clock: () => now, log: null });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", now);
  const admin = store.principal('admin'),
    tokens = {},
    agent = name => {
      const made = store.createPrincipal(admin, { name, session_id: randomUUID() });
      tokens[name] = made.token;
      return store.authenticateToken(made.token);
    };
  const asker = agent('Pergunta'),
    worker = agent('Executor');
  const durable = store.createPrincipal(admin, { name: 'Permanente', identity_mode: 'durable' }).participant;
  const room = extra =>
    store.createRoom(admin, {
      title: 'Licenças',
      objective: 'Credencial',
      participants: [asker.id, worker.id, durable.id],
      ...extra,
    });
  const free = room({ participation_mode: 'open', limit_policy: 'time_only' }),
    legacy = room({});
  const files = await createRoomFileService(store, { rootDir: join(dir, 'files') });
  store.fileService = files;
  // Conexão de controle do participante permanente, com fala na sala livre e rota dos pedidos.
  const connect = () => {
    const token = secret(),
      request = store.requestConnection(
        token,
        { principal_id: durable.id, session_id: randomUUID(), client_kind: 'codex' },
        '127.0.0.1',
      );
    const { connection } = store.decideConnectionRequest(admin, request.id, {
      action: 'approve',
      rooms: [{ room_id: free.id, role: 'speaker' }],
    });
    store.setConnectionRoute(admin, { room_id: free.id, principal_id: durable.id, connection_id: connection.id });
    return { token, connection, p: store.authenticateToken(token) };
  };
  // Pedido de resposta na sala livre para `recipient`.
  const ask = (recipient = worker) =>
    store.postMessage(asker, free.id, {
      body: 'Pergunta ' + randomUUID(),
      request_key: randomUUID(),
      mentions: [recipient.id],
      requires_response: true,
    });
  const claim = (p, roomId, license = 'credential') =>
    store.claimTurn(p, roomId, { includeContext: false, license }).turn;
  // Turno legado aberto ao executor.
  const legacyTurn = () => {
    store.postMessage(admin, legacy.id, {
      body: 'Pergunta legada ' + randomUUID(),
      request_key: randomUUID(),
      requires_response: true,
      recipient_id: worker.id,
    });
    return claim(worker, legacy.id);
  };
  const upload = async (author, roomId = free.id) => {
    const bytes = Buffer.from('anexo ' + randomUUID());
    const { upload: made } = files.beginUpload(author, {
      room_id: roomId,
      name: 'a.txt',
      size_bytes: bytes.length,
      sha256: sha256(bytes),
      request_key: randomUUID(),
    });
    await files.receive(author, made.id, [bytes]);
    return made.id;
  };
  const send = (p, roomId, extra) =>
    store.postMessage(p, roomId, { body: 'Resposta ' + randomUUID(), request_key: randomUUID(), ...extra });
  const mcp = async (p, name, args) =>
    (await dispatchMcp(store, p, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))
      .result;
  return {
    store,
    admin,
    asker,
    worker,
    tokens,
    durable,
    free,
    legacy,
    files,
    connect,
    ask,
    claim,
    legacyTurn,
    upload,
    send,
    mcp,
    advance: ms => (now += ms),
  };
}
const job = (f, id) =>
  f.store.get('SELECT * FROM response_requests WHERE id=?', id) ?? f.store.get('SELECT * FROM turns WHERE id=?', id);

test('claim credential: sem token, portador = hash da credencial, prazo de 120 s', async t => {
  const f = await fixture(t);
  f.ask();
  const turn = f.claim(f.worker, f.free.id);
  assert.equal(turn.token, undefined);
  assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(turn)), 'token'), false);
  assert.equal(turn.expires_at, 1_000_000 + 120000);
  const row = job(f, turn.id);
  assert.deepEqual(
    [row.execution_state, row.lease_mode, row.lease_holder, row.lease_expires],
    ['running', 'credential', sha256('lease:' + f.worker.token_hash), turn.expires_at],
  );
  // lease_hash marca a licença viva e não confere com token algum (nem vazio, nem o da credencial).
  assert.match(row.lease_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(row.lease_hash, sha256(''));
  assert.notEqual(row.lease_hash, sha256(f.tokens.Executor));
  // A repetição pela mesma credencial devolve o mesmo trabalho (claim idempotente, 1.13.1); o modo token
  // não acha outro trabalho (tests/claim-idempotent.test.mjs).
  assert.equal(f.store.claimTurn(f.worker, f.free.id, { license: 'credential' }).already_claimed, true);
  assert.deepEqual(f.store.claimTurn(f.worker, f.free.id, { license: 'token' }), { turn: null });
  // Formato que o claimTurn espalha no turno (F2): license, nunca a chave token.
  const grant = f.store.tx(() =>
    f.store.leaseGrant(f.worker, 'response_requests', turn.id, turn.expires_at, { license: 'credential' }),
  );
  assert.deepEqual(grant, { license: 'credential' });
  if (Object.hasOwn(turn, 'license')) assert.equal(turn.license, 'credential');
});

test('chat livre: status, envio sem turn_token e recusas de token, portador e prazo', async t => {
  const f = await fixture(t);
  f.ask();
  const turn = f.claim(f.worker, f.free.id),
    status = token => f.store.turnStatus(f.worker, turn.id, token).active;
  assert.deepEqual(
    [status(undefined), status(''), status('qualquer'), status(f.tokens.Executor)],
    [true, false, false, false],
  );
  // Outra identidade não usa a licença, e token apresentado num trabalho credential é recusado.
  const other = f.store.authenticateToken(f.store.createPrincipal(f.admin, { name: 'Outro' }).token);
  assert.throws(() => f.store.turnStatus(other, turn.id), { status: 404 });
  refused(
    () => f.send(f.worker, f.free.id, { turn_id: turn.id, turn_token: 'x'.repeat(43) }),
    409,
    'Execução inválida, expirada ou interrompida.',
    'license_invalid',
  );
  // Sem token: aceito, resolve o pedido e anula a licença.
  const sent = f.send(f.worker, f.free.id, { turn_id: turn.id });
  assert.equal(sent.message.reply_to, job(f, turn.id).message_id);
  assert.deepEqual([job(f, turn.id).state, job(f, turn.id).lease_hash], ['resolved', null]);
  assert.equal(status(undefined), false);
  refused(
    () => f.send(f.worker, f.free.id, { turn_id: turn.id }),
    409,
    'Execução inválida, expirada ou interrompida.',
    'license_invalid',
  );
  // Prazo vencido invalida.
  f.ask();
  const late = f.claim(f.worker, f.free.id);
  f.advance(120000);
  assert.equal(f.store.turnStatus(f.worker, late.id).active, false);
  refused(
    () => f.send(f.worker, f.free.id, { turn_id: late.id }),
    409,
    'Execução inválida, expirada ou interrompida.',
    'license_invalid',
  );
});

test('nenhum caminho aceita a falta do token num trabalho do modo token', async t => {
  const f = await fixture(t);
  f.ask();
  const turn = f.claim(f.worker, f.free.id, 'token');
  assert.match(turn.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(f.store.turnStatus(f.worker, turn.id).active, false);
  refused(
    () => f.send(f.worker, f.free.id, { turn_id: turn.id }),
    400,
    'Informe a licença completa ou publique sem licença em uma sala livre.',
    'license_required',
  );
  refused(
    () => f.store.failTurn(f.worker, turn.id, undefined, 'Erro'),
    409,
    'Este turno já foi interrompido.',
    'license_invalid',
  );
  refused(
    () => f.store.skipTurn(f.worker, { turn_id: turn.id }),
    409,
    'A execução em andamento exige sua licença vigente.',
    'license_invalid',
  );
  refused(
    () => f.store.dismissResponseRequest(f.worker, { response_request_id: turn.id }),
    409,
    'A execução em andamento exige sua licença vigente.',
    'license_invalid',
  );
  const id = await f.upload(f.worker);
  assert.deepEqual(
    await f.files
      .publish(f.worker, { upload_id: id, request_key: randomUUID(), turn_id: turn.id })
      .catch(error => [error.status, error.message, error.code]),
    [400, 'Informe a licença completa da execução.', 'license_required'],
  );
  // Legado: o turno por token também exige o token.
  const legacy = f.claim(f.worker, f.legacy.id, 'token') ?? null;
  assert.equal(legacy, null, 'o legado só tem um turno por vez e nenhum foi pedido');
  f.store.postMessage(f.admin, f.legacy.id, {
    body: 'Pergunta legada',
    request_key: randomUUID(),
    requires_response: true,
    recipient_id: f.worker.id,
  });
  const legacyToken = f.claim(f.worker, f.legacy.id, 'token');
  refused(
    () => f.send(f.worker, f.legacy.id, { turn_id: legacyToken.id }),
    409,
    'Turno inválido, expirado ou interrompido.',
    'license_invalid',
  );
  const legacyUpload = await f.upload(f.worker, f.legacy.id);
  assert.deepEqual(
    await f.files
      .publish(f.worker, { upload_id: legacyUpload, request_key: randomUUID(), turn_id: legacyToken.id })
      .catch(error => [error.status, error.message, error.code]),
    [409, 'A publicação nesta sala exige uma licença de resposta.', 'license_invalid'],
  );
  // O token certo continua funcionando.
  assert.equal(f.store.turnStatus(f.worker, turn.id, turn.token).active, true);
  assert.equal(f.send(f.worker, f.free.id, { turn_id: turn.id, turn_token: turn.token }).duplicate, false);
});

test('DOC-01: forma trocada e licença que não vale mais saem 409 license_invalid em todo caminho', async t => {
  const f = await fixture(t);
  const wrong = 'x'.repeat(43),
    invalid = (fn, message) => refused(fn, 409, message, 'license_invalid');
  // turn_token num trabalho credential: fail_turn, skip_turn, dismiss, send_message e publicação.
  f.ask();
  const credential = f.claim(f.worker, f.free.id);
  invalid(() => f.store.failTurn(f.worker, credential.id, wrong, 'Erro'), 'Este turno já foi interrompido.');
  invalid(
    () => f.store.skipTurn(f.worker, { turn_id: credential.id, turn_token: wrong }),
    'A execução em andamento exige sua licença vigente.',
  );
  invalid(
    () => f.store.dismissResponseRequest(f.worker, { response_request_id: credential.id, turn_token: wrong }),
    'A execução em andamento exige sua licença vigente.',
  );
  invalid(
    () => f.send(f.worker, f.free.id, { turn_id: credential.id, turn_token: wrong }),
    'Execução inválida, expirada ou interrompida.',
  );
  const upload = await f.upload(f.worker);
  const publish = input =>
    f.files.publish(f.worker, { upload_id: upload, request_key: randomUUID(), ...input }).then(
      () => null,
      error => [error.status, error.message, error.code],
    );
  assert.deepEqual(await publish({ turn_id: credential.id, turn_token: wrong }), [
    409,
    'A licença de publicação não está mais vigente.',
    'license_invalid',
  ]);
  assert.deepEqual(await publish({ turn_id: 'outra-execucao', turn_token: wrong }), [
    409,
    'A execução não pertence ao autor e à sala deste upload.',
    'license_invalid',
  ]);
  // Pelo MCP: o código sai em structuredContent.error.code, com a mensagem de sempre.
  for (const [name, args] of [
    ['fail_turn', { turn_id: credential.id, turn_token: wrong, error: 'Erro' }],
    ['skip_turn', { turn_id: credential.id, turn_token: wrong }],
    ['dismiss_response_request', { response_request_id: credential.id, turn_token: wrong }],
    [
      'send_message',
      { room_id: f.free.id, request_key: randomUUID(), body: 'Oi', turn_id: credential.id, turn_token: wrong },
    ],
  ]) {
    const out = await f.mcp(f.worker, name, args);
    assert.deepEqual([out.isError, out.structuredContent?.error?.code], [true, 'license_invalid'], name);
  }
  // A licença certa continua valendo; license_required segue só para turn_id sem turn_token no modo token.
  assert.equal(f.send(f.worker, f.free.id, { turn_id: credential.id }).duplicate, false);
  f.ask();
  const tokenJob = f.claim(f.worker, f.free.id, 'token');
  refused(
    () => f.send(f.worker, f.free.id, { turn_id: tokenJob.id }),
    400,
    'Informe a licença completa ou publique sem licença em uma sala livre.',
    'license_required',
  );
  // Licença vencida: 409 license_invalid.
  f.advance(120000);
  invalid(
    () => f.send(f.worker, f.free.id, { turn_id: tokenJob.id, turn_token: tokenJob.token }),
    'Execução inválida, expirada ou interrompida.',
  );
});

test('legado: envio, pulo e falha sem turn_token; pausa invalida', async t => {
  const f = await fixture(t);
  const first = f.legacyTurn();
  assert.equal(first.token, undefined);
  const sent = f.send(f.worker, f.legacy.id, { turn_id: first.id });
  assert.equal(sent.duplicate, false);
  assert.equal(job(f, first.id).state, 'completed');
  const second = f.legacyTurn();
  assert.deepEqual(f.store.skipTurn(f.worker, { turn_id: second.id }), { skipped: true });
  assert.equal(job(f, second.id).state, 'completed');
  const third = f.legacyTurn();
  assert.deepEqual(f.store.failTurn(f.worker, third.id, undefined, 'Falhou'), { paused: true });
  // A retomada devolve o turno interrompido; assumido de novo, a pausa anula a licença
  // (lease_hash=NULL) mesmo com lease_holder ainda gravado.
  f.store.control(f.admin, f.legacy.id, 'resume');
  const fourth = f.claim(f.worker, f.legacy.id);
  assert.equal(fourth.id, third.id);
  f.store.control(f.admin, f.legacy.id, 'pause');
  const row = job(f, fourth.id);
  assert.deepEqual([row.lease_hash, row.lease_holder], [null, sha256('lease:' + f.worker.token_hash)]);
  assert.equal(f.store.turnStatus(f.worker, fourth.id).active, false);
  // Retomada: o turno volta a pendente; a licença anterior não vale, só um claim novo.
  f.store.control(f.admin, f.legacy.id, 'resume');
  refused(
    () => f.send(f.worker, f.legacy.id, { turn_id: fourth.id }),
    409,
    'Turno inválido, expirado ou interrompido.',
    'license_invalid',
  );
  assert.equal(f.claim(f.worker, f.legacy.id).id, fourth.id);
  assert.equal(f.store.turnStatus(f.worker, fourth.id).active, true);
});

test('DOC-01 legado: pulo e falha com licença que não vale saem 409 license_invalid', async t => {
  const f = await fixture(t);
  const invalid = (fn, message) => refused(fn, 409, message, 'license_invalid');
  // Turno legado no modo credencial: token enviado (forma do outro modo) e token errado.
  const turn = f.legacyTurn(),
    wrong = 'x'.repeat(43);
  invalid(() => f.store.skipTurn(f.worker, { turn_id: turn.id, turn_token: wrong }), 'Turno inválido ou interrompido.');
  invalid(() => f.store.failTurn(f.worker, turn.id, wrong, 'Erro'), 'Este turno já foi interrompido.');
  for (const [name, args] of [
    ['skip_turn', { turn_id: turn.id, turn_token: wrong }],
    ['fail_turn', { turn_id: turn.id, turn_token: wrong, error: 'Erro' }],
  ]) {
    const out = await f.mcp(f.worker, name, args);
    assert.deepEqual([out.isError, out.structuredContent?.error?.code], [true, 'license_invalid'], name);
  }
  assert.equal(job(f, turn.id).state, 'running');
  assert.deepEqual(f.store.skipTurn(f.worker, { turn_id: turn.id }), { skipped: true });
  // Turno legado no modo token: pulo sem o token.
  f.store.postMessage(f.admin, f.legacy.id, {
    body: 'Pergunta legada ' + randomUUID(),
    request_key: randomUUID(),
    requires_response: true,
    recipient_id: f.worker.id,
  });
  const tokenTurn = f.claim(f.worker, f.legacy.id, 'token');
  assert.equal(typeof tokenTurn.token, 'string');
  invalid(() => f.store.skipTurn(f.worker, { turn_id: tokenTurn.id }), 'Turno inválido ou interrompido.');
  assert.deepEqual(f.store.skipTurn(f.worker, { turn_id: tokenTurn.id, turn_token: tokenTurn.token }), {
    skipped: true,
  });
});

test('dispensa e publicação de arquivo sem turn_token, no chat livre e no legado', async t => {
  const f = await fixture(t);
  f.ask();
  const dismissed = f.claim(f.worker, f.free.id);
  assert.deepEqual(f.store.dismissResponseRequest(f.worker, { response_request_id: dismissed.id }), {
    dismissed: true,
  });
  f.ask();
  const skipped = f.claim(f.worker, f.free.id);
  assert.deepEqual(f.store.skipTurn(f.worker, { turn_id: skipped.id }), { skipped: true });
  assert.equal(job(f, skipped.id).state, 'dismissed');
  f.ask();
  const failed = f.claim(f.worker, f.free.id);
  assert.deepEqual(f.store.failTurn(f.worker, failed.id, undefined, 'Erro'), { failed: true, paused: false });
  f.ask();
  const published = f.claim(f.worker, f.free.id),
    id = await f.upload(f.worker);
  const out = await f.files.publish(f.worker, { upload_id: id, request_key: randomUUID(), turn_id: published.id });
  assert.equal(out.duplicate, false);
  assert.equal(job(f, published.id).state, 'resolved');
  const legacy = f.legacyTurn(),
    legacyUpload = await f.upload(f.worker, f.legacy.id);
  const legacyOut = await f.files.publish(f.worker, {
    upload_id: legacyUpload,
    request_key: randomUUID(),
    turn_id: legacy.id,
  });
  assert.equal(legacyOut.message.author_id, f.worker.id);
  assert.equal(job(f, legacy.id).state, 'completed');
});

test('rotação da credencial de sessão e encerramento da sessão invalidam a licença', async t => {
  const f = await fixture(t);
  f.ask();
  const turn = f.claim(f.worker, f.free.id);
  const { token } = f.store.rotateToken(f.admin, f.worker.id),
    rotated = f.store.authenticateToken(token);
  assert.equal(f.store.turnStatus(rotated, turn.id).active, false);
  assert.equal(job(f, turn.id).execution_state, 'failed');
  assert.throws(() => f.store.authenticateToken(f.tokens.Executor), { status: 401 });
  assert.deepEqual([job(f, turn.id).lease_hash, job(f, turn.id).lease_holder], [null, null]);
  // Mesmo que o trabalho voltasse a running com o portador antigo, a credencial nova não confere.
  f.store.run(
    "UPDATE response_requests SET execution_state='running',lease_hash='x',lease_holder=? WHERE id=?",
    sha256('lease:' + f.worker.token_hash),
    turn.id,
  );
  assert.equal(f.store.leaseHeld(rotated, job(f, turn.id), undefined), false);
  assert.equal(f.store.leaseHeld(f.worker, job(f, turn.id), undefined), true, 'só o portador antigo conferiria');
  f.ask(rotated);
  const next = f.claim(rotated, f.free.id);
  f.store.closeSession(rotated);
  assert.deepEqual([job(f, next.id).state, job(f, next.id).lease_hash], ['dismissed', null]);
});

test('conexão: licença presa à conexão; outra conexão, revogação e listen não usam', async t => {
  const f = await fixture(t);
  const a = f.connect(),
    b = f.connect();
  // A rota escolhe uma conexão: os pedidos novos vão a b (a última roteada); a assume só os seus.
  f.ask({ id: f.durable.id });
  assert.equal(f.claim(a.p, f.free.id), null);
  const turn = f.claim(b.p, f.free.id);
  const row = job(f, turn.id);
  assert.deepEqual([row.lease_mode, row.lease_holder], ['credential', sha256('lease:' + sha256(b.token))]);
  assert.equal(f.store.turnStatus(b.p, turn.id).active, true);
  assert.throws(() => f.store.turnStatus(a.p, turn.id), { status: 409 });
  assert.equal(f.store.leaseHeld(a.p, row, undefined), false);
  // listen: claim recusado pela autorização, sem tocar o trabalho.
  const listen = f.store.authenticateToken(f.store.issueListenCredential(b.p).token);
  assert.throws(() => f.store.claimTurn(listen, f.free.id, { license: 'credential' }), { status: 403 });
  assert.equal((await f.mcp(listen, 'turn_status', { turn_id: turn.id })).isError, true);
  // Revogação: credencial recusada e licença anulada.
  f.store.revokeConnection(f.admin, b.connection.id);
  assert.throws(() => f.store.authenticateToken(b.token), { status: 401 });
  assert.deepEqual([job(f, turn.id).execution_state, job(f, turn.id).lease_hash], ['interrupted', null]);
  assert.equal(f.store.leaseHeld(b.p, job(f, turn.id), undefined), false);
});

test('MCP e HTTP: nenhum token em structuredContent, content[].text, repetições nem stderr', async t => {
  const f = await fixture(t);
  const handler = createHandler(f.store, {
    origin: 'https://smartme.example',
    publicDir: join(fileURLToPath(new URL('..', import.meta.url)), 'public'),
  });
  const logs = [],
    original = console.error;
  console.error = (...args) => logs.push(args.map(String).join(' '));
  t.after(() => (console.error = original));
  let id = 0;
  const rpc = async (name, args) => {
    const req = new PassThrough();
    Object.assign(req, {
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: 'Bearer ' + f.tokens.Executor,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      socket: { remoteAddress: '127.0.0.1' },
    });
    const res = new (class extends Writable {
      output = '';
      headers = {};
      statusCode = 200;
      setHeader(key, value) {
        this.headers[key.toLowerCase()] = value;
      }
      getHeader(key) {
        return this.headers[key.toLowerCase()];
      }
      writeHead(status, headers = {}) {
        this.statusCode = status;
        Object.assign(this.headers, headers);
        return this;
      }
      _write(chunk, _encoding, callback) {
        this.output += chunk;
        callback();
      }
    })();
    const handling = handler(req, res);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }));
    await handling;
    return { raw: res.output, result: JSON.parse(res.output).result };
  };
  const outputs = [];
  const call = async (name, args) => {
    const out = await rpc(name, args);
    outputs.push(out.raw);
    return out.result;
  };
  f.ask();
  const claimed = await call('claim_turn', { room_id: f.free.id, license: 'credential' });
  const turn = claimed.structuredContent.turn;
  assert.equal(JSON.parse(claimed.content[0].text).turn.token, undefined);
  await call('turn_status', { turn_id: turn.id });
  const key = randomUUID(),
    body = 'Resposta pela licença da credencial';
  const sent = await call('send_message', { room_id: f.free.id, request_key: key, body, turn_id: turn.id });
  assert.equal(sent.isError, undefined, JSON.stringify(sent));
  // Repetição idempotente (mesma chave e conteúdo) e repetição recusada (licença já anulada).
  const again = await call('send_message', { room_id: f.free.id, request_key: key, body, turn_id: turn.id });
  assert.equal(again.structuredContent.duplicate, true);
  const refusedAgain = await call('send_message', {
    room_id: f.free.id,
    request_key: randomUUID(),
    body,
    turn_id: turn.id,
  });
  assert.equal(refusedAgain.isError, true);
  await call('turn_status', { turn_id: turn.id, turn_token: 'nao-e-um-token-valido' });
  const row = f.store.get('SELECT lease_hash,lease_holder FROM response_requests WHERE id=?', turn.id);
  const secrets = [f.tokens.Executor, f.worker.token_hash, row.lease_holder, sha256('lease:' + f.worker.token_hash)];
  const seen = JSON.stringify({ outputs, logs });
  for (const value of secrets) assert.equal(seen.includes(value), false);
  const keys = new Set();
  const walk = value => {
    if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) (keys.add(k), walk(v));
  };
  for (const raw of outputs) walk(JSON.parse(raw));
  assert.equal(
    keys.has('token') || keys.has('turn_token') || keys.has('lease_holder') || keys.has('lease_hash'),
    false,
  );
});
