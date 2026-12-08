// Painel 1.13 (F6): aba Entregas, ciclo do pedido no Status, prazo do compositor, presença e rótulos
// declarados, escopo de salas da conexão e arquivos (lápide, versões, retirada e cobertura de busca).
// As APIs reais (F1, F2, F3 e F5) chegam na integração: as respostas daqui seguem os contratos de
// src/contracts/* e as formas descritas em docs/ARQUITETURA.md (§6, §8 e §9).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FakeElement, deferred, json, message, panel, settle } from './panel-harness.mjs';
import {
  consumers,
  delivery,
  deliveries,
  rawHtml,
  button,
  control,
  notReading,
  adminPanel,
  openDeliveries,
  showConsumer,
  card,
  request,
  connection,
  statusPanel,
  jobCard,
  jobButtons,
  clickJob,
  tombstone,
  files,
  fileHtml,
} from './panel-fixtures-1-13.mjs';

const indexHtml = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

test('Entregas: consumidores com contagens, idade, próximo retry, estado declarado e selo', async t => {
  const p = await adminPanel(t);
  await openDeliveries(p);
  assert.equal(p.$('deliveries-dialog').open, true);
  const list = p.$('deliveries-consumers');
  assert.equal(list.children.length, 2);
  const codex = card(p, 'deliveries-consumers', 'consumerId', 'c-codex').textContent;
  for (const text of [
    'codex:thread-1',
    'Ativo',
    'participante Codex',
    'conexão conn-aaa',
    'estado declarado: ocupado',
    'estágio: fluxo do receptor aberto',
    'Na fila: 2',
    'Aguardando nova tentativa: 1',
    'Em envio: 0',
    'Incerta: 1',
    'Aceita pelo destino: 7',
    'Cancelada: 3',
    'Mais antiga na fila: há 5 min',
    'Próxima tentativa:',
  ])
    assert(codex.includes(text), text + ' em ' + codex);
  assert.match(codex, /Última retirada da fila: há \d+ s/);
  const uncertain = list.querySelector('[data-state=uncertain]');
  assert.equal(uncertain.dataset.attention, 'true');
  // Código fora da lista fechada (kind "constructor") vira rótulo seguro, nunca texto do protótipo.
  const old = card(p, 'deliveries-consumers', 'consumerId', 'c-old').textContent;
  assert(old.includes('não reconhecido'));
  assert(old.includes('Parado: substituído por outro consumidor'));
  assert(old.includes('identidade de sessão'));
  assert(old.includes('estágio: acesso revogado'));
  assert(!/function|\[object/.test(old));
  assert(!rawHtml(list).includes('<img'), 'nome do consumidor fica como texto');
  assert.equal(list.querySelectorAll('[data-stop-consumer]').length, 1, 'parar só o consumidor ativo');
  assert.match(p.$('deliveries-status').textContent, /^2 consumidores · atualizado às /);
  assert.equal(p.$('deliveries-badge').hidden, false);
  assert.equal(p.$('deliveries-badge').textContent, '1');
  assert.equal(p.$('deliveries-badge-note').textContent, '1 entrega incerta');
  assert(!notReading.test(p.$('deliveries-dialog').textContent + list.textContent));
  assert.equal(p.$('deliveries-principal').options.length, 2, 'filtro por agente com os nomes carregados');
});

test('Entregas: fila, espera, tentativa, resultado técnico e resposta separados; "aceita" mostra a evidência', async t => {
  const p = await adminPanel(t);
  await openDeliveries(p);
  await showConsumer(p, 'c-codex');
  const show = p.$('deliveries-consumers').querySelector('[data-show-deliveries=c-codex]');
  assert.equal(show.getAttribute('aria-expanded'), 'true');
  assert.equal(show.getAttribute('aria-controls'), 'deliveries-items-section');
  assert.equal(p.$('deliveries-items-section').hidden, false);
  assert.deepEqual(p.calls.at(-1).query, { consumer_id: 'c-codex' });
  const text = id => card(p, 'deliveries-items', 'deliveryId', id).textContent;
  const accepted = text('d-accepted');
  for (const term of ['Fila', 'Espera', 'Tentativa', 'Resultado técnico', 'Resposta']) assert(accepted.includes(term));
  assert(accepted.includes('Aceita pelo destino · evidência: escrita local'));
  assert(accepted.includes('recibo inbox:41'));
  assert(accepted.includes('Não se aplica a este aviso'));
  assert(
    text('d-uncertain').includes('Incerta: não se sabe se o destino recebeu (o prazo da tentativa venceu sem relato)'),
  );
  assert(text('d-uncertain').includes('Sem resposta registrada (silêncio não prova falha)'));
  assert(text('d-uncertain').includes('estágio: fluxo do receptor aberto'));
  assert(accepted.includes('estágio: escrita no destino (local ou canal)'));
  assert(text('d-waiting').includes('Aguardando o agente ficar disponível (a espera não gasta tentativa)'));
  // 1.33: o servidor só liga a resposta ao pedido de resposta; num turno o eixo Resposta não se aplica.
  assert(text('d-waiting').includes('Não se aplica a este aviso'), 'turno: Resposta não se aplica');
  assert(!text('d-waiting').includes('Sem resposta registrada'), 'turno não aparece como sem resposta');
  assert(text('d-paused').includes('Bloqueada: a sala está pausada'));
  assert(text('d-retry').includes('Nova tentativa em'));
  assert(text('d-retry').includes('2 até agora'));
  assert(!/\d+ de \d+/.test(text('d-retry')), 'sem máximo de tentativas fixo no painel (o servidor vai até 151)');
  assert(text('d-cancelled').includes('Cancelada: substituída por atividade mais nova da sala'));
  assert(text('d-odd').includes('Falhou: não reconhecido'));
  assert(!/function|\[object/.test(text('d-odd')));
  assert.equal(p.$('deliveries-items').querySelectorAll('[data-resolve-delivery]').length, 1, 'resolver só a incerta');
  assert(!notReading.test(p.$('deliveries-items').textContent));
  // Filtro de estado e página seguinte usam o mesmo consumidor; o fim da lista leva o foco ao status.
  p.$('deliveries-state').value = 'uncertain';
  await p.$('deliveries-state').dispatch('change');
  await settle();
  assert.deepEqual(p.calls.at(-1).query, { consumer_id: 'c-codex', state: 'uncertain' });
  assert.equal(p.$('deliveries-more').hidden, false);
  await p.$('deliveries-more').dispatch('click');
  await settle();
  assert.deepEqual(p.calls.at(-1).query, { consumer_id: 'c-codex', state: 'uncertain', cursor: 'cursor-2' });
  assert.equal(p.$('deliveries-more').hidden, true);
  assert.equal(FakeElement.lastFocused, p.$('deliveries-items-status'));
  assert.match(p.$('deliveries-items-status').textContent, /7 entregas carregadas\. Fim da lista\./);
  // Ocultar recolhe a lista sem novo pedido.
  const before = p.calls.length;
  await showConsumer(p, 'c-codex');
  assert.equal(p.$('deliveries-items-section').hidden, true);
  assert.equal(p.calls.length, before);
});

// Códigos de stage reais da F1 (src/store/delivery-views.mjs): todos com rótulo, e o eixo Resposta só
// diz "respondido" no estágio responded.
test('Entregas: estágio pelos códigos do servidor e eixo Resposta pelo estágio responded', async t => {
  const stages = {
    access_revoked: 'acesso revogado',
    access_approved: 'acesso aprovado',
    stream_open: 'fluxo do receptor aberto',
    written: 'escrita no destino (local ou canal)',
    runtime_ack: 'confirmada pelo agente',
    reconciled: 'aceita por reconciliação ou decisão',
    responded: 'pedido respondido',
  };
  const p = await adminPanel(t, {
    'GET /api/deliveries': call =>
      call.query.consumer_id
        ? json(200, {
            deliveries: Object.keys(stages).map(stage =>
              delivery('d-' + stage, { event: 'response_requested', event_key: 'response:rr-1:1', stage }),
            ),
            next_cursor: null,
          })
        : json(200, { consumers: consumers() }),
  });
  await openDeliveries(p);
  await showConsumer(p, 'c-codex');
  for (const [stage, label] of Object.entries(stages)) {
    const text = card(p, 'deliveries-items', 'deliveryId', 'd-' + stage).textContent;
    assert(text.includes('estágio: ' + label), stage);
    assert.equal(text.includes('Pedido respondido'), stage === 'responded', stage);
  }
});

test('Entregas: resolver incerteza exige decisão e motivo, usa CSRF e relê a lista', async t => {
  const p = await adminPanel(t, {
    'POST /api/deliveries/d-uncertain/resolve': () => json(200, { delivery: { id: 'd-uncertain', state: 'queued' } }),
  });
  await openDeliveries(p);
  await showConsumer(p, 'c-codex');
  await p.$('deliveries-items').dispatch('click', { target: button({ resolveDelivery: 'd-uncertain' }) });
  assert.equal(p.$('action-dialog').open, true);
  assert.equal(p.$('action-title').textContent, 'Resolver incerteza');
  assert.equal(FakeElement.lastFocused, control(p, 'decision'), 'o foco vai ao primeiro campo');
  const decision = control(p, 'decision'),
    hint = decision.closest('.action-field').querySelector('small');
  // Opções curtas: o select nativo cortava o risco no celular. As consequências ficam na dica ligada.
  for (const option of decision.children) assert(option.textContent.length <= 20, option.textContent);
  assert.deepEqual(decision.getAttribute('aria-describedby').split(' '), ['action-error', 'action-hint-decision']);
  assert.equal(hint.id, 'action-hint-decision');
  assert.match(hint.textContent, /Recolocar na fila: tenta de novo e pode duplicar o aviso no destino\./);
  assert.match(hint.textContent, /Marcar como aceita: há evidência de recebimento fora do smartme.sh\./);
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.equal(p.$('action-error').textContent, 'Preencha: Decisão.');
  control(p, 'decision').value = 'requeue';
  control(p, 'reason').value = '   ';
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.equal(p.$('action-error').textContent, 'Preencha: Motivo.');
  assert.equal(p.posts('/api/deliveries/d-uncertain/resolve').length, 0);
  control(p, 'reason').value = 'Receptor reiniciou sem relatar; reenviar.';
  const loads = p.calls.length;
  await p.$('action-form').dispatch('submit');
  await settle();
  const [post] = p.posts('/api/deliveries/d-uncertain/resolve');
  assert.deepEqual(post.body, { decision: 'requeue', reason: 'Receptor reiniciou sem relatar; reenviar.' });
  const sent = p.headers.find(item => item.url.endsWith('/resolve'));
  assert.equal(sent.headers['X-CSRF-Token'], 'csrf-token');
  assert.equal(p.$('action-dialog').open, false);
  assert.match(p.$('toast').textContent, /Decisão registrada na entrega\./);
  const reloads = p.calls.slice(loads).filter(call => call.path === '/api/deliveries');
  assert.deepEqual(
    reloads.map(call => call.query),
    [{}, { consumer_id: 'c-codex' }],
  );
});

// 1.13.1: até 3 voltas à fila por entrega. A dica diz quantas já foram (requeue_count) e a recusa do
// servidor (requeue_limit_reached) vira orientação no próprio diálogo, que fica aberto.
test('Entregas: resolver incerteza mostra as voltas à fila e orienta a recusa requeue_limit_reached', async t => {
  let requeues = 2;
  const p = await adminPanel(t, {
    'GET /api/deliveries': call =>
      call.query.consumer_id
        ? json(200, {
            deliveries: deliveries().map(item =>
              item.id === 'd-uncertain' ? { ...item, requeue_count: requeues } : item,
            ),
            next_cursor: null,
          })
        : json(200, { consumers: consumers() }),
    'POST /api/deliveries/d-uncertain/resolve': () =>
      json(409, {
        error: 'Esta entrega já voltou à fila 3 vezes, o limite: marque como aceita, se houver evidência, ou abandone.',
        code: 'requeue_limit_reached',
      }),
  });
  await openDeliveries(p);
  await showConsumer(p, 'c-codex');
  const hintOf = () => control(p, 'decision').closest('.action-field').querySelector('small').textContent;
  await p.$('deliveries-items').dispatch('click', { target: button({ resolveDelivery: 'd-uncertain' }) });
  assert.match(hintOf(), /Esta entrega já voltou à fila 2 de 3 vezes\./);
  assert.match(hintOf(), /Recolocar na fila: tenta de novo e pode duplicar o aviso no destino\./);
  control(p, 'decision').value = 'requeue';
  control(p, 'reason').value = 'Receptor reiniciou de novo.';
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.equal(p.$('action-dialog').open, true, 'a recusa deixa o diálogo aberto para outra decisão');
  assert.equal(
    p.$('action-error').textContent,
    'Esta entrega já voltou à fila 3 vezes, o limite. Marque como aceita, se houver evidência de recebimento fora do smartme.sh, ou abandone.',
  );
  // Com o limite já atingido, a dica avisa antes do envio; sem requeue_count (servidor 1.13.0), nada.
  p.$('action-dialog').close();
  requeues = 3;
  await p.$('deliveries-refresh').dispatch('click');
  await settle();
  await p.$('deliveries-items').dispatch('click', { target: button({ resolveDelivery: 'd-uncertain' }) });
  assert.match(hintOf(), /já voltou à fila 3 de 3 vezes: recolocar de novo é recusado\./);
  p.$('action-dialog').close();
  requeues = undefined;
  await p.$('deliveries-refresh').dispatch('click');
  await settle();
  await p.$('deliveries-items').dispatch('click', { target: button({ resolveDelivery: 'd-uncertain' }) });
  assert.doesNotMatch(hintOf(), /voltou à fila/);
});

test('Entregas: falha ao reler depois de uma decisão aceita não parece falha da decisão', async t => {
  let fail = false;
  const p = await adminPanel(t, {
    'GET /api/deliveries': call =>
      fail
        ? json(500, { error: 'Banco ocupado.' })
        : call.query.consumer_id
          ? json(200, { deliveries: deliveries(), next_cursor: null })
          : json(200, { consumers: consumers() }),
    'POST /api/deliveries/d-uncertain/resolve': () => {
      fail = true;
      return json(200, { delivery: { id: 'd-uncertain', state: 'cancelled' } });
    },
  });
  await openDeliveries(p);
  await showConsumer(p, 'c-codex');
  await p.$('deliveries-items').dispatch('click', { target: button({ resolveDelivery: 'd-uncertain' }) });
  control(p, 'decision').value = 'abandon';
  control(p, 'reason').value = 'Destino descartado.';
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.equal(p.$('action-dialog').open, false);
  assert.equal(p.$('action-error').textContent, '');
  assert.match(p.$('toast').textContent, /Decisão registrada na entrega\./);
  assert.match(p.$('deliveries-status').textContent, /Não foi possível carregar: Banco ocupado\. Mostrando os dados/);
  assert.equal(p.$('deliveries-consumers').children.length, 2, 'dados anteriores continuam visíveis');
});

test('Entregas: parar consumidor exige motivo da lista e confirmação explícita', async t => {
  const p = await adminPanel(t, {
    'POST /api/delivery-consumers/c-codex/stop': () => json(200, { consumer: { id: 'c-codex', state: 'stopped' } }),
  });
  await openDeliveries(p);
  await p.$('deliveries-consumers').dispatch('click', { target: button({ stopConsumer: 'c-codex' }) });
  assert.equal(p.$('action-title').textContent, 'Parar codex:thread-1');
  control(p, 'reason').value = 'destination_closed';
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.match(p.$('action-error').textContent, /^Confirme a ação marcando: /);
  assert.equal(p.posts('/api/delivery-consumers/c-codex/stop').length, 0);
  control(p, 'confirmed').checked = true;
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.deepEqual(p.posts('/api/delivery-consumers/c-codex/stop')[0].body, { reason: 'destination_closed' });
  assert.match(p.$('toast').textContent, /Consumidor parado\./);
});

test('Entregas: carregando, vazio, erro com nova tentativa, sem permissão e servidor sem diário', async t => {
  const gate = deferred();
  let reply = () => json(200, { consumers: [] });
  const p = await adminPanel(t, { 'GET /api/deliveries': () => gate.promise.then(() => reply()) });
  const opening = p.$('open-deliveries').dispatch('click');
  await settle();
  assert.equal(p.$('deliveries-status').textContent, 'Carregando consumidores…');
  assert.equal(p.$('deliveries-refresh').disabled, true);
  gate.resolve();
  await opening;
  await settle();
  assert.match(p.$('deliveries-status').textContent, /^Nenhum consumidor registrado\./);
  assert.equal(p.$('deliveries-badge').hidden, true);

  reply = () => json(500, { error: 'Falha interna.' });
  await p.$('deliveries-refresh').dispatch('click');
  await settle();
  assert.match(p.$('deliveries-status').textContent, /^Não foi possível carregar: Falha interna\. Use "Atualizar"/);
  assert(p.$('deliveries-status').classList.contains('error'));

  reply = () => json(403, { error: 'Proibido.' });
  await p.$('deliveries-refresh').dispatch('click');
  await settle();
  assert.equal(p.$('deliveries-status').textContent, 'Somente o administrador humano consulta o diário de entregas.');

  reply = () => json(501, { error: 'Ainda não implementado.', code: 'not_implemented' });
  await p.$('deliveries-refresh').dispatch('click');
  await settle();
  assert.equal(
    p.$('deliveries-status').textContent,
    'Este servidor ainda não oferece o diário de entregas. Ainda não implementado.',
  );
  assert.equal(p.$('deliveries-badge').hidden, true);
});

test('Entregas: só o Chefe abre; fechar ou sair descarta a lista do DOM', async t => {
  const observer = await panel(t, { principal: { id: 'obs', name: 'Olga', kind: 'human', role: 'observer' } });
  assert.match(indexHtml, /<button id="open-deliveries" class="sidebar-action admin-only" type="button">/);
  await observer.$('open-deliveries').dispatch('click');
  await settle();
  assert.equal(observer.$('deliveries-dialog').open, false);
  assert.match(observer.$('toast').textContent, /exclusivas do Chefe/);
  assert(!observer.calls.some(call => call.path === '/api/deliveries'));

  const p = await adminPanel(t);
  await openDeliveries(p);
  await showConsumer(p, 'c-codex');
  assert(p.$('deliveries-items').children.length > 0);
  await p.$('logout').dispatch('click');
  await settle();
  assert.equal(p.$('deliveries-dialog').open, false);
  assert.equal(p.$('deliveries-consumers').children.length, 0);
  assert.equal(p.$('deliveries-items').children.length, 0);
  assert.equal(p.$('deliveries-items-section').hidden, true);
});

test('Status: pedido mostra desfecho, motivo, prazo, despacho e erro; observador não vê ações', async t => {
  const observer = await statusPanel(t, { principal: { id: 'obs', name: 'Olga', kind: 'human', role: 'observer' } });
  const box = observer.$('request-details');
  assert.equal(box.querySelectorAll('[data-job-action]').length, 0);
  const failed = jobCard(observer, 'rr-1').textContent;
  for (const text of [
    'Pedido a Codex · mensagem #12',
    'Aberto',
    'Execução falhou',
    'Despacho nº 2',
    'Reaberturas: 1 de 3',
    'Prazo: até ',
    'Executor: conexão conn-aaa',
    'Erro da execução: Worker caiu <b>sem relato</b>',
  ])
    assert(failed.includes(text), text);
  assert(!failed.includes('vencido'));
  const dismissed = jobCard(observer, 'rr-2').textContent;
  assert(dismissed.includes('Encerrado sem resposta'));
  assert(
    dismissed.includes(
      'Desfecho: Dispensado pelo destinatário · motivo: “Fora do meu escopo <script>alert(1)</script>”',
    ),
  );
  assert(jobCard(observer, 'rr-3').textContent.includes('Desfecho: Prazo vencido'));
  assert(jobCard(observer, 'rr-5').textContent.includes('(vencido; encerra na próxima varredura)'));
  assert(!rawHtml(box).includes('<script>'), 'motivo e erro ficam como texto');
});

test('Status: o Chefe vê reassociar, reabrir, cancelar e histórico conforme o estado do pedido', async t => {
  const p = await statusPanel(t);
  assert.deepEqual(jobButtons(p, 'rr-1'), ['reassign', 'reopen', 'cancel', 'history']);
  assert.deepEqual(jobButtons(p, 'rr-2'), ['history']);
  assert.deepEqual(jobButtons(p, 'rr-4'), ['reassign', 'cancel', 'history']);
  const reopen = jobCard(p, 'rr-5').querySelector('[data-job-action=reopen]');
  assert.equal(reopen.disabled, true, 'teto de 3 reaberturas');
  assert.equal(reopen.title, 'Limite de reaberturas atingido');
  // Reabrir o Status ou um evento sem mudança não duplica nem redesenha a lista (o foco fica no botão).
  const writes = p.$('request-details').children[0];
  await p.run('renderConversation()');
  assert.equal(p.$('request-details').children[0], writes);
  await p.$('status-dialog').close();
  assert.equal(p.$('request-details').children.length, 0);
});

test('Status: reassociar em execução exige interromper e repete com a decisão sobre entrega incerta', async t => {
  let attempt = 0;
  const p = await statusPanel(t, {
    routes: {
      'POST /api/executions/reassign': () =>
        ++attempt === 1
          ? json(409, {
              error: 'Há entrega em voo ou incerta: informe uncertain_decision.',
              code: 'uncertain_decision_required',
            })
          : json(200, {
              reassigned: true,
              dispatch_seq: 2,
              deliveries: { decision: 'abandon', changed: ['d-uncertain'] },
              response_request: request('rr-4', { dispatch_seq: 2, target_connection_id: 'conn-bbbbbbbb2' }),
            }),
    },
  });
  await clickJob(p, 'rr-4', 'reassign');
  assert.deepEqual(p.calls.at(-1).query, { principal_id: 'codex' });
  assert.equal(p.$('action-dialog').open, true);
  const options = control(p, 'connection_id').options.map(option => option.value);
  assert.deepEqual(options, ['', 'conn-bbbbbbbb2'], 'só outra conexão ativa com fala na sala');
  assert.equal(control(p, 'connection_id').options[1].textContent, 'conn-bbb · vscode');
  assert.equal(
    control(p, 'connection_id').closest('.action-field').querySelector('small').textContent,
    'conn-bbb: cliente vscode (declarado), disponível.',
  );
  control(p, 'connection_id').value = 'conn-bbbbbbbb2';
  control(p, 'reason').value = 'Conexão antiga travada.';
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.match(p.$('action-error').textContent, /^Confirme a ação marcando: Interromper/);
  control(p, 'interrupt').checked = true;
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.equal(p.$('action-dialog').open, true);
  // Com o code no erro de api(), a recusa traz só a orientação do painel, sem o nome do campo.
  assert.equal(
    p.$('action-error').textContent,
    'A conexão anterior ainda tem um aviso deste pedido em envio ou incerto. Escolha "Abandonar" (ela não entrega mais este aviso) ou "Manter" (reconciliar depois em Entregas).',
  );
  control(p, 'uncertain_decision').value = 'abandon';
  await p.$('action-form').dispatch('submit');
  await settle();
  const posts = p.posts('/api/executions/reassign').map(call => call.body);
  assert.deepEqual(posts, [
    {
      response_request_id: 'rr-4',
      connection_id: 'conn-bbbbbbbb2',
      interrupt: true,
      reason: 'Conexão antiga travada.',
    },
    {
      response_request_id: 'rr-4',
      connection_id: 'conn-bbbbbbbb2',
      interrupt: true,
      uncertain_decision: 'abandon',
      reason: 'Conexão antiga travada.',
    },
  ]);
  assert.equal(p.$('action-dialog').open, false);
  assert.match(
    p.$('toast').textContent,
    /Execução reassociada \(despacho nº 2\)\. A conexão anterior não publica mais neste trabalho\. 1 entrega em envio ou incerta foi abandonada\./,
  );
  assert(p.headers.filter(item => item.method === 'POST').every(item => item.headers['X-CSRF-Token'] === 'csrf-token'));
});

test('Status: reassociar sem outra conexão com fala explica como ampliar o escopo', async t => {
  const p = await statusPanel(t, {
    routes: {
      'GET /api/connections': () =>
        json(200, { connections: [connection('conn-aaaaaaaa1', [{ room_id: 'room-1', role: 'speaker' }])] }),
    },
  });
  await clickJob(p, 'rr-1', 'reassign');
  assert.equal(p.$('action-dialog').open, false);
  assert.match(p.$('toast').textContent, /Amplie o escopo de uma conexão/);
});

test('Status: reabrir e cancelar pedem motivo; cancelar pede confirmação e trata pedido já encerrado', async t => {
  const p = await statusPanel(t, {
    routes: {
      'POST /api/executions/reopen': () => json(200, { reopened: true, dispatch_seq: 3 }),
      'POST /api/response-requests/rr-1/cancel': () => json(200, { cancelled: false, state: 'resolved' }),
    },
  });
  await clickJob(p, 'rr-1', 'reopen');
  assert.match(p.$('action-summary').textContent, /com despacho nº 3\. Reaberturas usadas: 1 de 3\./);
  control(p, 'reason').value = 'Worker reiniciado.';
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.deepEqual(p.posts('/api/executions/reopen')[0].body, {
    response_request_id: 'rr-1',
    reason: 'Worker reiniciado.',
  });
  assert.match(p.$('toast').textContent, /Execução reaberta \(despacho nº 3\)\./);

  await clickJob(p, 'rr-1', 'cancel');
  control(p, 'reason').value = 'Pergunta já respondida por outro canal.';
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.equal(p.posts('/api/response-requests/rr-1/cancel').length, 0);
  control(p, 'confirmed').checked = true;
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.deepEqual(p.posts('/api/response-requests/rr-1/cancel')[0].body, {
    reason: 'Pergunta já respondida por outro canal.',
  });
  assert.match(p.$('toast').textContent, /O pedido já estava encerrado \(Respondido\)\./);
  // Reabertura acima do teto nem abre o diálogo.
  assert.throws(() => p.run("reopenAction('response_request', 'rr-5')"), /reaberto 3 vezes/);
});

test('Status: histórico de execução abre e fecha, com conexões, despacho e motivo; servidor sem histórico avisa', async t => {
  const p = await statusPanel(t, {
    routes: {
      'GET /api/executions/events': call =>
        call.query.job_id === 'rr-1'
          ? json(200, {
              job_type: 'response_request',
              job_id: 'rr-1',
              events: [
                {
                  id: 1,
                  action: 'reassigned',
                  from_connection_id: 'conn-aaaaaaaa1',
                  from_generation: 1,
                  to_connection_id: 'conn-bbbbbbbb2',
                  to_generation: 1,
                  dispatch_seq: 2,
                  actor_id: 'admin',
                  reason: 'Troca <b>manual</b>',
                  created_at: Date.now() - 1000,
                },
                { id: 2, action: 'late_result_refused', dispatch_seq: 1, created_at: Date.now() },
              ],
            })
          : json(501, { error: 'Ainda não implementado.', code: 'not_implemented' }),
    },
  });
  await clickJob(p, 'rr-1', 'history');
  assert.deepEqual(p.calls.at(-1).query, { job_type: 'response_request', job_id: 'rr-1' });
  const history = jobCard(p, 'rr-1').querySelector('.execution-history');
  assert(history);
  assert.match(
    history.textContent,
    /Reassociada · .* · despacho nº 2 · conexão conn-aaa → conexão conn-bbb · por Chefe · motivo: Troca <b>manual<\/b>/,
  );
  assert.match(history.textContent, /Resultado tardio recusado/);
  assert.equal(jobCard(p, 'rr-1').querySelector('[data-job-action=history]').getAttribute('aria-expanded'), 'true');
  await clickJob(p, 'rr-1', 'history');
  assert.equal(jobCard(p, 'rr-1').querySelector('.execution-history'), null);
  await clickJob(p, 'rr-2', 'history');
  assert.match(jobCard(p, 'rr-2').textContent, /Este servidor ainda não oferece o histórico de execução\./);
});

test('compositor: "responder em" só com pedido de resposta e volta ao padrão depois do envio', async t => {
  const p = await adminPanel(t);
  await p.run('refresh()');
  assert.equal(p.$('message-respond-within').disabled, true);
  p.$('message-body').value = '@Codex revise a entrega';
  await p.$('message-body').dispatch('input');
  p.$('message-ask-response').checked = true;
  await p.$('message-ask-response').dispatch('change');
  assert.equal(p.$('message-respond-within').disabled, false);
  p.$('message-respond-within').value = '3600';
  await p.$('message-form').dispatch('submit');
  await settle();
  const [asked] = p.posts('/api/rooms/room-1/messages');
  assert.equal(asked.body.requires_response, true);
  assert.equal(asked.body.respond_within_seconds, 3600);
  assert.equal(p.$('message-respond-within').disabled, true);
  assert.equal(p.$('message-respond-within').value, '');
  // Sem pedir resposta o prazo não existe: o campo desliga e o envio não leva o prazo.
  p.$('message-ask-response').checked = true;
  await p.$('message-ask-response').dispatch('change');
  p.$('message-respond-within').value = '900';
  p.$('message-notify').value = 'none';
  await p.$('message-notify').dispatch('change');
  assert.equal(p.$('message-ask-response').checked, false);
  assert.equal(p.$('message-respond-within').disabled, true);
  p.$('message-body').value = 'Só registro.';
  await p.$('message-form').dispatch('submit');
  await settle();
  const plain = p.posts('/api/rooms/room-1/messages')[1].body;
  assert.equal('respond_within_seconds' in plain, false);
});

test('presença declarada da sessão e rótulos "declarado" em provider e client_kind', async t => {
  const p = await adminPanel(t);
  p.server.detail.participants[1].runtime_presence = {
    state: 'unavailable',
    reason: 'client_exited',
    reported_at: Date.now() - 1000,
    fresh: true,
    ttl_ms: 150000,
    source: 'client_reported',
  };
  p.server.detail.participants.push({
    id: 'claude',
    name: 'Claude',
    kind: 'agent',
    role: 'speaker',
    enabled: true,
    provider: 'claude',
    identity_mode: 'session',
    runtime_presence: { runtime: { state: 'busy', reason: 'user', reported_at: Date.now() - 200000, fresh: false } },
  });
  await p.run('refresh()');
  const list = p.$('participant-list').innerHTML;
  assert(list.includes('Estado declarado pelo agente: indisponível · cliente fechado'));
  assert(list.includes('Estado declarado pelo agente: declaração vencida (última em '));
  await p.$('manage-participants').dispatch('click');
  await settle();
  const global = p.$('global-participants').innerHTML;
  assert(global.includes('agente Codex (declarado) · cliente cli (declarado)'));
  await p.$('room-members').dispatch('click');
  await settle();
  assert(p.$('room-member-controls').innerHTML.includes('agente Codex (declarado)'));
});

test('pedido de conexão: provider e client_kind com o rótulo "declarado", escapados', async t => {
  const p = await adminPanel(t, {
    'GET /api/requests': () =>
      json(200, {
        requests: [
          {
            id: 'req-1',
            name: 'Codex novo',
            provider: 'codex',
            client_kind: '<b>vscode</b>',
            verification_code: 'ABCDE-12345',
            state: 'pending',
          },
        ],
      }),
  });
  const html = p.$('connection-requests').innerHTML;
  assert(html.includes('<small>agente Codex (declarado) · &lt;b&gt;vscode&lt;/b&gt; (declarado)</small>'), html);
});

test('conexão: escopo de salas lista, amplia e retira sala com POST /api/connections/:id/rooms', async t => {
  let scopeCalls = 0;
  const p = await adminPanel(t, {
    'GET /api/connections': () =>
      json(200, {
        connections: [
          connection('conn-aaaaaaaa1', [{ room_id: 'room-1', role: 'observer' }], {
            presence: {
              transport: { connected: false },
              runtime: { state: 'unavailable', reason: 'thread_closed', fresh: true },
            },
          }),
          connection('conn-dead', [], { state: 'revoked' }),
        ],
      }),
    'POST /api/connections/conn-aaaaaaaa1/rooms': call =>
      json(200, {
        connection_id: 'conn-aaaaaaaa1',
        ...call.body,
        rooms: call.body.role ? [{ room_id: call.body.room_id, role: call.body.role }] : [],
        ...(scopeCalls++ === 2 ? { duplicate: true } : {}),
      }),
  });
  p.server.routes['GET /api/rooms'] = () =>
    json(200, {
      rooms: [
        { ...p.server.detail, messages: undefined },
        { id: 'room-2', title: 'Apoio', participants: [{ id: 'codex', role: 'speaker' }] },
      ],
    });
  await p.run('refresh()');
  p.run("state.connectionFocus = { id: 'codex', name: 'Codex', kind: 'agent', identity_mode: 'durable' }");
  await p.run('reloadConnectionList()');
  const list = p.$('connection-list');
  assert.match(
    list.textContent,
    /Ativa · codex \(declarado\) · sem sinal de transporte · estado declarado: indisponível · conversa fechada/,
  );
  const scopes = list.querySelectorAll('.connection-scope');
  assert.equal(scopes.length, 1, 'só a conexão ativa tem escopo editável');
  assert.match(scopes[0].textContent, /Escopo de salas \(1\)/);
  assert.match(scopes[0].querySelector('.scope-row').textContent, /^Implantação/);
  assert.equal(scopes[0].querySelector('[data-scope-role-for]').value, 'observer');
  // Ampliar só oferece sala fora do escopo, e começa sem sala escolhida.
  const room = scopes[0].querySelector('[data-scope-room-select]');
  assert.deepEqual(
    room.options.map(option => [option.value, option.textContent]),
    [
      ['', 'Escolha a sala'],
      ['room-2', 'Apoio'],
    ],
  );
  room.value = 'room-2';
  await list.dispatch('change', { target: room });
  assert.match(
    scopes[0].querySelector('[data-scope-room-hint]').textContent,
    /^Participante em Apoio: Pode responder\./,
  );
  scopes[0].querySelector('[data-scope-role-select]').value = 'speaker';
  await list.dispatch('click', { target: scopes[0].querySelector('[data-scope-apply]') });
  await settle();
  assert.match(p.$('toast').textContent, /Escopo da conexão conn-aaa atualizado: Apoio · Pode responder\./);
  await list.dispatch('click', { target: list.querySelector('[data-scope-remove]') });
  assert.equal(p.$('action-dialog').open, true, 'retirar pede confirmação no diálogo');
  assert.equal(p.$('action-title').textContent, 'Retirar Implantação do escopo');
  control(p, 'confirmed').checked = true;
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.deepEqual(
    p.posts('/api/connections/conn-aaaaaaaa1/rooms').map(call => call.body),
    [
      { room_id: 'room-2', role: 'speaker' },
      { room_id: 'room-1', role: null },
    ],
  );
  assert.match(p.$('toast').textContent, /Implantação saiu do escopo da conexão conn-aaa\./);
  await list.dispatch('click', { target: list.querySelector('[data-scope-remove]') });
  control(p, 'confirmed').checked = true;
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.match(p.$('toast').textContent, /Implantação já estava fora do escopo da conexão conn-aaa\./);
});

test('Status: recusas com code da F2 orientam, exigem o campo e relêem a vista velha', async t => {
  const replies = {
    reassign: [
      json(409, { error: 'A execução está em andamento.', code: 'execution_running' }),
      json(409, { error: 'Há entrega incerta.', code: 'uncertain_decision_required' }),
      json(200, { reassigned: true, duplicate: true, dispatch_seq: 2 }),
    ],
    reopen: [json(409, { error: 'Limite de reaberturas.', code: 'reopen_limit_reached' })],
    cancel: [
      json(200, { cancelled: true, duplicate: true, response_request: request('rr-1', { state: 'dismissed' }) }),
    ],
  };
  const p = await statusPanel(t, {
    routes: {
      'POST /api/executions/reassign': () => replies.reassign.shift(),
      'POST /api/executions/reopen': () => replies.reopen.shift(),
      'POST /api/response-requests/rr-1/cancel': () => replies.cancel.shift(),
    },
  });
  // A vista diz "failed", mas a execução começou: o servidor pede interromper e o campo aparece.
  await clickJob(p, 'rr-1', 'reassign');
  assert.equal(control(p, 'interrupt'), null);
  control(p, 'connection_id').value = 'conn-bbbbbbbb2';
  control(p, 'reason').value = 'Executor travado.';
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.equal(
    p.$('action-error').textContent,
    'A execução começou enquanto o diálogo estava aberto: marque "Interromper" para reassociar.',
  );
  assert.equal(control(p, 'interrupt').required, true);
  assert.equal(FakeElement.lastFocused, control(p, 'interrupt'));
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.match(p.$('action-error').textContent, /^Confirme a ação marcando: Interromper/);
  control(p, 'interrupt').checked = true;
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.match(
    p.$('action-error').textContent,
    /^A conexão anterior ainda tem um aviso deste pedido.* Escolha "Abandonar"/,
  );
  assert.equal(control(p, 'uncertain_decision').required, true);
  assert.equal(FakeElement.lastFocused, control(p, 'uncertain_decision'));
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.equal(p.$('action-error').textContent, 'Preencha: Aviso em envio ou incerto na conexão anterior.');
  control(p, 'uncertain_decision').value = 'keep';
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.deepEqual(p.posts('/api/executions/reassign').at(-1).body, {
    response_request_id: 'rr-1',
    connection_id: 'conn-bbbbbbbb2',
    interrupt: true,
    uncertain_decision: 'keep',
    reason: 'Executor travado.',
  });
  assert.match(p.$('toast').textContent, /A execução já estava nesta conexão \(despacho nº 2\)\./);
  // Reabrir com a vista velha: orientação e o Status relido por trás do diálogo.
  await clickJob(p, 'rr-1', 'reopen');
  control(p, 'reason').value = 'De novo.';
  const before = p.calls.length;
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.equal(
    p.$('action-error').textContent,
    'O pedido já usou as 3 reaberturas: cancele ou reassocie. O Status foi relido.',
  );
  assert(p.calls.slice(before).some(call => call.method === 'GET' && call.path === '/api/rooms/room-1'));
  p.$('action-dialog').close();
  await clickJob(p, 'rr-1', 'cancel');
  control(p, 'reason').value = 'Repetido.';
  control(p, 'confirmed').checked = true;
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.match(p.$('toast').textContent, /O pedido já estava cancelado\./);
});

test('arquivos: versões, proveniência declarada, busca própria e lápide sem nome nem download', async t => {
  const p = await adminPanel(t);
  p.server.files = files();
  p.server.detail.messages = [message(30, { files: [files()[0]] })];
  await p.run('refresh()');
  await p.run('loadRoomFiles(state.selected.id, { reset: true })');
  const html = p.$('room-files-list').innerHTML;
  const current = fileHtml(html, 'file-1');
  assert(current.includes('Codex · agente Codex (declarado) · 10 B · tipo text/markdown (declarado)'));
  assert(current.includes('Nova versão de nota-v1.md'));
  assert(current.includes('Sua busca: 5 B contíguos de 10 B (busca, não leitura)'));
  assert(current.includes('data-withdraw-file="file-1"'));
  assert(current.includes('data-file-fetches="file-1"'));
  assert(fileHtml(html, 'file-0').includes('Substituído por nota.md'));
  const tomb = fileHtml(html, 'file-gone');
  assert(tomb.includes('data-withdrawn="true"'));
  assert(tomb.includes('<strong>Arquivo retirado</strong>'));
  assert(tomb.includes('Codex · agente Codex (declarado) · tipo text/plain (declarado) · publicado em '));
  assert(tomb.includes('Retirado pelo administrador em '));
  assert(tomb.includes('Motivo: “&lt;img src=x onerror=alert(1)&gt; vazou”. Download e leitura indisponíveis.'));
  assert(!tomb.includes('<img'));
  assert(!tomb.includes('undefined') && !tomb.includes('NaN'), 'campos ausentes da lápide não viram texto');
  for (const absent of ['download', 'href=', 'SHA-256', 'data-file-text', 'data-withdraw-file'])
    assert(!tomb.includes(absent), absent + ' na lápide');
  assert(tomb.includes('data-file-fetches="file-gone"'), 'a cobertura vale também para arquivo retirado');
  // Ações do Chefe ficam no catálogo; o cartão na mensagem só baixa e lê.
  const inMessage = rawHtml(p.$('messages'));
  assert(inMessage.includes('data-file-id="file-1"'));
  assert(!inMessage.includes('data-withdraw-file'));
  assert(!p.$('review-file').options.some(option => option.value === 'file-gone'), 'retirado não aceita parecer');
});

test('arquivos: lápide em messages[].files (get_room) não quebra a conversa nem a versão que a cita', async t => {
  const p = await adminPanel(t);
  p.server.files = [{ ...files()[1], superseded_by: null, replaces_file_id: 'file-gone' }];
  p.server.detail.messages = [message(29, { files: [tombstone()] }), message(30, { body: 'Depois da retirada.' })];
  await p.run('refresh()');
  assert.deepEqual(p.messageIds(), ['29', '30']);
  const card = rawHtml(p.$('messages'));
  assert(card.includes('data-file-id="file-gone" data-withdrawn="true"'));
  assert(card.includes('<strong>Arquivo retirado</strong>'));
  assert(!card.includes('data-file-fetches'), 'na mensagem a lápide não tem ações');
  assert(!/undefined|NaN/.test(card));
  assert.equal(p.$('toast').textContent, '', 'nenhum erro ao desenhar a conversa');
  await p.run('loadRoomFiles(state.selected.id, { reset: true })');
  assert(p.$('room-files-list').innerHTML.includes('Nova versão de arquivo retirado'));
});

test('arquivos: observador não vê retirar nem cobertura; "Mostrar retirados" pede as lápides', async t => {
  const observer = await panel(t, { principal: { id: 'obs', name: 'Olga', kind: 'human', role: 'observer' } });
  observer.server.files = files();
  await observer.run('loadRoomFiles(state.selected.id, { reset: true })');
  assert(!observer.$('room-files-list').innerHTML.includes('data-withdraw-file'));
  assert(!observer.$('room-files-list').innerHTML.includes('data-file-fetches'));
  observer.$('show-withdrawn-files').checked = true;
  await observer.$('show-withdrawn-files').dispatch('change', { target: observer.$('show-withdrawn-files') });
  await settle();
  assert.deepEqual(observer.calls.at(-1).query, { limit: '200', include_withdrawn: 'true' });
});

test('arquivos: retirar exige motivo e confirmação, usa CSRF, relê e avisa remoção pendente ou repetida', async t => {
  let duplicate = false;
  const p = await adminPanel(t, {
    'POST /api/files/file-1/withdraw': () =>
      json(200, { file: tombstone({ id: 'file-1' }), duplicate, blob_removed: duplicate }),
  });
  p.server.files = files();
  await p.run('loadRoomFiles(state.selected.id, { reset: true })');
  await p.$('room-files-list').dispatch('click', { target: button({ withdrawFile: 'file-1' }) });
  assert.equal(p.$('action-title').textContent, 'Retirar nota.md');
  assert.match(p.$('action-summary').textContent, /deixa de poder ser baixado ou lido/);
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.equal(p.$('action-error').textContent, 'Preencha: Motivo.');
  control(p, 'reason').value = 'Contém credencial publicada por engano.';
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.match(p.$('action-error').textContent, /^Confirme a ação marcando: Retirar este arquivo/);
  assert.equal(p.posts('/api/files/file-1/withdraw').length, 0);
  control(p, 'confirmed').checked = true;
  const before = p.calls.length;
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.deepEqual(p.posts('/api/files/file-1/withdraw')[0].body, {
    reason: 'Contém credencial publicada por engano.',
  });
  assert.equal(p.headers.find(item => item.url.endsWith('/withdraw')).headers['X-CSRF-Token'], 'csrf-token');
  assert.equal(p.$('action-error').textContent, '', 'remoção pendente não é erro');
  assert.match(
    p.$('toast').textContent,
    /Arquivo retirado: não pode mais ser baixado nem lido\. A remoção dos bytes ficou pendente/,
  );
  const after = p.calls.slice(before).map(call => call.method + ' ' + call.path);
  assert(after.includes('GET /api/rooms/room-1'));
  assert(after.includes('GET /api/rooms/room-1/files'));
  assert.equal(FakeElement.lastFocused, p.$('room-files-status'), 'o foco não se perde com o cartão redesenhado');
  duplicate = true;
  await p.$('room-files-list').dispatch('click', { target: button({ withdrawFile: 'file-1' }) });
  control(p, 'reason').value = 'De novo.';
  control(p, 'confirmed').checked = true;
  await p.$('action-form').dispatch('submit');
  await settle();
  assert.match(p.$('toast').textContent, /Este arquivo já estava retirado\./);
});

test('arquivos: cobertura de busca por participante cruza com o parecer declarado, também na lápide', async t => {
  const p = await adminPanel(t, {
    'GET /api/files/file-1/fetches': () =>
      json(200, {
        file: { id: 'file-1', room_id: 'room-1', size_bytes: 10, withdrawn: null },
        fetches: [
          {
            principal_id: 'codex',
            principal_name: 'Codex',
            principal_kind: 'agent',
            contiguous_bytes: 4,
            complete: false,
            complete_at: null,
            first_at: Date.now() - 5000,
            last_at: Date.now() - 1000,
          },
          {
            principal_id: 'rev',
            principal_name: 'Revisora',
            principal_kind: 'human',
            contiguous_bytes: 10,
            complete: true,
            complete_at: Date.now(),
            first_at: Date.now() - 3000,
            last_at: Date.now(),
          },
        ],
      }),
    'GET /api/files/file-gone/fetches': () =>
      json(200, {
        file: { id: 'file-gone', room_id: 'room-1', size_bytes: 4, withdrawn: tombstone().withdrawn },
        fetches: [
          {
            principal_id: 'codex',
            principal_name: 'Codex',
            principal_kind: 'agent',
            contiguous_bytes: 2,
            complete: false,
            complete_at: null,
            first_at: Date.now() - 5000,
            last_at: Date.now() - 1000,
          },
        ],
      }),
    'GET /api/files/file-0/fetches': () => json(501, { error: 'Ainda não implementado.', code: 'not_implemented' }),
  });
  p.server.files = files();
  p.server.detail.messages = [
    message(31, {
      artifact_review: { file_id: 'file-1', sha256: 'a'.repeat(64), verdict: 'approved', read_complete: true },
    }),
  ];
  await p.run('refresh()');
  await p.run('loadRoomFiles(state.selected.id, { reset: true })');
  await p.$('room-files-list').dispatch('click', { target: button({ fileFetches: 'file-1' }) });
  await settle();
  assert.equal(p.$('file-fetches-dialog').open, true);
  assert.equal(p.$('file-fetches-title').textContent, 'Cobertura de busca · nota.md');
  const rows = p.$('file-fetches-list').children;
  assert.equal(rows.length, 2);
  const codex = rows.find(row => row.dataset.principalId === 'codex').textContent;
  assert(codex.includes('Revisor'));
  assert(codex.includes('Buscou 4 B contíguos de 10 B (40%)'));
  assert(codex.includes('Parecer Aprovado · leitura completa declarada'));
  assert(codex.includes('Declarou leitura completa sem busca registrada do arquivo inteiro.'));
  const reviewer = rows.find(row => row.dataset.principalId === 'rev').textContent;
  assert(reviewer.startsWith('Revisora'));
  assert(reviewer.includes('Buscou o arquivo inteiro em '));
  assert(!notReading.test(p.$('file-fetches-list').textContent + p.$('file-fetches-status').textContent));
  p.$('file-fetches-dialog').close();
  assert.equal(p.$('file-fetches-list').children.length, 0);
  // Lápide: o tamanho vem da rota, não do catálogo (a lápide não tem size_bytes).
  await p.$('room-files-list').dispatch('click', { target: button({ fileFetches: 'file-gone' }) });
  await settle();
  assert.equal(p.$('file-fetches-title').textContent, 'Cobertura de busca · arquivo retirado');
  assert.match(p.$('file-fetches-status').textContent, /^Arquivo retirado; a cobertura registrada continua valendo\./);
  assert(p.$('file-fetches-list').textContent.includes('Buscou 2 B contíguos de 4 B (50%)'));
  p.$('file-fetches-dialog').close();
  await p.$('room-files-list').dispatch('click', { target: button({ fileFetches: 'file-0' }) });
  await settle();
  assert.equal(p.$('file-fetches-status').textContent, 'Este servidor ainda não registra a cobertura de busca.');
});
