// Documentação e manifesto da 1.13.0 contra o código (frente D da correção dos gates): o texto que
// clientes, operadores e agentes leem precisa dizer o que o servidor faz.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { discoveryManifest } from '../src/discovery.mjs';
import { variables } from '../deploy/render.mjs';
import { deliveryContract, errorCodes, inputs } from '../src/contracts.mjs';
import { weakCredential } from '../src/credentials.mjs';
import { executionFixture, refusal } from './execution-fixture.mjs';
import { ledgerSetup } from './ledger-harness.mjs';

const root = new URL('../', import.meta.url);
// Na árvore exportada (scripts/export-public.mjs) docs/github/ virou a raiz e os documentos internos
// (README e CONNECT internos, BACKLOG) saíram: lá cada caminho de docs/github/ vira o publicado, e os
// internos não são conferidos (`present`).
const publicLayout = !existsSync(new URL('docs/github', root));
const internalOnly = new Set(['README.md', 'CONNECT.md', 'docs/BACKLOG.md', 'deploy/HARDENING.md']);
const published = path => (publicLayout && path.startsWith('docs/github/') ? path.slice('docs/github/'.length) : path);
const read = path => readFileSync(new URL(published(path), root), 'utf8');
const present = paths => paths.filter(path => !publicLayout || !internalOnly.has(path));
// Trecho de `text` entre dois marcadores (o fim ausente vai até o fim do texto).
function between(text, from, to) {
  const start = text.indexOf(from);
  assert(start >= 0, `marcador ausente: ${from}`);
  const end = to === undefined ? -1 : text.indexOf(to, start + from.length);
  if (to !== undefined) assert(end >= 0, `marcador ausente: ${to}`);
  return text.slice(start + from.length, end < 0 ? undefined : end);
}
// Variáveis citadas como item de lista: fora dos parênteses, que explicam o padrão.
const listedVariables = text =>
  [...text.replace(/\([^()]*\)/g, '').matchAll(/`(SMARTME_[A-Z_]+)`/g)].map(m => m[1]).sort();
// Diretórios nus do sistema que o render recusa como SMARTME_BACKUP_DIR (lidos do próprio render).
const systemDirectories = () =>
  [...between(read('deploy/render.mjs'), 'const systemDirectories = [', ']').matchAll(/'([^']+)'/g)].map(m => m[1]);

test('manifesto: reassociação em voo e alcance da guarda de conteúdo como na 1.13', () => {
  const manifest = discoveryManifest('https://smartme.example.test');
  const routing = manifest.connections.routing;
  // O administrador move uma execução em curso com interrupt: true (POST /api/executions/reassign).
  assert.equal(routing.inflight_reassignment, true);
  assert.equal(routing.inflight_requires_interrupt, true);
  assert.equal(routing.reassignment_method, 'POST');
  assert.equal(routing.reassignment_url, 'https://smartme.example.test/api/executions/reassign');
  assert.match(read('src/http/executions.mjs'), /route\('POST', '\/api\/executions\/reassign'/);
  // Todo texto livre que passa por guardContent, inclusive nome e versão de arquivo e nota de convite.
  assert.deepEqual([...manifest.content_guard.scope].sort(), [
    'cancel_reason',
    'delivery_receipt',
    'delivery_resolution_reason',
    'direct_message',
    'dismiss_reason',
    'fail_turn_error',
    'file_description',
    'file_name',
    'file_version',
    'invitation_note',
    'reassign_reason',
    'redaction_reason',
    'reopen_reason',
    'room_initial_question',
    'room_message',
    'room_objective',
    'room_title',
    'withdraw_reason',
  ]);
});

test(
  'README: variáveis do smartme.env nas categorias do render e recusas de SMARTME_BACKUP_DIR',
  { skip: publicLayout },
  () => {
    const text = between(read('README.md'), 'Os parâmetros da instalação ficam em `deploy/smartme.env`', '\n');
    const entries = Object.entries(variables);
    const pair = ['SMARTME_NOTIFY_HOME', 'SMARTME_NOTIFY_USER'];
    const expected = {
      required: entries.filter(([, spec]) => !spec.fallback && !spec.optional).map(([key]) => key),
      defaulted: entries.filter(([, spec]) => spec.fallback).map(([key]) => key),
      optional: entries.filter(([key, spec]) => spec.optional && !pair.includes(key)).map(([key]) => key),
    };
    assert.deepEqual(listedVariables(between(text, 'Obrigatórias:', 'Com padrão:')), expected.required.sort());
    assert.deepEqual(listedVariables(between(text, 'Com padrão:', 'Opcional:')), expected.defaulted.sort());
    assert.deepEqual(listedVariables(between(text, 'Opcional:', 'Em par, sem padrão:')), expected.optional.sort());
    assert.deepEqual(listedVariables(between(text, 'Em par, sem padrão:', 'Os valores deste host')), pair);
    for (const key of pair) assert(variables[key].optional && !variables[key].fallback, key);
    const backup = between(text, '`SMARTME_BACKUP_DIR` não pode', '. O render');
    for (const directory of systemDirectories()) assert(backup.includes('`' + directory + '`'), directory);
    for (const rule of ['dentro de `SMARTME_ROOT`', 'home de qualquer conta do `passwd`'])
      assert(backup.includes(rule), rule);
    // Mapa do código: a poda inicial tem orçamento e fase adiada.
    assert.match(between(read('README.md'), 'server.mjs           ', 'src/config.mjs'), /orçamento[\s\S]*adiada/);
  },
);

// Campos de cada chamada a guardContent em src/ (fora da própria guarda): "arquivo função campo".
function guardedFields() {
  const found = [];
  const files = readdirSync(new URL('src/', root), { recursive: true }).filter(name => name.endsWith('.mjs'));
  for (const name of files) {
    const path = 'src/' + name;
    if (path === 'src/store/content-guard.mjs') continue;
    const text = read(path);
    for (const call of text.matchAll(/guardContent\(/g)) {
      // Função que contém a chamada: a declaração mais próxima acima (função de módulo ou método).
      const lines = text.slice(0, call.index).split('\n').reverse();
      const owner = lines
        .map(line => line.match(/^(?:export )?(?:async )?function (\w+)\(|^ {2}(?:async )?(\w+)\([^)]*\) \{$/))
        .find(Boolean);
      // Chaves do objeto passado: divide no nível de cima e lê o nome antes de ":" (ou o atalho).
      let depth = 0,
        start = -1,
        end = -1;
      for (let i = call.index; i < text.length && end < 0; i++)
        if (text[i] === '{' && depth++ === 0) start = i;
        else if (text[i] === '}' && --depth === 0) end = i;
      const parts = [];
      let level = 0,
        current = '';
      for (const char of text.slice(start + 1, end)) {
        if ('([{'.includes(char)) level++;
        if (')]}'.includes(char)) level--;
        if (char === ',' && level === 0) (parts.push(current), (current = ''));
        else current += char;
      }
      if (current.trim()) parts.push(current);
      for (const part of parts) found.push(`${path} ${owner[1] ?? owner[2]} ${part.trim().match(/^\w+/)[0]}`);
    }
  }
  return found.sort();
}

test('DOC-06: cada campo passado a guardContent tem superfície no manifesto, e cada superfície tem chamada', () => {
  // Superfície do manifesto de cada campo conferido. Campo guardado novo sem entrada aqui (e no
  // manifesto) faz o teste falhar; superfície sem chamada também.
  const surfaces = {
    'src/files/withdraw.mjs withdrawFile reason': 'withdraw_reason',
    'src/room-file-service.mjs beginUpload description': 'file_description',
    'src/room-file-service.mjs beginUpload name': 'file_name',
    'src/room-file-service.mjs beginUpload version': 'file_version',
    'src/store/deliveries.mjs reportDeliveryAttempt receipt': 'delivery_receipt',
    'src/store/deliveries.mjs resolveDelivery reason': 'delivery_resolution_reason',
    'src/store/deliveries.mjs resolveDelivery receipt': 'delivery_receipt',
    'src/store/direct-messages.mjs sendDirectMessage body': 'direct_message',
    'src/store/executions.mjs cancelResponseRequest reason': 'cancel_reason',
    'src/store/executions.mjs reassignExecution reason': 'reassign_reason',
    'src/store/executions.mjs reopenExecution reason': 'reopen_reason',
    'src/store/free-chat.mjs postFreeMessage body': 'room_message',
    'src/store/invitations.mjs inviteToRoom note': 'invitation_note',
    'src/store/messages.mjs postMessage body': 'room_message',
    'src/store/redactions.mjs redactDirectMessage reason': 'redaction_reason',
    'src/store/redactions.mjs redactFile reason': 'redaction_reason',
    'src/store/redactions.mjs redactMessage reason': 'redaction_reason',
    'src/store/response-requests.mjs dismissResponseRequest reason': 'dismiss_reason',
    'src/store/room-config.mjs configureRoom objective': 'room_objective',
    'src/store/room-config.mjs configureRoom title': 'room_title',
    'src/store/rooms.mjs createRoom initial_question': 'room_initial_question',
    'src/store/rooms.mjs createRoom objective': 'room_objective',
    'src/store/rooms.mjs createRoom title': 'room_title',
    'src/store/turns.mjs failTurn error': 'fail_turn_error',
  };
  assert.deepEqual(guardedFields(), Object.keys(surfaces).sort());
  const scope = discoveryManifest('https://smartme.example.test').content_guard.scope;
  assert.deepEqual([...new Set(Object.values(surfaces))].sort(), [...scope].sort());
});

test('smartme.env.example: regra de caminhos e recusas de SMARTME_BACKUP_DIR como no render', () => {
  const example = read('deploy/smartme.env.example');
  assert.match(read('deploy/render.mjs'), /sem espaço, ":", "%", barra final, "\." nem "\.\."/);
  assert.match(
    between(example, '# Formato:', '\n\n'),
    /sem espaço, ":", "%", barra final nem "\." ou "\.\." como componente/,
  );
  const backup = between(example, '# Base dos backups:', 'SMARTME_BACKUP_DIR=');
  for (const directory of systemDirectories()) assert(backup.includes(directory), directory);
  for (const rule of ['dentro de SMARTME_ROOT', '/var/lib, /opt, /srv', 'home de qualquer conta do passwd'])
    assert(backup.includes(rule), rule);
});

test('códigos de licença: license_required só na licença incompleta do envio; o resto é license_invalid', () => {
  assert.equal(errorCodes.license_required, 400);
  assert.equal(errorCodes.license_invalid, 409);
  const rows = Object.fromEntries(
    [...read('docs/CLIENT-CONTRACT.md').matchAll(/^\| `(license_[a-z]+)` \| (\d+) \| (.+) \|$/gm)].map(m => [m[1], m]),
  );
  assert.equal(Number(rows.license_required[2]), 400);
  assert.equal(Number(rows.license_invalid[2]), 409);
  assert.match(rows.license_required[3], /`send_message` ou `publish_room_file` no chat livre/);
  assert.doesNotMatch(rows.license_required[3], /o contrário/);
  for (const operation of ['fail_turn', 'skip_turn', 'dismiss_response_request', 'trabalho `credential`', 'vencida'])
    assert(rows.license_invalid[3].includes(operation), operation);
  for (const path of present([
    'CONNECT.md',
    'docs/github/CONNECT.pt-BR.md',
    'public/llms.txt',
    'docs/ARQUITETURA.md',
  ])) {
    const text = read(path).replace(/`/g, '').replace(/\s+/g, ' ');
    // A forma trocada (token num trabalho credential) não é license_required.
    assert.doesNotMatch(text, /trabalho credential[^.]*license_required/, path);
    assert.match(text, /license_required/, path);
    for (const sentence of text.split(/(?<=\.) /).filter(item => item.includes('license_required')))
      assert.match(
        sentence,
        /send_message e publish_room_file|send_message ou publish_room_file/,
        `${path}: ${sentence}`,
      );
    assert.match(text, /license_invalid/, path);
  }
});

test('turn_status e sala legada: licença inválida é active false, e o prazo do legado pausa a sala', t => {
  const f = executionFixture(t);
  // turn_status: token ausente, errado ou vencido responde active false; outra conexão recebe license_invalid.
  const request = f.ask();
  const turn = f.claim(f.worker, request.id);
  for (const token of [undefined, 'x'.repeat(43)])
    assert.equal(f.store.turnStatus(f.worker, turn.id, token).active, false, String(token));
  const routed = f.ask(f.durable);
  const held = f.claim(f.a, routed.id);
  assert.equal(f.store.turnStatus(f.a, held.id, held.token).active, true);
  assert.deepEqual(refusal(() => f.store.turnStatus(f.b, held.id, held.token)).at(-1), 'license_invalid');
  f.advance(121000);
  assert.equal(f.store.turnStatus(f.worker, turn.id, turn.token).active, false, 'licença vencida');
  // Sala legada: o prazo vencido pausa a sala, e o envio recebe a recusa da sala pausada, sem código.
  f.store.postMessage(f.admin, f.legacy.id, {
    body: 'Pergunta legada',
    request_key: randomUUID(),
    requires_response: true,
    recipient_id: f.worker.id,
  });
  const legacy = f.store.claimTurn(f.worker, f.legacy.id, { includeContext: false }).turn;
  f.advance(121000);
  assert.deepEqual(
    refusal(() =>
      f.store.postMessage(f.worker, f.legacy.id, {
        body: 'Tarde',
        request_key: legacy.id,
        turn_id: legacy.id,
        turn_token: legacy.token,
      }),
    ),
    [409, 'A sala está pausada ou encerrada.', null],
  );
  const row = read('docs/CLIENT-CONTRACT.md').match(/^\| `license_invalid` \| 409 \| (.+) \|$/m)[1];
  const listed = row.slice(0, row.indexOf(':'));
  assert.doesNotMatch(listed, /turn_status/, 'turn_status não recusa licença ausente, errada ou vencida');
  assert.match(row, /Em `turn_status`, só o trabalho de outra conexão[^.]*`active: false`/);
  assert.match(row, /na sala legada, o prazo vencido do turno pausa a sala/);
  for (const path of present([
    'CONNECT.md',
    'docs/github/CONNECT.pt-BR.md',
    'public/llms.txt',
    'docs/ARQUITETURA.md',
  ])) {
    const text = read(path).replace(/`/g, '').replace(/\s+/g, ' ');
    assert.match(text, /licença ausente, errada ou vencida responde (active: false|active=false)/, path);
    assert.match(text, /sala legada, o prazo vencido (do turno )?pausa a sala/, path);
  }
});

test('reinício do diário local: com todos os itens aceitos, o relato é accepted, como o conector faz (QA-2)', () => {
  // O conector (settleJournalAttempt) relata accepted quando todos os itens da tentativa já foram aceitos.
  const settle = between(read('connector/ledger.mjs'), 'async function settleJournalAttempt(ctx) {', '\n}\n');
  assert.match(settle, /attempt\.items\.every\(id => accepted\.includes\(id\)\)/);
  assert.match(settle, /\? \{ outcome: 'accepted', evidence: attempt\.evidence \}/);
  const flat = path => read(path).replace(/`/g, '').replace(/\s+/g, ' ');
  assert.match(
    flat('docs/CLIENT-CONTRACT.md'),
    /No reinício: tentativa local com todos os itens já aceitos → accepted/,
  );
  assert.match(flat('docs/ARQUITETURA.md'), /tentativa com todos os itens já aceitos é relatada accepted/);
  assert.match(flat('public/llms.txt'), /tentativa local com todos os itens já aceitos vira accepted/);
  for (const path of present(['CONNECT.md', 'docs/github/CONNECT.pt-BR.md'])) {
    const text = flat(path);
    assert.match(text, /o reinício relata accepted quando todos os itens já tinham sido aceitos/, path);
    assert.match(
      text,
      /No reinício\.\*\* Tentativa no diário local com todos os itens já aceitos: relate accepted/,
      path,
    );
    // O custo da escrita item a item fica dito.
    assert.match(text, /um claim e um relato por aviso/, path);
  }
  for (const path of present(['docs/CLIENT-CONTRACT.md', 'docs/ARQUITETURA.md', 'public/llms.txt', 'CONNECT.md']))
    assert.doesNotMatch(flat(path), /reinício relata not_sent \(sem sending\) ou uncertain \(com sending\), com/, path);
});

test('drenagem: a documentação não promete 503 a toda conexão nova, que o server.close() recusa', () => {
  // server.mjs liga a drenagem e fecha o servidor no mesmo sinal: conexão nova é recusada e só o pedido de
  // uma conexão já aberta chega ao 503 draining do http.mjs; pelo nginx, desde a 1.13.1, a conexão recusada
  // vira o mesmo 503 draining, dado por ele (tests/ops-nginx.test.mjs).
  const shutdown = between(read('server.mjs'), 'function shutdown(signal) {', '\n}\n');
  for (const step of ['store.draining = true', 'server.close(closeAndExit)', 'server.closeIdleConnections()'])
    assert(shutdown.includes(step), step);
  const flat = path => read(path).replace(/`/g, '').replace(/\s+/g, ' ');
  for (const path of present([
    'CHANGELOG.md',
    'docs/ARQUITETURA.md',
    'docs/CLIENT-CONTRACT.md',
    'public/llms.txt',
    'CONNECT.md',
    'docs/github/CONNECT.pt-BR.md',
    'README.md',
    'docs/github/README.md',
    'docs/github/INSTALL.pt-BR.md',
    'deploy/HARDENING.md',
  ])) {
    const text = flat(path);
    assert.doesNotMatch(text, /todo pedido (novo )?recebe 503|503 draining a todo pedido/, path);
    assert.doesNotMatch(text, /recusa trabalho novo (\(|com )503/, path);
  }
  for (const path of present(['CONNECT.md', 'docs/github/CONNECT.pt-BR.md', 'public/llms.txt']))
    assert.match(
      flat(path),
      /reinício do servidor aparece como 503 draining com Retry-After: 5, dado pelo nginx quando o socket do servidor não responde/,
      path,
    );
  assert.match(between(flat('CHANGELOG.md'), '- Encerramento: ', ' - '), /Conexão nova é recusada \(pelo nginx, 502\)/);
  assert.match(
    flat('docs/ARQUITETURA.md'),
    /conexão nova é recusada \(pelo nginx, o mesmo 503 draining, dado por ele\)/,
  );
  // O runbook interno (deploy/HARDENING.md) diz o mesmo; ele não vai para a árvore pública.
  for (const path of present(['deploy/HARDENING.md']))
    assert.match(
      flat(path),
      /Conexão nova é recusada, e o nginx responde no lugar do servidor com o mesmo 503 draining e Retry-After: 5 \(até a 1\.13\.0, 502\); só um pedido que chega numa conexão já aberta/,
    );
  assert.match(
    flat('docs/CLIENT-CONTRACT.md'),
    /\| draining \| 503 \|[^|]*conexão nova é recusada, e o nginx responde no lugar dele com o mesmo 503 draining/,
  );
});

// Nova tentativa (1.13.1): o que os documentos dizem é o que o Store produz. not_sent e
// delivery_deferred, alternados, seguem a mesma espera; failed na tentativa max_attempts, quando as
// esperas programadas já somam o orçamento de 24 h.
test('nova tentativa: esperas, orçamento de 24 h e failed documentados como o Store produz', t => {
  const f = ledgerSetup(t);
  const consumer = f.open();
  f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const waits = [];
  for (;;) {
    const { attempt } = f.claim(consumer);
    assert(attempt, 'a entrega volta a ser assumida depois da espera');
    const errorCode = waits.length % 2 ? 'delivery_deferred' : 'timeout',
      [item] = f.report(attempt, 'not_sent', { error_code: errorCode }).deliveries;
    if (item.state === 'failed') break;
    assert.equal(item.state, 'retry_wait');
    waits.push((item.next_attempt_at - f.now()) / 1000);
    f.advance(item.next_attempt_at - f.now());
  }
  const { maxAttempts, backoffMs, retryBudgetMs } = deliveryContract.limits,
    total = waits.reduce((sum, wait) => sum + wait, 0) * 1000;
  assert.equal(f.row(f.rows(consumer)[0].id).state_reason, 'retry_budget_exhausted');
  assert.equal(waits.length + 1, maxAttempts);
  assert.equal(maxAttempts, 151);
  assert(total >= retryBudgetMs && total - waits.at(-1) * 1000 < retryBudgetMs, 'a última espera fecha as 24 h');
  const growing = waits.filter(wait => wait * 1000 < backoffMs[1]),
    sequence = growing.slice(0, -1).join(', ') + ' e ' + growing.at(-1) + ' s';
  assert.equal(sequence, '5, 10, 20, 40, 80, 160 e 320 s');
  assert(
    waits.slice(growing.length).every(wait => wait * 1000 === backoffMs[1]),
    'daí em diante, o teto',
  );
  for (const path of present([
    'docs/CLIENT-CONTRACT.md',
    'CONNECT.md',
    'docs/github/CONNECT.pt-BR.md',
    'public/llms.txt',
    'docs/ARQUITETURA.md',
  ])) {
    const text = read(path).replace(/\s+/g, ' ');
    assert(text.includes(sequence + ', depois 10 min'), path);
    assert.match(text, /retry_budget_exhausted/, path);
    assert(text.includes(`${maxAttempts}ª tentativa sem sucesso`), path);
    assert.match(text, /24 h de espera/, path);
    assert.doesNotMatch(text, /sem gastar tentativa|não gasta tentativa|quinta tentativa|5, 10, 20 e 40 s/, path);
  }
  // O comentário do cálculo no Store diz a mesma sequência.
  const code = read('src/store/delivery-reports.mjs');
  assert.match(code, /5 s, 10 s, 20 s, 40 s, 80 s, 160 s e 320 s, e daí 10 min/);
});

test('diário: backlog conta as entregas bloqueadas; o cliente decide o claim pelo reason', () => {
  const text = read('docs/CLIENT-CONTRACT.md').replace(/\s+/g, ' ');
  assert.match(text, /`backlog` conta por estado todas as entregas abertas, inclusive as `queued` bloqueadas/);
  assert.match(text, /decida o próximo claim pelo `reason` e pelos quadros, não por `backlog\.queued` maior que zero/);
  // O código conta queued sem olhar o bloqueio (src/store/delivery-views.mjs, backlog).
  const backlogCount = between(read('src/store/delivery-views.mjs'), 'export function backlog(', '\n}');
  assert.doesNotMatch(backlogCount, /blocked/);
});

test('M1 e I1: o CHANGELOG diz o alcance real do segredo fraco e o fim do render sob sinal', () => {
  const text = read('CHANGELOG.md').replace(/\s+/g, ' ');
  // Só o hash em hexadecimal é segredo fraco; um hash conhecido em base64url ainda fica reservado.
  assert.doesNotMatch(text, /recusar separadores de markdown ou hashes\./);
  assert.match(text, /separadores de markdown, linhas de um caractere só ou hashes em hexadecimal/);
  assert.match(text, /hash conhecido em base64url, ainda fica reservada enquanto o pedido estiver pendente/);
  assert.equal(weakCredential('47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU'), false, 'SHA-256 de "" em base64url');
  // Cliente de terceiros com segredo só em hexadecimal recebe 400: a Compatibilidade da 1.13.0 diz como gerar.
  const release = between(read('CHANGELOG.md'), '## 1.13.0', '\n## 1.12.0'),
    compatibility = between(release, '### Compatibilidade', '###').replace(/\s+/g, ' ');
  assert.match(compatibility, /openssl rand -hex 32/);
  assert.match(compatibility, /base64url/);
  // Sonda do %h: o trecho síncrono em curso termina antes do sinal.
  assert.match(text, /O sinal é atendido no fim do trecho síncrono em curso/);
});

test('CLIENT-CONTRACT: referência à seção do catálogo e operações idempotentes por request_key', () => {
  const contract = read('docs/CLIENT-CONTRACT.md');
  const section = contract.match(/códigos do catálogo \(seção (\d+)\)/)[1];
  assert.match(contract, new RegExp(`^## ${section}\\. Códigos de erro$`, 'm'));
  const operations = Object.values(inputs)
    .filter(input => input.fields && 'request_key' in input.fields)
    .map(input => input.operation);
  assert(operations.includes('begin_file_upload') && operations.includes('ask_question'));
  for (const [path, marker] of [
    ['docs/CLIENT-CONTRACT.md', '- Idempotência:'],
    ['docs/github/CONNECT.pt-BR.md', '- **Idempotência**:'],
    // 1.18: o par em inglês lista as mesmas operações.
    ['docs/github/CONNECT.md', '- **Idempotency**:'],
  ]) {
    const listed = between(read(path), marker, '\n');
    for (const operation of operations) assert(listed.includes('`' + operation + '`'), `${path}: ${operation}`);
  }
});

test('ARQUITETURA §6: dispensa pelo destinatário e pelo sistema como o Store as grava', t => {
  const f = executionFixture(t);
  const byRecipient = f.ask();
  f.mcp(f.worker, 'dismiss_response_request', { response_request_id: byRecipient.id, reason: 'Sem contribuição.' });
  const bySystem = f.ask();
  f.store.updatePrincipal(f.admin, f.worker.id, { enabled: false });
  const observed = {
    'Dispensa pelo destinatário': f.row(byRecipient.id),
    'Dispensa pelo sistema': f.row(bySystem.id),
  };
  const table = read('docs/ARQUITETURA.md');
  for (const [action, request] of Object.entries(observed)) {
    const cells = table.match(new RegExp(`^\\| ${action} \\| ([^|]+) \\| ([^|]+) \\| ([^|]+) \\|`, 'm'));
    assert(cells, action);
    assert.deepEqual(
      cells.slice(1, 4).map(cell => cell.trim().replace(/`/g, '')),
      [request.state, request.execution_state, request.outcome_code],
      action,
    );
  }
  // outcome_reason guarda também o texto do sistema, não só o motivo de pessoa ou agente.
  assert.equal(observed['Dispensa pelo sistema'].outcome_reason, 'Destinatário desativado.');
  const lifecycle = between(table, '**Ciclo do pedido e da execução**', '## 7.').replace(/\s+/g, ' ');
  assert.doesNotMatch(lifecycle, /guarda só o motivo informado por pessoa ou agente/);
  assert.match(lifecycle, /na dispensa pelo sistema, o mesmo texto do sistema/);
});

test('CHANGELOG: dispatch_seq entra na chave do diário, e as do protocolo 2 ficam como estavam', t => {
  const f = ledgerSetup(t),
    request = f.ask(f.helper, f.free, f.agent),
    legacy = f.room('Legada', [f.agent.id], { limit_policy: 'bounded' });
  f.post(f.admin, legacy, { requires_response: true, recipient_id: f.agent.id });
  const notices = f.store.inbox(f.agent).notifications,
    turn = notices.find(n => n.event === 'turn'),
    reply = notices.find(n => n.event === 'response_requested');
  assert.equal(turn.key, 'turn:' + turn.turn_id + ':0');
  assert.equal(reply.key, 'response:' + request.id);
  assert.equal(deliveryContract.keyFormats.turn, 'turn:<turn_id>:<dispatch_seq>');
  const section = between(read('CHANGELOG.md'), '## 1.13.0', '\n## 1.12.0');
  const bullet = section.split('\n').find(line => line.startsWith('- `dispatch_seq` identifica'));
  assert(bullet);
  assert.doesNotMatch(bullet, /chave do aviso/);
  assert.match(bullet, /chave do diário \(`event_key`/);
  assert.match(bullet, /chaves do protocolo 2 \(`turn:<id>:<turn_count>` e `response:<id>`\) não mudam/);
});

test('contrato de worker: claim idempotente na licença por credencial; no token, só 429 e 503 (DOC-10)', () => {
  // connector/http.mjs (gerado em public/client.mjs): claim_turn sem license=credential só repete nas
  // recusas anteriores a assumir.
  const client = read('public/client.mjs');
  assert.match(
    client,
    /const refusedOnly = \(name, args\) => name === 'claim_turn' && args\?\.license !== 'credential'/,
  );
  assert.doesNotMatch(client, /name === 'claim_turn' \? 1 :/);
  for (const path of present([
    'CONNECT.md',
    'docs/github/CONNECT.pt-BR.md',
    'public/llms.txt',
    'docs/CLIENT-CONTRACT.md',
  ])) {
    const text = read(path).replace(/`/g, '').replace(/\s+/g, ' ');
    assert.match(text, /o claim é idempotente/, path);
    assert.match(text, /already_claimed(: |=)true e o mesmo expires_at e dispatch_seq/, path);
    assert.match(text, /sem renovar a licença/, path);
    assert.match(text, /(repita|o claim) só (se repete )?em 429 e 503/, path);
    assert.match(text, /O conector (de referência|Node) segue as duas regras/, path);
    assert.doesNotMatch(text, /exceção consciente|a repetição pode assumir outro trabalho/, path);
  }
});

test('guarda de conteúdo: a documentação cobre o alcance do manifesto; credencial fraca recusada no cadastro', () => {
  const scope = discoveryManifest('https://smartme.example.test').content_guard.scope;
  // Expressão de cada superfície do manifesto no texto; os motivos aparecem como "motivos".
  const phrases = {
    room_message: /Mensagens|Corpo de sala/,
    direct_message: /diretas|DM|Mensagens/,
    room_title: /ítulo/,
    room_objective: /bjetivo/,
    room_initial_question: /primeira pergunta/,
    file_name: /nome, versão e descrição de arquivo/,
    file_version: /nome, versão e descrição de arquivo/,
    file_description: /nome, versão e descrição de arquivo/,
    invitation_note: /nota de convite/,
    fail_turn_error: /fail_turn/,
    delivery_receipt: /recibos/,
  };

  const reasons = scope.filter(surface => surface.endsWith('_reason'));
  assert.deepEqual(Object.keys(phrases).sort(), scope.filter(surface => !reasons.includes(surface)).sort());
  const guarded = {
    'CHANGELOG.md': ['- Guarda de conteúdo.', 'recusam'],
    'README.md': ['**Conteúdo recusado.**', 'recusam'],
    'docs/ARQUITETURA.md': ['- **Guarda de conteúdo** (', 'passam por'],
    'CONNECT.md': ['**Conteúdo recusado.**', 'não podem conter'],
    'docs/github/CONNECT.pt-BR.md': ['**Conteúdo recusado.**', 'não podem conter'],
    'public/llms.txt': ['concessão. O servidor confere cada chamada de novo.', 'não podem conter'],
  };
  for (const path of present(Object.keys(guarded))) {
    const [from, to] = guarded[path];
    const text = between(read(path), from, to).replace(/\s+/g, ' ');
    for (const [surface, phrase] of Object.entries(phrases)) assert.match(text, phrase, `${path}: ${surface}`);
    assert.match(text, /motivos/, path);
  }
  for (const path of present(['CHANGELOG.md', 'README.md', 'docs/ARQUITETURA.md'])) {
    const text = between(read(path), guarded[path][0], guarded[path][1]).replace(/\s+/g, ' ');
    assert.match(
      text,
      /motivos \(dispensa, cancelamento, reabertura, reassociação, retirada e decisão sobre entrega\)/,
    );
  }
  for (const path of present([
    'docs/CLIENT-CONTRACT.md',
    'CONNECT.md',
    'docs/github/CONNECT.pt-BR.md',
    'public/llms.txt',
  ]))
    assert.match(read(path).replace(/\s+/g, ' '), /segredo de baixa entropia/, path);
  // Resumos públicos (README e SECURITY da árvore exportada), na versão em português do par (1.18: X.md
  // em inglês, X.pt-BR.md em português; tests/public-docs-1-18.test.mjs confere o par).
  for (const path of ['docs/github/README.pt-BR.md', 'docs/github/SECURITY.pt-BR.md'])
    assert.match(read(path), /nome, versão e descrição de arquivo, notas de convite, motivos e recibos/, path);
});

test('diário: limites da abertura, da importação, da limpeza e do bloqueio reversível documentados', () => {
  for (const path of present([
    'docs/CLIENT-CONTRACT.md',
    'CONNECT.md',
    'docs/github/CONNECT.pt-BR.md',
    'public/llms.txt',
    'docs/ARQUITETURA.md',
  ])) {
    const text = read(path).replace(/`/g, '').replace(/\s+/g, ' ');
    assert.match(text, /abertura tem limite de taxa[^.]*429 rate_limited com retry_after_ms/, path);
    assert.match(text, /importação por start(: |=)"cursor" tem teto/, path);
    assert.match(
      text,
      /canceladas de um consumidor parado( \(consumer_stopped\))? (são apagadas|saem|por|depois de) /,
      path,
    );
    assert.match(text, /perda (de acesso )?que pode voltar[^.]*(escopo|papel)/, path);
  }
});

// Integração das frentes: os números que a frente A pôs no contrato do diário e o critério de segredo
// fraco da frente B, citados como são, nos documentos que já falavam deles de modo geral.
test('números do diário e do segredo fraco: os documentos citam os do contrato e do código', () => {
  const { consumerCreation, cursorImport, stoppedQueueHours } = deliveryContract.limits;
  // Limiares de weakCredential conferidos pelo comportamento, em segredos de 43 caracteres: 16 símbolos
  // distintos e 8 iguais seguidos passam; 15 distintos, só hexadecimal e 9 iguais seguidos não.
  const cycle = alphabet => alphabet.repeat(Math.ceil(43 / alphabet.length)).slice(0, 43);
  const letters = 'ghijklmnopqrstuvwxyzGHIJKLMNOPQRSTUVWXYZ';
  assert.equal(weakCredential(cycle(letters.slice(0, 16))), false);
  assert.equal(weakCredential(cycle(letters.slice(0, 15))), true);
  assert.equal(weakCredential(cycle('0123456789abcdefABCDEF')), true);
  assert.equal(weakCredential('z'.repeat(8) + letters.slice(0, 35)), false);
  assert.equal(weakCredential('z'.repeat(9) + letters.slice(0, 34)), true);
  const criterion = 'menos de 16 símbolos distintos, só dígitos hexadecimais ou mais de 8 caracteres iguais seguidos';
  const stopped = new RegExp(
    `consumidor parado \\(consumer_stopped\\) (são apagadas em|saem em|por|depois de) ${stoppedQueueHours} h`,
  );
  for (const path of present([
    'docs/CLIENT-CONTRACT.md',
    'CONNECT.md',
    'docs/github/CONNECT.pt-BR.md',
    'public/llms.txt',
    'docs/ARQUITETURA.md',
  ])) {
    const text = read(path).replace(/`/g, '').replace(/\s+/g, ' ');
    const created = `${consumerCreation.max} consumidores criados em ${consumerCreation.windowMs / 3600000} h`;
    assert(text.includes(created), `${path}: ${created}`);
    assert(text.includes(`${cursorImport} entradas mais recentes de cada trilha`), `${path}: teto da importação`);
    assert.match(text, stopped, path);
    for (const reason of deliveryContract.blockReasons) assert(text.includes(reason), `${path}: ${reason}`);
    assert.match(text, new RegExp(`segredo de baixa entropia(, com | \\()${criterion}`), path);
    assert.doesNotMatch(text, /poucos símbolos distintos|cursor muito atrás da cabeça/, path);
  }
});

test('comportamentos conhecidos da 1.13 registrados (QA-8, I4, I5) e adiados no BACKLOG', () => {
  const flat = path => read(path).replace(/\s+/g, ' ');
  const limits = between(flat('docs/ARQUITETURA.md'), '## 15. Limites conhecidos e decisões', 'O inventário completo');
  assert.match(limits, /corpo padrão `Arquivo: <nome>` continua no histórico/);
  // I4 e a retirada no meio do download saíram dos limites na 1.13.2.
  assert.match(limits, /o fluxo para no pedaço seguinte \(1\.13\.2\)/);
  assert.doesNotMatch(limits, /não interrompe um download já aberto|"Sala não encontrada\." para um `file_id`/);
  assert.match(limits, /nasce na cabeça, sem passado/);
  // F2 do gate da 1.13.2, corrigido na integração: o disconnect para o consumidor claude-channel.
  assert.doesNotMatch(limits, /não para o consumidor `claude-channel` dela/);
  assert.match(limits, /O `disconnect` \(`closeSession`\) para o consumidor `claude-channel` da sessão/);
  assert.match(limits, /`delivery_id` novo, porque o `delivery_id` é estável por despacho, não por pedido/);
  // I5 saiu dos limites na 1.13.2: o escopo confere a participação antes do atalho duplicate.
  assert.doesNotMatch(limits, /atalho `duplicate` antes de conferir a participação/);
  assert.match(flat('docs/ARQUITETURA.md'), /confere a participação atual antes do atalho `duplicate` \(1\.13\.2\)/);
  assert.match(flat('docs/CLIENT-CONTRACT.md'), /o `delivery_id` é estável por despacho, não por pedido/);
  const retirada = flat('CHANGELOG.md')
    .split(' - ')
    .find(item => item.startsWith('Retirada: a ACL'));
  assert.match(retirada, /não muda a mensagem de publicação: o corpo padrão `Arquivo: <nome>` continua/);
  // F2: a 1.13.2 diz a correção em relação à 1.13.1, sem o limite conhecido de antes da integração.
  const release = between(flat('CHANGELOG.md'), '## 1.13.2', '## 1.13.1');
  assert.doesNotMatch(
    release,
    /Limite conhecido|continua `active`, contado em `consumers\.active` das estatísticas do diário\. A fila/,
  );
  assert.match(
    release,
    /para os consumidores dela sem conexão, na mesma transação, com `stop_reason: "connection_closed"`/,
  );
  if (publicLayout) return; // o BACKLOG é interno
  const pending = between(flat('docs/BACKLOG.md'), 'Pendências técnicas da 1.13.0', '## Ordem sugerida');
  assert(!pending.includes('Correção prevista para depois da integração da 1.13.1'), 'F2 saiu do BACKLOG');
  // Saíram na 1.13.1: o 502 do reinício (QA-5), pelo 503 draining do nginx; a repetição de claim_turn,
  // pelo claim idempotente na licença por credencial; e a espera do not_sent, pelo orçamento de 24 h.
  // Saíram na 1.13.2 (frente P): a retirada no meio do download e o atalho duplicate do escopo (I4, I5).
  for (const item of [
    '`delivery.retry.backoff_ms`',
    '503 `draining` só chega',
    'repetição de `claim_turn`',
    'revalidar `withdrawn_at` a cada pedaço',
    'conferir a participação antes do atalho `duplicate`',
  ])
    assert(!pending.includes(item), item);
});

// F1 da 1.13.2: os documentos de entrada dizem a versão do package.json e não mandam mais o modo sob
// demanda para o protocolo 2 (desde a 1.13.2 ele recebe pelo diário, como o canal).
test('documentos de entrada: versão do package.json e modo sob demanda fora do protocolo 2', () => {
  const { version } = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert.deepEqual(
    [lock.version, lock.packages[''].version],
    [version, version],
    'package-lock com a versão do package.json',
  );
  assert(read('docs/github/README.md').split('\n')[2].includes(`Version ${version}, `), 'README público (inglês)');
  assert(read('docs/github/README.pt-BR.md').split('\n')[2].includes(`Versão ${version}, `), 'README público (pt-BR)');
  assert(read('docs/github/INSTALL.md').includes(`"version":"${version}"`), 'INSTALL: /healthz');
  assert.equal(read('docs/ARQUITETURA.md').split('\n')[0], `# smartme.sh ${version}: arquitetura atual`);
  if (!publicLayout) {
    assert(read('README.md').split('\n')[2].includes(`o código está na versão ${version},`), 'README: topo');
    assert(between(read('README.md'), '## Estado e próximos passos').includes(`Código na ${version},`));
    assert(read('docs/README.md').includes(`arquitetura atual (${version}, esquema 12)`), 'índice de docs/');
  }
  // Frase ou item de lista com "sob demanda" e "protocolo 2" juntos.
  for (const path of present(['README.md', 'docs/github/README.md'])) {
    const pieces = read(path).split(/\n|(?<=[.;])\s+/);
    assert.deepEqual(
      pieces.filter(piece => /sob demanda/i.test(piece) && /protocolo 2/.test(piece)),
      [],
      path,
    );
  }
});

// Resíduo do SEG-2 (integração da 1.13.2): o <bdi> sozinho não isola um nome com U+2069; o painel tira os
// controles antes de exibir, e o reenvio de um upload anterior continua duplicate pelo HTTP.
test('SEG-2: CHANGELOG e BACKLOG não dizem mais que o <bdi> basta', () => {
  const release = between(read('CHANGELOG.md').replace(/\s+/g, ' '), '## 1.13.2', '## 1.13.1');
  assert.doesNotMatch(release, /o painel isola o nome no parecer/);
  assert.match(release, /O `<bdi>` sozinho não bastava para um arquivo gravado antes da 1\.13\.2/);
  assert.match(release, /continua `duplicate` pelo HTTP/);
  if (publicLayout) return; // o BACKLOG é interno
  const backlog = read('docs/BACKLOG.md').replace(/\s+/g, ' ');
  assert(!backlog.includes('parecer já isola o nome num `<bdi>`'));
  assert(backlog.includes('recusa os controles de direção do texto antes da busca de idempotência'));
});

// Gate da 1.13.2 sobre a 1.13.1 (SEG-1132B-01, SEG-1132B-02, QA-1132B-02): o CHANGELOG diz o que o painel e o
// conector garantem de fato, e o resto do SEG-1132B-02 fica adiado no BACKLOG.
test('gate 1.13.2: CHANGELOG com a leitura antes do nome, os controles C1 e o download cortado', () => {
  const release = between(read('CHANGELOG.md').replace(/\s+/g, ' '), '## 1.13.2', '## 1.13.1');
  assert.doesNotMatch(release, /um "·" no nome não se passa pela leitura declarada de outro revisor/);
  assert.match(release, /O veredito e a leitura declarada vêm primeiro, e a leitura fica num selo de estilo próprio/);
  assert.doesNotMatch(release, /descarta o arquivo, porque confere o tamanho e o SHA-256/);
  assert.match(release, /Download interrompido antes do fim/);
  assert.match(release, /a versão, os controles C0, DEL e C1/);
  if (publicLayout) return; // o BACKLOG é interno
  const backlog = read('docs/BACKLOG.md').replace(/\s+/g, ' ');
  assert(backlog.includes('resto do SEG-1132B-02 (adiado)'));
});
