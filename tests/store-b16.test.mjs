// B16 (CHANGELOG.md, 1.10.0), pendências da Fase 2 fechadas no Store e no HTTP:
// (1) Nomes confundíveis: skeleton() segue o UTS #39 §4 com os dados do Unicode 17.0.0 (os do
//     Node 24); nickname colide pela mesma chave ou por nome confundível na criação, na edição e no
//     set_nickname (só quando o nome muda) e na aprovação da adesão. O pedido de adesão continua sem
//     revelar nomes em uso.
// (2) Chaves fechadas: criação de sala (inclusive a pergunta inicial), membros, criação e edição de
//     participante e adesão (pedido e decisão) recusam chave fora do contrato, no Store e no HTTP;
//     os corpos que painel e conector mandam continuam aceitos.
// (3) Prazo sem started_at: o teto de 3 h do agente criador conta de created_at.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { inputs, allowedKeys } from '../src/contracts.mjs';
import { skeleton } from '../src/store/confusables.mjs';
import * as confusablesData from '../src/store/confusables-data.mjs';
import { SOURCE, OUTPUT, parseConfusables, renderModule, generate } from '../scripts/gen-confusables.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const EXACT = 'Este nickname já está em uso por outra identidade habilitada.',
  CONFUSABLE = 'Este nickname pode ser confundido com o de outra identidade habilitada.',
  JOIN_EXACT = 'Já existe participante com esse nome; recuse o pedido e peça um novo com outro nome.',
  JOIN_CONFUSABLE =
    'Já existe participante com um nome que pode ser confundido com esse; recuse o pedido e peça um novo com outro nome.',
  KEYS = 'Argumentos desconhecidos ou inválidos.',
  HTTP_KEYS = 'Há campos não permitidos nesta operação.',
  OVER_CAP = /3 horas desde o início/;
// message: texto exato ou RegExp.
const denied = (fn, status, message) =>
  assert.throws(
    fn,
    error =>
      error.status === status && (message instanceof RegExp ? message.test(error.message) : error.message === message),
  );
const joinToken = () => randomBytes(32).toString('base64url');

// Base em memória com relógio controlado e um administrador humano de nome neutro.
function fixture(t) {
  let now = 1_800_000_000_000;
  const store = new Store(':memory:', { clock: () => now, log: null });
  t.after(() => store.close());
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Administração','human','admin','admin',?)",
    now,
  );
  const admin = store.principal('admin');
  const create = (name, extra = {}) => store.createPrincipal(admin, { name, ...extra });
  const agent = (name, extra = {}) => store.authenticateToken(create(name, { provider: 'codex', ...extra }).token);
  return { store, admin, create, agent, advance: ms => (now += ms), now: () => now };
}
// Veredito da criação de `attempt` numa base onde só `existing` (além do administrador) existe.
function verdict(t, existing, attempt) {
  const f = fixture(t);
  f.create(existing);
  try {
    f.create(attempt);
    return 'free';
  } catch (error) {
    if (error.status !== 409) throw error;
    return { [EXACT]: 'exact', [CONFUSABLE]: 'confusable' }[error.message] ?? error.message;
  }
}

// ---------- (1) Confundíveis ----------

test('dados de confundíveis: Unicode 17.0.0 do Node 24, total e SHA-256 fixados no gerador', t => {
  assert.equal(SOURCE.version, '17.0.0');
  // NFD e Default_Ignorable_Code_Point vêm do Unicode do Node. Uma atualização do Node com Unicode novo
  // não pode bloquear o install.sh: o servidor segue correto e só caracteres novos ficam sem protótipo.
  if (process.versions.unicode !== '17.0')
    t.diagnostic(
      'Node com Unicode ' +
        process.versions.unicode +
        ' e confundíveis do 17.0.0: regenere com scripts/gen-confusables.mjs.',
    );
  assert.equal(confusablesData.unicodeVersion, SOURCE.version);
  assert.equal(confusablesData.sourceSha256, SOURCE.sha256);
  assert.equal(confusablesData.mappingCount, SOURCE.mappings);
  // O módulo versionado é exatamente o que o gerador escreve para os próprios mapeamentos.
  const mappings = confusablesData.prototypes
    .replace(/\s+/g, '')
    .split(';')
    .flatMap(group => {
      const [prototype, sources] = group.split(':');
      return sources
        .split(',')
        .map(source => [Number.parseInt(source, 16), prototype.split('.').map(code => Number.parseInt(code, 16))]);
    });
  assert.equal(mappings.length, 6565);
  const text = readFileSync(OUTPUT, 'utf8');
  assert.equal(renderModule(mappings), text);
  assert.match(text, /^\/\/ Gerado por scripts\/gen-confusables\.mjs; não edite\./);
  assert(text.includes(SOURCE.url) && text.includes(SOURCE.sha256), 'origem e hash no cabeçalho');
});

test('skeleton segue o UTS #39 §4: NFD, sem ignoráveis, protótipos e NFD de novo', () => {
  const cases = [
    ['е', 'e'], // cirílico е
    ['А', 'A'], // cirílico А
    ['ο', 'o'], // grego ο
    ['Ο', 'O'], // grego Ο
    ['0', 'O'],
    ['1', 'l'],
    ['I', 'l'],
    ['|', 'l'],
    ['m', 'rn'],
    ['Iv͏an', 'lvan'], // combining grapheme joiner (Mn, ignorável)
    ['Ivan️', 'lvan'], // seletor de variação (Mn, ignorável)
    ['Ivㅤan', 'lvan'], // Hangul filler (Lo, ignorável)
    ['A­B', 'AB'], // hífen condicional (Cf, ignorável)
    ['Agente 7', 'Agente 7'],
  ];
  for (const [text, expected] of cases) assert.equal(skeleton(text), expected, JSON.stringify(text));
  // NFD antes e depois: composto e decomposto têm o mesmo esqueleto, sempre em NFD.
  assert.equal(skeleton('é'), skeleton('é'));
  assert.equal(skeleton('é'), skeleton('é').normalize('NFD'));
  for (const text of ['Ivan', 'CHEFE', 'Chеfe', 'modem', 'Ｉｖａｎ', 'é́'])
    assert.equal(skeleton(skeleton(text)), skeleton(text), `idempotente: ${JSON.stringify(text)}`);
});

test('gerador: só o confusables.txt fixado; gramática estrita recusa o resto', t => {
  const valid = '# Version: 17.0.0\n#\n0435 ;\t0065 ;\tMA\t# ( е → e ) CYRILLIC SMALL LETTER IE\n\n# total: 1\n';
  assert.deepEqual(parseConfusables(valid), [[0x435, [0x65]]]);
  assert.deepEqual(parseConfusables(valid.replace('0065 ;', '0072 006E ;')), [[0x435, [0x72, 0x6e]]]);
  const refused = {
    'outra versão': valid.replace('17.0.0', '16.0.0'),
    'sem versão': valid.replace('# Version: 17.0.0\n', ''),
    'versão repetida': '# Version: 17.0.0\n' + valid,
    'hexadecimal minúsculo': valid.replace('0435 ;', '04af ;'),
    'espaço inicial': valid.replace('0435 ;', ' 0435 ;'),
    'espaço em vez de TAB': valid.replace(';\t0065', '; 0065'),
    'tipo diferente de MA': valid.replace('\tMA\t', '\tSL\t'),
    'sem comentário': valid.replace('\tMA\t# ( е → e ) CYRILLIC SMALL LETTER IE', '\tMA'),
    'três dígitos': valid.replace('0435 ;', '435 ;'),
    'sete dígitos': valid.replace('0435 ;', '0000435 ;'),
    substituto: valid.replace('0435 ;', 'D800 ;'),
    'fora do Unicode': valid.replace('0435 ;', '110000 ;'),
    'protótipo vazio': valid.replace('0065 ;', ';'),
    'origem repetida': valid.replace('\n\n# total: 1', '\n0435 ;\t0061 ;\tMA\t# x\n# total: 2'),
    'total divergente': valid.replace('total: 1', 'total: 2'),
    'sem total': valid.replace('# total: 1\n', ''),
    'dado depois do total': valid + '0436 ;\t0065 ;\tMA\t# y\n',
    'linha só com espaço': valid.replace('#\n', ' \n'),
    CRLF: valid.replaceAll('\n', '\r\n'),
    NUL: valid.replace('CYRILLIC', 'CYR\u0000ILLIC'),
    BOM: '﻿' + valid,
    'sem quebra final': valid.slice(0, -1),
  };
  for (const [name, text] of Object.entries(refused))
    assert.throws(() => parseConfusables(text), { message: /^confusables\.txt/ }, name);
  // Antes da gramática, o SHA-256: conteúdo válido mas diferente do fixado é recusado.
  assert.throws(() => generate(Buffer.from(valid)), { message: /SHA-256 [0-9a-f]{64}; esperado 091c7f82/ });
  // A linha de comando recusa sem gravar (cópia do script: o módulo de destino nem existe).
  const directory = mkdtempSync(join(tmpdir(), 'smartme-b16-gen-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'scripts'));
  cpSync(join(root, 'scripts/gen-confusables.mjs'), join(directory, 'scripts/gen-confusables.mjs'));
  writeFileSync(join(directory, 'confusables.txt'), valid);
  const run = (...args) =>
    spawnSync(process.execPath, [join(directory, 'scripts/gen-confusables.mjs'), ...args], { encoding: 'utf8' });
  assert.equal(run().status, 2);
  for (const args of [['confusables.txt'], ['confusables.txt', '--check']]) {
    const out = run(join(directory, args[0]), ...args.slice(1));
    assert.equal(out.status, 1, args.join(' '));
    assert.match(out.stderr, /SHA-256/);
  }
  assert(!existsSync(join(directory, 'src')), 'nada gravado');
});

test('nickname confundível: cirílico, grego, 0/O, 1/l/I, rn/m, caixa, largura total e ignoráveis', t => {
  const cases = [
    ['Chefe', 'Chеfe', 'confusable'], // cirílico, mesmo esqueleto direto
    ['CHEFE', 'Chеfe', 'confusable'], // cirílico, só pelas minúsculas
    ['Oscar', 'Οscar', 'confusable'], // grego Ο
    ['Nova', 'Nοva', 'confusable'], // grego ο
    ['AGENTE O', 'AGENTE 0', 'confusable'],
    ['lvan', 'Ivan', 'confusable'],
    ['Ivan', '1van', 'confusable'],
    ['Agente l', 'Agente I', 'confusable'],
    ['Camila', 'Carnila', 'confusable'],
    ['Ivan', 'ΙVAN', 'confusable'], // iota grega maiúscula: as minúsculas coincidem
    ['Ivan', 'IVAN', 'exact'],
    ['Ivan', '  ivan  ', 'exact'],
    ['Agente  Novo', 'Agente Novo', 'exact'],
    ['Ivan', 'Ｉｖａｎ', 'exact'], // Ｉｖａｎ: NFKC
    ['Ivan', 'ｌｖａｎ', 'confusable'], // ｌｖａｎ
    ['Ivan', 'Iv͏an', 'confusable'],
    ['Ivan', 'Ivan️', 'confusable'],
    ['Ivan', 'Ivㅤan', 'confusable'],
    // Sem falso positivo: minúsculas depois do esqueleto juntariam "Lvan" e "Ivan".
    ['Ivan', 'Lvan', 'free'],
    ['Lvan', 'Ivan', 'free'],
    ['Ivan', 'Ivana', 'free'],
    ['Ivan', 'Ian', 'free'],
  ];
  for (const [existing, attempt, expected] of cases)
    assert.equal(verdict(t, existing, attempt), expected, `${existing} × ${JSON.stringify(attempt)}`);
});

test('identidade desabilitada não bloqueia; edição e set_nickname só conferem quando o nome muda', t => {
  const f = fixture(t),
    ivan = f.agent('Ivan'),
    other = f.agent('Bruno');
  f.store.updatePrincipal(f.admin, ivan.id, { enabled: false });
  const lvan = f.agent('lvan');
  // Reativar confere o nickname (ver o teste da reativação). Colisão anterior à regra, como numa base
  // antiga: as duas habilitadas.
  denied(() => f.store.updatePrincipal(f.admin, ivan.id, { enabled: true }), 409, CONFUSABLE);
  f.store.run('UPDATE principals SET enabled=1 WHERE id=?', ivan.id);
  // Editar outros campos, ou repetir o próprio nome, continua possível para quem já colide.
  f.store.updatePrincipal(f.admin, ivan.id, { can_contact: true, server_name: 'srv' });
  f.store.updatePrincipal(f.admin, ivan.id, { name: ' Ivan ', server_ip: '192.0.2.8' });
  assert.equal(f.store.setNickname(lvan, { name: 'lvan' }).name, 'lvan');
  // Mudar para um nome confundível (ou igual) ao de outra identidade habilitada é recusado.
  denied(() => f.store.updatePrincipal(f.admin, other.id, { name: '1van' }), 409, CONFUSABLE);
  denied(() => f.store.updatePrincipal(f.admin, other.id, { name: 'IVAN' }), 409, EXACT);
  denied(() => f.store.setNickname(other, { name: 'Iv͏an' }), 409, CONFUSABLE);
  denied(() => f.store.setNickname(other, { name: 'ivan' }), 409, EXACT);
  // A própria identidade não colide consigo: mudar só a caixa é livre.
  assert.equal(f.store.setNickname(other, { name: 'BRUNO' }).name, 'BRUNO');
});

test('colisão exata antiga: repetir o nome na edição e no set_nickname não falha', t => {
  const f = fixture(t),
    ivan = f.agent('Ivan');
  f.store.updatePrincipal(f.admin, ivan.id, { enabled: false });
  f.agent('IVAN');
  denied(() => f.store.updatePrincipal(f.admin, ivan.id, { enabled: true }), 409, EXACT);
  f.store.run('UPDATE principals SET enabled=1 WHERE id=?', ivan.id); // colisão anterior à regra
  f.store.updatePrincipal(f.admin, ivan.id, { name: 'Ivan', can_create_rooms: true });
  assert.equal(f.store.setNickname(ivan, { name: 'Ivan' }).name, 'Ivan');
  denied(() => f.store.setNickname(ivan, { name: 'ivan' }), 409, EXACT);
});

test('nickname confundível só em maiúsculas: cirílico e grego, sem falso positivo em I×L', t => {
  const cases = [
    ['Chefe', '\u0421\u041d\u0415F\u0415', 'confusable'], // С, Н e Е cirílicos
    ['admin', '\u0410D\u041cIN', 'confusable'], // А e М cirílicos
    ['AgenteB', '\u0410G\u0415N\u0422\u0415\u0412', 'confusable'], // А, Е, Т e В cirílicos
    ['zeta', '\u0396\u0395\u03a4\u0391', 'confusable'], // Ζ, Ε, Τ e Α gregos
    // Sem falso positivo: I maiúsculo não se confunde com L nem a com aa.
    ['Ivan', 'Lvan', 'free'],
    ['Lia', 'Iia', 'free'],
    ['Lucas', 'Iucas', 'free'],
    ['Ana', 'Anna', 'free'],
    // A forma em maiúsculas junta também 1×i e 0×o (I e O maiúsculos).
    ['Lia', 'L1a', 'confusable'],
    ['Agenteo', 'Agente0', 'confusable'],
  ];
  for (const [first, second, expected] of cases)
    for (const [existing, attempt] of [
      [first, second],
      [second, first],
    ])
      assert.equal(verdict(t, existing, attempt), expected, `${existing} × ${JSON.stringify(attempt)}`);
});

test('esqueleto com espaços colapsados e aparados de novo: ignorável entre espaços ou na ponta', t => {
  // U+3164 (Hangul filler) é ignorável e some no esqueleto, deixando espaço duplo ou na ponta.
  const cases = [
    ['Che fe', 'Che \u3164 fe'],
    ['Chefe', '\u3164 Chefe'],
    ['Chefe', 'Chefe \u3164'],
  ];
  for (const [existing, attempt] of cases)
    assert.equal(verdict(t, existing, attempt), 'confusable', `${existing} × ${JSON.stringify(attempt)}`);
});

test('reativação confere o nickname: confundível ou igual a outra habilitada dá 409; livre passa', async t => {
  const f = httpFixture(t),
    agentE = f.agent('AgenteE'),
    ivan = f.agent('Ivan'),
    free = f.agent('Livre');
  for (const p of [agentE, ivan, free]) f.store.updatePrincipal(f.admin, p.id, { enabled: false });
  // Só habilitadas contam: com as originais desativadas, os nomes parecidos são aceitos.
  f.agent('Agent\u0435E'); // е cirílico
  f.agent('IVAN');
  denied(() => f.store.updatePrincipal(f.admin, agentE.id, { enabled: true }), 409, CONFUSABLE);
  denied(() => f.store.updatePrincipal(f.admin, ivan.id, { enabled: true, can_contact: true }), 409, EXACT);
  const patch = await f.call('PATCH', `/api/participants/${agentE.id}`, { enabled: true });
  assert.deepEqual([patch.status, patch.error], [409, CONFUSABLE]);
  // A recusa não grava nada da edição.
  assert.equal(f.store.principal(agentE.id).enabled, 0);
  assert.deepEqual([f.store.principal(ivan.id).enabled, f.store.principal(ivan.id).can_contact], [0, 0]);
  // Sem colisão a reativação passa; reativar com nome novo livre confere o nome novo.
  assert.equal(f.store.updatePrincipal(f.admin, free.id, { enabled: true }).enabled, true);
  assert.equal(f.store.updatePrincipal(f.admin, ivan.id, { enabled: true, name: 'Ivo' }).name, 'Ivo');
  const reactivated = await f.call('PATCH', `/api/participants/${agentE.id}`, { enabled: true, name: 'AgenteF' });
  assert.deepEqual([reactivated.status, reactivated.body.name, reactivated.body.enabled], [200, 'AgenteF', true]);
  // Desativar e editar outros campos de quem já está habilitada continuam sem conferir.
  assert.equal(f.store.updatePrincipal(f.admin, free.id, { can_contact: true }).can_contact, true);
  assert.equal(f.store.updatePrincipal(f.admin, free.id, { enabled: false }).enabled, false);
});

test('adesão: o pedido não revela nomes confundíveis; a aprovação recusa e orienta', t => {
  const f = fixture(t);
  f.agent('Chefe');
  const ask = name => {
    try {
      return { ok: f.store.requestJoin(joinToken(), { name, provider: 'codex' }, '192.0.2.9') };
    } catch (error) {
      return { status: error.status, message: error.message };
    }
  };
  const shape = ({ ok, ...error }) =>
    ok ? { ...ok, id: 'x', name: 'x', verification_code: 'x', expires_at: 'x' } : error;
  const [confusable, exact, fresh] = [ask('Chеfe'), ask('CHEFE'), ask('Nome livre')];
  assert(confusable.ok && exact.ok && fresh.ok, 'os três pedidos ficam pendentes');
  assert.deepEqual(shape(confusable), shape(fresh));
  assert.deepEqual(shape(exact), shape(fresh));
  denied(() => f.store.decideJoin(f.admin, confusable.ok.id, { action: 'approve' }), 409, JOIN_CONFUSABLE);
  denied(() => f.store.decideJoin(f.admin, exact.ok.id, { action: 'approve' }), 409, JOIN_EXACT);
  assert.equal(f.store.decideJoin(f.admin, confusable.ok.id, { action: 'reject' }).status, 'rejected');
  assert.equal(f.store.decideJoin(f.admin, fresh.ok.id, { action: 'approve' }).status, 'approved');
  assert.equal(f.store.get("SELECT COUNT(*) AS n FROM principals WHERE kind='agent'").n, 2);
});

test('custo: conferir nickname entre 800 identidades habilitadas fica em milissegundos', t => {
  const f = fixture(t);
  f.store.tx(() => {
    for (let i = 0; i < 800; i++)
      f.store.run(
        "INSERT INTO principals(id,name,kind,role,created_at) VALUES(?,?,'agent','agent',?)",
        randomUUID(),
        `Agente número ${i}`,
        f.now(),
      );
  });
  const times = [];
  for (let i = 0; i < 9; i++) {
    const start = performance.now();
    f.create(`Novo participante ${i}`);
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  assert(times[4] < 100, `mediana ${times[4].toFixed(1)} ms com 800 identidades`);
  // A colisão continua achada no meio da lista.
  denied(() => f.create('AGENTE NÚMERO 412'), 409, EXACT);
  denied(() => f.create('Agente número 41l'), 409, CONFUSABLE);
});

// ---------- (2) Chaves fechadas ----------

test('Store recusa chave fora do contrato na criação de sala (e na pergunta), participantes e adesão', t => {
  const f = fixture(t),
    peer = f.agent('Par'),
    room = { title: 'Sala', objective: 'Objetivo', participants: [peer.id] },
    question = { body: 'Pergunta?', recipient_id: peer.id },
    rooms = () => f.store.get('SELECT COUNT(*) AS n FROM rooms').n;
  denied(() => f.store.createRoom(f.admin, { ...room, extra: 1 }), 400, KEYS);
  denied(() => f.store.createRoom(f.admin, { ...room, initial_question: { ...question, extra: 1 } }), 400, KEYS);
  denied(() => f.store.createRoom(f.admin, { ...room, initial_question: [] }), 400, 'Pergunta inicial inválida.');
  // Prazo mantém a recusa própria (não é campo da criação).
  denied(
    () => f.store.createRoom(f.admin, { ...room, deadline: f.now() + 1000 }),
    400,
    'Configure um prazo explícito depois de criar a sala temporária.',
  );
  assert.equal(rooms(), 0);
  // Reenvio da mesma chave numa sala já reconfigurada também confere as chaves da pergunta.
  const key = randomUUID(),
    created = f.store.createRoom(f.admin, { ...room, request_key: key, initial_question: question });
  f.store.configureRoom(f.admin, created.id, { title: 'Renomeada' });
  assert.equal(f.store.createRoom(f.admin, { ...room, request_key: key, initial_question: question }).id, created.id);
  denied(
    () => f.store.createRoom(f.admin, { ...room, request_key: key, initial_question: { ...question, extra: 1 } }),
    400,
    KEYS,
  );
  // Autorização antes das chaves: agente sem permissão de criar continua recebendo 403.
  denied(
    () => f.store.createRoom(f.agent('Sem permissão'), { ...room, extra: 1 }),
    403,
    'Você não tem permissão para criar salas.',
  );
  assert.equal(rooms(), 1);
  denied(() => f.create('Novo', { extra: 1 }), 400, KEYS);
  denied(() => f.store.updatePrincipal(f.admin, peer.id, { can_contact: true, extra: 1 }), 400, KEYS);
  assert.equal(f.store.principal(peer.id).can_contact, 0, 'edição recusada não grava');
  denied(() => f.store.requestJoin(joinToken(), { name: 'Entrante', extra: 1 }, '192.0.2.2'), 400, KEYS);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM join_requests').n, 0);
  const join = f.store.requestJoin(joinToken(), { name: 'Entrante' }, '192.0.2.2');
  denied(() => f.store.decideJoin(f.admin, join.id, { action: 'approve', extra: 1 }), 400, KEYS);
  const scope = { room_id: created.id, role: 'observer' };
  denied(() => f.store.decideJoin(f.admin, join.id, { action: 'approve', rooms: [{ ...scope, extra: 1 }] }), 400, KEYS);
  assert.equal(f.store.get('SELECT state FROM join_requests WHERE id=?', join.id).state, 'pending');
  assert.equal(f.store.decideJoin(f.admin, join.id, { action: 'approve', rooms: [scope] }).status, 'approved');
});

// Pedido HTTP em memória (como no ouro): status, mensagem de erro e corpo.
class Response extends Writable {
  constructor() {
    super();
    this.statusCode = 200;
    this.headers = {};
    this.output = '';
  }
  setHeader(key, value) {
    this.headers[key.toLowerCase()] = value;
  }
  writeHead(status, headers = {}) {
    this.statusCode = status;
    for (const [key, value] of Object.entries(headers)) this.setHeader(key, value);
    return this;
  }
  _write(chunk, _encoding, callback) {
    this.output += chunk.toString();
    callback();
  }
}
function httpFixture(t) {
  const f = fixture(t),
    handler = createHandler(f.store, { origin: 'https://smartme.example', publicDir: join(root, 'public') }),
    session = f.store.addSession(f.admin),
    adminHeaders = { cookie: '__Host-smartme_session=' + session.token, 'x-csrf-token': session.csrf };
  const call = async (method, path, data, headers = adminHeaders) => {
    const req = new PassThrough(),
      res = new Response();
    Object.assign(req, {
      method,
      url: path,
      headers: { 'content-type': 'application/json', ...headers },
      socket: { remoteAddress: '127.0.0.1' },
    });
    const handling = handler(req, res);
    req.end(JSON.stringify(data));
    await handling;
    const body = res.output ? JSON.parse(res.output) : null;
    return { status: res.statusCode, error: body?.error, body };
  };
  return { ...f, call, bearer: token => ({ authorization: 'Bearer ' + token }) };
}

test('HTTP fecha as rotas com a mensagem das demais e aceita toda chave do contrato', async t => {
  const f = httpFixture(t),
    peer = f.agent('Par'),
    room = f.store.createRoom(f.admin, { title: 'Sala', objective: 'Objetivo', participants: [peer.id] }),
    join = f.store.requestJoin(joinToken(), { name: 'Entrante' }, '192.0.2.2');
  // [método, caminho, contrato, credenciais]; o pedido de adesão usa a credencial nova do próprio pedido.
  const routes = [
    ['POST', '/api/rooms', inputs.createRoom],
    ['PUT', `/api/rooms/${room.id}/members`, inputs.setMember],
    ['POST', '/api/participants', inputs.createPrincipal],
    ['PATCH', `/api/participants/${peer.id}`, inputs.updatePrincipal],
    ['POST', `/api/requests/${join.id}`, inputs.decideJoin],
    ['POST', '/api/join', inputs.requestJoin, () => f.bearer(joinToken())],
  ];
  for (const [method, path, contract, headers] of routes) {
    const route = `${method} ${path}`,
      send = data => f.call(method, path, data, headers?.());
    const refused = await send({ chave_extra: 1 });
    assert.deepEqual([refused.status, refused.error], [400, HTTP_KEYS], route);
    // Toda chave do contrato passa pela lista, inclusive as que o ouro não sonda (fora do universo).
    for (const key of allowedKeys(contract)) {
      const out = await send({ [key]: null });
      assert.notEqual(out.error, HTTP_KEYS, `${route}: ${key}`);
    }
  }
  assert.equal(f.store.get('SELECT state FROM join_requests WHERE id=?', join.id).state, 'pending');
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM rooms').n, 1);
});

test('corpos do painel e do conector continuam aceitos nas rotas fechadas', async t => {
  const f = httpFixture(t),
    peer = f.agent('Par'),
    expert = f.agent('Especialista');
  const ok = (out, status, label) => assert.equal(out.status, status, `${label}: ${out.error}`);
  // Criação de sala (panel/bindings.js): legado com tetos e fixa livre.
  const created = await f.call('POST', '/api/rooms', {
    title: 'Pelo painel',
    objective: 'Corpo do formulário',
    participation_mode: 'directed',
    limit_policy: 'bounded',
    participants: [peer.id],
    max_turns: 6,
    max_seconds: 600,
    request_key: randomUUID(),
  });
  ok(created, 201, 'sala');
  const fixed = await f.call('POST', '/api/rooms', {
    title: 'Fixa',
    objective: 'Sem prazo',
    participation_mode: 'open',
    limit_policy: 'time_only',
    participants: [],
    room_type: 'fixed',
    request_key: randomUUID(),
  });
  ok(fixed, 201, 'sala fixa');
  // Membros (panel/room-edit.js).
  for (const role of ['observer', 'speaker', 'removed'])
    ok(await f.call('PUT', `/api/rooms/${created.body.id}/members`, { participant_id: expert.id, role }), 200, role);
  // Formulário de participante: Object.fromEntries(FormData) com kind (panel/bindings.js).
  const agentForm = {
    name: 'Agente do painel',
    provider: 'codex',
    server_name: '',
    server_ip: '',
    username: '',
    password: '',
    kind: 'agent',
  };
  ok(await f.call('POST', '/api/participants', agentForm), 201, 'agente');
  ok(
    await f.call('POST', '/api/participants', { ...agentForm, name: 'Permanente do painel', identity_mode: 'durable' }),
    201,
    'permanente',
  );
  const human = {
    ...agentForm,
    name: 'Observadora',
    provider: 'external',
    kind: 'human',
    username: 'observadora',
    password: 'senha-bem-longa-1',
  };
  ok(await f.call('POST', '/api/participants', human), 201, 'observadora');
  // Edição (panel/bindings.js e late-bindings.js): nome, origem, permissões, convites, acesso e modo.
  for (const data of [
    { name: 'Par' },
    { server_name: 'srv', server_ip: '192.0.2.7' },
    { can_contact: true },
    { can_create_rooms: true },
    { allowed_invites: [expert.id] },
    { enabled: false },
    { enabled: true },
    { identity_mode: 'durable' },
  ])
    ok(await f.call('PATCH', `/api/participants/${peer.id}`, data), 200, JSON.stringify(data));
  // Conector: connect (connector/mcp-bridge.mjs: o estado sem token e url) e setup
  // (connector/enrollment.mjs) mandam só as chaves do pedido; o reenvio devolve o status.
  const token = joinToken(),
    connect = {
      name: 'Conector · projeto · 1a2b3c4d',
      provider: 'claude',
      client_kind: 'claude',
      server_name: 'host',
      server_ip: '',
      session_id: randomUUID(),
      project_path: '/srv/projeto',
      profile_label: 'perfil',
    };
  for (const attempt of ['pedido', 'reenvio'])
    ok(await f.call('POST', '/api/join', connect, f.bearer(token)), 202, attempt);
  const setup = { name: 'Outro conector', provider: 'codex', client_kind: 'codex', server_name: 'host', server_ip: '' };
  ok(await f.call('POST', '/api/join', setup, f.bearer(joinToken())), 202, 'setup');
  // Decisão (panel/bindings.js): aprovação com salas e recusa.
  const [first, second] = f.store.listJoins(f.admin);
  ok(
    await f.call('POST', `/api/requests/${first.id}`, {
      action: 'approve',
      rooms: [{ room_id: created.body.id, role: 'speaker' }],
    }),
    200,
    'aprovação',
  );
  ok(await f.call('POST', `/api/requests/${second.id}`, { action: 'reject' }), 200, 'recusa');
});

// ---------- (3) Prazo sem started_at ----------

test('prazo sem started_at: o teto de 3 h do agente criador conta da criação da sala', t => {
  const f = fixture(t),
    peer = f.agent('Par'),
    creator = f.agent('Criador');
  f.store.updatePrincipal(f.admin, creator.id, { can_create_rooms: true, allowed_invites: [peer.id] });
  const room = f.store.createRoom(creator, {
      title: 'Prazo antes da primeira mensagem',
      objective: 'Teto desde a criação',
      participants: [peer.id],
      max_seconds: 600,
    }),
    created = f.now(),
    cap = created + 10800 * 1000,
    current = () => ({ ...f.store.get('SELECT deadline,started_at FROM rooms WHERE id=?', room.id) });
  // O administrador define o prazo antes da primeira mensagem.
  f.advance(600 * 1000);
  f.store.configureRoom(f.admin, room.id, { deadline: created + 3600 * 1000 });
  assert.deepEqual(current(), { deadline: created + 3600 * 1000, started_at: null });
  // Dentro de created_at + 3 h a prorrogação do agente passa; além disso é recusada.
  f.store.configureRoom(creator, room.id, { extend_seconds: 7200 });
  assert.equal(current().deadline, cap);
  denied(() => f.store.configureRoom(creator, room.id, { extend_seconds: 60 }), 400, OVER_CAP);
  // Reconfigurar mais tarde não renova o teto (antes, cada configuração media a partir de agora).
  for (const hours of [1, 1, 0.5]) {
    f.advance(hours * 3600 * 1000);
    denied(() => f.store.configureRoom(creator, room.id, { extend_seconds: 1800 }), 400, OVER_CAP);
    denied(() => f.store.configureRoom(creator, room.id, { max_seconds: 10800 }), 400, OVER_CAP);
  }
  assert.deepEqual(current(), { deadline: cap, started_at: null }, 'recusas não alteram a sala');
  // Duração que termina dentro do teto continua aceita; o administrador não tem teto.
  f.store.configureRoom(creator, room.id, { max_seconds: 600 });
  assert.equal(current().deadline, f.now() + 600 * 1000);
  assert(f.store.configureRoom(f.admin, room.id, { extend_seconds: 86400 }).deadline > cap);
});

test('conversão para temporária sem started_at: o teto também conta da criação', t => {
  const f = fixture(t),
    creator = f.agent('Criador');
  f.store.updatePrincipal(f.admin, creator.id, { can_create_rooms: true });
  const room = f.store.createRoom(creator, { title: 'Convertida', objective: 'Fixa e de volta', max_seconds: 600 }),
    created = f.now();
  f.store.configureRoom(f.admin, room.id, { room_type: 'fixed' });
  f.advance(5 * 3600 * 1000);
  f.store.configureRoom(f.admin, room.id, { room_type: 'temporary', deadline: f.now() + 3600 * 1000 });
  assert.equal(f.store.get('SELECT started_at FROM rooms WHERE id=?', room.id).started_at, null);
  assert(f.now() > created + 10800 * 1000);
  denied(() => f.store.configureRoom(creator, room.id, { extend_seconds: 600 }), 400, OVER_CAP);
});

// ---------- Substituto UTF-16 solitário e U+2800 no nickname ----------

// \p{Cs} entra na regra dos controles. Antes o nome era aceito e o node:sqlite gravava U+FFFD no lugar
// do substituto: o nome gravado não era o conferido na unicidade (dois "Agente" + U+FFFD habilitados).
// U+2800 (BRAILLE PATTERN BLANK) aparece em branco e não é ignorável, espaço nem confundível: antes
// "Par" seguido dele era aceito ao lado de "Par". Cada caminho roda numa base própria, para um nome
// aceito num deles não mudar o resultado de outro. `valid` é o vizinho que continua aceito.
const invisibleFamilies = [
  {
    label: 'substituto UTF-16 solitário',
    names: ['Agente\uD800', '\uDC00Agente', 'Agen\uDC00\uD800te'],
    suffix: '\uD800',
    valid: 'Agente 🧩', // o par válido é um só caractere, fora do BMP
  },
  {
    label: 'U+2800 (BRAILLE PATTERN BLANK)',
    names: ['Par\u2800', '\u2800Agente', 'Agen\u2800te'],
    suffix: '\u2800',
    valid: 'Agente \u2801', // padrão braille com ponto, visível
  },
  {
    // Gate da 1.10.0 (resíduo do L1): também aparecem em branco ou como quadrado.
    label: 'U+1D159, uso privado ou não atribuído',
    names: ['Par\u{1D159}', '\uE000Agente', 'Agen\u0378te'],
    suffix: '\u{1D159}',
    valid: 'Agente \u{1D15E}', // nota musical visível no mesmo bloco
  },
];
for (const { label, names, suffix, valid } of invisibleFamilies)
  test(`nickname com ${label} é recusado como controle em todos os caminhos`, async t => {
    const CONTROL = 'Nickname não pode conter caracteres de controle ou de formatação invisível.',
      JOIN_CONTROL =
        'O nome deste pedido tem caracteres de controle ou de formatação invisível; recuse o pedido e peça um novo com outro nome.';
    const checkPath = (pathLabel, check) =>
      t.test(pathLabel, async sub => {
        const f = httpFixture(sub),
          peer = f.agent('Par');
        for (const name of names) await check(f, peer, name, JSON.stringify(name));
        assert.equal(f.store.principal(peer.id).name, 'Par');
        assert.equal(f.store.get("SELECT COUNT(*) AS n FROM principals WHERE kind='agent'").n, 1);
        assert.equal(f.store.get('SELECT COUNT(*) AS n FROM join_requests').n, 0);
      });
    // O corpo JSON leva o caractere como escape (\ud800), que JSON.parse devolve solitário.
    const http = async (f, method, route, name, headers) => {
      const out = await f.call(method, route, { name }, headers);
      assert.deepEqual([out.status, out.error], [400, CONTROL], `${method} ${route} ${JSON.stringify(name)}`);
    };
    await checkPath('criação', async (f, _peer, name) => {
      denied(() => f.create(name), 400, CONTROL);
      await http(f, 'POST', '/api/participants', name);
    });
    await checkPath('edição', async (f, peer, name) => {
      denied(() => f.store.updatePrincipal(f.admin, peer.id, { name }), 400, CONTROL);
      await http(f, 'PATCH', `/api/participants/${peer.id}`, name);
    });
    await checkPath('set_nickname', async (f, peer, name, nameLabel) => {
      denied(() => f.store.setNickname(peer, { name }), 400, CONTROL);
      const call = {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'set_nickname', arguments: { name } },
      };
      assert.deepEqual(
        dispatchMcp(f.store, peer, call).result,
        { isError: true, content: [{ type: 'text', text: CONTROL }] },
        nameLabel,
      );
    });
    await checkPath('pedido de adesão', async (f, _peer, name) => {
      denied(() => f.store.requestJoin(joinToken(), { name }, '192.0.2.3'), 400, CONTROL);
      await http(f, 'POST', '/api/join', name, f.bearer(joinToken()));
    });
    // A linha lida do pedido é trocada para provar que a reconferência da aprovação aplica a mesma
    // regra: o banco não guarda substituto solitário (o node:sqlite grava U+FFFD), e U+2800 só chega
    // à aprovação num pedido anterior à regra.
    await t.test('aprovação de adesão', async sub => {
      const f = httpFixture(sub),
        pending = f.store.requestJoin(joinToken(), { name: 'Entrante' }, '192.0.2.4'),
        read = f.store.get;
      sub.mock.method(f.store, 'get', function (sql, ...args) {
        const row = read.call(this, sql, ...args);
        return sql === 'SELECT * FROM join_requests WHERE id=?' && row ? { ...row, name: row.name + suffix } : row;
      });
      denied(() => f.store.decideJoin(f.admin, pending.id, { action: 'approve' }), 409, JOIN_CONTROL);
      const approval = await f.call('POST', `/api/requests/${pending.id}`, { action: 'approve' });
      assert.deepEqual([approval.status, approval.error], [409, JOIN_CONTROL]);
      assert.equal(read.call(f.store, 'SELECT state FROM join_requests WHERE id=?', pending.id).state, 'pending');
      assert.equal(read.call(f.store, "SELECT COUNT(*) AS n FROM principals WHERE kind='agent'").n, 0);
    });
    await t.test('vizinho válido', sub => {
      assert.equal(httpFixture(sub).create(valid).participant.name, valid);
    });
  });
