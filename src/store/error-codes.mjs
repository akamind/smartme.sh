// Erros que o próprio servidor grava quando uma execução cai (response_requests.error, turns.error):
// desde a 1.24 cada um vem com um código estável em error_code, e o texto continua na
// língua da instalação. O erro escrito por um agente (fail_turn) fica sem código.
import { languages, translate } from '../i18n.mjs';

const systemErrorKeys = Object.freeze({
  license_expired: 'store.roomLifecycle.licenseExpired',
  credential_changed: 'store.principals.credentialChanged',
  connection_closed: 'services.connections.closedReason',
  request_expired: 'store.executions.requestExpired',
});
// Estado em que o servidor deixa cada erro, para a migração reconhecer só o que ele mesmo gravou.
const requestStates = Object.freeze({
  license_expired: "execution_state='failed'",
  credential_changed: "execution_state='failed'",
  connection_closed: "execution_state='interrupted'",
  request_expired: "outcome_code='expired'",
});

// Linhas gravadas antes da coluna: o texto do sistema, em qualquer das línguas, ganha o código. Roda
// só na migração que cria a coluna (o texto de um agente gravado depois nunca é reclassificado).
export function backfillErrorCodes(store, { requests = false, turns = false } = {}) {
  for (const [code, key] of Object.entries(systemErrorKeys)) {
    const texts = [...new Set(languages.map(language => translate(key, {}, language)))];
    const marks = texts.map(() => '?').join(',');
    if (requests)
      store.db
        .prepare(
          `UPDATE response_requests SET error_code=? WHERE error_code IS NULL AND error IN (${marks}) AND ${requestStates[code]}`,
        )
        .run(code, ...texts);
    if (turns && code === 'connection_closed')
      store.db
        .prepare(
          `UPDATE turns SET error_code=? WHERE error_code IS NULL AND error IN (${marks}) AND state='interrupted'`,
        )
        .run(code, ...texts);
  }
}
