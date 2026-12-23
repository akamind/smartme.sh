// Remoção de trecho pelo administrador (1.16; Próxima rodada, B09): só o administrador humano, com
// motivo; o trecho exato (ou a mensagem inteira) vira a marca em toda leitura; admin_audit sem texto
// livre; o resumo da conclusão recebe a mesma remoção; DMs pela auditoria; o texto removido some dos
// bytes da base e do WAL.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { DatabaseSync, backup } from 'node:sqlite';
import { Store, SCHEMA_VERSION } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { request } from './files-1-13-fixture.mjs';

const reason = 'Senha colada por engano';
// Marcas publicadas (CHANGELOG 1.16): quem lê a sala ou a conversa vê este texto no lugar do trecho.
const excerptMark = '[trecho removido pelo administrador]',
  messageMark = '[mensagem removida pelo administrador]';

async function fixture(t, { file = false } = {}) {
  const now = 1_800_000_000_000;
  const directory = await mkdtemp(join(tmpdir(), 'smartme-redaction-')),
    path = file ? join(directory, 'smartme.sqlite') : ':memory:',
    store = new Store(path, { clock: () => now, log: null });
  t.after(async () => {
    if (store.db.isOpen) store.close();
    await rm(directory, { recursive: true, force: true });
  });
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Chefe','human','admin','chefe',?)",
    now,
  );
  const admin = store.principal('admin'),
    made = name => store.createPrincipal(admin, { name, provider: 'codex' }),
    aa = made('Autora'),
    bb = made('Leitor');
  const a = store.authenticateToken(aa.token),
    b = store.authenticateToken(bb.token),
    observer = store.principal(
      store.createPrincipal(admin, { name: 'Observadora', kind: 'human', username: 'observadora' }, 'hash').participant
        .id,
    );
  for (const p of [a, b]) store.updatePrincipal(admin, p.id, { can_contact: true });
  const roomOf = title =>
    store.createRoom(admin, {
      title,
      objective: 'Remoção de trecho',
      participants: [a.id, b.id],
      participation_mode: 'open',
      limit_policy: 'time_only',
    });
  const room = roomOf('Vazamento'),
    other = roomOf('Outra sala');
  store.setMember(admin, room.id, observer.id, 'observer');
  const post = (body, who = a, extra = {}) =>
    store.postMessage(who, room.id, { body, request_key: randomUUID(), ...extra }).message;
  const row = id => store.get('SELECT * FROM messages WHERE id=?', id);
  const audits = action => store.adminAuditLog(admin).entries.filter(entry => entry.action === action);
  const handler = createHandler(store, {
    origin: 'https://smartme.example',
    publicDir: fileURLToPath(new URL('../public', import.meta.url)),
  });
  const session = (p, csrf = true) => {
    const opened = store.addSession(p);
    return { cookie: '__Host-smartme_session=' + opened.token, ...(csrf ? { 'x-csrf-token': opened.csrf } : {}) };
  };
  return { store, path, admin, a, b, observer, room, other, post, row, audits, handler, session, now: () => now };
}

test('remoção de trecho: só o administrador humano, entradas medidas e recusa sem ecoar o trecho', async t => {
  const f = await fixture(t),
    secret = 'S3gr3d0-' + randomUUID(),
    message = f.post(`a senha é ${secret}; repito: ${secret}`);
  for (const p of [f.a, f.observer])
    assert.throws(() => f.store.redactMessage(p, f.room.id, message.id, { reason, excerpt: secret }), {
      status: 403,
      message: 'Apenas o administrador pode realizar esta ação.',
    });
  for (const input of [{}, { reason: '   ' }, { reason: 'x'.repeat(301) }])
    assert.throws(() => f.store.redactMessage(f.admin, f.room.id, message.id, input), {
      status: 400,
      message: 'Motivo da remoção: informe entre 1 e 300 caracteres.',
    });
  assert.throws(() => f.store.redactMessage(f.admin, f.room.id, message.id, { reason, excerpt: ' abc ' }), {
    status: 400,
    message: 'Trecho a remover: informe entre 4 e 16000 caracteres.',
  });
  assert.throws(() => f.store.redactMessage(f.admin, f.room.id, message.id, { reason, extra: 1 }), {
    status: 400,
    message: 'Argumentos desconhecidos ou inválidos.',
  });
  for (const [roomId, id] of [
    [f.other.id, message.id],
    [f.room.id, message.id + 1000],
    [f.room.id, 0],
    [f.room.id, 1.5],
  ])
    assert.throws(() => f.store.redactMessage(f.admin, roomId, id, { reason }), {
      status: 404,
      message: 'Mensagem não encontrada.',
    });
  const missing = 'trecho-que-nao-existe-' + randomUUID();
  assert.throws(
    () => f.store.redactMessage(f.admin, f.room.id, message.id, { reason, excerpt: missing }),
    error =>
      error.status === 400 &&
      error.message === 'O trecho não aparece nesta mensagem. Copie-o exatamente como está.' &&
      !JSON.stringify(error).includes(missing),
  );
  // O motivo passa pela guarda de conteúdo; o trecho não (ele é o segredo).
  assert.throws(
    () => f.store.redactMessage(f.admin, f.room.id, message.id, { reason: 'ghp_' + 'A'.repeat(36), excerpt: secret }),
    { status: 400, code: 'secret_in_content' },
  );
  const untouched = f.row(message.id);
  assert.equal(untouched.body, message.body, 'nenhuma recusa muda a mensagem');
  assert.equal(untouched.redacted_at, null);
  assert.equal(f.audits('redact_message').length, 0);
});

test('remoção de trecho: toda ocorrência vira a marca, em toda leitura, com admin_audit sem texto livre', async t => {
  const f = await fixture(t),
    secret = 'S3gr3d0-' + randomUUID(),
    message = f.post(`a senha é ${secret}; repito: ${secret}`),
    events = () => f.store.all("SELECT room_id FROM events WHERE type='message_redacted'").map(e => e.room_id);
  const out = f.store.redactMessage(f.admin, f.room.id, message.id, { reason: `  ${reason}  `, excerpt: secret });
  const expected = `a senha é ${excerptMark}; repito: ${excerptMark}`;
  assert.equal(out.duplicate, false);
  assert.equal(out.occurrences, 2);
  assert.equal(out.storage_purged, true);
  assert.equal(out.message.body, expected);
  assert.equal(out.message.redacted_at, f.now());
  assert.equal(out.message.redaction_reason, reason);
  assert.equal('redacted_by' in out.message, false, 'quem removeu fica em admin_audit');
  assert.equal(f.row(message.id).redacted_by, f.admin.id);
  for (const p of [f.a, f.b, f.observer, f.admin]) {
    const shown = f.store.roomDetail(p, f.room.id).messages.find(m => m.id === message.id);
    assert.equal(shown.body, expected);
    assert.equal(shown.redaction_reason, reason);
  }
  assert.equal(
    f.store.roomMessagesForExport(f.room.id).find(m => m.body.includes(secret)),
    undefined,
  );
  const [audit] = f.audits('redact_message');
  assert.deepEqual(
    { target_type: audit.target_type, target_id: audit.target_id, room_id: audit.room_id, details: audit.details },
    {
      target_type: 'message',
      target_id: String(message.id),
      room_id: f.room.id,
      details: { scope: 'excerpt', occurrences: 2, author_id: f.a.id, summary_changed: false },
    },
  );
  assert(!JSON.stringify(audit).includes(secret) && !JSON.stringify(audit).includes(reason));
  assert.deepEqual(events(), [f.room.id], 'o painel relê a sala');
  // Mensagem sem remoção: os campos saem null.
  const plain = f.post('mensagem comum');
  assert.deepEqual(
    [plain.redacted_at, plain.redaction_reason],
    [null, null],
    'publicMessage espalha a linha: sem remoção, null',
  );
});

test('mensagem inteira: marca própria, repetição sem nova auditoria e resumo da conclusão', async t => {
  const f = await fixture(t),
    secret = 'S3gr3d0-' + randomUUID(),
    message = f.post(`token do banco: ${secret}`);
  const whole = f.store.redactMessage(f.admin, f.room.id, message.id, { reason });
  assert.equal(whole.message.body, messageMark);
  assert.equal(whole.occurrences, 1);
  const again = f.store.redactMessage(f.admin, f.room.id, message.id, { reason: 'outro motivo' });
  assert.equal(again.duplicate, true);
  assert.equal(again.storage_purged, null);
  assert.equal(f.row(message.id).redaction_reason, reason, 'repetir não troca o motivo');
  assert.equal(f.audits('redact_message').length, 1);
  assert.throws(() => f.store.redactMessage(f.admin, f.room.id, message.id, { reason, excerpt: secret }), {
    status: 400,
  });
  // Quem escreve a marca à mão não tem a mensagem tratada como removida.
  const imitation = f.post(messageMark);
  assert.equal(f.store.redactMessage(f.admin, f.room.id, imitation.id, { reason }).duplicate, false);

  const conclusion = f.post(`Conclusão: use ${secret} no deploy.`, f.admin, { kind: 'conclusion' });
  assert.equal(f.store.get('SELECT summary FROM rooms WHERE id=?', f.room.id).summary, conclusion.body);
  f.store.redactMessage(f.admin, f.room.id, conclusion.id, { reason, excerpt: secret });
  const summary = f.store.get('SELECT summary FROM rooms WHERE id=?', f.room.id).summary;
  assert.equal(summary, `Conclusão: use ${excerptMark} no deploy.`);
  assert.equal(f.audits('redact_message')[0].details.summary_changed, true);
  f.store.redactMessage(f.admin, f.room.id, conclusion.id, { reason });
  assert.equal(f.store.get('SELECT summary FROM rooms WHERE id=?', f.room.id).summary, messageMark);
});

test('DM: só o administrador humano; os dois lados leem a remoção; auditoria sem texto livre', async t => {
  const f = await fixture(t),
    secret = 'S3gr3d0-' + randomUUID(),
    { message } = f.store.sendDirectMessage(f.a, {
      recipient_id: f.b.id,
      body: `pra você: ${secret}`,
      request_key: randomUUID(),
    });
  for (const p of [f.a, f.b, f.observer])
    assert.throws(() => f.store.redactDirectMessage(p, message.id, { reason, excerpt: secret }), { status: 403 });
  assert.throws(() => f.store.redactDirectMessage(f.admin, message.id + 1000, { reason }), {
    status: 404,
    message: 'Mensagem direta não encontrada.',
  });
  const out = f.store.redactDirectMessage(f.admin, message.id, { reason, excerpt: secret });
  assert.equal(out.message.body, `pra você: ${excerptMark}`);
  assert.equal(out.message.redaction_reason, reason);
  for (const [who, peer] of [
    [f.a, f.b],
    [f.b, f.a],
  ]) {
    const [shown] = f.store.directMessages(who, { peer_id: peer.id }).messages;
    assert.equal(shown.body, `pra você: ${excerptMark}`);
    assert.equal(shown.redacted_at, f.now());
  }
  const [audit] = f.audits('redact_direct_message');
  assert.deepEqual(audit.details, { scope: 'excerpt', occurrences: 1, author_id: f.a.id, recipient_id: f.b.id });
  assert.equal(audit.room_id, null);
  assert(!JSON.stringify(audit).includes(secret) && !JSON.stringify(audit).includes(reason));
  assert.equal(
    f.store.get("SELECT COUNT(*) AS n FROM private_events WHERE type='direct_message'").n,
    1,
    'a remoção não avisa como mensagem nova',
  );
});

test('HTTP: sessão do administrador com CSRF, chaves fechadas e rotas da sala e da DM', async t => {
  const f = await fixture(t),
    secret = 'S3gr3d0-' + randomUUID(),
    message = f.post(`chave ${secret}`),
    path = `/api/rooms/${f.room.id}/messages/${message.id}/redact`;
  const post = (headers, data, target = path) => request(f.handler, target, { method: 'POST', headers, data });
  assert.equal((await post(f.session(f.admin, false), { reason, excerpt: secret })).status, 403, 'sem CSRF');
  assert.equal((await post(f.session(f.observer), { reason, excerpt: secret })).status, 403);
  assert.equal((await post({ authorization: 'Bearer x' }, { reason })).status, 401);
  assert.equal((await post(f.session(f.admin), { reason, excerpt: secret, room_id: f.room.id })).status, 400);
  assert.equal(f.row(message.id).redacted_at, null);
  const ok = await post(f.session(f.admin), { reason, excerpt: secret });
  assert.equal(ok.status, 200);
  assert.equal(ok.json().message.body, `chave ${excerptMark}`);
  assert.equal((await post(f.session(f.admin), { reason }, `/api/rooms/${f.room.id}/messages/abc/redact`)).status, 404);

  const { message: direct } = f.store.sendDirectMessage(f.a, {
    recipient_id: f.b.id,
    body: `direta ${secret}`,
    request_key: randomUUID(),
  });
  const directPath = `/api/audit/direct/messages/${direct.id}/redact`;
  assert.equal((await post(f.session(f.observer), { reason }, directPath)).status, 403);
  const done = await post(f.session(f.admin), { reason, excerpt: secret }, directPath);
  assert.equal(done.status, 200);
  assert.equal(done.json().message.body, `direta ${excerptMark}`);
});

test('o texto removido sai dos bytes da base e do WAL (secure_delete e checkpoint TRUNCATE)', async t => {
  const f = await fixture(t, { file: true }),
    secret = 'ZQX-segredo-' + randomUUID(),
    longSecret = 'ZQY-longo-' + randomUUID(),
    short = f.post(`curta ${secret} fim`),
    // Mais de uma página: o corpo vai para páginas de transbordo.
    long = f.post('x'.repeat(6000) + ` ${longSecret} ` + 'y'.repeat(6000));
  const bytes = async () => {
    const parts = [await readFile(f.path)];
    try {
      parts.push(await readFile(f.path + '-wal'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return Buffer.concat(parts);
  };
  f.store.get('PRAGMA wal_checkpoint(TRUNCATE)');
  const before = await bytes();
  assert(before.includes(secret) && before.includes(longSecret), 'o teste enxerga o texto antes da remoção');
  assert.equal(f.store.redactMessage(f.admin, f.room.id, short.id, { reason, excerpt: secret }).storage_purged, true);
  assert.equal(
    f.store.redactMessage(f.admin, f.room.id, long.id, { reason, excerpt: longSecret }).storage_purged,
    true,
  );
  const after = await bytes();
  assert(!after.includes(secret), 'o trecho curto sumiu da base e do WAL');
  assert(!after.includes(longSecret), 'o trecho em página de transbordo sumiu da base e do WAL');
  assert.equal(f.store.get('PRAGMA secure_delete').secure_delete, 1, 'secure_delete fica ligado na conexão do Store');
});

test('passo 12: base 11 (sem as colunas) sobe para 12 sem mudar as linhas; mensagens antigas sem remoção', async t => {
  const f = await fixture(t, { file: true }),
    message = f.post('mensagem de antes da 1.16'),
    { message: direct } = f.store.sendDirectMessage(f.a, {
      recipient_id: f.b.id,
      body: 'direta de antes',
      request_key: randomUUID(),
    });
  f.store.close();
  const old = new DatabaseSync(f.path);
  for (const table of ['messages', 'direct_messages'])
    for (const column of ['redacted_at', 'redacted_by', 'redaction_reason'])
      old.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  old.exec('PRAGMA user_version=11');
  old.close();
  const logs = [],
    store = new Store(f.path, { clock: f.now, log: entry => logs.push(entry) });
  t.after(() => store.close());
  assert.equal(SCHEMA_VERSION, 12);
  assert.equal(store.schemaVersion(), 12);
  assert.deepEqual(
    logs.map(({ ms: _ms, ...entry }) => entry),
    [{ level: 'info', message: 'schema_migrated', from: 11, to: 12, healed: false }],
  );
  const row = store.get('SELECT * FROM messages WHERE id=?', message.id),
    dm = store.get('SELECT * FROM direct_messages WHERE id=?', direct.id);
  assert.equal(row.body, 'mensagem de antes da 1.16');
  assert.deepEqual([row.redacted_at, row.redacted_by, row.redaction_reason], [null, null, null]);
  assert.deepEqual([dm.body, dm.redacted_at], ['direta de antes', null]);
});

const storageBytes = async path => {
  const parts = [await readFile(path)];
  try {
    parts.push(await readFile(path + '-wal'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return Buffer.concat(parts);
};

test('o texto removido também some do espaço livre: resumo realocado e backup feito depois', async t => {
  const f = await fixture(t, { file: true }),
    secret = 'ZQW-resumo-' + randomUUID();
  // A primeira conclusão vira o resumo; a segunda, mais curta, o substitui e a linha da sala é
  // realocada. Sem secure_delete permanente, a célula antiga (com o segredo) fica no espaço livre.
  const first = f.post(`Conclusão: use ${secret} no deploy. ` + 'z'.repeat(300), f.admin, { kind: 'conclusion' });
  f.post('Conclusão curta.', f.admin, { kind: 'conclusion' });
  f.store.get('PRAGMA wal_checkpoint(TRUNCATE)');
  assert.equal(f.store.redactMessage(f.admin, f.room.id, first.id, { reason }).storage_purged, true);
  assert(!(await storageBytes(f.path)).includes(secret), 'nem a base nem o WAL guardam o segredo');
  const copy = f.path + '.backup';
  await backup(f.store.db, copy);
  assert(!(await readFile(copy)).includes(secret), 'o backup feito depois da remoção não guarda o segredo');
});

test('passo 12: VACUUM único limpa o resíduo que versões anteriores deixaram no espaço livre', async t => {
  const f = await fixture(t, { file: true }),
    secret = 'ZQV-residuo-' + randomUUID(),
    message = f.post('mensagem que fica');
  f.store.close();
  const old = new DatabaseSync(f.path);
  old.exec('PRAGMA secure_delete=0');
  old.prepare('UPDATE messages SET body=? WHERE id=?').run(`antiga ${secret} ` + 'w'.repeat(5000), message.id);
  old.prepare('UPDATE messages SET body=? WHERE id=?').run('mensagem que fica', message.id);
  for (const table of ['messages', 'direct_messages'])
    for (const column of ['redacted_at', 'redacted_by', 'redaction_reason'])
      old.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  old.exec('PRAGMA user_version=11');
  old.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  old.close();
  assert((await storageBytes(f.path)).includes(secret), 'o teste enxerga o resíduo antes da migração');
  const store = new Store(f.path, { clock: f.now, log: null });
  t.after(() => store.close());
  assert.equal(store.schemaVersion(), 12);
  assert(!(await storageBytes(f.path)).includes(secret), 'a migração para 12 zera o espaço livre');
  assert.equal(store.get('SELECT body FROM messages WHERE id=?', message.id).body, 'mensagem que fica');
});

test('a remoção apaga a impressão digital do corpo original; o reenvio ainda devolve a mensagem removida', async t => {
  const f = await fixture(t),
    secret = 'S3gr3d0-' + randomUUID(),
    key = randomUUID(),
    body = `senha do banco: ${secret}`,
    message = f.store.postMessage(f.a, f.room.id, { body, request_key: key }).message;
  const fingerprintBefore = f.row(message.id).fingerprint;
  f.store.redactMessage(f.admin, f.room.id, message.id, { reason, excerpt: secret });
  assert.notEqual(f.row(message.id).fingerprint, fingerprintBefore, 'o hash do corpo original não sobrevive');
  const again = f.store.postMessage(f.a, f.room.id, { body, request_key: key });
  assert.equal(again.duplicate, true);
  assert.equal(again.message.body, `senha do banco: ${excerptMark}`);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM messages WHERE request_key=?', key).n, 1);

  const directKey = randomUUID(),
    directBody = `direta ${secret}`,
    { message: direct } = f.store.sendDirectMessage(f.a, {
      recipient_id: f.b.id,
      body: directBody,
      request_key: directKey,
    });
  const directBefore = f.store.get('SELECT fingerprint FROM direct_messages WHERE id=?', direct.id).fingerprint;
  f.store.redactDirectMessage(f.admin, direct.id, { reason, excerpt: secret });
  assert.notEqual(
    f.store.get('SELECT fingerprint FROM direct_messages WHERE id=?', direct.id).fingerprint,
    directBefore,
  );
  const directAgain = f.store.sendDirectMessage(f.a, {
    recipient_id: f.b.id,
    body: directBody,
    request_key: directKey,
  });
  assert.equal(directAgain.duplicate, true);
  assert.equal(directAgain.message.body, `direta ${excerptMark}`);
});

test('limpeza do arquivo com leitor aberto: não espera, fica pendente e a manutenção conclui', async t => {
  const f = await fixture(t, { file: true }),
    secret = 'ZQU-pendente-' + randomUUID(),
    message = f.post(`chave ${secret}`);
  f.store.get('PRAGMA wal_checkpoint(TRUNCATE)');
  f.post('outra mensagem, para o WAL ter quadros');
  const reader = new DatabaseSync(f.path);
  t.after(() => reader.isOpen && reader.close());
  reader.exec('BEGIN');
  reader.prepare('SELECT COUNT(*) FROM messages').get();
  const started = performance.now(),
    out = f.store.redactMessage(f.admin, f.room.id, message.id, { reason, excerpt: secret });
  assert(performance.now() - started < 1000, 'o serviço não espera o leitor');
  assert.equal(out.storage_purged, false);
  assert.equal(f.store.retryStoragePurge(), false, 'com o leitor aberto, continua pendente');
  reader.exec('COMMIT');
  reader.close();
  assert.equal(f.store.retryStoragePurge(), true);
  assert.equal(f.store.retryStoragePurge(), null, 'sem pendência, a manutenção não faz checkpoint');
  assert(!(await storageBytes(f.path)).includes(secret));
});

test('remoção que faria a mensagem passar do limite é recusada; a mensagem inteira continua possível', async t => {
  const f = await fixture(t),
    message = f.post('abcd'.repeat(4000));
  assert.throws(() => f.store.redactMessage(f.admin, f.room.id, message.id, { reason, excerpt: 'abcd' }), {
    status: 400,
    message: /passaria de 16000 caracteres/u,
  });
  assert.equal(f.row(message.id).redacted_at, null);
  assert.equal(f.store.redactMessage(f.admin, f.room.id, message.id, { reason }).message.body, messageMark);
});

test('o resumo é a cópia da conclusão que o originou: a remoção em outra mensagem não o desliga dela', async t => {
  const f = await fixture(t),
    summary = () => f.store.get('SELECT summary FROM rooms WHERE id=?', f.room.id).summary;
  const conclusion = f.post('Rascunho provisório - Material Alfa', f.admin, { kind: 'conclusion' }),
    other = f.post('Rascunho provisório - Material Beta');
  f.store.redactMessage(f.admin, f.room.id, other.id, { reason, excerpt: 'Rascunho provisório' });
  assert.equal(summary(), conclusion.body, 'a conclusão ainda mostra o trecho');
  // Remover a conclusão inteira tira o texto do resumo e do contexto de uma execução nova.
  f.store.redactMessage(f.admin, f.room.id, conclusion.id, { reason });
  assert.equal(summary(), messageMark);
  f.post('Próximo passo?', f.admin, { requires_response: true, mentions: [f.a.id] });
  assert.equal(JSON.stringify(f.store.claimTurn(f.a, f.room.id)).includes('Material Alfa'), false);
  // Uma conclusão nova toma o resumo; remover a antiga de novo não o altera.
  const next = f.post('Conclusão revisada', f.admin, { kind: 'conclusion' });
  f.store.redactMessage(f.admin, f.room.id, other.id, { reason });
  assert.equal(summary(), next.body);
});

test('mensagens de texto idêntico: o resumo continua igual a uma conclusão visível, em qualquer ordem', async t => {
  const f = await fixture(t),
    summary = () => f.store.get('SELECT summary FROM rooms WHERE id=?', f.room.id).summary,
    remove = (message, excerpt) => f.store.redactMessage(f.admin, f.room.id, message.id, { reason, excerpt }),
    text = 'Rascunho provisório - Material Alfa';
  // Uma mensagem comum igual à conclusão não é a origem do resumo.
  const conclusion = f.post(text, f.admin, { kind: 'conclusion' }),
    twin = f.post(text);
  remove(twin, 'Rascunho provisório');
  assert.equal(summary(), text);
  remove(conclusion);
  assert.equal(summary(), messageMark);
  // Duas conclusões iguais: o texto só fica no resumo enquanto uma delas ainda o mostra.
  const first = f.post(text, f.admin, { kind: 'conclusion' }),
    second = f.post(text, f.admin, { kind: 'conclusion' });
  remove(first, 'Rascunho provisório');
  remove(second);
  assert.equal(summary(), f.row(first.id).body);
  remove(first);
  assert.equal(summary(), messageMark);
});

test('resumo de versão anterior que já não corresponde a nenhuma conclusão sai da sala ao abrir a base', async t => {
  const f = await fixture(t, { file: true });
  const conclusion = f.post('Rascunho provisório - Material Alfa', f.admin, { kind: 'conclusion' });
  f.store.postMessage(f.admin, f.other.id, { body: 'Tudo certo', kind: 'conclusion', request_key: randomUUID() });
  f.store.redactMessage(f.admin, f.room.id, conclusion.id, { reason });
  // Estado que a troca de trechos entre mensagens deixava: o resumo guarda texto já removido.
  f.store.run('UPDATE rooms SET summary=? WHERE id=?', `${excerptMark} - Material Alfa`, f.room.id);
  f.store.close();
  const reopened = new Store(f.path, { clock: f.now, log: null });
  t.after(() => reopened.close());
  const summary = id => reopened.get('SELECT summary FROM rooms WHERE id=?', id).summary;
  assert.equal(summary(f.room.id), '');
  assert.equal(summary(f.other.id), 'Tudo certo', 'o resumo que confere com a conclusão fica');
});
