// Guarda de conteúdo (1.13, B07; F3): credencial smartme.sh válida ou pendente, conferida por hash, é sempre
// recusada (400 credential_in_content); PEM de chave privada e prefixos de alta confiança só com o
// corpo mínimo do segredo (400 secret_in_content). A recusa não ecoa o trecho, não grava nada e não
// confunde UUID, SHA-256 ou base64 de imagem. Contornos conferidos e limites: docs/ARQUITETURA.md §15.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Store, secret } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';

const CREDENTIAL =
    'O texto contém uma credencial do smartme.sh. Remova-a antes de enviar e peça ao administrador a troca dessa credencial.',
  SECRET = 'O texto parece conter uma chave privada ou um token de serviço. Remova o segredo antes de enviar.';

async function fixture(t) {
  let now = 1_000_000;
  const dir = mkdtempSync(join(tmpdir(), 'smartme-guard-')),
    store = new Store(':memory:', { clock: () => now, log: null });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)", now);
  const admin = store.principal('admin'),
    made = store.createPrincipal(admin, { name: 'Autor', session_id: randomUUID() }),
    peerMade = store.createPrincipal(admin, { name: 'Par', session_id: randomUUID() });
  const author = store.authenticateToken(made.token),
    peer = store.authenticateToken(peerMade.token);
  store.updatePrincipal(admin, author.id, { can_create_rooms: true, can_contact: true, allowed_invites: [peer.id] });
  const fresh = store.authenticateToken(made.token);
  const durable = store.createPrincipal(admin, { name: 'Permanente', identity_mode: 'durable' }).participant;
  const free = store.createRoom(admin, {
    title: 'Guarda',
    objective: 'Conteúdo',
    participation_mode: 'open',
    limit_policy: 'time_only',
    participants: [author.id, peer.id, durable.id],
  });
  const files = await createRoomFileService(store, { rootDir: join(dir, 'files') });
  store.fileService = files;
  const connectionRequest = () => {
    const token = secret();
    return {
      token,
      request: store.requestConnection(
        token,
        { principal_id: durable.id, session_id: randomUUID(), client_kind: 'codex' },
        '127.0.0.1',
      ),
    };
  };
  const post = body => store.postMessage(fresh, free.id, { body, request_key: randomUUID() });
  const count = () => store.get('SELECT COUNT(*) AS n FROM messages').n;
  return {
    store,
    admin,
    author: fresh,
    peer,
    peerToken: peerMade.token,
    token: made.token,
    free,
    files,
    connectionRequest,
    post,
    count,
    advance: ms => (now += ms),
  };
}
// Recusa da guarda: status, código e mensagem fixa, sem o trecho.
// Cabeçalho de chave privada montado em partes: o literal no código cairia na varredura de publicação
// (scripts/export-public.mjs recusa cabeçalhos de chave privada), como em export-public.test.mjs.
const beginKey = (kind = '') => ['-----BEGIN', ...(kind ? [kind] : []), 'PRIVATE KEY-----'].join(' ');
function refusedBy(fn, code, secretText) {
  assert.throws(fn, error => {
    assert.deepEqual(
      [error.status, error.code, error.message],
      [400, code, code === 'secret_in_content' ? SECRET : CREDENTIAL],
    );
    if (secretText) assert.equal(error.message.includes(secretText.slice(4, 24)), false);
    return true;
  });
}
const fullwidth = text =>
  [...text].map(c => (/[A-Za-z0-9]/.test(c) ? String.fromCharCode(c.charCodeAt(0) + 0xfee0) : c)).join('');

test('credencial da sessão recusada em todos os campos guardados, antes de gravar', async t => {
  const f = await fixture(t);
  const before = f.count(),
    body = 'Minha credencial é ' + f.token + ', use com cuidado.';
  refusedBy(() => f.post(body), 'credential_in_content', f.token);
  refusedBy(
    () => f.store.postMessage(f.author, f.free.id, { body, request_key: randomUUID(), kind: 'question' }),
    'credential_in_content',
  );
  refusedBy(
    () => f.store.sendDirectMessage(f.author, { recipient_id: f.peer.id, body, request_key: randomUUID() }),
    'credential_in_content',
  );
  for (const field of ['title', 'objective'])
    refusedBy(
      () =>
        f.store.createRoom(f.author, {
          title: 'Sala',
          objective: 'Objetivo',
          participants: [f.peer.id],
          request_key: randomUUID(),
          [field]: 'x ' + f.token,
        }),
      'credential_in_content',
    );
  refusedBy(
    () => f.store.configureRoom(f.admin, f.free.id, { objective: 'Novo objetivo ' + f.token }),
    'credential_in_content',
  );
  refusedBy(
    () =>
      f.files.beginUpload(f.author, {
        room_id: f.free.id,
        name: 'a.txt',
        size_bytes: 1,
        sha256: 'a'.repeat(64),
        request_key: randomUUID(),
        description: 'Arquivo com ' + f.token,
      }),
    'credential_in_content',
  );
  refusedBy(
    () =>
      f.store.dismissResponseRequest(f.peer, { response_request_id: randomUUID(), reason: 'Motivo ' + f.peerToken }),
    'credential_in_content',
  );
  assert.equal(f.count(), before);
  // Pelo MCP: structuredContent.error.code, e o texto sem o trecho.
  const out = dispatchMcp(f.store, f.author, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'send_message', arguments: { room_id: f.free.id, request_key: randomUUID(), body } },
  }).result;
  assert.deepEqual(out.structuredContent, { error: { code: 'credential_in_content' } });
  assert.equal(JSON.stringify(out).includes(f.token), false);
  // A mesma mensagem sem a credencial passa.
  assert.equal(f.post('Minha credencial fica no arquivo de estado.').duplicate, false);
});

test('credencial de outro, pendente, de conexão e de escuta; trocada, revogada ou vencida passa', async t => {
  const f = await fixture(t);
  refusedBy(() => f.post('do par: ' + f.peerToken), 'credential_in_content');
  // Pedido de conexão pendente: o segredo foi escolhido pelo cliente, e a recusa não manda trocar
  // credencial. O pedido de adesão pendente não reserva o segredo (1.13.1): o texto passa e o pedido
  // vence; aprovado antes, ele vira a credencial da identidade e é recusado como vigente
  // (tests/content-guard-pending.test.mjs).
  const joinToken = secret(),
    exposedToken = secret();
  const join = f.store.requestJoin(joinToken, { name: 'Entrante' }, '192.0.2.2'),
    exposed = f.store.requestJoin(exposedToken, { name: 'Exposto' }, '192.0.2.4');
  assert.equal(f.post('adesão ' + exposedToken).duplicate, false);
  assert.throws(() => f.store.decideJoin(f.admin, exposed.id, { action: 'approve' }), { status: 409 });
  f.store.decideJoin(f.admin, join.id, { action: 'approve' });
  refusedBy(() => f.post('adesão aprovada ' + joinToken), 'credential_in_content');
  // Pedido de conexão pendente (1.23): o texto passa e o pedido vence; outro, intacto, segue para aprovação.
  const leaked = f.connectionRequest();
  assert.equal(f.post('conexão ' + leaked.token).duplicate, false);
  assert.equal(f.store.get('SELECT state FROM connection_requests WHERE id=?', leaked.request.id).state, 'expired');
  const pending = f.connectionRequest();
  // Aprovada: control e listen vigentes.
  f.store.decideConnectionRequest(f.admin, pending.request.id, {
    action: 'approve',
    rooms: [{ room_id: f.free.id, role: 'speaker' }],
  });
  const control = f.store.authenticateToken(pending.token),
    listen = f.store.issueListenCredential(control).token;
  refusedBy(() => f.post('controle ' + pending.token), 'credential_in_content');
  refusedBy(() => f.post('escuta ' + listen), 'credential_in_content');
  // Desativada continua recusada: reativar a identidade revive a credencial.
  f.store.updatePrincipal(f.admin, f.peer.id, { enabled: false });
  refusedBy(() => f.post('desativada ' + f.peerToken), 'credential_in_content');
  // Trocada, revogada e vencidas não autenticam mais: passam (sem falso positivo).
  const old = f.token;
  const { token: rotated } = f.store.rotateToken(f.admin, f.author.id),
    author = f.store.authenticateToken(rotated);
  const send = body => f.store.postMessage(author, f.free.id, { body, request_key: randomUUID() });
  assert.equal(send('antiga ' + old).duplicate, false);
  refusedBy(() => send('nova ' + rotated), 'credential_in_content');
  f.store.revokeConnection(f.admin, control.connection_id);
  assert.equal(send('revogada ' + pending.token + ' e escuta ' + listen).duplicate, false);
  const expiredJoin = secret();
  f.store.requestJoin(expiredJoin, { name: 'Atrasado' }, '192.0.2.3');
  f.store.run("UPDATE join_requests SET expires_at=? WHERE name='Atrasado'", 1);
  assert.equal(send('vencida ' + expiredJoin).duplicate, false);
  // Texto com formato de credencial que não é credencial: passa.
  assert.equal(send('aleatória ' + secret()).duplicate, false);
});

test('contornos conferidos: largura total, invisíveis, quebra de linha, percentual, base64 e colada', async t => {
  const f = await fixture(t);
  const token = f.token,
    half = token.length >> 1;
  const variants = {
    fullwidth: fullwidth(token),
    zeroWidth: token.slice(0, half) + '\u200b' + token.slice(half),
    softHyphen: token.slice(0, half) + '\u00ad' + token.slice(half),
    lineBreak: token.slice(0, half) + '\n' + token.slice(half),
    crlfIndented: '  ' + token.slice(0, half) + '\r\n      ' + token.slice(half),
    lineSeparator: token.slice(0, half) + '\u2028' + token.slice(half),
    percent: [...token].map(c => '%' + c.charCodeAt(0).toString(16).toUpperCase()).join(''),
    base64: 'Authorization: Basic ' + Buffer.from('agente:' + token).toString('base64'),
    base64url: Buffer.from(JSON.stringify({ token })).toString('base64url'),
    gluedPrefix: 'SMARTME_TOKEN_' + token,
    gluedSuffix: token + '-backup',
    url: 'https://smartme.example/x?token=' + token + '&y=1',
    json: JSON.stringify({ state: { url: 'https://smartme.example', token } }),
  };
  for (const [name, text] of Object.entries(variants))
    assert.throws(() => f.post('Veja: ' + text), { status: 400, code: 'credential_in_content' }, name);
  // Limite documentado: espaço (ou outro caractere visível) no meio não é juntado.
  assert.equal(f.post(token.slice(0, half) + ' ' + token.slice(half)).duplicate, false);
  // Limite documentado: ordem invertida não é conferida.
  assert.equal(f.post([...token].reverse().join('')).duplicate, false);
});

test('segredos de formato conhecido: só com o corpo mínimo depois do prefixo', async t => {
  const f = await fixture(t);
  const alnum = n =>
    randomBytes(n * 2)
      .toString('base64')
      .replace(/[^A-Za-z0-9]/g, '')
      .slice(0, n);
  const upper = n =>
    alnum(n * 2)
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, n);
  const pemBody = randomBytes(300)
    .toString('base64')
    .replace(/(.{64})/g, '$1\n');
  const secrets = {
    aws: 'AKIA' + upper(16),
    github: 'ghp_' + alnum(36),
    githubPat: 'github_pat_' + alnum(22) + '_' + alnum(59),
    anthropic: 'sk-ant-api03-' + alnum(90) + 'AA',
    openai: 'sk-proj-' + alnum(120),
    slack: 'xox' + 'b-1234567890-0987654321-' + alnum(24),
    pem: beginKey() + '\n' + pemBody + '\n-----END PRIVATE KEY-----',
    pemRsa: beginKey('RSA') + '\r\n' + pemBody.replaceAll('\n', '\r\n') + '-----END RSA PRIVATE KEY-----',
    pemOpenssh: beginKey('OPENSSH') + '\n' + pemBody,
    pemJson: JSON.stringify({ private_key: beginKey() + '\n' + pemBody + '-----END PRIVATE KEY-----\n' }),
    pemFlat: beginKey('EC') + randomBytes(80).toString('base64'),
    nestedBase64: Buffer.from('export AWS_KEY=AKIA' + upper(16)).toString('base64'),
  };
  for (const [name, text] of Object.entries(secrets))
    assert.throws(
      () => f.post('Configuração:\n' + text),
      { status: 400, code: 'secret_in_content', message: SECRET },
      name,
    );
  // Menções e exemplos curtos passam.
  const mentions = [
    'Chaves AWS começam com AKIA; tokens do GitHub com ghp_ ou github_pat_; da Anthropic com sk-ant-.',
    'O OpenAI usa sk-proj- e o Slack xoxb-, xoxp- e xoxa-.',
    'Exemplo: xox' + 'b-your-token-here e ghp_xxxxx.',
    beginKey() + ' marca o início do arquivo; o corpo vem nas linhas seguintes até o END.',
    beginKey() + '\n(conteúdo omitido)\n-----END PRIVATE KEY-----',
    '-----BEGIN PUBLIC KEY-----\n' + pemBody + '\n-----END PUBLIC KEY-----',
    'AKIA' + upper(15) + ' está incompleta; ' + 'AKIA' + upper(20) + ' é longa demais.',
  ];
  for (const text of mentions) assert.equal(f.post(text).duplicate, false, text);
});

test('sem falso positivo: UUID, SHA-256, base64 de imagem e texto comum', async t => {
  const f = await fixture(t);
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), randomBytes(9000)]);
  const texts = [
    Array.from({ length: 50 }, () => randomUUID()).join(' '),
    Array.from({ length: 40 }, () => createHash('sha256').update(randomUUID()).digest('hex')).join('\n'),
    createHash('sha256').update('x').digest('base64url') + ' ' + createHash('sha512').update('x').digest('hex'),
    '![imagem](data:image/png;base64,' + png.toString('base64') + ')',
    png.toString('base64').replace(/(.{76})/g, '$1\n'),
    'Relatório: '.repeat(1000),
  ];
  for (const text of texts) assert.equal(f.post(text.slice(0, 16000)).duplicate, false);
});

test('custo linear: corpos de 16k adversariais terminam rápido (sem ReDoS)', async t => {
  const f = await fixture(t);
  const run = randomBytes(12000).toString('base64url');
  const bodies = {
    base64url: run,
    base64urlWrapped: run.replace(/(.{42})/g, '$1\n'),
    standardBase64: randomBytes(12000).toString('base64'),
    almostCredentials: Array.from({ length: 400 }, () => secret().slice(0, 42)).join(' '),
    pemHeaders: (beginKey('A B C') + 'A').repeat(500),
    beginsWithoutEnd: '-----BEGIN '.repeat(1500),
    prefixes: 'AKIA ghp_ github_pat_ sk-ant- sk-proj- xoxb-1- '.repeat(350),
    prefixRuns: ('sk-ant-' + 'a'.repeat(30) + ' ').repeat(420),
    percent: '%41%42'.repeat(1333),
    spaces: ' '.repeat(15999) + 'x',
    newlines: '\n \t'.repeat(5333),
    zeroWidth: 'a\u200b'.repeat(8000),
  };
  const cost = {};
  for (const [name, raw] of Object.entries(bodies)) {
    const body = raw.slice(0, 16000);
    const started = performance.now();
    try {
      f.store.guardContent(f.author, { body });
    } catch (error) {
      assert.equal(error.code, 'secret_in_content', name);
    }
    cost[name] = Math.round(performance.now() - started);
  }
  t.diagnostic('custo da guarda por corpo de 16k (ms): ' + JSON.stringify(cost));
  for (const [name, ms] of Object.entries(cost)) assert(ms < 400, `${name}: ${ms} ms`);
});
