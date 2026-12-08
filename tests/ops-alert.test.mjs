// smartme-alert: o envio que falha deixa a unidade em falha (1.14.2); o que dá certo grava o carimbo.
// O sendmail é um falso por caminho absoluto (SMARTME_ALERT_SENDMAIL): nada sai para a rede.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../deploy/smartme-alert.sh', import.meta.url));

function run(t, sendmailBody) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-alert-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sendmail = join(dir, 'sendmail');
  writeFileSync(sendmail, `#!/bin/sh\n${sendmailBody}\n`);
  chmodSync(sendmail, 0o700);
  const state = join(dir, 'state');
  const result = spawnSync('/bin/bash', ['--noprofile', '--norc', script, 'smartme-backup'], {
    env: { SMARTME_ALERT_SENDMAIL: sendmail, STATE_DIRECTORY: state, MAIL_OUT: join(dir, 'mail') },
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { result, dir, state };
}

test('alerta: sendmail que falha deixa a unidade em falha e não grava o carimbo', t => {
  const { result, state } = run(t, 'cat >/dev/null; exit 75');
  assert.equal(result.status, 1, result.stderr);
  assert.equal(existsSync(join(state, 'smartme-backup.last-mail')), false);
});

test('alerta: sendmail que aceita termina com sucesso e o e-mail leva assunto e destino', t => {
  const { result, dir, state } = run(t, 'cat >"$MAIL_OUT"; exit 0');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(state, 'smartme-backup.last-mail')), true);
  const mail = readFileSync(join(dir, 'mail'), 'utf8');
  assert.match(mail, /^To: root$/m);
  assert.match(mail, /^Subject: \[smartme\] smartme-backup\.service falhou em /m);
});
