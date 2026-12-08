// B19 (1.16) no painel: Participantes > Conexões mostra ao Chefe o mesmo resumo do comando doctor, por
// conexão ativa (ou pela identidade de sessão), só por textContent; servidor sem a rota não quebra a lista.
import test from 'node:test';
import assert from 'node:assert/strict';
import { json } from './panel-harness.mjs';
import { adminPanel } from './panel-fixtures-1-13.mjs';

const connection = (id, state, extra = {}) => ({
  id,
  principal_id: 'codex',
  generation: 1,
  state,
  client_kind: 'codex',
  rooms: [],
  presence: { transport: { connected: false }, runtime: null },
  ...extra,
});
const finding = (code, severity, action, extra = {}) => ({ code, severity, action, ...extra });

test('diagnóstico por conexão ativa: achados com gravidade, contagem e texto do servidor sem HTML', async t => {
  const p = await adminPanel(t, {
    'GET /api/connections': () =>
      json(200, { connections: [connection('c-ativa', 'active'), connection('c-velha', 'revoked')] }),
    'GET /api/participants/codex/diagnosis': () =>
      json(200, {
        principal: { id: 'codex', name: 'Codex', identity_mode: 'durable' },
        enabled: true,
        diagnoses: [
          {
            connection: { id: 'c-ativa', generation: 1, state: 'active' },
            findings: [
              finding('receiver_stopped', 'fail', 'Nenhum receptor ativo: <b>reinicie</b>.'),
              finding('no_route', 'warn', 'Salas sem rota.', { count: 2 }),
            ],
          },
        ],
      }),
  });
  p.run("state.connectionFocus = { id: 'codex', name: 'Codex', kind: 'agent', identity_mode: 'durable' }");
  await p.run('reloadConnectionList()');
  const boxes = p.$('connection-list').querySelectorAll('.diagnosis');
  assert.equal(boxes.length, 1, 'só a conexão ativa tem diagnóstico');
  assert.equal(boxes[0].dataset.diagnosisState, 'fail');
  assert.deepEqual(
    boxes[0].querySelectorAll('li').map(node => [node.dataset.code, node.textContent]),
    [
      ['receiver_stopped', 'Falha: Nenhum receptor ativo: <b>reinicie</b>.'],
      ['no_route', 'Atenção: Salas sem rota. (2)'],
    ],
  );
  assert.equal(p.$('connection-list').htmlWrites ?? 0, 0);
});

test('identidade de sessão sem conexão: um diagnóstico; nada a corrigir em uma linha; rota ausente não quebra', async t => {
  const p = await adminPanel(t, {
    'GET /api/connections': () => json(200, { connections: [] }),
    'GET /api/participants/sessao/diagnosis': () =>
      json(200, {
        principal: { id: 'sessao', name: 'Sessão', identity_mode: 'session' },
        enabled: true,
        diagnoses: [{ connection: null, findings: [finding('ok', 'info', 'Nada a corrigir.')] }],
      }),
  });
  p.run("state.connectionFocus = { id: 'sessao', name: 'Sessão', kind: 'agent', identity_mode: 'session' }");
  await p.run('reloadConnectionList()');
  const [box] = p.$('connection-list').querySelectorAll('.diagnosis');
  assert.equal(box.dataset.diagnosisState, 'ok');
  assert.equal(box.textContent, 'Diagnóstico: nada a corrigir.');
  // Servidor anterior à 1.16 (404): a lista aparece sem diagnóstico.
  delete p.server.routes['GET /api/participants/sessao/diagnosis'];
  await p.run('reloadConnectionList()');
  assert.equal(p.$('connection-list').querySelectorAll('.diagnosis').length, 0);
  assert.match(p.$('connection-list').textContent, /Nenhuma conexão desta identidade\./);
});
