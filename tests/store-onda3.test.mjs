// Fase 2, Onda 3: defeitos antigos do Store achados na modularização. Cada teste falha em 3f076df.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, createHash, randomBytes } from 'node:crypto';
import { Store, AppError } from '../src/store.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const reused = 'Identificador reutilizado com conteúdo diferente.';
const denied = (fn, status, message) =>
  assert.throws(fn, error => error.status === status && (message === undefined || error.message === message));
const rejected = (promise, status, message) =>
  assert.rejects(promise, error => error.status === status && (message === undefined || error.message === message));

async function fixture(t) {
  let now = 1_800_000_000_000;
  const directory = await mkdtemp(join(tmpdir(), 'smartme-store-onda3-')),
    store = new Store(':memory:', { clock: () => now });
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Chefe','human','admin',?)", now);
  const admin = store.principal('admin');
  const agent = (name, extra = {}) =>
    store.authenticateToken(store.createPrincipal(admin, { name, provider: 'codex', ...extra }).token);
  const [creator, expert] = [agent('Criador'), agent('Especialista')];
  store.updatePrincipal(admin, creator.id, { can_create_rooms: true, allowed_invites: [expert.id] });
  const room = store.createRoom(admin, {
    title: 'Arquivos',
    objective: 'Entregas',
    participants: [creator.id, expert.id],
    participation_mode: 'open',
    limit_policy: 'time_only',
    max_seconds: 10800,
  });
  const files = await createRoomFileService(store, { rootDir: directory });
  store.fileService = files;
  const upload = async (bytes = Buffer.from('entrega ' + randomUUID()), extra = {}) => {
    const begun = files.beginUpload(admin, {
      room_id: room.id,
      name: 'entrega.txt',
      size_bytes: bytes.length,
      sha256: hash(bytes),
      request_key: randomUUID(),
      ...extra,
    }).upload;
    await files.receive(admin, begun.id, [bytes]);
    return begun;
  };
  return { store, files, admin, creator, expert, room, upload, agent, advance: ms => (now += ms) };
}

test('1. publicação recusada não prende o upload a uma chave; aceita fica idempotente', async t => {
  const f = await fixture(t),
    ready = await f.upload();
  // Recusada dentro da transação (menção a quem não está na sala), depois do ponto em que a
  // versão anterior já gravava publish_key.
  await rejected(
    f.files.publish(f.admin, { upload_id: ready.id, request_key: 'primeira', mentions: ['ninguem'] }),
    403,
  );
  const row = f.store.get('SELECT state,publish_key FROM room_uploads WHERE id=?', ready.id);
  assert.deepEqual({ ...row }, { state: 'ready', publish_key: null });
  // A mesma chave com conteúdo corrigido e outra chave seguem livres enquanto nada foi aceito.
  const accepted = await f.files.publish(f.admin, { upload_id: ready.id, request_key: 'primeira' });
  assert.equal(accepted.duplicate, false);
  const again = await f.files.publish(f.admin, { upload_id: ready.id, request_key: 'primeira' });
  assert.equal(again.duplicate, true);
  assert.equal(again.message.id, accepted.message.id);
  await rejected(f.files.publish(f.admin, { upload_id: ready.id, request_key: 'primeira', body: 'Outro texto' }), 409);
  const other = await f.upload();
  await rejected(f.files.publish(f.admin, { upload_id: other.id, request_key: 'falha', mentions: ['ninguem'] }), 403);
  assert.equal((await f.files.publish(f.admin, { upload_id: other.id, request_key: 'outra' })).duplicate, false);
});

test('2. create_room com request_key repetido compara o conteúdo que define a sala', async t => {
  const f = await fixture(t);
  const input = {
    title: 'Consulta',
    objective: 'Comparar',
    participants: [f.expert.id],
    request_key: 'sala-1',
    initial_question: { body: 'Qual a sua opinião?', recipient_id: f.expert.id },
  };
  const room = f.store.createRoom(f.creator, input);
  assert.equal(f.store.createRoom(f.creator, { ...input, title: '  Consulta  ' }).id, room.id);
  for (const change of [
    { title: 'Outra consulta' },
    { objective: 'Outro objetivo' },
    { participation_mode: 'open' },
    { max_turns: 7 },
    { participants: [] },
    { initial_question: { ...input.initial_question, body: 'Outra pergunta' } },
    { initial_question: undefined },
  ])
    denied(() => f.store.createRoom(f.creator, { ...input, ...change }), 409, reused);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM rooms WHERE created_by=?', f.creator.id).n, 1);
  assert.equal(f.store.roomDetail(f.creator, room.id).messages.length, 1);
});

test('2b. reenvio de create_room depois de reconfigurar ou mudar membros devolve a mesma sala', async t => {
  const f = await fixture(t);
  const input = { title: 'Consulta', objective: 'Comparar', participants: [f.expert.id], request_key: 'sala-2' };
  const room = f.store.createRoom(f.creator, input);
  // Mudança de membros (sem nova revisão): os participantes saem da comparação; o resto continua.
  const extra = f.agent('Convidado tardio');
  f.store.setMember(f.admin, room.id, extra.id, 'observer');
  assert.equal(f.store.createRoom(f.creator, input).id, room.id);
  denied(() => f.store.createRoom(f.creator, { ...input, title: 'Outra' }), 409, reused);
  // Reconfigurada: o reenvio com o conteúdo original devolve a sala, sem 409 (como na 1.9.0).
  f.store.configureRoom(f.creator, room.id, { max_turns: 12 });
  assert(f.store.get('SELECT config_revision FROM rooms WHERE id=?', room.id).config_revision > 0);
  const again = f.store.createRoom(f.creator, input);
  assert.equal(again.id, room.id);
  assert.equal(again.max_turns, 12);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM rooms WHERE created_by=?', f.creator.id).n, 1);
});

test('3. request_join com token repetido compara o conteúdo do pedido', async t => {
  const f = await fixture(t),
    token = randomBytes(32).toString('base64url'),
    details = { name: 'Novo agente', provider: 'claude', client_kind: 'claude-code', server_name: 'srv' };
  const first = f.store.requestJoin(token, details, '192.0.2.1');
  assert.deepEqual(f.store.requestJoin(token, { ...details, name: ' Novo agente ' }, '192.0.2.2'), first);
  for (const change of [{ name: 'Outro' }, { provider: 'codex' }, { server_name: 'outro' }, { client_kind: 'x' }])
    denied(() => f.store.requestJoin(token, { ...details, ...change }, '192.0.2.1'), 409, reused);
});

test('4. definir membro sem participant_id é 400, não falha interna', async t => {
  const f = await fixture(t);
  for (const id of [undefined, null, 5, {}])
    denied(() => f.store.setMember(f.admin, f.room.id, id, 'observer'), 400, 'Participante ou permissão inválida.');
});

test('5. criação de participante aplica a regra de nickname da edição', async t => {
  const f = await fixture(t);
  for (const name of ['Nome\nOculto', '\tNome', 'Nome​'])
    denied(
      () => f.store.createPrincipal(f.admin, { name }),
      400,
      'Nickname não pode conter caracteres de controle ou de formatação invisível.',
    );
  denied(
    () => f.store.createPrincipal(f.admin, { name: 'CRIADOR' }),
    409,
    'Este nickname já está em uso por outra identidade habilitada.',
  );
  // Nome ausente ou longo mantém a mensagem de 'Nome'.
  denied(() => f.store.createPrincipal(f.admin, {}), 400, 'Nome: informe entre 1 e 80 caracteres.');
  assert.equal(f.store.createPrincipal(f.admin, { name: '  Único  ' }).participant.name, 'Único');
});

test('6. leitura de texto: só a decodificação do cursor vira "Cursor de texto inválido."', async t => {
  const f = await fixture(t),
    ready = await f.upload(Buffer.from('linha de texto\n'.repeat(4))),
    { file } = await f.files.publish(f.admin, { upload_id: ready.id, request_key: randomUUID() });
  for (const cursor of ['%%%', 123, 'x'.repeat(513)])
    await rejected(f.files.readText(f.admin, { file_id: file.id, cursor }), 400, 'Cursor de texto inválido.');
  const decoded = '{"file_id":"x"}',
    cursor = Buffer.from(decoded).toString('base64url'),
    parse = JSON.parse;
  let pending;
  JSON.parse = (text, ...rest) => {
    if (text === decoded) throw new AppError(503, 'Falha simulada fora do cursor.');
    return parse(text, ...rest);
  };
  try {
    pending = f.files.readText(f.admin, { file_id: file.id, cursor });
  } finally {
    JSON.parse = parse;
  }
  await rejected(pending, 503, 'Falha simulada fora do cursor.');
});

test('7. SHA-256 em maiúsculas é normalizado no upload como no parecer; não hex é recusado', async t => {
  const f = await fixture(t),
    bytes = Buffer.from('maiusculas');
  const begun = f.files.beginUpload(f.admin, {
    room_id: f.room.id,
    name: 'm.txt',
    size_bytes: bytes.length,
    sha256: hash(bytes).toUpperCase(),
    request_key: 'maiusculas',
  }).upload;
  assert.equal(begun.sha256, hash(bytes));
  await f.files.receive(f.admin, begun.id, [bytes]);
  for (const sha256 of ['z'.repeat(64), 'a'.repeat(63)])
    denied(
      () =>
        f.files.beginUpload(f.admin, {
          room_id: f.room.id,
          name: 'n.txt',
          size_bytes: 1,
          sha256,
          request_key: randomUUID(),
        }),
      400,
      'Informe SHA-256 em hexadecimal.',
    );
});

test('8. valores aparados valem na checagem e na consulta', async t => {
  const f = await fixture(t),
    bytes = Buffer.from('sala aparada');
  // begin_file_upload: room_id com espaços chega à mesma sala na permissão, na cota e na gravação.
  const begun = f.files.beginUpload(f.admin, {
    room_id: ' ' + f.room.id + ' ',
    name: 'a.txt',
    size_bytes: bytes.length,
    sha256: hash(bytes),
    request_key: 'aparado',
  }).upload;
  assert.equal(begun.room_id, f.room.id);
  // ask_question: allowed_invites confere o destinatário aparado.
  const consult = f.store.createRoom(f.creator, {
    title: 'Pergunta',
    objective: 'Destinatário aparado',
    participants: [f.expert.id],
  });
  const asked = f.store.askQuestion(f.creator, consult.id, {
    body: 'Pode avaliar?',
    recipient_id: ' ' + f.expert.id + ' ',
    request_key: randomUUID(),
  });
  assert.equal(asked.message.recipient_id, f.expert.id);
  // list_response_requests: room_id aparado confere o pedido.
  f.store.postMessage(f.admin, f.room.id, {
    body: 'Responda, por favor.',
    mentions: [f.expert.id],
    notify: 'mentioned',
    requires_response: true,
    request_key: randomUUID(),
  });
  const request = f.store.get('SELECT id FROM response_requests WHERE recipient_id=?', f.expert.id);
  const listed = f.store.listResponseRequests(f.expert, {
    response_request_id: request.id,
    room_id: ' ' + f.room.id + ' ',
  });
  assert.equal(listed.response_requests[0].id, request.id);
  denied(
    () => f.store.listResponseRequests(f.expert, { response_request_id: request.id, room_id: 'outra' }),
    404,
    'Pedido de resposta não encontrado.',
  );
});

test('9. turn_status de execução inexistente é 404 "Execução não encontrada."', async t => {
  const f = await fixture(t);
  denied(() => f.store.turnStatus(f.expert, randomUUID(), 'x'), 404, 'Execução não encontrada.');
});

test('10. aprovação recusa pedido antigo que viola a regra de nickname; recusar e expirar seguem', async t => {
  const f = await fixture(t),
    legacy = f.store.requestJoin(randomBytes(32).toString('base64url'), { name: 'Antigo' }, '192.0.2.1'),
    expiring = f.store.requestJoin(randomBytes(32).toString('base64url'), { name: 'Expira' }, '192.0.2.2');
  // Pedidos gravados antes da regra: o nome já viola o nickname (invisível ou homônimo do admin).
  f.store.run('UPDATE join_requests SET name=? WHERE id=?', 'Chefe​', legacy.id);
  f.store.run('UPDATE join_requests SET name=? WHERE id=?', 'chefe', expiring.id);
  denied(
    () => f.store.decideJoin(f.admin, legacy.id, { action: 'approve' }),
    409,
    'O nome deste pedido tem caracteres de controle ou de formatação invisível; recuse o pedido e peça um novo com outro nome.',
  );
  denied(
    () => f.store.decideJoin(f.admin, expiring.id, { action: 'approve' }),
    409,
    'Já existe participante com esse nome; recuse o pedido e peça um novo com outro nome.',
  );
  assert.equal(f.store.decideJoin(f.admin, legacy.id, { action: 'reject' }).status, 'rejected');
  f.advance(86400001);
  f.store.expireJoins();
  assert.equal(f.store.get('SELECT state FROM join_requests WHERE id=?', expiring.id).state, 'expired');
  assert.equal(f.store.get("SELECT COUNT(*) AS n FROM principals WHERE kind='agent' AND name LIKE 'Chefe%'").n, 0);
});

test('11. visões de mensagem trazem author_kind: humano, agente claude e agente external', async t => {
  const f = await fixture(t),
    claude = f.agent('Claude', { provider: 'claude' }),
    external = f.agent('Externo', { provider: 'external' });
  for (const agent of [claude, external]) f.store.setMember(f.admin, f.room.id, agent.id, 'speaker');
  const kinds = { [f.admin.id]: 'human', [claude.id]: 'agent', [external.id]: 'agent' };
  for (const author of [f.admin, claude, external])
    f.store.postMessage(author, f.room.id, { body: 'Mensagem de ' + author.name, request_key: randomUUID() });
  const check = (rows, label) => {
    const seen = rows.filter(m => m.author_id in kinds);
    assert(seen.length >= 3, label);
    for (const m of seen) assert.equal(m.author_kind, kinds[m.author_id], label + ' ' + m.author_id);
  };
  check(f.store.roomDetail(f.admin, f.room.id).messages, 'roomDetail');
  check(f.store.roomMessagesForExport(f.room.id), 'exportação');
  f.store.postMessage(f.admin, f.room.id, {
    body: 'Responda, por favor.',
    mentions: [claude.id],
    notify: 'mentioned',
    requires_response: true,
    request_key: randomUUID(),
  });
  check(f.store.claimTurn(claude, f.room.id).messages, 'contexto do claim_turn');
  for (const agent of [claude, external]) f.store.updatePrincipal(f.admin, agent.id, { can_contact: true });
  const human = f.store.sendDirectMessage(f.admin, { recipient_id: external.id, body: 'Oi', request_key: 'dm-1' });
  assert.equal(human.message.author_kind, 'human');
  const repeat = f.store.sendDirectMessage(f.admin, { recipient_id: external.id, body: 'Oi', request_key: 'dm-1' });
  assert.equal(repeat.message.author_kind, 'human');
  f.store.sendDirectMessage(external, { recipient_id: claude.id, body: 'Olá', request_key: 'dm-2' });
  f.store.sendDirectMessage(claude, { recipient_id: external.id, body: 'Olá de volta', request_key: 'dm-3' });
  assert.deepEqual(
    f.store.directMessages(external, { peer_id: f.admin.id }).messages.map(m => m.author_kind),
    ['human'],
  );
  assert.deepEqual(
    f.store
      .auditDirectMessages(f.admin, { participant_a: external.id, participant_b: claude.id })
      .messages.map(m => [m.author_id, m.author_kind]),
    [
      [external.id, 'agent'],
      [claude.id, 'agent'],
    ],
  );
});

test('12. request_join não revela nomes: homônimo e nome novo recebem a mesma resposta', async t => {
  const f = await fixture(t);
  // 'Chefe' é o administrador habilitado do fixture.
  const ask = (name, extra = {}) => {
    try {
      return { ok: f.store.requestJoin(randomBytes(32).toString('base64url'), { name, ...extra }, '192.0.2.9') };
    } catch (error) {
      return { status: error.status, message: error.message };
    }
  };
  const shape = ({ ok, ...error }) =>
    ok ? { ...ok, id: 'x', name: 'x', verification_code: 'x', expires_at: 'x' } : error;
  const [taken, fresh] = [ask('Chefe'), ask('Nome inexistente')];
  assert(taken.ok && fresh.ok, 'os dois pedidos ficam pendentes');
  assert.deepEqual(shape(taken), shape(fresh));
  // session_id reutilizado: a mesma recusa, com ou sem homônimo.
  const session = randomUUID();
  ask('Primeiro', { session_id: session });
  const [takenAgain, freshAgain] = [ask('chefe', { session_id: session }), ask('Outro novo', { session_id: session })];
  assert.deepEqual(takenAgain, { status: 409, message: 'Esta sessão já solicitou acesso.' });
  assert.deepEqual(freshAgain, takenAgain);
  // Nada além dos três pedidos aceitos foi gravado pelas sondas recusadas.
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM join_requests').n, 3);
  denied(
    () => f.store.decideJoin(f.admin, taken.ok.id, { action: 'approve' }),
    409,
    'Já existe participante com esse nome; recuse o pedido e peça um novo com outro nome.',
  );
  assert.equal(f.store.decideJoin(f.admin, fresh.ok.id, { action: 'approve' }).status, 'approved');
});
