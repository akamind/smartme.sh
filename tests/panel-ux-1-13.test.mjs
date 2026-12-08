// Painel 1.13, correções do gate de UX (UX-01 a UX-12): foco depois das ações do Chefe, escopo de
// salas sem rebaixamento por padrão, entregas à vista, presença declarada em três casos, recusas na
// língua do painel, histórico relido e contexto das decisões. O harness segue o navegador: só nó
// ligado e focável recebe foco, e document.activeElement cai no body quando o nó focado some.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FakeElement, json, message, settle } from './panel-harness.mjs';
import {
  adminPanel,
  button,
  card,
  clickJob,
  connection,
  consumers,
  control,
  delivery,
  deliveries,
  fileHtml,
  files,
  jobCard,
  openDeliveries,
  request,
  showConsumer,
  statusPanel,
  tombstone,
} from './panel-fixtures-1-13.mjs';

const indexHtml = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const active = p => p.document.activeElement;
// Clique como no navegador: o alvo recebe o foco e o clique sobe até o contêiner que delega.
const pressIn = async (container, target) => {
  target.focus();
  await container.dispatch('click', { target });
  await settle();
};
const activeData = p => ({ ...active(p).dataset });
const submitAction = async p => {
  await p.$('action-form').dispatch('submit');
  await settle();
};

test('UX-02: Histórico pelo teclado deixa o foco no botão do mesmo pedido, aberto e fechado', async t => {
  const p = await statusPanel(t, {
    routes: { 'GET /api/executions/events': () => json(200, { events: [] }) },
  });
  await clickJob(p, 'rr-3', 'history');
  assert.notEqual(active(p), p.document.body, 'o foco não cai no body');
  assert.deepEqual(activeData(p), { jobAction: 'history', jobType: 'response_request', jobId: 'rr-3' });
  assert.equal(active(p).getAttribute('aria-expanded'), 'true');
  assert.match(jobCard(p, 'rr-3').textContent, /Nenhuma ação registrada\./);
  await clickJob(p, 'rr-3', 'history');
  assert.deepEqual(activeData(p), { jobAction: 'history', jobType: 'response_request', jobId: 'rr-3' });
  assert.equal(active(p).getAttribute('aria-expanded'), 'false');
});

test('UX-02: depois de reabrir ou cancelar, o foco volta ao botão equivalente ou ao Histórico do pedido', async t => {
  const p = await statusPanel(t, {
    routes: {
      'POST /api/executions/reopen': () => json(200, { reopened: true, dispatch_seq: 3 }),
      'POST /api/response-requests/rr-1/cancel': () => {
        p.server.detail.response_requests = p.server.detail.response_requests.map(item =>
          item.id === 'rr-1' ? request('rr-1', { state: 'dismissed', outcome_code: 'cancelled' }) : item,
        );
        return json(200, { cancelled: true });
      },
    },
  });
  await clickJob(p, 'rr-1', 'reopen');
  control(p, 'reason').value = 'Worker reiniciado.';
  await submitAction(p);
  assert.equal(p.$('action-dialog').open, false);
  assert.deepEqual(activeData(p), { jobAction: 'reopen', jobType: 'response_request', jobId: 'rr-1' });
  await clickJob(p, 'rr-1', 'cancel');
  control(p, 'reason').value = 'Respondido por outro canal.';
  control(p, 'confirmed').checked = true;
  await submitAction(p);
  assert.equal(jobCard(p, 'rr-1').querySelector('[data-job-action=cancel]'), null, 'o pedido encerrado não cancela');
  assert.deepEqual(activeData(p), { jobAction: 'history', jobType: 'response_request', jobId: 'rr-1' });
});

test('UX-02: sem botão nem pedido, o foco vai ao título da lista, que é focável', async t => {
  const p = await statusPanel(t, {
    routes: {
      'POST /api/response-requests/rr-4/cancel': () => {
        p.server.detail.response_requests = p.server.detail.response_requests.filter(item => item.id !== 'rr-4');
        return json(200, { cancelled: true });
      },
    },
  });
  await clickJob(p, 'rr-4', 'cancel');
  control(p, 'reason').value = 'Pedido duplicado.';
  control(p, 'confirmed').checked = true;
  await submitAction(p);
  assert.equal(active(p).tagName, 'H3');
  assert.equal(active(p).getAttribute('tabindex'), '-1');
  assert.equal(active(p).textContent, 'Pedidos e execução');
});

test('UX-02: ampliar o escopo mantém o escopo aberto e o foco no controle equivalente', async t => {
  const other = { id: 'room-2', title: 'Apoio', participants: [{ id: 'codex', role: 'speaker' }] };
  const p = await adminPanel(t, {
    'GET /api/connections': () =>
      json(200, { connections: [connection('conn-aaaaaaaa1', [{ room_id: 'room-1', role: 'speaker' }])] }),
    'POST /api/connections/conn-aaaaaaaa1/rooms': call => json(200, { connection_id: 'conn-aaaaaaaa1', ...call.body }),
  });
  p.server.routes['GET /api/rooms'] = () => json(200, { rooms: [{ ...p.server.detail, messages: undefined }, other] });
  await p.run('refresh()');
  p.run("state.connectionFocus = { id: 'codex', name: 'Codex', kind: 'agent', identity_mode: 'durable' }");
  await p.run('reloadConnectionList()');
  const list = p.$('connection-list'),
    scope = list.querySelector('details[data-scope-connection]');
  scope.open = true;
  scope.querySelector('[data-scope-room-select]').value = 'room-2';
  scope.querySelector('[data-scope-role-select]').value = 'observer';
  const apply = scope.querySelector('[data-scope-apply]');
  apply.focus();
  await list.dispatch('click', { target: apply });
  await settle();
  assert.deepEqual(p.posts('/api/connections/conn-aaaaaaaa1/rooms').at(-1).body, {
    room_id: 'room-2',
    role: 'observer',
  });
  const after = list.querySelector('details[data-scope-connection]');
  assert.notEqual(after, scope, 'a lista foi redesenhada');
  assert.equal(after.open, true, 'o escopo continua aberto');
  assert.deepEqual(activeData(p), { scopeApply: 'conn-aaaaaaaa1' });
});

test('UX-11: envio de ação que não se desfaz tem a cor de perigo; dica fora do rótulo; resumo descreve o diálogo', async t => {
  assert.match(
    indexHtml,
    /<dialog id="action-dialog" aria-labelledby="action-title" aria-describedby="action-summary">/,
  );
  const p = await statusPanel(t);
  const danger = () => p.$('action-submit').classList.contains('danger');
  await clickJob(p, 'rr-1', 'reopen');
  assert.equal(danger(), false, 'reabrir é neutro');
  p.$('action-dialog').close();
  await clickJob(p, 'rr-1', 'cancel');
  assert.equal(danger(), true, 'cancelar pedido');
  const reason = control(p, 'reason'),
    label = reason.closest('label');
  assert(!label.textContent.includes('O destinatário vê este texto.'), 'a dica não entra no nome acessível');
  assert.deepEqual(reason.getAttribute('aria-describedby').split(' '), ['action-error', 'action-hint-reason']);
  const hint = reason.closest('.action-field').querySelector('small');
  assert.equal(hint.id, 'action-hint-reason');
  // 1.23: o motivo das execuções ganha o aviso de que fica para sempre no histórico.
  assert.equal(
    hint.textContent,
    'O destinatário vê este texto. O motivo fica para sempre no histórico e não pode ser removido: não cole credenciais.',
  );
  p.$('action-dialog').close();
  assert.equal(danger(), false, 'fechar limpa a variante');
  await clickJob(p, 'rr-4', 'reassign');
  assert.equal(danger(), true, 'reassociar em execução interrompe');
  p.$('action-dialog').close();
  await clickJob(p, 'rr-1', 'reassign');
  assert.equal(danger(), false);
});

test('UX-11: a recusa execution_running acrescenta Interromper antes da decisão e liga a cor de perigo', async t => {
  const p = await statusPanel(t, {
    routes: {
      'POST /api/executions/reassign': () =>
        json(409, { error: 'A execução está em andamento.', code: 'execution_running' }),
    },
  });
  await clickJob(p, 'rr-1', 'reassign');
  control(p, 'connection_id').value = 'conn-bbbbbbbb2';
  control(p, 'reason').value = 'Executor travado.';
  await submitAction(p);
  assert.equal(p.$('action-submit').classList.contains('danger'), true);
  const names = p.$('action-fields').children.map(block => block.querySelector('input, select, textarea').name);
  assert.deepEqual(names, ['connection_id', 'interrupt', 'uncertain_decision', 'reason']);
});

test('UX-11: retirar arquivo e parar consumidor usam a cor de perigo', async t => {
  const p = await adminPanel(t);
  p.server.files = files();
  await p.run('loadRoomFiles(state.selected.id, { reset: true })');
  await p.$('room-files-list').dispatch('click', { target: button({ withdrawFile: 'file-1' }) });
  assert.equal(p.$('action-submit').classList.contains('danger'), true);
  p.$('action-dialog').close();
  await openDeliveries(p);
  await p.$('deliveries-consumers').dispatch('click', { target: button({ stopConsumer: 'c-codex' }) });
  assert.equal(p.$('action-submit').classList.contains('danger'), true);
});

// Agente permanente com uma sala só, como no gate: a conexão A fala na sala e é a rota dela.
async function scopePanel(t, { routes = {}, scopes = [{ room_id: 'room-1', role: 'speaker' }], rooms } = {}) {
  const p = await adminPanel(t, {
    'GET /api/connections': () => json(200, { connections: [connection('conn-aaaaaaaa1', scopes)] }),
    'GET /api/connection-routes': () =>
      json(200, { routes: [{ room_id: 'room-1', principal_id: 'codex', connection_id: 'conn-aaaaaaaa1' }] }),
    // O servidor falso guarda o escopo: a lista relida mostra a mudança.
    'POST /api/connections/conn-aaaaaaaa1/rooms': call => {
      const { room_id: roomId, role } = call.body;
      scopes = [...scopes.filter(item => item.room_id !== roomId), ...(role ? [{ room_id: roomId, role }] : [])];
      return json(200, { connection_id: 'conn-aaaaaaaa1', ...call.body, rooms: scopes });
    },
    ...routes,
  });
  if (rooms)
    p.server.routes['GET /api/rooms'] = () =>
      json(200, { rooms: [{ ...p.server.detail, messages: undefined }, ...rooms] });
  await p.run('refresh()');
  p.run("state.connectionFocus = { id: 'codex', name: 'Codex', kind: 'agent', identity_mode: 'durable' }");
  await p.run('reloadConnectionList()');
  const list = p.$('connection-list');
  p.scope = () => list.querySelector('details[data-scope-connection]');
  p.press = async target => {
    target.focus();
    await list.dispatch('click', { target });
    await settle();
  };
  p.scopePosts = () => p.posts('/api/connections/conn-aaaaaaaa1/rooms').map(call => call.body);
  return p;
}

test('UX-01: com os valores padrão nada rebaixa a conexão: Mudar papel parte do papel atual e sem sala nova não há Ampliar', async t => {
  const p = await scopePanel(t);
  const scope = p.scope();
  assert.equal(scope.querySelector('[data-scope-role-for]').value, 'speaker', 'o papel vem com o atual');
  assert.equal(scope.querySelector('[data-scope-apply]'), null, 'nenhuma sala fora do escopo para ampliar');
  assert.match(scope.textContent, /Todas as salas do participante já estão no escopo desta conexão\./);
  await p.press(scope.querySelector('[data-scope-change]'));
  assert.deepEqual(p.scopePosts(), [], 'um clique sem mudar o papel não envia nada');
  assert.equal(p.$('action-dialog').open, false);
  assert.match(p.$('toast').textContent, /O papel desta conexão em Implantação já é Pode responder\./);
});

test('UX-01: Ampliar começa em "Escolha a sala" e não envia sem escolha', async t => {
  const p = await scopePanel(t, {
    rooms: [{ id: 'room-2', title: 'Apoio', participants: [{ id: 'codex', role: 'observer' }] }],
  });
  const room = p.scope().querySelector('[data-scope-room-select]');
  assert.equal(room.value, '');
  assert.equal(room.options[0].textContent, 'Escolha a sala');
  assert.deepEqual(
    room.options.map(option => option.value),
    ['', 'room-2'],
    'só salas fora do escopo',
  );
  assert.equal(p.scope().querySelector('[data-scope-role-select]').value, 'observer');
  await p.press(p.scope().querySelector('[data-scope-apply]'));
  assert.deepEqual(p.scopePosts(), []);
  assert.match(p.$('toast').textContent, /Escolha a sala para ampliar o escopo\./);
  assert.equal(p.document.activeElement, room, 'o foco vai ao seletor de sala');
});

test('UX-01: rebaixar a conexão que é a rota pede confirmação, avisa os pedidos sem executor e diz sala e papel', async t => {
  const p = await scopePanel(t);
  p.scope().open = true;
  p.scope().querySelector('[data-scope-role-for]').value = 'observer';
  await p.press(p.scope().querySelector('[data-scope-change]'));
  assert.deepEqual(p.scopePosts(), [], 'nada sai antes da confirmação');
  assert.deepEqual(p.calls.at(-1).query, { room_id: 'room-1' }, 'confere a rota da sala');
  assert.equal(p.$('action-dialog').open, true);
  assert.equal(p.$('action-title').textContent, 'Rebaixar a observador em Implantação');
  const summary = p.$('action-summary').textContent;
  assert.match(summary, /A conexão conn-aaa passa a só observar Implantação/);
  assert.match(
    summary,
    /Ela é a rota de Codex nesta sala: pedidos novos a Codex ficam sem executor até você atribuir outra conexão/,
  );
  assert.match(summary, /Pedidos já atribuídos a ela ficam parados/);
  assert.equal(p.$('action-submit').textContent, 'Rebaixar a observador');
  assert.equal(p.$('action-submit').classList.contains('danger'), true);
  await submitAction(p);
  assert.match(p.$('action-error').textContent, /^Confirme a ação marcando: Rebaixar/);
  assert.deepEqual(p.scopePosts(), []);
  control(p, 'confirmed').checked = true;
  await submitAction(p);
  assert.deepEqual(p.scopePosts(), [{ room_id: 'room-1', role: 'observer' }]);
  assert.match(p.$('toast').textContent, /Escopo da conexão conn-aaa atualizado: Implantação · Observador\./);
  assert.equal(p.scope().open, true, 'o escopo continua aberto');
  assert.deepEqual({ ...p.document.activeElement.dataset }, { scopeChange: 'conn-aaaaaaaa1', scopeRoom: 'room-1' });
});

test('UX-01: cancelar o rebaixamento deixa a linha com o papel vigente, sem POST', async t => {
  const p = await scopePanel(t);
  p.scope().open = true;
  const role = () => p.scope().querySelector('[data-scope-role-for]');
  role().value = 'observer';
  await p.press(p.scope().querySelector('[data-scope-change]'));
  assert.equal(p.$('action-dialog').open, true);
  // Esc ou Voltar fecham o diálogo sem enviar: a linha mostra o que vale no servidor.
  p.$('action-dialog').close();
  await settle();
  assert.deepEqual(p.scopePosts(), []);
  assert.equal(role().value, 'speaker', 'o seletor volta ao papel vigente');
});

test('UX-01: rota não conferida também avisa; promover a observador para falar não pede confirmação', async t => {
  const p = await scopePanel(t, {
    routes: { 'GET /api/connection-routes': () => json(500, { error: 'Banco ocupado.' }) },
  });
  p.scope().querySelector('[data-scope-role-for]').value = 'observer';
  await p.press(p.scope().querySelector('[data-scope-change]'));
  assert.match(p.$('action-summary').textContent, /Não foi possível conferir a rota da sala/);
  p.$('action-dialog').close();
  const observer = await scopePanel(t, { scopes: [{ room_id: 'room-1', role: 'observer' }] });
  const role = observer.scope().querySelector('[data-scope-role-for]');
  assert.deepEqual(
    role.options.map(option => option.value),
    ['observer', 'speaker'],
    'o participante fala na sala',
  );
  role.value = 'speaker';
  await observer.press(observer.scope().querySelector('[data-scope-change]'));
  assert.equal(observer.$('action-dialog').open, false);
  assert.deepEqual(observer.scopePosts(), [{ room_id: 'room-1', role: 'speaker' }]);
  assert.match(observer.$('toast').textContent, /Implantação · Pode responder\./);
});

test('UX-01: retirar sala em que a conexão só observa confirma sem aviso de rota nem cor de perigo', async t => {
  const p = await scopePanel(t, { scopes: [{ room_id: 'room-1', role: 'observer' }] });
  const before = p.calls.length;
  await p.press(p.scope().querySelector('[data-scope-remove]'));
  assert(!p.calls.slice(before).some(call => call.path === '/api/connection-routes'));
  assert.equal(p.$('action-dialog').open, true);
  assert.match(
    p.$('action-summary').textContent,
    /^A conexão conn-aaa deixa de agir em Implantação\. Codex continua na sala\.$/,
  );
  assert.equal(p.$('action-submit').classList.contains('danger'), false);
  control(p, 'confirmed').checked = true;
  await submitAction(p);
  assert.deepEqual(p.scopePosts(), [{ room_id: 'room-1', role: null }]);
  assert.deepEqual({ ...p.document.activeElement.dataset }, { scopeSummary: 'conn-aaaaaaaa1' });
});

test('UX-03: Ver entregas rola até a lista e põe o foco no título; com movimento reduzido, sem animação', async t => {
  const p = await adminPanel(t);
  await openDeliveries(p);
  const show = p.$('deliveries-consumers').querySelector('[data-show-deliveries=c-codex]'),
    press = target => pressIn(p.$('deliveries-consumers'), target);
  await press(show);
  assert.equal(p.$('deliveries-items-section').hidden, false);
  assert.equal(FakeElement.lastScrolled, p.$('deliveries-items-section'));
  assert.deepEqual({ ...p.$('deliveries-items-section').scrolledIntoView }, { block: 'start', behavior: 'smooth' });
  assert.equal(p.document.activeElement, p.$('deliveries-items-title'));
  assert.equal(p.$('deliveries-items-title').textContent, 'Entregas de codex:thread-1');
  // Ocultar: o foco fica no botão, que continua no lugar.
  await press(show);
  assert.equal(p.$('deliveries-items-section').hidden, true);
  assert.equal(p.document.activeElement, show);
  assert.equal(show.textContent, 'Ver entregas');
  p.sandbox.reducedMotion = true;
  await press(show);
  assert.deepEqual({ ...p.$('deliveries-items-section').scrolledIntoView }, { block: 'start', behavior: 'auto' });
});

test('UX-04: presença em três casos (nunca declarou, vencida, vigente), sem "sem declaração · declaração vencida"', async t => {
  const p = await adminPanel(t, {
    'GET /api/connections': () =>
      json(200, {
        connections: [
          connection('conn-never', [], {
            presence: {
              transport: { connected: false },
              runtime: { state: 'unknown', reason: null, reported_at: null, fresh: false },
            },
          }),
          connection('conn-stale', [], {
            presence: {
              transport: { connected: true },
              runtime: { state: 'unknown', reported_at: Date.now() - 400000, fresh: false },
            },
          }),
          connection('conn-fresh', [], { state: 'revoked' }),
        ],
      }),
  });
  const people = p.server.detail.participants;
  people[1].runtime_presence = { state: 'unknown', reason: null, reported_at: null, fresh: false, ttl_ms: 150000 };
  people.push(
    {
      id: 'stale',
      name: 'Antigo',
      kind: 'agent',
      role: 'speaker',
      enabled: true,
      provider: 'claude',
      runtime_presence: { state: 'unknown', reason: null, reported_at: Date.now() - 400000, fresh: false },
    },
    {
      id: 'fresh',
      name: 'Atual',
      kind: 'agent',
      role: 'speaker',
      enabled: true,
      provider: 'codex',
      runtime_presence: { state: 'busy', reason: 'user', reported_at: Date.now() - 1000, fresh: true },
    },
  );
  await p.run('refresh()');
  const list = p.$('participant-list').innerHTML,
    row = name => list.split('<div class="participant-row">').find(item => item.includes(`<strong>${name}</strong>`));
  assert(!row('Codex').includes('runtime-presence'), 'quem nunca declarou não ganha linha de presença');
  assert.match(row('Antigo'), /Estado declarado pelo agente: declaração vencida \(última em [^)]+\)/);
  assert.match(row('Atual'), /Estado declarado pelo agente: ocupado · pedido do usuário/);
  assert.doesNotMatch(list, /sem declaração · declaração vencida|Runtime/);
  // Lista de conexões: estados e presença com os rótulos do painel, nunca os códigos crus.
  p.run("state.connectionFocus = { id: 'codex', name: 'Codex', kind: 'agent', identity_mode: 'durable' }");
  await p.run('reloadConnectionList()');
  const rows = p
    .$('connection-list')
    .querySelectorAll('.status-row')
    .map(node => node.textContent);
  assert.match(rows[0], /^Ativa · codex \(declarado\) · sem sinal de transporte · estado não declarado/);
  assert.match(
    rows[1],
    /^Ativa · codex \(declarado\) · transporte observado · estado declarado: declaração vencida \(última em /,
  );
  assert.match(rows[2], /^Revogada · /);
  assert.doesNotMatch(rows.join('\n'), /active|revoked|unknown|runtime/);
});

test('UX-05: recusa com code conhecido mostra só a orientação do painel; code desconhecido mostra o servidor', async t => {
  const replies = [
    json(409, {
      error: 'Há entrega desta execução em voo ou incerta: informe uncertain_decision (abandon ou keep).',
      code: 'uncertain_decision_required',
    }),
    json(409, {
      error: 'Só uma execução failed ou interrupted pode ser reaberta.',
      code: 'execution_not_reopenable',
    }),
    json(409, { error: 'Conflito novo que o painel não conhece.', code: 'brand_new_code' }),
  ];
  const p = await statusPanel(t, {
    routes: {
      'POST /api/executions/reassign': () => replies.shift(),
      'POST /api/executions/reopen': () => replies.shift(),
    },
  });
  await clickJob(p, 'rr-1', 'reassign');
  control(p, 'connection_id').value = 'conn-bbbbbbbb2';
  control(p, 'reason').value = 'Executor travado.';
  await submitAction(p);
  const alert = p.$('action-error').textContent;
  assert.doesNotMatch(alert, /uncertain_decision|abandon|keep/, 'nenhum nome de campo ou valor do protocolo');
  assert.match(alert, /^A conexão anterior ainda tem um aviso deste pedido em envio ou incerto\. Escolha "Abandonar"/);
  p.$('action-dialog').close();
  await clickJob(p, 'rr-1', 'reopen');
  control(p, 'reason').value = 'De novo.';
  await submitAction(p);
  assert.equal(
    p.$('action-error').textContent,
    'Só uma execução que falhou ou foi interrompida pode ser reaberta. O Status foi relido.',
    'sem a frase duplicada nem os estados em inglês',
  );
  await submitAction(p);
  assert.equal(p.$('action-error').textContent, 'Conflito novo que o painel não conhece.');
});

test('UX-06: o histórico aberto é relido depois de reassociar, e o de pedido que saiu da lista é descartado', async t => {
  const events = [];
  const p = await statusPanel(t, {
    routes: {
      'GET /api/executions/events': call => json(200, { events: call.query.job_id === 'rr-4' ? events : [] }),
      'POST /api/executions/reassign': call => {
        events.push({
          id: 1,
          action: 'reassigned',
          from_connection_id: 'conn-aaaaaaaa1',
          to_connection_id: call.body.connection_id,
          dispatch_seq: 2,
          actor_id: 'admin',
          reason: call.body.reason,
          created_at: Date.now(),
        });
        p.server.detail.response_requests = p.server.detail.response_requests
          .filter(item => item.id !== 'rr-2')
          .map(item =>
            item.id === 'rr-4'
              ? request('rr-4', { dispatch_seq: 2, target_connection_id: call.body.connection_id })
              : item,
          );
        return json(200, { reassigned: true, dispatch_seq: 2 });
      },
    },
  });
  const loads = () => p.calls.filter(call => call.path === '/api/executions/events').map(call => call.query.job_id);
  await clickJob(p, 'rr-4', 'history');
  await clickJob(p, 'rr-2', 'history');
  assert.match(jobCard(p, 'rr-4').querySelector('.execution-history').textContent, /Nenhuma ação registrada\./);
  await clickJob(p, 'rr-4', 'reassign');
  control(p, 'connection_id').value = 'conn-bbbbbbbb2';
  control(p, 'interrupt').checked = true;
  control(p, 'reason').value = 'Troca de executor.';
  await submitAction(p);
  const history = jobCard(p, 'rr-4').querySelector('.execution-history').textContent;
  assert.match(history, /^Reassociada · .* · despacho nº 2 · conexão conn-aaa → conexão conn-bbb · por Chefe/);
  assert.deepEqual(loads(), ['rr-4', 'rr-2', 'rr-4'], 'relê só o histórico do pedido que continua na sala');
  assert.equal(p.run("executionHistory.has('response_request:rr-2')"), false);
});

test('UX-07: entrega incerta e diálogo trazem sala, mensagem, autor e destinatário; a chave vira detalhe técnico', async t => {
  const p = await adminPanel(t, {
    'GET /api/deliveries': call =>
      call.query.consumer_id
        ? json(200, {
            deliveries: [
              delivery('d-uncertain', {
                event: 'response_requested',
                event_key: 'response:rr-1:2',
                message_id: 12,
                response_request_id: 'rr-1',
                turn_id: null,
                state: 'uncertain',
                display_state: 'uncertain',
                state_reason: 'lease_expired',
              }),
              delivery('d-scope', { message_id: 13, response_request_id: null, blocked: 'scope_removed' }),
              delivery('d-odd', { message_id: null, blocked: 'algo_novo' }),
            ],
            next_cursor: null,
          })
        : json(200, { consumers: consumers() }),
  });
  p.server.detail.messages = [message(12, { author_name: 'Claude-Autor' })];
  await p.run('refresh()');
  await openDeliveries(p);
  await showConsumer(p, 'c-codex');
  const item = card(p, 'deliveries-items', 'deliveryId', 'd-uncertain');
  const where = item.querySelector('small').textContent;
  assert.equal(where, 'Sala: Implantação · mensagem #12 de Claude-Autor · para Codex');
  assert(!where.includes('response:'), 'a chave crua sai da linha principal');
  const tech = item.querySelector('details.delivery-tech');
  assert.equal(tech.querySelector('summary').textContent, 'Detalhes técnicos');
  assert.match(tech.textContent, /chave response:rr-1:2/);
  assert.match(
    card(p, 'deliveries-items', 'deliveryId', 'd-scope').textContent,
    /Bloqueada: a sala saiu do escopo da conexão/,
  );
  assert.match(card(p, 'deliveries-items', 'deliveryId', 'd-odd').textContent, /Bloqueada: motivo não reconhecido/);
  await p.$('deliveries-items').dispatch('click', { target: button({ resolveDelivery: 'd-uncertain' }) });
  assert.match(
    p.$('action-summary').textContent,
    /^Não se sabe se o destino recebeu este aviso: Pedido de resposta · Sala: Implantação · mensagem #12 de Claude-Autor · para Codex · na fila desde .+\. A decisão fica registrada/,
  );
});

test('UX-07: Parar consumidor diz que a fila é cancelada e que o consumidor não volta; o rótulo de user é o mesmo', async t => {
  const list = consumers();
  list[1].stop_reason = 'user';
  const p = await adminPanel(t, { 'GET /api/deliveries': () => json(200, { consumers: list }) });
  await openDeliveries(p);
  assert.match(
    card(p, 'deliveries-consumers', 'consumerId', 'c-old').textContent,
    /Parado: pedido do usuário ou do administrador/,
  );
  await p.$('deliveries-consumers').dispatch('click', { target: button({ stopConsumer: 'c-codex' }) });
  const summary = p.$('action-summary').textContent;
  assert.match(
    summary,
    /^As 3 entregas na fila ou aguardando nova tentativa são canceladas e não passam a outro consumidor\./,
  );
  assert.match(summary, /O consumidor parado não volta: o receptor precisa abrir outro, com nome novo/);
  // 1.13.1: a parada vence a tentativa aberta; o que estava em envio fica incerto.
  assert.match(
    summary,
    /O que estava em envio fica incerto, para resolver aqui, e o que já foi aceito continua aceito\./,
  );
  assert.equal(
    control(p, 'confirmed').closest('label').textContent.trim(),
    'Entendo que a fila é cancelada e que este consumidor não volta',
  );
  const user = control(p, 'reason').options.find(option => option.value === 'user');
  assert.equal(user.textContent, 'Pedido do usuário ou do administrador');
});

test('UX-08: o selo aparece logo depois do login do Chefe e o botão da barra lateral sinaliza no celular', async t => {
  assert.match(
    indexHtml,
    /<span id="deliveries-badge" class="pending-badge attention-badge" aria-hidden="true" hidden>/,
  );
  const p = await adminPanel(t);
  assert(
    p.calls.some(call => call.path === '/api/deliveries'),
    'consulta no boot, sem esperar 60 s',
  );
  assert.equal(p.$('deliveries-badge').hidden, false);
  assert.equal(p.$('deliveries-badge').textContent, '1');
  assert.equal(p.$('deliveries-badge-note').textContent, '1 entrega incerta', 'o número só uma vez no nome');
  assert.equal(p.$('sidebar-attention').hidden, false);
  assert.equal(p.$('toggle-sidebar').getAttribute('aria-label'), 'Abrir lista de salas (entregas pedem atenção)');
  const quiet = await statusPanel(t, { principal: { id: 'obs', name: 'Olga', kind: 'human', role: 'observer' } });
  assert(!quiet.calls.some(call => call.path === '/api/deliveries'), 'observador não consulta o diário');
});

test('UX-10: retirar avisa que o nome do arquivo continua na mensagem; a lápide não repete a pontuação', async t => {
  const p = await adminPanel(t);
  p.server.files = [
    ...files(),
    tombstone({ id: 'file-dot', withdrawn: { at: Date.now(), reason: 'Continha dados pessoais nesta sala.' } }),
  ];
  await p.run('loadRoomFiles(state.selected.id, { reset: true })');
  const html = p.$('room-files-list').innerHTML;
  assert(fileHtml(html, 'file-dot').includes('nesta sala.” Download e leitura indisponíveis.'));
  assert(!fileHtml(html, 'file-dot').includes('.”.'));
  assert(fileHtml(html, 'file-gone').includes('vazou”. Download e leitura indisponíveis.'));
  await p.$('room-files-list').dispatch('click', { target: button({ withdrawFile: 'file-1' }) });
  const summary = p.$('action-summary').textContent;
  assert.match(
    summary,
    /O texto da mensagem que o publicou, inclusive o nome do arquivo, continua visível no histórico\./,
  );
  assert.doesNotMatch(summary, /HTTP 410|quota/);
});

const jargon = /\bclaim\b|licença|em voo|HTTP 410|\b410\b|quota|receptor 1\.13|o servidor pede/i;

test('UX-09: telas do Chefe sem claim, licença, em voo, 410 nem quota', async t => {
  const p = await statusPanel(t, {
    routes: {
      'POST /api/files/file-1/withdraw': () => json(200, { file: tombstone({ id: 'file-1' }), blob_removed: false }),
      'GET /api/deliveries': call =>
        call.query.consumer_id
          ? json(200, { deliveries: [delivery('d-queued'), ...deliveries()], next_cursor: null })
          : json(200, { consumers: consumers() }),
    },
  });
  await clickJob(p, 'rr-4', 'reassign');
  assert.doesNotMatch(p.$('action-dialog').textContent + p.$('action-fields').textContent, jargon);
  assert.equal(control(p, 'uncertain_decision').options[0].textContent, 'Sem decisão por enquanto');
  p.$('action-dialog').close();
  await clickJob(p, 'rr-1', 'reopen');
  assert.match(p.$('action-summary').textContent, /^A execução que falhou volta para a fila com despacho nº 3\./);
  p.$('action-dialog').close();
  await openDeliveries(p);
  await showConsumer(p, 'c-codex');
  assert.match(p.$('deliveries-consumers').textContent, /Última retirada da fila: há \d+ s/);
  assert.match(p.$('deliveries-items').textContent, /Pronta para a próxima retirada da fila/);
  assert.doesNotMatch(p.$('deliveries-consumers').textContent + p.$('deliveries-items').textContent, jargon);
  p.$('deliveries-dialog').close();
  p.server.files = files();
  await p.run('loadRoomFiles(state.selected.id, { reset: true })');
  await p.$('room-files-list').dispatch('click', { target: button({ withdrawFile: 'file-1' }) });
  control(p, 'reason').value = 'Publicado por engano.';
  control(p, 'confirmed').checked = true;
  await submitAction(p);
  assert.match(p.$('toast').textContent, /Arquivo retirado: não pode mais ser baixado nem lido\. .*espaço da sala\./);
  assert.doesNotMatch(p.$('toast').textContent, jargon);
});

test('UX-09: erro gravado pelo sistema, provedor external e estados do diário sem jargão', async t => {
  const p = await statusPanel(t, {
    routes: {
      'GET /api/executions/events': () =>
        json(200, {
          events: [
            {
              id: 1,
              action: 'reopened',
              dispatch_seq: 2,
              actor_id: 'admin',
              reason: 'De novo (erro anterior: Licença expirada.)',
              created_at: Date.now(),
            },
          ],
        }),
    },
  });
  p.server.detail.response_requests = [
    request('rr-9', { execution_state: 'failed', error: 'Licença expirada.', error_code: 'license_expired' }),
    request('rr-7', { execution_state: 'interrupted', error: 'Conexão encerrada.', error_code: 'connection_closed' }),
  ];
  await p.run('refresh()');
  await p.$('room-status').dispatch('click');
  await settle();
  await clickJob(p, 'rr-9', 'history');
  const status = p.$('request-details').textContent;
  assert.match(status, /Erro da execução: O tempo da execução acabou antes da resposta\./);
  assert.match(status, /motivo: De novo \(erro anterior: O tempo da execução acabou antes da resposta\.\)/);
  assert.match(jobCard(p, 'rr-7').textContent, /Erro da execução: A conexão que executava foi encerrada\./);
  assert.doesNotMatch(status, jargon);
  // Provedor external: "outro agente", como no formulário de participante.
  p.server.files = [{ ...files()[0], author_name: 'Codex-Executor', provider: 'external' }];
  await p.run('loadRoomFiles(state.selected.id, { reset: true })');
  const catalog = p.$('room-files-list').textContent;
  assert.match(catalog, /Codex-Executor · outro agente \(declarado\)/);
  assert.doesNotMatch(catalog, /external/);
  // Diário: sem "runtime" nos rótulos que o Chefe lê.
  for (const [group, code] of [
    ['state', 'waiting_runtime'],
    ['evidence', 'runtime_ack'],
    ['stage', 'runtime_ack'],
  ])
    assert.doesNotMatch(p.run(`deliveryLabel('${group}', '${code}')`), /runtime/i, code);
});

test('C1: consumidor sem declaração vigente não diz "estado declarado: sem declaração"', async t => {
  const p = await adminPanel(t, {
    'GET /api/deliveries': () =>
      json(200, {
        consumers: [
          { ...consumers()[0], runtime_state: 'unknown', runtime_reported_at: null },
          { ...consumers()[0], id: 'c-none', name: 'codex:thread-2', runtime_state: null },
          // 1.19.1: com a data da última declaração, a vencida se distingue de quem nunca declarou.
          {
            ...consumers()[0],
            id: 'c-old',
            name: 'codex:thread-3',
            runtime_state: 'unknown',
            runtime_reported_at: Date.UTC(2026, 0, 2, 3, 4),
          },
        ],
      }),
  });
  await openDeliveries(p);
  const text = p.$('deliveries-consumers').textContent;
  assert.doesNotMatch(text, /estado declarado: sem declaração/);
  assert.equal(text.match(/nunca declarou estado/g)?.length, 2);
  assert.equal(text.match(/declaração vencida \(a última em [^)]*2026[^)]*\)/g)?.length, 1);
});

test('UX-09: versão citada fora do catálogo usa o nome e a versão do arquivo da mensagem', async t => {
  const p = await adminPanel(t);
  p.server.files = [{ ...files()[0], replaces_file_id: 'file-v1' }];
  p.server.detail.messages = [
    message(28, {
      files: [{ id: 'file-v1', name: 'contrato.md', version: 'v1', sha256: 'c'.repeat(64), size_bytes: 4 }],
    }),
  ];
  await p.run('refresh()');
  await p.run('loadRoomFiles(state.selected.id, { reset: true })');
  assert(fileHtml(p.$('room-files-list').innerHTML, 'file-1').includes('Nova versão de contrato.md v1'));
});

test('UX-12: consumidores por atenção, 403 limpa a lista e o vazio filtrado cita o participante', async t => {
  let reply = () =>
    json(200, {
      consumers: [
        { ...consumers()[1], id: 'c-stopped' },
        { ...consumers()[0], id: 'c-calm', backlog: { queued: 1, retry_wait: 0, dispatching: 0, uncertain: 0 } },
        { ...consumers()[0], id: 'c-uncertain' },
      ],
    });
  const p = await adminPanel(t, { 'GET /api/deliveries': () => reply() });
  await openDeliveries(p);
  assert.deepEqual(
    p.$('deliveries-consumers').children.map(node => node.dataset.consumerId),
    ['c-uncertain', 'c-calm', 'c-stopped'],
  );
  reply = () => json(403, { error: 'Proibido.' });
  await p.$('deliveries-refresh').dispatch('click');
  await settle();
  assert.equal(p.$('deliveries-consumers').children.length, 0, 'nada do que foi carregado antes fica à vista');
  assert.equal(p.$('deliveries-status').textContent, 'Somente o administrador humano consulta o diário de entregas.');
  reply = () => json(200, { consumers: [] });
  p.$('deliveries-principal').value = 'codex';
  await p.$('deliveries-principal').dispatch('change');
  await settle();
  assert.equal(p.$('deliveries-status').textContent, 'Nenhum consumidor de Codex.');
});

test('UX-09: só a frase inteira do sistema, no estado que ele grava, é traduzida; agente e Chefe passam como vieram', async t => {
  const p = await statusPanel(t, {
    routes: {
      'GET /api/executions/events': () =>
        json(200, {
          events: [
            // Motivo digitado pelo Chefe que cita a frase do sistema, sem o sufixo do servidor.
            {
              id: 1,
              action: 'reassigned',
              actor_id: 'admin',
              reason: 'Conexão encerrada. Mudei de máquina',
              created_at: Date.now(),
            },
            // Sufixo do servidor com o erro de um agente: passa como veio.
            {
              id: 2,
              action: 'reopened',
              actor_id: 'admin',
              reason: 'De novo (erro anterior: O provedor caiu. Conexão encerrada.)',
              created_at: Date.now(),
            },
          ],
        }),
    },
  });
  p.server.detail.response_requests = [
    // fail_turn de um agente sobre a conexão dele com o provedor: o sistema grava essa frase só em interrupted.
    request('rr-9', { execution_state: 'failed', error: 'Conexão encerrada.' }),
    request('rr-8', { execution_state: 'failed', error: 'Provedor fora. Credencial alterada. Tento depois' }),
    request('rr-7', {
      state: 'dismissed',
      execution_state: 'completed',
      outcome_code: 'cancelled',
      outcome_reason: 'Credencial alterada.',
    }),
  ];
  await p.run('refresh()');
  await p.$('room-status').dispatch('click');
  await settle();
  await clickJob(p, 'rr-9', 'history');
  assert.match(jobCard(p, 'rr-9').textContent, /Erro da execução: Conexão encerrada\./);
  assert.match(jobCard(p, 'rr-8').textContent, /Erro da execução: Provedor fora\. Credencial alterada\. Tento depois/);
  assert.match(jobCard(p, 'rr-7').textContent, /motivo: “Credencial alterada\.”/);
  const history = p.$('request-details').textContent;
  assert.match(history, /motivo: Conexão encerrada\. Mudei de máquina/);
  assert.match(history, /motivo: De novo \(erro anterior: O provedor caiu\. Conexão encerrada\.\)/);
  assert.doesNotMatch(history, /A conexão que executava|A credencial do agente/);
});

test('histórico vazio com a execução caída: o cartão mostra a falha e o histórico diz onde ela fica', async t => {
  const p = await statusPanel(t, { routes: { 'GET /api/executions/events': () => json(200, { events: [] }) } });
  p.server.detail.response_requests = [
    request('rr-9', { execution_state: 'failed', error: 'Licença expirada.', error_code: 'license_expired' }),
  ];
  await p.run('refresh()');
  await p.$('room-status').dispatch('click');
  await settle();
  await clickJob(p, 'rr-9', 'history');
  const card = jobCard(p, 'rr-9');
  assert.match(card.textContent, /Erro da execução: O tempo da execução acabou antes da resposta\./);
  const history = card.querySelector('.execution-history').textContent;
  assert.doesNotMatch(history, /Nenhum evento registrado/);
  assert.match(history, /^Nenhuma ação registrada\. .*a falha da execução aparece no próprio cartão\.$/);
});

test('UX-12: opções curtas nos selects do diálogo e do escopo; o detalhe vai para a dica', async t => {
  // Orçamento de caracteres para caber num select de 262 px a 390 px (a parte fixa do rótulo).
  const budget = 24;
  const p = await statusPanel(t);
  await clickJob(p, 'rr-4', 'reassign');
  for (const name of ['connection_id', 'uncertain_decision'])
    for (const option of control(p, name).options)
      assert(option.textContent.length <= budget, `${name}: "${option.textContent}"`);
  const hintOf = name => control(p, name).closest('.action-field').querySelector('small').textContent;
  assert.match(hintOf('uncertain_decision'), /Abandonar: ela não entrega mais esse aviso\. Manter: reconciliar/);
  assert.match(hintOf('connection_id'), /^conn-bbb: cliente vscode \(declarado\), disponível\.$/);
  p.$('action-dialog').close();
  // Escopo: a opção é só o título da sala; o papel do participante aparece na dica ao escolher.
  const scope = await scopePanel(t, {
    rooms: [{ id: 'room-2', title: 'Sala de apoio', participants: [{ id: 'codex', role: 'observer' }] }],
  });
  const room = scope.scope().querySelector('[data-scope-room-select]'),
    hint = scope.scope().querySelector('[data-scope-room-hint]');
  assert.deepEqual(
    room.options.map(option => option.textContent),
    ['Escolha a sala', 'Sala de apoio'],
  );
  assert.doesNotMatch(hint.textContent, /Participante em/);
  // A dica descreve o select e avisa a troca: o papel do participante chega ao leitor de tela.
  assert.ok(hint.id, 'a dica tem id');
  assert.equal(room.getAttribute('aria-describedby'), hint.id);
  assert.equal(hint.getAttribute('aria-live'), 'polite');
  room.value = 'room-2';
  await scope.$('connection-list').dispatch('change', { target: room });
  assert.match(hint.textContent, /^Participante em Sala de apoio: Observador\. Vale para os próximos pedidos\./);
  // A sala ocupa a linha inteira do editor (o select não fica espremido ao lado do papel).
  assert.match(
    readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8'),
    /\.scope-editor label:first-child\{flex:1 1 100%\}/,
  );
});

test('UX-12: despacho e reaberturas só quando dizem algo; limite de reaberturas à vista; "Sua busca" sem 0 B', async t => {
  const p = await statusPanel(t);
  const meta = id => jobCard(p, id).querySelector('small').textContent;
  assert.doesNotMatch(meta('rr-2'), /Despacho|Reaberturas/, 'pedido encerrado sem despacho extra nem reabertura');
  assert.match(meta('rr-1'), /Despacho nº 2 · Reaberturas: 1 de 3/);
  assert.match(meta('rr-5'), /Reaberturas: 3 de 3 \(limite atingido\)/);
  p.server.files = [{ ...files()[0], my_fetch: { contiguous_bytes: 0, complete: false } }];
  await p.run('loadRoomFiles(state.selected.id, { reset: true })');
  assert(!fileHtml(p.$('room-files-list').innerHTML, 'file-1').includes('Sua busca'));
});
