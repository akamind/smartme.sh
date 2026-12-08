// Guarda de conteúdo e pedidos de acesso depois do gate da 1.13.
// - M1: o segredo de um pedido de adesão ou de conexão é escolhido pelo cliente. O pedido com segredo
//   de texto comum (separador, SHA-256 em hexadecimal, repetição) é recusado: um anônimo não faz mais
//   o servidor recusar um separador de markdown.
// - I3: invisíveis ignoráveis (U+034F, seletores de variação, preenchedores Hangul), "\n" escrito
//   como em JSON e %0A no meio da credencial também são removidos; o base64 colado a outros
//   caracteres do alfabeto é lido nos quatro alinhamentos.
// - M1: o pedido de conexão pendente só casa com a sequência inteira e forte, nunca por janela de 43, e
//   a recusa não manda trocar credencial.
// - 1.13.1: o pedido de adesão pendente sai da guarda; a recusa de segredo fraco na
//   adesão continua, e a credencial aprovada continua recusada.
// - I2: a conferência vai pelo índice, sem ler as tabelas de credenciais; só com mais candidatas que
//   credenciais guardadas uma leitura única monta o conjunto. As duas consultas têm as mesmas
//   condições (listen vencida e conexão revogada passam nos dois caminhos).
// - L2 e DOC-05: nome e versão de arquivo (antes de reservar a cota) e nota de convite passam pela
//   guarda.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Store, secret } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';
import { weakCredential, weakJoinCredentialMessage } from '../src/credentials.mjs';
import { newCredential } from '../connector/core.mjs';
import { discoveryManifest } from '../src/discovery.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)),
  ORIGIN = 'https://smartme.example.test';
const LIVE =
  'O texto contém uma credencial do smartme.sh. Remova-a antes de enviar e peça ao administrador a troca dessa credencial.';
const sha256Hex = text => createHash('sha256').update(text).digest('hex');

async function fixture(t) {
  const now = 1_000_000;
  const dir = mkdtempSync(join(tmpdir(), 'smartme-guard-pending-')),
    store = new Store(':memory:', { clock: () => now, log: null });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", now);
  const admin = store.principal('admin'),
    made = store.createPrincipal(admin, { name: 'Autor', session_id: randomUUID() }),
    peer = store.authenticateToken(store.createPrincipal(admin, { name: 'Par', session_id: randomUUID() }).token);
  store.updatePrincipal(admin, made.participant.id, { can_create_rooms: true, allowed_invites: [peer.id] });
  const author = store.authenticateToken(made.token);
  const durable = store.createPrincipal(admin, { name: 'Permanente', identity_mode: 'durable' }).participant;
  const free = store.createRoom(admin, {
    title: 'Guarda',
    objective: 'Pedidos pendentes',
    participation_mode: 'open',
    limit_policy: 'time_only',
    participants: [author.id, peer.id, durable.id],
  });
  const files = await createRoomFileService(store, { rootDir: join(dir, 'files') });
  store.fileService = files;
  const post = body => store.postMessage(author, free.id, { body, request_key: randomUUID() });
  const connectionRequest = token =>
    store.requestConnection(token, { principal_id: durable.id, session_id: randomUUID(), client_kind: 'codex' });
  return { store, admin, author, peer, durable, token: made.token, free, files, post, connectionRequest };
}
function refused(fn, message) {
  assert.throws(fn, error => {
    assert.deepEqual([error.status, error.code, error.message], [400, 'credential_in_content', message]);
    return true;
  });
}
async function serve(t, store) {
  const server = createServer(
    createHandler(store, { origin: ORIGIN, publicDir: join(root, 'public'), secureCookies: false }),
  );
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return (token, body) =>
    fetch(`http://127.0.0.1:${server.address().port}/api/join`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(async response => ({ status: response.status, json: await response.json() }));
}
const separators = [
  '-'.repeat(60),
  '| Coluna | Valor |\n|' + '-'.repeat(24) + '|' + '-'.repeat(24) + '|\n| a | b |',
  'Antes\n\n' + '-'.repeat(43) + '\n\nDepois',
  '_'.repeat(80),
];

test('M1: /api/join anônimo com "-" × 43 é recusado e o separador de markdown continua passando', async t => {
  const f = await fixture(t);
  const join = await serve(t, f.store);
  for (const text of separators) assert.equal(f.post(text).duplicate, false);
  for (const token of ['-'.repeat(43), '_'.repeat(43), '-'.repeat(100)]) {
    const out = await join(token, { name: 'Bloqueio' });
    assert.deepEqual([out.status, out.json.error], [400, weakJoinCredentialMessage], token);
    // A recusa diz que é a adesão, não a conexão.
    assert.match(out.json.error, /^Credencial de adesão fraca\. /);
  }
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM join_requests').n, 0);
  for (const text of separators) assert.equal(f.post(text).duplicate, false);
  // O conector real passa no mesmo caminho.
  const accepted = await join(newCredential(), { name: 'Conector' });
  assert.equal(accepted.status, 202);
});

test('M1: SHA-256 em hexadecimal, repetição e poucos símbolos são recusados na adesão e na conexão', async t => {
  const f = await fixture(t);
  const hex = sha256Hex('smartme');
  const weak = [
    hex,
    hex.toUpperCase(),
    hex.slice(0, 43),
    'ab'.repeat(30),
    'abcdefghijklmno'.repeat(3),
    secret().slice(0, 30) + 'x'.repeat(13),
  ];
  for (const token of weak) {
    assert.equal(weakCredential(token), true, token);
    assert.throws(() => f.store.requestJoin(token, { name: 'Fraco' }, '192.0.2.9'), {
      status: 400,
      message: weakJoinCredentialMessage,
    });
    assert.throws(() => f.connectionRequest(token), {
      status: 400,
      message: /^Credencial de conexão fraca\. Gere um segredo aleatório de 32 bytes em base64url\.$/,
    });
  }
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM join_requests').n, 0);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM connection_requests').n, 0);
  // No limite: 16 símbolos distintos e 8 repetições seguidas ainda passam.
  assert.equal(weakCredential('abcdefghijklmnoP' + 'q'.repeat(8) + 'rstuvwxyzABCDEFGHIJ'), false);
  assert.equal(weakCredential('abcdefghijklmnoP' + 'q'.repeat(9) + 'rstuvwxyzABCDEFGHI'), true);
  assert.equal(weakCredential('abcdefghijklmn' + '-'.repeat(29)), true);
  // A consulta do estado não confere: só lê o pedido gravado.
  const token = newCredential();
  f.store.requestJoin(token, { name: 'Forte' }, '192.0.2.9');
  assert.equal(f.store.joinStatus(token).status, 'pending');
});

test('M1: o segredo do conector (32 bytes em base64url) praticamente nunca é recusado', () => {
  // Cota superior da chance de recusa de um segredo de 43 caracteres. Os 42 primeiros são uniformes
  // e independentes sobre 64 símbolos; o 43º só tem 4 bits livres (16 símbolos possíveis).
  // - menos de 16 símbolos distintos: P(distintos ≤ 15 entre os 42 primeiros), exata pela
  //   ocupação (programação dinâmica abaixo) = 2,210e-13;
  // - só hexadecimal: P(os 42 primeiros entre 22 símbolos) = (22/64)^42 = 3,3e-20;
  // - 9 ou mais iguais seguidos: no máximo 35 posições de início × 64^-8 = 1,243e-13.
  // Soma: 3,45e-13, abaixo do alvo de 1e-12.
  let ways = Array(65).fill(0n);
  ways[0] = 1n;
  for (let draw = 0; draw < 42; draw++) {
    const next = Array(65).fill(0n);
    for (let seen = 0; seen <= 64; seen++) {
      next[seen] += ways[seen] * BigInt(seen);
      if (seen < 64) next[seen + 1] += ways[seen] * BigInt(64 - seen);
    }
    ways = next;
  }
  const few = ways.slice(0, 16).reduce((sum, count) => sum + count, 0n);
  const fewDistinct = Number((few * 10n ** 30n) / 64n ** 42n) / 1e30,
    onlyHex = (22 / 64) ** 42,
    longRun = (43 - 9 + 1) * 64 ** -8,
    total = fewDistinct + onlyHex + longRun;
  assert(Math.abs(fewDistinct - 2.21e-13) < 0.001e-13, String(fewDistinct));
  assert(Math.abs(total - 3.45e-13) < 0.01e-13, String(total));
  assert(total < 1e-12);
  // E na prática: 100 mil segredos gerados pelo conector, nenhum recusado.
  let rejected = 0;
  for (let i = 0; i < 100_000; i++) {
    const token = newCredential();
    assert.equal(token.length, 43);
    if (weakCredential(token)) rejected++;
  }
  assert.equal(rejected, 0);
});

test('I3: invisíveis ignoráveis, "\\n" de JSON e %0A no meio da credencial são removidos', async t => {
  const f = await fixture(t);
  const token = f.token,
    half = token.length >> 1,
    split = middle => token.slice(0, half) + middle + token.slice(half);
  const variants = {
    combiningGraphemeJoiner: split('͏'),
    variationSelector1: split('︀'),
    variationSelector16: split('️'),
    hangulFiller: split('ㅤ'),
    hangulChoseongFiller: split('ᅟ'),
    hangulJungseongFiller: split('ᅠ'),
    halfwidthHangulFiller: split('ﾠ'),
    jsonNewline: JSON.stringify({ token: split('\n') }),
    jsonCrlf: JSON.stringify({ token: split('\r\n') }),
    percentNewline: 'https://smartme.example/?t=' + split('%0A'),
    percentCrlf: split('%0D%0A'),
  };
  for (const [name, text] of Object.entries(variants))
    assert.throws(() => f.post('Veja: ' + text), { status: 400, code: 'credential_in_content' }, name);
  // Limite que continua: espaço visível no meio não é juntado.
  assert.equal(f.post(split(' ')).duplicate, false);
});

test('I3: base64 da credencial colado a outros caracteres do alfabeto é decodificado em qualquer alinhamento', async t => {
  const f = await fixture(t);
  const encoded = Buffer.from(f.token).toString('base64'),
    bare = encoded.replace(/=+$/, '');
  const glued = {
    alinhado: encoded,
    umAntes: 'a' + encoded,
    doisAntes: 'ab' + encoded,
    tresAntes: 'abc' + encoded,
    depois: bare + 'xyz',
    antesEDepois: 'ab' + bare + 'Qz9',
    urlsafe: '_-' + Buffer.from(f.token).toString('base64url'),
  };
  for (const [name, text] of Object.entries(glued))
    assert.throws(
      () => f.post('Anexo: ' + text + ' fim'),
      { status: 400, code: 'credential_in_content', message: LIVE },
      name,
    );
  // O mesmo bloco com outra credencial (que não existe) continua passando.
  assert.equal(f.post('abc' + Buffer.from(newCredential()).toString('base64')).duplicate, false);
});

// 1.23: o pedido de conexão pendente não reserva mais o segredo; o texto
// passa e o pedido vence na hora, como a adesão desde a 1.13.1.
test('M1: segredo de pedido de conexão pendente num texto: passa e o pedido vence', async t => {
  const f = await fixture(t);
  const token = newCredential();
  f.connectionRequest(token);
  const state = () => f.store.get('SELECT state FROM connection_requests WHERE token_hash=?', sha256Hex(token)).state;
  assert.equal(state(), 'pending');
  assert.equal(f.post('Pedido: ' + token + '.').duplicate, false);
  assert.equal(state(), 'expired', 'segredo exposto: o pedido vence');
  // Colado a outro texto também conta (janela de 43), e um segredo fraco nunca casa.
  const glued = newCredential();
  f.connectionRequest(glued);
  assert.equal(f.post('smartme_' + glued).duplicate, false);
  assert.equal(
    f.store.get('SELECT state FROM connection_requests WHERE token_hash=?', sha256Hex(glued)).state,
    'expired',
  );
  // A credencial vigente continua casando por janela e com a mensagem de troca.
  refused(() => f.post('smartme_' + f.token), LIVE);
  // Pedido pendente gravado antes da regra, com segredo fraco: não reserva o separador (o de adesão
  // nem é mais conferido).
  for (const [table, token] of [
    ['join_requests', '-'.repeat(43)],
    ['connection_requests', '_'.repeat(80)],
  ]) {
    if (table === 'join_requests')
      f.store.run(
        `INSERT INTO join_requests(id,token_hash,verification_code,name,provider,client_kind,server_name,server_ip,connected_ip,state,created_at,expires_at)
        VALUES(?,?,?,?,'external','other','','','','pending',?,?)`,
        randomUUID(),
        sha256Hex(token),
        'AAAAA-' + table.length,
        'Antigo',
        f.store.clock(),
        f.store.clock() + 86_400_000,
      );
    else
      f.store.run(
        `INSERT INTO connection_requests(id,principal_id,token_hash,verification_code,session_id,client_kind,server_name,server_ip,connected_ip,project_path,profile_label,state,fingerprint,created_at,expires_at)
        VALUES(?,?,?,?,?,'codex','','','','','','pending','x',?,?)`,
        randomUUID(),
        f.durable.id,
        sha256Hex(token),
        'BBBBB-' + table.length,
        randomUUID(),
        f.store.clock(),
        f.store.clock() + 86_400_000,
      );
    assert.equal(f.post(token).duplicate, false);
  }
  for (const text of separators) assert.equal(f.post(text).duplicate, false);
});

test('I2: com menos candidatas que credenciais a guarda consulta pelo índice; com mais, o resultado é o mesmo', async t => {
  const f = await fixture(t);
  const request = newCredential();
  f.connectionRequest(request);
  f.store.decideConnectionRequest(f.admin, f.store.listConnectionRequests(f.admin)[0].id, {
    action: 'approve',
    rooms: [{ room_id: f.free.id, role: 'speaker' }],
  });
  const control = f.store.authenticateToken(request),
    listen = f.store.issueListenCredential(control).token;
  // Mais credenciais guardadas que candidatas: o caminho é o índice.
  for (let i = 0; i < 100; i++)
    f.store.run(
      "INSERT INTO principals(id,name,kind,role,created_at,token_hash) VALUES(?,?,'agent','member',1,?)",
      'extra-' + i,
      'Extra ' + i,
      sha256Hex(randomUUID()),
    );
  const seen = [],
    statement = f.store.statement.bind(f.store);
  t.mock.method(f.store, 'statement', sql => {
    seen.push(sql);
    return statement(sql);
  });
  // Poucas candidatas: um SHA-256 em hexadecimal e uma sequência aleatória.
  assert.equal(f.post(sha256Hex('x') + ' e ' + newCredential()).duplicate, false);
  // Todo passo numa tabela de credenciais é busca pela igualdade do hash (nem SCAN nem faixa). A
  // exceção é a leitura dos hashes de pedido pendente no prazo (adesão desde a SEG-1131-02, conexão desde a
  // 1.23): vai pelo índice de estado e prazo de cada tabela, sem ler os pedidos decididos ou vencidos.
  const credentialTables = /\b(principals|principal_connections|join_requests|connection_requests)\b/,
    byHash = /^SEARCH \w+ USING (COVERING )?INDEX \w+ \((token_hash|control_hash|listen_hash)=\?\)$/,
    pendingRead = table =>
      new RegExp(`^SEARCH ${table} USING INDEX ${table}_expiry \\(state=\\? AND expires_at>\\?\\)$`),
    expected = sql => {
      const pending = /^SELECT token_hash AS h FROM (join_requests|connection_requests) WHERE state='pending'/.exec(
        sql,
      );
      return pending ? pendingRead(pending[1]) : byHash;
    };
  const plans = [...new Set(seen)]
    .filter(sql => /token_hash|control_hash|listen_hash/.test(sql))
    .map(sql => ({
      sql,
      plan: f.store.db
        .prepare('EXPLAIN QUERY PLAN ' + sql)
        .all()
        .map(row => row.detail),
    }));
  assert(plans.length > 0);
  for (const { sql, plan } of plans)
    for (const step of plan.filter(step => credentialTables.test(step))) assert.match(step, expected(sql), sql);
  t.mock.restoreAll();
  // Os dois caminhos recusam as mesmas credenciais vigentes e deixam passar as mesmas que não valem
  // mais: texto curto (índice) e texto com mais candidatas que credenciais guardadas (leitura única,
  // cerca de 2100 candidatas contra pouco mais de 100 credenciais).
  const noise = randomBytes(1600).toString('base64url');
  const bothPaths = credential => ['Curto: ' + credential, noise + ' ' + credential];
  for (const credential of [f.token, request, listen])
    for (const text of bothPaths(credential)) refused(() => f.post(text), LIVE);
  assert.equal(f.post(noise + ' ' + newCredential()).duplicate, false);
  // listen vencida: passa nos dois caminhos; a control da mesma conexão continua recusada.
  f.store.run(
    'UPDATE principal_connections SET listen_expires_at=? WHERE id=?',
    f.store.clock(),
    control.connection_id,
  );
  for (const text of bothPaths(listen)) assert.equal(f.post(text).duplicate, false);
  for (const text of bothPaths(request)) refused(() => f.post(text), LIVE);
  // Conexão revogada: a control também passa nos dois caminhos.
  f.store.run("UPDATE principal_connections SET state='revoked' WHERE id=?", control.connection_id);
  for (const text of bothPaths(request)) assert.equal(f.post(text).duplicate, false);
});

test('I2: o custo acompanha as candidatas, não as credenciais guardadas', async t => {
  const f = await fixture(t);
  // 3000 identidades guardadas e um texto com cerca de 2000 candidatas (sequência de base64url).
  const insert = f.store.db.prepare(
    "INSERT INTO principals(id,name,kind,role,created_at,token_hash) VALUES(?,?,'agent','member',1,?)",
  );
  for (let i = 0; i < 3000; i++) insert.run('extra-' + i, 'Extra ' + i, sha256Hex(randomUUID()));
  const noise = randomBytes(1530).toString('base64url');
  let rowsRead = 0;
  const all = f.store.all.bind(f.store);
  t.mock.method(f.store, 'all', (sql, ...args) => {
    const rows = all(sql, ...args);
    if (/token_hash|control_hash|listen_hash/.test(sql)) rowsRead += rows.length;
    return rows;
  });
  assert.equal(f.post(noise).duplicate, false);
  refused(() => f.post(noise + ' ' + f.token), LIVE);
  assert.equal(rowsRead, 0, 'nenhuma leitura das credenciais guardadas');
  // Com adesões pendentes no prazo (SEG-1131-02), a guarda lê só os hashes delas, não as identidades
  // guardadas nem os pedidos vencidos.
  for (const name of ['Pendente A', 'Pendente B', 'Vencida'])
    f.store.requestJoin(newCredential(), { name }, '192.0.2.7');
  f.store.run("UPDATE join_requests SET expires_at=? WHERE name='Vencida'", f.store.clock());
  assert.equal(f.post(randomBytes(1530).toString('base64url')).duplicate, false);
  assert.equal(rowsRead, 2, 'só os hashes das adesões pendentes no prazo');
});

test('L2 e DOC-05: nome e versão de arquivo e nota de convite passam pela guarda', async t => {
  const f = await fixture(t);
  const uploads = () => f.store.get('SELECT COUNT(*) AS n FROM room_uploads').n;
  const begin = extra =>
    f.files.beginUpload(f.author, {
      room_id: f.free.id,
      name: 'relatorio.txt',
      size_bytes: 10,
      sha256: sha256Hex('x'),
      request_key: randomUUID(),
      ...extra,
    });
  for (const extra of [{ name: 'arq-' + f.token + '.txt' }, { version: 'v-' + f.token }])
    refused(() => begin(extra), LIVE);
  assert.equal(uploads(), 0, 'a recusa vem antes de reservar a cota');
  assert.equal(begin({ name: 'relatorio-final.txt', version: 'v2-' + sha256Hex('y') }).duplicate, false);
  assert.equal(uploads(), 1);
  // Nota de convite: recusada com a credencial; sem ela, o convite sai.
  const room = f.store.createRoom(f.author, { title: 'Convites', objective: 'Nota', participation_mode: 'open' });
  const invite = note =>
    f.store.inviteToRoom(f.author, {
      room_id: room.id,
      recipient_id: f.peer.id,
      role: 'speaker',
      note,
      request_key: randomUUID(),
    });
  refused(() => invite('Use esta credencial: ' + f.token), LIVE);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM room_invitations').n, 0);
  assert.equal(invite('Vamos comparar as alternativas desta semana.').duplicate, false);
});

// SEG-1131-02: o texto com o segredo de uma adesão pendente passa (a adesão não reserva o segredo), mas
// a aprovação ativaria uma credencial que já está no histórico. O pedido vence na hora em que o texto é
// aceito; a aprovação recusa, e o cliente faz um pedido novo.
test('1.13.1: segredo de adesão pendente num texto aceito vence o pedido; a aprovação recusa', async t => {
  const f = await fixture(t);
  const join = await serve(t, f.store);
  const exposed = newCredential(),
    kept = newCredential(),
    weakRun = 'a1'.repeat(30);
  for (const [token, name] of [
    [exposed, 'Exposta'],
    [kept, 'Guardada'],
  ])
    assert.equal((await join(token, { name })).status, 202);
  const request = name => f.store.get('SELECT * FROM join_requests WHERE name=?', name);
  const events = () => f.store.get("SELECT COUNT(*) AS n FROM events WHERE type='join_requests'").n;
  // Texto sem o segredo, ou com só um trecho dele: nada muda.
  const before = events();
  assert.equal(f.post('Sem segredo: ' + weakRun + ' ' + exposed.slice(1)).duplicate, false);
  assert.deepEqual([request('Exposta').state, events()], ['pending', before]);
  // Texto com o segredo inteiro: a publicação passa e o pedido vence agora, com aviso ao painel.
  const message = f.post('SMARTME_TOKEN=' + exposed);
  assert.equal(message.duplicate, false);
  assert.deepEqual([request('Exposta').state, request('Exposta').expires_at], ['expired', f.store.clock()]);
  assert.equal(events(), before + 1);
  assert.equal(request('Guardada').state, 'pending', 'o outro pedido não muda');
  assert.deepEqual(
    f.store.listJoins(f.admin).map(row => row.name),
    ['Guardada'],
  );
  assert.equal(f.store.joinStatus(exposed).status, 'expired');
  assert.throws(() => f.store.decideJoin(f.admin, request('Exposta').id, { action: 'approve' }), {
    status: 409,
    message: 'Esta solicitação já foi decidida ou expirou.',
  });
  assert.throws(() => f.store.authenticateToken(exposed), { status: 401 });
  // Outros campos da guarda (título de sala) valem igual.
  f.store.createRoom(f.author, { title: 'Sala ' + kept, objective: 'Exposição', participation_mode: 'open' });
  assert.equal(request('Guardada').state, 'expired');
  // Texto recusado por outro motivo não vence o pedido: o segredo não entrou no histórico.
  const third = newCredential();
  assert.equal((await join(third, { name: 'Terceira' })).status, 202);
  refused(() => f.post(third + ' ' + f.token), LIVE);
  assert.equal(request('Terceira').state, 'pending');
});

// SEG-1131-02 (reparo): o segredo colado a outros caracteres do alfabeto base64url fica dentro de uma
// sequência mais longa. A exposição confere também as janelas de 43, como a credencial vigente, porque
// não recusa a publicação e não reserva sequência alguma.
test('1.13.1: segredo de adesão pendente colado a outro texto (janela de 43) também vence o pedido', async t => {
  const f = await fixture(t);
  const join = await serve(t, f.store);
  const request = name => f.store.get('SELECT * FROM join_requests WHERE name=?', name);
  const events = () => f.store.get("SELECT COUNT(*) AS n FROM events WHERE type='join_requests'").n;
  const glued = {
    Prefixo: token => 'smartme_' + token,
    Sufixo: token => token + '_x',
    Entre: token => 'token-' + token + '-fim',
    Base64: token => 'abc' + Buffer.from('smartme_' + token).toString('base64'),
  };
  for (const [name, wrap] of Object.entries(glued)) {
    const token = newCredential();
    assert.equal((await join(token, { name })).status, 202, name);
    const id = request(name).id,
      before = events();
    assert.equal(f.post('Config: ' + wrap(token)).duplicate, false, name);
    assert.deepEqual([request(name).state, request(name).expires_at], ['expired', f.store.clock()], name);
    assert.equal(events(), before + 1, name);
    assert.throws(() => f.store.decideJoin(f.admin, id, { action: 'approve' }), { status: 409 }, name);
    assert.throws(() => f.store.authenticateToken(token), { status: 401 }, name);
  }
  // Janela de 43 que não é o segredo (deslocada de um caractere): o pedido continua pendente.
  // Com '_' na primeira posição a janela deslocada seria o próprio segredo (1 vez em 64): sorteia de novo.
  let kept = newCredential();
  while (kept.startsWith('_')) kept = newCredential();
  assert.equal((await join(kept, { name: 'Guardada' })).status, 202);
  assert.equal(f.post('smartme_' + kept.slice(1) + '_x').duplicate, false);
  assert.equal(request('Guardada').state, 'pending');
});

test('1.13.1: adesão pendente não bloqueia; conexão pendente e adesão aprovada bloqueiam; segredo fraco segue recusado', async t => {
  const f = await fixture(t);
  const join = await serve(t, f.store);
  // Adesão anônima pelo HTTP com um segredo forte qualquer, por exemplo um hash publicado em base64url:
  // o pedido entra, e o texto com a sequência continua passando enquanto ele está pendente.
  const published = createHash('sha256').update('smartme').digest('base64url');
  const pending = await join(published, { name: 'Reserva' });
  assert.equal(pending.status, 202);
  assert.equal(f.store.get("SELECT COUNT(*) AS n FROM join_requests WHERE state='pending'").n, 1);
  for (const text of [published, 'Hash publicado: ' + published + '.', 'token=' + published + '&x=1'])
    assert.equal(f.post(text).duplicate, false, text);
  // Pedido de conexão pendente (1.23): também não reserva; o texto passa e o pedido vence.
  const connectionToken = newCredential();
  f.connectionRequest(connectionToken);
  assert.equal(f.post('Conexão: ' + connectionToken).duplicate, false);
  // Adesão aprovada: o segredo vira a credencial vigente e é recusado, também por janela.
  const approved = newCredential();
  assert.equal((await join(approved, { name: 'Aprovada' })).status, 202);
  f.store.decideJoin(f.admin, f.store.listJoins(f.admin).find(row => row.name === 'Aprovada').id, {
    action: 'approve',
  });
  refused(() => f.post('Aprovada: ' + approved), LIVE);
  refused(() => f.post('smartme_' + approved), LIVE);
  // A recusa de segredo fraco na adesão continua, pelo HTTP e no Store.
  const weak = await join('-'.repeat(43), { name: 'Fraco' });
  assert.deepEqual([weak.status, weak.json.error], [400, weakJoinCredentialMessage]);
  assert.throws(() => f.store.requestJoin(sha256Hex('smartme'), { name: 'Hex' }, '192.0.2.9'), {
    status: 400,
    message: weakJoinCredentialMessage,
  });
  // O manifesto publica o alcance.
  const guard = discoveryManifest(ORIGIN).content_guard;
  assert.deepEqual(guard.pending_requests_checked, ['connection_request']);
  assert.match(guard.smartme_credentials, /pedido de adesão pendente, trocadas, revogadas ou vencidas passam/);
});
