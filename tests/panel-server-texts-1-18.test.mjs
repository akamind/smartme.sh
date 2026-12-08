// 1.18: o servidor grava alguns textos na língua da instalação (motivos de sistema de um pedido, o sufixo
// "(erro anterior: …)" do histórico de execução). 1.24 (L1): o erro do sistema vem com error_code e o
// histórico traz prior_error/prior_error_code; o painel mostra o código na sua língua e reconhece o sufixo
// do histórico antigo nas duas línguas.
import test from 'node:test';
import assert from 'node:assert/strict';
import { panel } from './panel-harness.mjs';

const systemCodes = [
  ['license_expired', 'Licença expirada.', 'License expired.', 'executions.systemError.expired'],
  ['credential_changed', 'Credencial alterada.', 'Credential changed.', 'executions.systemError.credential'],
  ['connection_closed', 'Conexão encerrada.', 'Connection closed.', 'executions.systemError.connectionClosed'],
  ['request_expired', 'Prazo do pedido vencido.', 'Request deadline passed.', 'executions.systemError.requestExpired'],
];

test('painel mostra o erro do sistema pelo código, na sua língua; sem código, o texto passa como veio', async t => {
  for (const lang of ['pt-BR', 'en']) {
    const view = await panel(t, { lang });
    for (const [code, pt, en, key] of systemCodes) {
      const expected = view.run(`t(${JSON.stringify(key)})`);
      for (const stored of [pt, en]) {
        assert.equal(view.run(`errorText(${JSON.stringify(stored)}, ${JSON.stringify(code)})`), expected, lang + code);
        // Um agente que grave a mesma frase num fail_turn (sem código) não é lido como sistema.
        assert.equal(view.run(`errorText(${JSON.stringify(stored)}, null)`), stored, lang + ' agente ' + stored);
      }
    }
    assert.equal(view.run("errorText('Runtime caiu', 'codigo_desconhecido')"), 'Runtime caiu');
  }
});

test('histórico: prior_error novo pelo código e sufixo antigo reconhecido nas duas línguas', async t => {
  for (const lang of ['pt-BR', 'en']) {
    const view = await panel(t, { lang });
    const expired = view.run("t('executions.system' + 'Error.expired')");
    const withError = error =>
      view.run(`t('executions.history.priorError', { reason: 'Reaberta.', error: ${JSON.stringify(error)} })`);
    const history = event => view.run(`historyReasonText(${JSON.stringify(event)})`);
    for (const reason of [
      'Reaberta. (erro anterior: Licença expirada.)',
      'Reaberta. (previous error: License expired.)',
    ])
      assert.equal(history({ reason }), withError(expired), lang + ' ' + reason);
    assert.equal(
      history({ reason: 'Reaberta.', prior_error: 'License expired.', prior_error_code: 'license_expired' }),
      withError(expired),
    );
    assert.equal(
      history({ reason: 'Reaberta.', prior_error: 'Licença expirada.', prior_error_code: null }),
      withError('Licença expirada.'),
    );
    assert.equal(history({ reason: 'Reaberta.', prior_error: null }), 'Reaberta.');
  }
});
