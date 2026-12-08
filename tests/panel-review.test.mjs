import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, existsSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FakeElement,
  connectPage,
  deferred,
  file,
  json,
  message,
  panel,
  portugueseHtml,
  room,
  settle,
} from './panel-harness.mjs';

// 1.17: a página traz o inglês; as asserções de texto conferem o que o leitor em português vê.
const indexHtml = portugueseHtml('index.html');
const stylesCss = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');

test('parecer vale só para a mensagem enviada: seletor, voto e leitura voltam ao padrão', async t => {
  const p = await panel(t);
  assert.equal(p.$('review-file').options.length, 2);
  p.$('review-file').value = 'file-1';
  p.$('review-verdict').value = 'approved';
  p.$('review-read').checked = true;
  p.$('review-controls').open = true;
  // Atualizar o catálogo (SSE) preserva a escolha em andamento.
  await p.run('renderRoomFiles()');
  assert.equal(p.$('review-file').value, 'file-1');
  assert.equal(p.$('review-read').checked, true);
  p.$('message-body').value = 'Parecer sobre a nota.';
  await p.$('message-form').dispatch('submit');
  await settle();
  const sent = p.posts('/api/rooms/room-1/messages');
  assert.equal(sent.length, 1);
  assert.equal(
    JSON.stringify(sent[0].body.artifact_review),
    JSON.stringify({ file_id: 'file-1', sha256: 'a'.repeat(64), verdict: 'approved', read_complete: true }),
  );
  assert.equal(p.$('review-file').value, '');
  assert.equal(p.$('review-verdict').value, 'comment');
  assert.equal(p.$('review-read').checked, false);
  assert.equal(p.$('review-controls').open, false);
  p.$('message-body').value = 'Mensagem comum depois do parecer.';
  await p.$('message-form').dispatch('submit');
  await settle();
  assert.equal(sent.length, 1);
  const next = p.posts('/api/rooms/room-1/messages');
  assert.equal(next.length, 2);
  assert.equal('artifact_review' in next[1].body, false);
});

test('falha no envio mantém o parecer para a nova tentativa', async t => {
  const p = await panel(t, {
    routes: { 'POST /api/rooms/room-1/messages': () => json(409, { error: 'Turno ocupado.' }) },
  });
  p.$('review-file').value = 'file-1';
  p.$('review-verdict').value = 'changes_requested';
  p.$('message-body').value = 'Pedido de mudança.';
  await p.$('message-form').dispatch('submit');
  await settle();
  assert.equal(p.$('review-file').value, 'file-1');
  assert.equal(p.$('review-verdict').value, 'changes_requested');
  assert.match(p.$('toast').textContent, /Turno ocupado/);
});

test('Status: observador não recebe ações de Chefe; reabrir não duplica linhas', async t => {
  const pending = { id: 'rr-1', state: 'pending', execution_state: 'pending', recipient_id: 'codex' };
  const observer = await panel(t, { principal: { id: 'obs', name: 'Olga', kind: 'human', role: 'observer' } });
  observer.server.detail.response_requests = [pending];
  await observer.run('refresh()');
  for (let i = 0; i < 2; i++) await observer.$('room-status').dispatch('click');
  assert.equal(observer.$('route-details').hidden, true);
  assert.equal(observer.$('route-details').childElementCount, 0);
  assert.equal(observer.$('route-details').querySelectorAll('[data-assign-response]').length, 0);
  assert(!observer.calls.some(call => ['/api/connections', '/api/connection-routes'].includes(call.path)));
  assert.equal(observer.$('status-details').childElementCount, 2);

  const connection = {
    id: 'conn-aaaaaaaa',
    state: 'active',
    client_kind: 'codex',
    rooms: [{ room_id: 'room-1', role: 'speaker' }],
  };
  const admin = await panel(t, {
    routes: {
      'GET /api/connection-routes': () => json(200, { routes: [] }),
      'GET /api/connections': () => json(200, { connections: [connection] }),
      'POST /api/execution-connections': () => {
        admin.server.detail = { ...admin.server.detail, response_requests: [] };
        return json(200, { ok: true });
      },
      'POST /api/connection-routes': () => json(200, { ok: true }),
    },
  });
  admin.server.detail.response_requests = [pending];
  await admin.run('refresh()');
  for (let i = 0; i < 3; i++) await admin.$('room-status').dispatch('click');
  const box = admin.$('route-details');
  assert.equal(box.hidden, false);
  assert.equal(box.querySelectorAll('[data-route]').length, 1);
  assert.equal(box.querySelectorAll('[data-assign-response]').length, 1);
  assert.equal(admin.$('status-details').childElementCount, 2);
  // Atribuir re-renderiza: o pedido atribuído some do diálogo.
  box.querySelector('[data-assign-connection]').value = connection.id;
  await box.dispatch('click', { target: box.querySelector('[data-assign-response]') });
  await settle();
  assert.equal(admin.posts('/api/execution-connections').length, 1);
  assert.equal(box.querySelectorAll('[data-assign-response]').length, 0);
  assert.equal(box.querySelectorAll('[data-route]').length, 1);
  // Salvar rota relê o diálogo sem duplicar.
  const route = box.querySelector('[data-route]');
  route.value = connection.id;
  await box.dispatch('change', { target: route });
  await settle();
  assert.equal(admin.posts('/api/connection-routes').length, 1);
  assert.equal(box.querySelectorAll('[data-route]').length, 1);
});

test('aprovar conexão relê o pedido, os participantes e a lista de conexões aberta', async t => {
  let approved = false;
  const p = await panel(t, {
    routes: {
      'GET /api/connection-requests': () =>
        json(200, {
          requests: approved
            ? []
            : [{ id: 'req-1', principal_id: 'codex', principal_name: 'Codex', verification_code: 'ABCDE' }],
        }),
      'POST /api/connection-requests/req-1': () => {
        approved = true;
        return json(200, { ok: true });
      },
      'GET /api/connections': () =>
        json(200, { connections: approved ? [{ id: 'conn-new', state: 'active', client_kind: 'codex' }] : [] }),
    },
  });
  p.server.routes['GET /api/rooms'] = () => json(200, { rooms: [{ ...p.server.detail, messages: undefined }] });
  await p.run('refresh()');
  p.run("state.connectionFocus = { id: 'codex', name: 'Codex', kind: 'agent', identity_mode: 'durable' }");
  await p.run('reloadConnectionList()');
  assert.match(p.$('connection-list').textContent, /Nenhuma conexão/);
  await p.run('loadConnectionDesk()');
  const form = p.$('connection-request-list').querySelector('form'),
    box = form.querySelector('input[name=room]');
  box.checked = true;
  await p.$('connection-request-list').dispatch('click', { target: form.querySelector('[data-approve-connection]') });
  await settle();
  assert.equal(p.posts('/api/connection-requests/req-1').length, 1);
  assert.match(p.$('connection-request-list').textContent, /Nenhum pedido de conexão pendente/);
  assert.match(p.$('connection-list').textContent, /Ativa · codex/);
});

test('data inválida em mensagem não derruba a sala', async t => {
  const p = await panel(t);
  p.server.detail.messages = [message(1, { created_at: 'não é data' }), message(2, { created_at: null }), message(3)];
  await p.run('refresh()');
  assert.deepEqual(p.messageIds(), ['1', '2', '3']);
  const times = p.$('messages').querySelectorAll('time');
  assert.equal(times[0].textContent, 'Horário indisponível');
  assert.equal(times[0].getAttribute('datetime'), null);
  assert.equal(times[1].textContent, 'Horário indisponível');
  assert.equal(times[2].getAttribute('datetime'), new Date(1800000000003).toISOString());
  assert.equal(p.run('dateText("x")'), 'Data indisponível');
});

test('api() traduz HTML de proxy, corpo inesperado e falha de rede em mensagens legíveis', async t => {
  const p = await panel(t);
  p.server.routes['GET /api/broken'] = () => ({ status: 502, body: '<html><body>502 Bad Gateway</body></html>' });
  p.server.routes['GET /api/html'] = () => ({ status: 200, body: '<!doctype html><p>login</p>' });
  p.server.routes['GET /api/empty'] = () => ({ status: 200, body: '' });
  const failure = await p.run("api('/broken')").catch(error => error);
  assert.equal(failure.status, 502);
  assert.match(failure.message, /HTTP 502/);
  assert.doesNotMatch(failure.message, /Unexpected token|JSON/);
  const odd = await p.run("api('/html')").catch(error => error);
  assert.equal(odd.status, 200);
  assert.match(odd.message, /formato inesperado \(HTTP 200\)/);
  assert.equal(JSON.stringify(await p.run("api('/empty')")), '{}');
  p.sandbox.fetchImpl = async () => {
    throw new TypeError('Failed to fetch');
  };
  const offline = await p.run("api('/rooms')").catch(error => error);
  assert.match(offline.message, /Sem conexão com o servidor/);
  assert.equal(offline.cause.message, 'Failed to fetch');
});

test('respostas atrasadas de loadRooms e loadRoom não sobrescrevem estado mais novo', async t => {
  const p = await panel(t);
  const held = [];
  p.server.routes['GET /api/rooms'] = async () => {
    const gate = deferred();
    held.push(gate);
    return gate.promise;
  };
  const first = p.run('loadRooms()'),
    second = p.run('loadRooms()');
  await settle();
  held[1].resolve(json(200, { rooms: [{ ...room({ title: 'Nova lista' }), messages: undefined }] }));
  await second;
  held[0].resolve(json(200, { rooms: [{ ...room({ title: 'Lista velha' }), messages: undefined }] }));
  await first;
  assert.equal(p.state().rooms[0].title, 'Nova lista');

  const detail = [];
  p.server.routes['GET /api/rooms/room-1'] = async () => {
    const gate = deferred();
    detail.push(gate);
    return gate.promise;
  };
  const older = p.run("loadRoom('room-1')"),
    newer = p.run("loadRoom('room-1')");
  await settle();
  detail[1].resolve(json(200, room({ title: 'Título novo', messages: [message(1)] })));
  await newer;
  detail[0].resolve(json(200, room({ title: 'Título velho', messages: [message(1, { body: 'velho' })] })));
  await older;
  assert.equal(p.state().selected.title, 'Título novo');
  assert.equal(p.$('room-title').textContent, 'Título novo');
  assert.equal(p.state().messages[0].body, 'Mensagem 1');

  // Trocar de sala vence a releitura atrasada da sala anterior.
  p.server.routes['GET /api/rooms/room-2'] = () => json(200, room({ id: 'room-2', title: 'Outra sala' }));
  p.server.routes['GET /api/rooms/room-2/files'] = () => json(200, { files: [], next_cursor: null, quota: null });
  const late = p.run("loadRoom('room-1')");
  await settle();
  await p.run("loadRoom('room-2', { reset: true })");
  detail.at(-1).resolve(json(200, room({ title: 'Releitura atrasada' })));
  await late;
  assert.equal(p.state().selected.id, 'room-2');
  assert.equal(p.$('room-title').textContent, 'Outra sala');

  // Duas escolhas rápidas: a resposta da primeira sala, se chegar por último, não desfaz a segunda.
  const slow = deferred();
  p.server.routes['GET /api/rooms/room-3'] = () => slow.promise;
  p.server.routes['GET /api/rooms/room-3/files'] = () => json(200, { files: [], next_cursor: null, quota: null });
  const earlier = p.run("loadRoom('room-3', { reset: true })");
  await settle();
  await p.run("loadRoom('room-2', { reset: true })");
  slow.resolve(json(200, room({ id: 'room-3', title: 'Escolha anterior' })));
  await earlier;
  assert.equal(p.state().selected.id, 'room-2');
  assert.equal(p.$('room-title').textContent, 'Outra sala');
});

test('SSE: arquivo novo atualiza o catálogo e a reconexão relê o que se perdeu', async t => {
  const p = await panel(t),
    stream = p.streams.at(-1),
    fileCalls = () => p.calls.filter(call => call.path === '/api/rooms/room-1/files').length;
  assert.equal(fileCalls(), 1);
  p.server.files = [file, { ...file, id: 'file-2', name: 'patch.diff', sha256: 'b'.repeat(64) }];
  stream.listeners.get('update')({ data: JSON.stringify({ room_id: 'room-1', type: 'files', event_id: 7 }) });
  await p.flushTimers({ only: 300 });
  assert.equal(fileCalls(), 2);
  assert.equal(p.state().roomFiles.length, 2);
  assert.equal(p.$('review-file').options.length, 3);
  // Evento de outra sala ou de outro tipo não relê o catálogo.
  stream.listeners.get('update')({ data: JSON.stringify({ room_id: 'room-9', type: 'files' }) });
  stream.listeners.get('update')({ data: JSON.stringify({ room_id: 'room-1', type: 'turn' }) });
  await p.flushTimers({ only: 300 });
  assert.equal(fileCalls(), 2);
  const roomReads = () => p.calls.filter(call => call.path === '/api/rooms').length,
    before = roomReads();
  stream.onopen();
  await p.flushTimers({ only: 300 });
  assert.equal(roomReads(), before, 'primeira abertura não relê');
  stream.onerror();
  assert.equal(p.$('connection').lastElementChild.textContent, 'Reconectando…');
  stream.onopen();
  await p.flushTimers({ only: 300 });
  assert.equal(roomReads(), before + 1);
  assert.equal(fileCalls(), 3);
  assert.equal(p.$('connection').lastElementChild.textContent, 'Painel conectado');
});

test('lista de mensagens é incremental: nós existentes ficam intactos', async t => {
  const p = await panel(t);
  p.server.detail.messages = [message(2), message(3)];
  await p.run('refresh()');
  const [two, three] = p.$('messages').children;
  assert.deepEqual(p.messageIds(), ['2', '3']);
  p.server.detail.messages = [message(2), message(3), message(4)];
  await p.run('refresh()');
  assert.deepEqual(p.messageIds(), ['2', '3', '4']);
  assert.equal(p.$('messages').children[0], two);
  assert.equal(p.$('messages').children[1], three);
  // Página anterior entra antes sem mover os nós atuais.
  p.server.routes['GET /api/rooms/room-1'] = call =>
    json(200, call.query.before ? room({ messages: [message(1)] }) : p.server.detail);
  await p.run("loadRoom('room-1', { before: 2 })");
  assert.deepEqual(p.messageIds(), ['1', '2', '3', '4']);
  assert.equal(p.$('messages').children[1], two);
  // Mensagem alterada é substituída; as demais seguem as mesmas.
  p.server.detail.messages = [message(2), message(3, { body: 'editada' }), message(4)];
  await p.run('refresh()');
  assert.equal(p.$('messages').children[1], two);
  assert.notEqual(p.$('messages').children[2], three);
  assert.equal(p.$('messages').children[2].querySelector('.message-body').textContent, 'editada');
  assert.equal(p.$('messages').htmlWrites, 0, 'a lista nunca é refeita por innerHTML');
});

test('mensagem preserva texto literal, parecer e arquivos; sala vazia mostra o convite certo', async t => {
  const p = await panel(t);
  assert.match(p.$('messages').textContent, /Use @ para mencionar/);
  p.server.detail.messages = [
    message(1, {
      body: '<img src=x onerror=alert(1)>',
      author_name: '<b>Autor</b>',
      artifact_review: { file_id: 'file-1', sha256: 'a'.repeat(64), verdict: 'approved', read_complete: false },
      files: [file],
      mentions: ['admin'],
      reply_to: 7,
      requires_response: true,
    }),
  ];
  await p.run('refresh()');
  const article = p.$('messages').children[0];
  assert.equal(article.querySelector('.message-body').textContent, '<img src=x onerror=alert(1)>');
  assert.equal(article.querySelector('strong').textContent, '<b>Autor</b>');
  // Parecer pelo nome do arquivo; identificador e SHA-256 só em "Detalhes técnicos".
  const review = article.querySelector('.artifact-review');
  assert.equal(
    review.querySelector('.artifact-review-text').textContent,
    'Parecer Aprovado · leitura não declarada: “nota.md”',
  );
  assert.equal(review.querySelector('summary').textContent, 'Detalhes técnicos');
  assert.match(review.querySelector('.artifact-review-tech').textContent, /arquivo file-1SHA-256 a{64}$/);
  assert.match(article.querySelector('.message-files').innerHTML, /data-file-id="file-1"/);
  assert.match(article.textContent, /Mencionados: Chefe/);
  assert.match(article.textContent, /Resposta à mensagem #7/);
  assert.equal(article.querySelectorAll('[data-reply-message]').length, 1);
  assert.equal(p.$('messages').querySelectorAll('.no-messages').length, 0);
});

test('lista de participantes só é reconstruída quando algo visível muda', async t => {
  const p = await panel(t),
    list = p.$('participant-list'),
    writes = list.htmlWrites;
  assert(writes >= 1);
  for (let i = 0; i < 5; i++) await p.activity();
  await p.run('refresh()');
  assert.equal(list.htmlWrites, writes);
  p.panelStub.participantStatus = id =>
    id === 'codex' ? { state: 'active', label: 'Trabalhando', elapsed_ms: 1000 } : { state: 'idle' };
  await p.activity();
  assert.equal(list.htmlWrites, writes + 1);
  assert.match(list.innerHTML, /work-spinner/);
  await p.activity();
  assert.equal(list.htmlWrites, writes + 1);
});

test('estado desconhecido tem rótulo legível e avisos simultâneos se acumulam', async t => {
  const p = await panel(t);
  p.server.detail = room({ state: 'suspended' });
  await p.run('refresh()');
  assert.equal(p.$('room-state').textContent, 'Estado não reconhecido');
  assert.doesNotMatch(p.$('room-list').innerHTML, /undefined/);
  assert.match(p.$('room-list').innerHTML, /Estado não reconhecido/);
  p.run("toast('Primeiro erro'); toast('Segundo erro')");
  const second = p.$('toast').children[1];
  p.run("toast('Primeiro erro')");
  assert.equal(p.$('toast').children[0], second, 'aviso já exibido não é recriado');
  assert.deepEqual(
    p.$('toast').children.map(node => node.textContent),
    ['Segundo erro', 'Primeiro erro'],
  );
  await p.flushTimers({ only: 6000 });
  assert.equal(p.$('toast').childElementCount, 0);
  assert.equal(p.$('toast').hidden, false, 'a região viva continua renderizada, só vazia');
  // Erro (guard) fica marcado e dura mais que o aviso comum.
  p.run("guard(() => { throw new Error('Falhou feio'); })()");
  await settle();
  const error = p.$('toast').children.at(-1);
  assert.equal(error.textContent, 'Falhou feio');
  assert.equal(error.dataset.tone, 'error');
  await p.flushTimers({ only: 6000 });
  assert.equal(p.$('toast').childElementCount, 1);
  await p.flushTimers({ only: 12000 });
  assert.equal(p.$('toast').childElementCount, 0);
});

test('permissão de membro com texto inesperado é escapada no select', async t => {
  const p = await panel(t);
  p.server.detail = room({
    participants: [
      {
        id: 'x',
        name: 'Agente',
        kind: 'agent',
        role: '"><img src=x onerror=alert(1)>',
        enabled: true,
        provider: 'codex',
      },
    ],
  });
  await p.run('refresh()');
  await p.$('room-members').dispatch('click');
  const html = p.$('room-member-controls').innerHTML;
  assert(!html.includes('"><img'));
  assert(html.includes('value="&quot;&gt;&lt;img src=x onerror=alert(1)&gt;"'));
});

test('Auditoria: pagina com "carregar mais", escapa textos e esconde seção de backend antigo', async t => {
  const page = before =>
    before
      ? {
          entries: [{ id: 3, actor_name: 'Chefe', action: 'room.update', created_at: 1800000000000 }],
          next_before_id: null,
        }
      : {
          entries: [
            {
              id: 9,
              actor_id: 'admin',
              actor_name: '<script>x</script>',
              action: 'participant.update',
              target_type: 'principal',
              target_id: 'codex',
              room_id: 'room-1',
              details: { can_contact: true, note: '<b>' },
              created_at: 1800000000000,
            },
            { id: 8, actor_name: 'Chefe', action: 'configure_room', created_at: 'inválida' },
          ],
          next_before_id: 8,
        };
  const p = await panel(t, {
    routes: {
      'GET /api/audit/admin': call => json(200, page(call.query.before_id)),
      'GET /api/audit/direct/access': () => json(404, { error: 'Não encontrado.' }),
    },
  });
  await p.$('admin-audit').dispatch('click');
  await settle();
  assert.equal(p.$('admin-audit-dialog').open, true);
  assert.equal(p.$('admin-audit-actions').hidden, false);
  assert.equal(p.$('admin-audit-access').hidden, true);
  assert.equal(p.$('admin-audit-unavailable').hidden, true);
  const list = p.$('admin-audit-actions-list');
  assert(!list.innerHTML.includes('<script>'));
  assert(list.innerHTML.includes('&lt;script&gt;x&lt;/script&gt;'));
  assert(list.innerHTML.includes('&lt;b&gt;'));
  assert.match(list.textContent, /sala: Implantação/);
  assert.match(list.textContent, /Data indisponível/);
  assert.match(list.textContent, /Configurou a sala/);
  assert.match(list.textContent, /participant\.update/, 'ação desconhecida aparece crua');
  assert.match(list.textContent, /participante: Participante codex/);
  assert.equal(p.$('admin-audit-actions-more').hidden, false);
  await p.$('admin-audit-actions-more').dispatch('click');
  await settle();
  const pages = p.calls.filter(call => call.path === '/api/audit/admin');
  assert.equal(pages.at(-1).query.before_id, '8');
  assert.equal(pages.at(-1).query.limit, '50');
  assert.equal((list.innerHTML.match(/data-audit-entry=/g) ?? []).length, 3);
  assert.equal(p.$('admin-audit-actions-more').hidden, true);
  assert.match(p.$('admin-audit-actions-status').textContent, /3 registros carregados\. Fim do registro\./);

  const access = await panel(t, {
    routes: {
      'GET /api/audit/admin': () => json(404, { error: 'Não encontrado.' }),
      'GET /api/audit/direct/access': () =>
        json(200, {
          entries: [
            {
              id: 4,
              actor_name: 'Chefe',
              action: 'messages',
              participant_a: 'codex',
              participant_b: 'admin',
              cursor: 0,
              limit_count: 50,
              created_at: 1800000000000,
            },
          ],
          next_before_id: null,
        }),
      'GET /api/participants': () =>
        json(200, {
          participants: [
            { id: 'codex', name: 'Codex', role: 'agent', kind: 'agent', enabled: true },
            { id: 'admin', name: 'Chefe', role: 'admin', kind: 'human', enabled: true },
          ],
        }),
    },
  });
  await access.$('admin-audit').dispatch('click');
  await settle();
  assert.equal(access.$('admin-audit-actions').hidden, true);
  assert.equal(access.$('admin-audit-access').hidden, false);
  assert.match(access.$('admin-audit-access-list').textContent, /Consultou mensagens diretas de um par/);
  assert.match(access.$('admin-audit-access-list').textContent, /Codex ↔ Chefe · até 50 mensagens/);
  assert.doesNotMatch(access.$('admin-audit-access-list').textContent, /cursor|#0/);

  const old = await panel(t, {
    routes: {
      'GET /api/audit/admin': () => ({ status: 404, body: '<html>404</html>' }),
      'GET /api/audit/direct/access': () => json(404, { error: 'Não encontrado.' }),
    },
  });
  await old.$('admin-audit').dispatch('click');
  await settle();
  assert.equal(old.$('admin-audit-dialog').open, false);
  assert.equal(old.$('admin-audit').hidden, true);
  assert.match(old.$('toast').textContent, /ainda não oferece o registro de auditoria/);

  const observer = await panel(t, { principal: { id: 'obs', name: 'Olga', kind: 'human', role: 'observer' } });
  await observer.$('admin-audit').dispatch('click');
  await settle();
  assert(!observer.calls.some(call => call.path.startsWith('/api/audit/')));
  assert.equal(observer.$('admin-audit-dialog').open, false);
});

test('salvar a sala avisa quando a conversão para limites zerou os contadores', async t => {
  let reset = { turn_count: 4, chars_used: 12345 };
  const p = await panel(t, {
    routes: { 'PATCH /api/rooms/room-1': () => json(200, { ...room(), counters_reset: reset }) },
  });
  for (const expected of [/Antes: 4 contribuições e 12\.345 caracteres/, null]) {
    await p.$('edit-room').dispatch('click');
    const form = p.$('edit-room-form');
    assert.equal(p.$('edit-room-dialog').open, true);
    form.elements.limit_policy.value = 'bounded';
    await form.dispatch('submit');
    await settle();
    const patch = p.calls.filter(call => call.method === 'PATCH').at(-1);
    assert.equal(patch.body.limit_policy, 'bounded');
    assert.match(p.$('toast').textContent, /Sala atualizada/);
    if (expected) assert.match(p.$('toast').textContent, expected);
    else assert.equal(p.$('toast').childElementCount, 1);
    await p.flushTimers({ only: 6000 });
    reset = null;
  }
});

const portableCheck = 'if command -v sha256sum >/dev/null 2>&1; then sha256sum -c -; else shasum -a 256 -c -; fi';
const portableHash =
  'if command -v sha256sum >/dev/null 2>&1; then sha256sum smartme-connect.mjs; else shasum -a 256 smartme-connect.mjs; fi';
const sha = 'c'.repeat(64),
  sameOrigin = { client: { download_url: 'https://smartme.example.test/client.mjs', sha256: sha } };
// Linhas que um terminal executaria (comentários não contam).
const runnable = command => command.split('\n').filter(line => line.trim() && !line.trim().startsWith('#'));

test('/connect gera download conferido de forma portátil, variante PowerShell e nome que segue o cliente', async () => {
  const page = connectPage({ manifest: sameOrigin });
  await settle();
  const command = page.$('setup-command').value;
  assert.deepEqual(command.split('\n').slice(0, 3), [
    "curl -fSLo smartme-connect.mjs 'https://smartme.example.test/client.mjs' \\",
    "  && { echo '" + sha + "  smartme-connect.mjs' | " + portableCheck + ' \\',
    "    || { rm -f smartme-connect.mjs; echo 'SHA-256 não confere; arquivo apagado.' >&2; false; }; } \\",
  ]);
  assert(command.split('\n')[3].startsWith("  && node smartme-connect.mjs setup --url 'https://smartme.example.test'"));
  assert.match(page.$('setup-verify-help').textContent, /apagam smartme-connect\.mjs e não executam/);
  assert(page.$('setup-command').rows >= command.split('\n').length, 'sem field-sizing, as linhas cabem');
  assert(command.includes("--name 'Codex-meu-servidor'"));
  assert.equal(page.$('setup-name').placeholder, 'Codex-meu-servidor', 'placeholder e comando usam o mesmo nome');
  assert.equal(page.$('setup-hash-status').textContent, 'SHA-256 do conector lido de /.well-known/smartme.json.');
  const windows = page.$('setup-command-windows').value.split('\n');
  assert.equal(
    windows[0],
    "Invoke-WebRequest -UseBasicParsing -Uri 'https://smartme.example.test/client.mjs' -OutFile smartme-connect.mjs",
  );
  assert.equal(windows[1], "if ((Get-FileHash -Algorithm SHA256 smartme-connect.mjs).Hash -eq '" + sha + "') {");
  assert(windows[2].startsWith("  node smartme-connect.mjs setup --url 'https://smartme.example.test' --client codex"));
  assert.equal(windows[3], '} else {');
  assert.match(windows.slice(4).join('\n'), /Remove-Item smartme-connect\.mjs[\s\S]*Write-Error/);
  // Aspas: POSIX usa '"'"', PowerShell dobra a aspa simples.
  page.$('setup-name').value = "Codex ' teste";
  await page.$('setup-name').dispatch('input');
  assert(page.$('setup-command').value.includes(`--name 'Codex '"'"' teste'`));
  assert(page.$('setup-command-windows').value.includes("--name 'Codex '' teste'"));
  page.$('setup-name').value = '';
  await page.$('setup-name').dispatch('input');
  page.$('setup-client').value = 'claude';
  await page.$('setup-client').dispatch('change');
  assert.equal(page.$('setup-name').value, 'Claude-meu-servidor');
  assert.equal(page.$('setup-name').placeholder, 'Claude-meu-servidor');
  assert(page.$('setup-command').value.includes("--client claude --identity 'session-"));
  page.$('setup-name').value = 'Claude-projeto';
  await page.$('setup-name').dispatch('input');
  page.$('setup-client').value = 'cursor';
  await page.$('setup-client').dispatch('change');
  assert.equal(page.$('setup-name').value, 'Claude-projeto');
  page.$('setup-name').value = '';
  await page.$('setup-name').dispatch('input');
  assert(page.$('setup-command').value.includes("--name 'Cursor-meu-servidor'"));
});

test('/connect sem hash confiável nunca executa o node: baixa, mostra o hash e comenta a execução', async () => {
  for (const options of [
    { fail: true },
    { manifest: { client: { download_url: 'javascript:x', sha256: sha } } },
    { manifest: { client: { download_url: 'https://smartme.example.test/client.mjs', sha256: 'curto' } } },
    // L3: só HTTPS e da mesma origem da página.
    { manifest: { client: { download_url: 'http://smartme.example.test/client.mjs', sha256: sha } } },
    { manifest: { client: { download_url: 'https://outro.example.test/client.mjs', sha256: sha } } },
    { manifest: sameOrigin, origin: 'http://smartme.example.test' },
    {
      manifest: { client: { download_url: 'http://smartme.example.test/client.mjs', sha256: sha } },
      origin: 'http://smartme.example.test',
    },
  ]) {
    const page = connectPage(options),
      label = JSON.stringify(options);
    await settle();
    const command = page.$('setup-command').value,
      windows = page.$('setup-command-windows').value;
    assert(!command.includes('sha256sum -c'), label);
    assert(!command.includes('outro.example.test'), label);
    assert.deepEqual(
      runnable(command),
      [
        `curl -fSLo smartme-connect.mjs '${options.origin ?? 'https://smartme.example.test'}/client.mjs' \\`,
        '  && ' + portableHash,
      ],
      label,
    );
    assert.match(
      command,
      /\n# Compare o hash acima com client\.sha256 em .*\/\.well-known\/smartme\.json\. Só se forem iguais, execute:\n# node smartme-connect\.mjs setup /,
    );
    assert(command.includes('--no-wait --json --no-install'));
    assert.deepEqual(
      runnable(windows).map(line => line.split(' ')[0]),
      ['Invoke-WebRequest', '(Get-FileHash'],
      label,
    );
    assert.match(windows, /\n# node smartme-connect\.mjs setup /);
    assert.match(
      page.$('setup-hash-status').textContent,
      /Não foi possível ler um SHA-256 confiável.*não executam o conector/,
    );
    assert.match(page.$('setup-verify-help').textContent, /só baixam smartme-connect\.mjs e mostram o hash/);
    assert.doesNotMatch(page.$('setup-verify-help').textContent, /não executam o conector/);
  }
});

test('/connect só reescreve o status do hash quando o texto muda', async () => {
  const page = connectPage({ manifest: sameOrigin });
  await settle();
  const writes = page.$('setup-hash-status').textWrites;
  for (const name of ['a', 'ab', 'abc']) {
    page.$('setup-name').value = name;
    await page.$('setup-name').dispatch('input');
  }
  page.$('setup-client').value = 'claude';
  await page.$('setup-client').dispatch('change');
  assert.equal(page.$('setup-hash-status').textWrites, writes);
});

test('B1: com diálogo modal aberto o aviso mora no diálogo e volta ao body ao fechar', async t => {
  const p = await panel(t);
  p.run("toast('Antes do diálogo')");
  assert.equal(p.$('toast').parentNode, p.document.body);
  await p.$('room-status').dispatch('click');
  await settle();
  assert.equal(p.$('status-dialog').open, true);
  assert.equal(p.$('toast').parentNode, p.$('status-dialog'), 'abrir o diálogo já leva a região');
  p.run("toast('Durante o diálogo')");
  assert.equal(p.$('toast').parentNode, p.$('status-dialog'));
  assert.match(p.$('toast').textContent, /Durante o diálogo/);
  p.$('status-dialog').close();
  await settle();
  assert.equal(p.$('toast').parentNode, p.document.body);
  assert.match(p.$('toast').textContent, /Durante o diálogo/, 'avisos visíveis acompanham a região');
  // Navegador sem evento toggle em <dialog>: o close sozinho devolve a região ao body.
  await p.$('room-status').dispatch('click');
  await settle();
  assert.equal(p.$('toast').parentNode, p.$('status-dialog'));
  Object.assign(p.$('status-dialog'), { open: false, modal: false });
  await p.$('status-dialog').dispatch('close');
  assert.equal(p.$('toast').parentNode, p.document.body);
});

test('B1: rota não salva volta ao valor do servidor e o erro aparece no diálogo', async t => {
  const connections = ['conn-aaaaaaaa', 'conn-bbbbbbbb'].map(id => ({
    id,
    state: 'active',
    client_kind: 'codex',
    rooms: [{ room_id: 'room-1', role: 'speaker' }],
  }));
  const p = await panel(t, {
    routes: {
      'GET /api/connection-routes': () =>
        json(200, { routes: [{ principal_id: 'codex', connection_id: 'conn-aaaaaaaa' }] }),
      'GET /api/connections': () => json(200, { connections }),
      'POST /api/connection-routes': () => json(500, { error: 'Banco indisponível.' }),
    },
  });
  await p.$('room-status').dispatch('click');
  await settle();
  const box = p.$('route-details');
  let select = box.querySelector('[data-route]');
  assert.equal(select.value, 'conn-aaaaaaaa');
  select.value = 'conn-bbbbbbbb';
  await box.dispatch('change', { target: select });
  await settle();
  select = box.querySelector('[data-route]');
  assert.equal(select.value, 'conn-aaaaaaaa', 'o select mostra a rota que o servidor tem');
  const alert = box.children[0];
  assert.equal(alert.getAttribute('role'), 'alert');
  assert.match(alert.textContent, /A rota não foi salva: Banco indisponível\./);
  assert.doesNotMatch(p.$('toast').textContent, /Rota definida/);
  assert.equal(box.querySelectorAll('[data-route]').length, 1);
});

test('D1: região de avisos sempre renderizada, anunciando só adições', () => {
  const tag = indexHtml.match(/<div id="toast"[^>]*>/)[0];
  assert.match(tag, /role="status"/);
  assert.match(tag, /aria-atomic="false"/);
  assert.match(tag, /aria-relevant="additions"/);
  assert.doesNotMatch(tag, /\shidden/);
  assert.match(stylesCss, /\.toast:empty\{/);
  assert.match(stylesCss, /\.toast\{left:0;right:0;margin-inline:auto;width:fit-content;transform:none\}/);
});

test('D3: Registro de auditoria abre carregando e mostra erro (não-404) na própria seção', async t => {
  const held = deferred();
  let fail = true;
  const p = await panel(t, {
    routes: {
      'GET /api/audit/admin': () => held.promise,
      'GET /api/audit/direct/access': () =>
        fail ? json(500, { error: 'Falha no banco.' }) : json(200, { entries: [], next_before_id: null }),
    },
  });
  const opening = p.$('admin-audit').dispatch('click');
  await settle();
  assert.equal(p.$('admin-audit-dialog').open, true, 'abre antes de os registros chegarem');
  assert.equal(p.$('admin-audit-actions-status').textContent, 'Carregando…');
  assert.match(p.$('admin-audit-access-status').textContent, /Não foi possível carregar: Falha no banco\./);
  assert.equal(p.$('admin-audit-access-status').classList.contains('error'), true);
  assert.equal(p.$('admin-audit-access').hidden, false, 'erro não esconde a seção (só 404 esconde)');
  held.resolve(json(200, { entries: [], next_before_id: null }));
  await opening;
  await settle();
  assert.equal(p.$('admin-audit-actions-status').textContent, '');
  assert.match(p.$('admin-audit-actions-list').innerHTML, /Nenhum registro/);
  assert.doesNotMatch(p.$('toast').textContent, /Falha no banco/, 'erro fica no diálogo, sem toast duplicado');
  fail = false;
  await p.$('admin-audit-refresh').dispatch('click');
  await settle();
  assert.equal(p.$('admin-audit-access-status').classList.contains('error'), false);
  assert.match(p.$('admin-audit-access-list').innerHTML, /Nenhum registro/);
});

test('D4/D6: registros legíveis e foco no status quando acabam as páginas', async t => {
  const pages = {
    first: {
      entries: [
        {
          id: 20,
          actor_name: 'Chefe',
          action: 'configure_room',
          target_type: 'room',
          target_id: 'room-1',
          room_id: 'room-1',
          details: { fields: ['limit_policy'], values: { limit_policy: 'bounded' } },
          created_at: 1800000000000,
        },
        {
          id: 19,
          actor_name: 'Chefe',
          action: 'approve_join',
          target_type: 'join_request',
          target_id: 'abcdef12-3456',
          room_id: null,
          details: {},
          created_at: 1800000000000,
        },
        {
          id: 18,
          actor_name: 'Chefe',
          action: 'create_room',
          target_type: 'room',
          target_id: 'room-1',
          room_id: 'room-1',
          details: null,
          created_at: 1800000000000,
        },
      ],
      next_before_id: 18,
    },
    last: {
      entries: [
        {
          id: 5,
          actor_name: 'Chefe',
          action: 'set_member',
          target_type: 'principal',
          target_id: 'codex',
          room_id: 'room-1',
          details: [],
          created_at: 1800000000000,
        },
      ],
      next_before_id: null,
    },
  };
  const p = await panel(t, {
    routes: {
      'GET /api/audit/admin': call => json(200, call.query.before_id ? pages.last : pages.first),
      'GET /api/audit/direct/access': () =>
        json(200, {
          entries: [
            {
              id: 3,
              actor_name: 'Chefe',
              action: 'messages',
              participant_a: 'codex',
              participant_b: 'admin',
              cursor: 120,
              limit_count: 50,
              created_at: 1800000000000,
            },
            {
              id: 2,
              actor_name: 'Chefe',
              action: 'threads',
              cursor: Number.MAX_SAFE_INTEGER,
              limit_count: 1,
              created_at: 1800000000000,
            },
            {
              id: 1,
              actor_name: 'Chefe',
              action: 'messages',
              participant_a: 'codex',
              participant_b: 'admin',
              cursor: 0,
              limit_count: 1,
              created_at: 1800000000000,
            },
          ],
          next_before_id: null,
        }),
      'GET /api/participants': () =>
        json(200, {
          participants: [
            { id: 'codex', name: 'Codex', role: 'agent', kind: 'agent', enabled: true },
            { id: 'admin', name: 'Chefe', role: 'admin', kind: 'human', enabled: true },
          ],
        }),
    },
  });
  await p.$('admin-audit').dispatch('click');
  await settle();
  const entries = () => p.$('admin-audit-actions-list').innerHTML.split('</article>').filter(Boolean);
  const [configure, approve, create] = entries();
  assert.match(configure, /<strong>Configurou a sala<\/strong>/);
  assert.match(configure, /· sala: Implantação<\/small>/);
  assert.doesNotMatch(configure, /alvo|room-1/);
  assert.equal(configure.split('sala: Implantação').length, 2, 'alvo igual à própria sala é omitido');
  assert(configure.includes('<p>{\n  &quot;fields&quot;: [\n    &quot;limit_policy&quot;\n  ],'), 'JSON indentado');
  assert.match(approve, /Aprovou o pedido de conexão/);
  assert.match(approve, /pedido de conexão: abcdef12/);
  assert.doesNotMatch(approve, /<p>/, 'detalhes vazios omitidos');
  assert.match(create, /<strong>Criou a sala<\/strong>/);
  assert.doesNotMatch(create, /<p>/);
  const access = p.$('admin-audit-access-list').textContent;
  assert.match(access, /Codex ↔ Chefe · a partir da mensagem #120 · até 50 mensagens/);
  assert.match(access, /Listou os pares de mensagens diretas.*· até 1 par(?!es)/s);
  assert.doesNotMatch(access, /9007199254740991|#0\b|cursor/);
  assert.match(access, /Codex ↔ Chefe · até 1 mensagem(?!s)/);
  assert.match(indexHtml, /id="admin-audit-actions-more"[^>]*>Carregar ações anteriores</);
  assert.match(indexHtml, /id="admin-audit-access-more"[^>]*>Carregar consultas anteriores</);
  assert.match(
    indexHtml,
    /<div id="admin-audit-actions-list" class="audit-log" role="region" aria-label="Lista de ações administrativas">/,
  );
  assert.match(indexHtml, /<h2>Registro de auditoria<\/h2>/);
  FakeElement.lastFocused = null;
  await p.$('admin-audit-actions-more').dispatch('click');
  await settle();
  assert.equal(p.$('admin-audit-actions-more').hidden, true);
  assert.equal(FakeElement.lastFocused, p.$('admin-audit-actions-status'));
  assert.match(entries()[3], /Alterou o acesso à sala.*participante: Codex · sala: Implantação/s);
  assert.doesNotMatch(entries()[3], /<p>/);
});

test('D8: troca de sala e páginas anteriores não anunciam histórico; mensagem nova anuncia', async t => {
  const p = await panel(t),
    list = p.$('messages'),
    live = () => list.getAttribute('aria-live');
  assert.equal(live(), 'off', 'carga inicial da sala fica muda');
  await p.flushTimers({ only: 'raf' });
  assert.equal(live(), 'off', 'religa só no segundo quadro');
  await p.flushTimers({ only: 'raf' });
  assert.equal(live(), 'polite');
  p.server.detail.messages = [message(5)];
  await p.run('refresh()');
  assert.equal(live(), 'polite', 'mensagem nova da mesma sala é anunciada');
  p.server.routes['GET /api/rooms/room-1'] = call =>
    json(200, call.query.before ? room({ messages: [message(4)] }) : p.server.detail);
  await p.run("loadRoom('room-1', { before: 5 })");
  assert.equal(live(), 'off');
  await p.flushTimers({ only: 'raf' });
  await p.flushTimers({ only: 'raf' });
  assert.equal(live(), 'polite');
  // Perder a permissão de responder só esconde o botão: o nó da mensagem não é recriado.
  const [four, five] = list.children;
  assert.equal(five.querySelector('[data-reply-message]').hidden, false);
  p.server.detail = { ...p.server.detail, state: 'paused' };
  await p.run('refresh()');
  assert.equal(list.children[0], four);
  assert.equal(list.children[1], five);
  assert.equal(five.querySelector('[data-reply-message]').hidden, true);
  assert.equal(live(), 'polite');
});

test('D9: o editor avisa antes de salvar que time_only → limites zera os contadores', async t => {
  const p = await panel(t);
  p.server.detail = room({ turn_count: 1, chars_used: 4200 });
  await p.run('refresh()');
  await p.$('edit-room').dispatch('click');
  const form = p.$('edit-room-form'),
    note = p.$('edit-reset-note');
  assert.equal(note.hidden, true);
  form.elements.limit_policy.value = 'bounded';
  await form.elements.limit_policy.dispatch('change');
  assert.equal(note.hidden, false);
  assert.equal(
    note.textContent,
    'Ao salvar, contribuições e caracteres recomeçam do zero (hoje: 1 contribuição e 4.200 caracteres).',
  );
  form.elements.limit_policy.value = 'time_only';
  await form.elements.limit_policy.dispatch('change');
  assert.equal(note.hidden, true);
  assert.match(indexHtml, /<p id="edit-reset-note" class="muted small" role="status" hidden><\/p>/);
});

// Mini-analisador de string entre aspas simples do PowerShell: ' e U+2018–U+201B abrem/fecham;
// a mesma aspa dobrada vira literal. Devolve o valor e o que sobra depois da aspa de fechamento.
function parsePowerShellQuoted(text) {
  const quotes = /['\u2018-\u201B]/u;
  assert(quotes.test(text[0]));
  let value = '';
  for (let index = 1; index < text.length; index++) {
    if (!quotes.test(text[index])) {
      value += text[index];
      continue;
    }
    if (quotes.test(text[index + 1] ?? '')) {
      value += text[index];
      index++;
      continue;
    }
    return { value, rest: text.slice(index + 1) };
  }
  throw new Error('aspa sem fechamento');
}

test('L4: nome com aspas tipográficas não quebra nem injeta no comando do PowerShell', async () => {
  const page = connectPage({ manifest: sameOrigin }),
    hostile = "Ana’s agente ‘x‚ ‛y' ’; Remove-Item -Recurse C:\\ ; ’";
  await settle();
  page.$('setup-name').value = hostile;
  await page.$('setup-name').dispatch('input');
  const line = page.$('setup-command-windows').value.split('\n')[2],
    start = line.indexOf('--name ') + '--name '.length,
    parsed = parsePowerShellQuoted(line.slice(start));
  assert.equal(parsed.value, hostile, 'o nome volta inteiro como um único argumento');
  assert.equal(parsed.rest, ' --no-wait --json --no-install');
  assert(line.includes("Ana’’s agente ‘‘x‚‚ ‛‛y'' ’’;"));
});

test('N3: conferência que falha apaga o arquivo e não executa o node (comando real no sh)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-connect-cmd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin'),
    payload = join(dir, 'payload.mjs');
  writeFileSync(payload, 'console.log("conector");\n');
  mkdirSync(bin);
  // curl e node falsos: o curl copia o payload para o -o pedido; o node só registra que rodou.
  writeFileSync(join(bin, 'curl'), `#!/bin/sh\nwhile [ "$1" != "-fSLo" ]; do shift; done\ncp "${payload}" "$2"\n`);
  writeFileSync(join(bin, 'node'), '#!/bin/sh\necho NODE-EXECUTOU\n');
  for (const name of ['curl', 'node']) chmodSync(join(bin, name), 0o755);
  const good = createHash('sha256').update(readFileSync(payload)).digest('hex');
  for (const [hash, runs] of [
    [good, true],
    ['0'.repeat(64), false],
  ]) {
    const page = connectPage({
      manifest: { client: { download_url: 'https://smartme.example.test/client.mjs', sha256: hash } },
    });
    await settle();
    const out = spawnSync('sh', ['-c', page.$('setup-command').value], {
      cwd: dir,
      env: { ...process.env, PATH: bin + ':' + process.env.PATH },
      encoding: 'utf8',
    });
    assert.equal(out.stdout.includes('NODE-EXECUTOU'), runs, out.stdout + out.stderr);
    assert.equal(existsSync(join(dir, 'smartme-connect.mjs')), runs);
    assert.equal(out.status === 0, runs);
    if (!runs) assert.match(out.stderr, /SHA-256 não confere; arquivo apagado\./);
    rmSync(join(dir, 'smartme-connect.mjs'), { force: true });
  }
});

test('N5/N6: falha parcial da auditoria mantém registros antigos e a lista só é focável quando rola', async t => {
  let fail = false;
  const p = await panel(t, {
    routes: {
      'GET /api/audit/admin': () =>
        fail
          ? json(500, { error: 'Falha no banco.' })
          : json(200, {
              entries: [{ id: 1, actor_name: 'Chefe', action: 'pause_room', created_at: 1800000000000 }],
              next_before_id: null,
            }),
      'GET /api/audit/direct/access': () => json(200, { entries: [], next_before_id: null }),
    },
  });
  const list = p.$('admin-audit-actions-list');
  Object.assign(list, { scrollHeight: 900, clientHeight: 300 });
  await p.$('admin-audit').dispatch('click');
  await settle();
  assert.equal(list.getAttribute('tabindex'), '0');
  assert.equal(p.$('admin-audit-access-list').getAttribute('tabindex'), null, 'lista que não rola fica fora do Tab');
  fail = true;
  await p.$('admin-audit-refresh').dispatch('click');
  await settle();
  assert.match(list.innerHTML, /Pausou a sala/);
  assert.equal(
    p.$('admin-audit-actions-status').textContent,
    'Não foi possível carregar: Falha no banco. Mostrando os registros carregados antes. Use "Atualizar registros" para tentar de novo.',
  );
  Object.assign(list, { scrollHeight: 300 });
  for (const listener of p.globalListeners('resize')) listener();
  assert.equal(list.getAttribute('tabindex'), null);
  assert.match(
    indexHtml,
    /id="admin-audit-actions-list" class="audit-log" role="region" aria-label="Lista de ações administrativas">/,
  );
  assert.match(
    indexHtml,
    /id="admin-audit-access-list" class="audit-log" role="region" aria-label="Lista de consultas a mensagens diretas">/,
  );
});

test('N1/N4/N7: textareas sem corte, margem do erro da rota e botão com o sistema', () => {
  const connectHtml = portugueseHtml('connect.html');
  assert.match(
    stylesCss,
    /#setup-command,#setup-command-windows\{field-sizing:content;max-height:60dvh;overflow:auto\}/,
  );
  assert.match(stylesCss, /#route-details \.error\[role=alert\]\{margin:8px 0\}/);
  assert.match(connectHtml, />Copiar comando \(Linux\/macOS\)</);
  assert.match(connectHtml, /<span id="setup-verify-help">/);
});

test('etiqueta AGENTE segue author_kind e, sem ele (servidor 1.9.0), o provedor', async t => {
  const p = await panel(t);
  p.server.detail.messages = [
    message(1, { provider: 'external', author_kind: 'agent', author_name: 'Grok' }),
    message(2, { provider: 'external', author_kind: 'human', author_name: 'Pessoa' }),
    message(3, { provider: 'codex', author_kind: 'human', author_name: 'Humano com provedor codex' }),
    message(4, { provider: 'codex', author_name: 'Codex legado' }),
    message(5, { provider: 'external', author_name: 'Externo legado' }),
  ];
  await p.run('refresh()');
  const tagged = p
    .$('messages')
    .children.map(node => [...node.querySelectorAll('.message-tag')].some(tag => tag.textContent === 'AGENTE'));
  assert.deepEqual(tagged, [true, false, false, true, false]);
});
