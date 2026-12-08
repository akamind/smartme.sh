import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readState } from './core.mjs';
import { requestJson } from './http.mjs';
import { inspectReceiverLock, readNoFollow } from './fs-safe.mjs';
import { enrollmentState, enrollmentTarget } from './enrollment.mjs';
import { adoptServerLanguage, msg } from './i18n.mjs';

// Diagnóstico de ponta a ponta (1.16, B19): `doctor --state-file ARQUIVO [--cursor-file ARQUIVO]
// [--inbox-dir DIR] [--config-file ARQUIVO] [--json]`. Só leitura: confere a identidade local, a origem,
// o conector contra o manifesto, a aprovação, a credencial e, pelo GET /api/diagnosis do servidor,
// escopo, rota, consumidor do diário e última entrega; localmente, o lock do receptor e a entrada MCP do
// cliente. Nada sai com segredo: nem credencial, nem conteúdo do arquivo de identidade ou da configuração.
// Cada achado tem código estável e a próxima ação; o primeiro grave vira next_action.
const severityOrder = { fail: 0, warn: 1, info: 2 };
// Controles C0, DEL e C1, marcas de direção (bidi) e separadores de linha Unicode viram espaço no
// texto para o terminal.
// eslint-disable-next-line no-control-regex
const terminalUnsafe = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu;
const terminalSafe = text => String(text).replace(terminalUnsafe, ' ');
// Código e gravidade vindos do servidor entram no terminal e no status: só o formato conhecido. Um
// servidor comprometido não escreve sequência de escape (OSC 52, cursor) por eles.
const serverCode = /^[a-z_]{1,40}$/u;
const validFinding = item =>
  typeof item?.code === 'string' && serverCode.test(item.code) && Object.hasOwn(severityOrder, item.severity);

function localDigest(script) {
  try {
    return createHash('sha256').update(readFileSync(script)).digest('hex');
  } catch {
    return null;
  }
}
// Entrada MCP: a configuração do cliente cita este arquivo de identidade (JSON ou TOML, com ou sem
// barras escapadas). Arquivo ilegível ou de outro usuário é achado, não erro.
function configMentions(configFile, stateFile) {
  try {
    const { text } = readNoFollow(
      configFile,
      info => info.isFile(),
      // Recusa sem texto: o catch abaixo devolve null (achado mcp_config_unreadable).
      () => {
        throw new Error();
      },
    );
    return text.includes(stateFile) || text.includes(JSON.stringify(stateFile).slice(1, -1));
  } catch {
    return null;
  }
}
function lockFinding(add, path, label) {
  const lock = inspectReceiverLock(path);
  if (!lock) add('receiver_not_running', 'warn', msg('connector.doctor.receiverNotRunning', { label }));
  else if (lock.held)
    add('receiver_running', 'info', msg('connector.doctor.receiverRunning', { label, pid: lock.pid ?? '?' }));
  else add('lock_stale', 'warn', msg('connector.doctor.lockStale', { label }));
}
async function remoteChecks(add, state, target, { request, script }) {
  const origin = { url: state.url },
    out = {};
  try {
    const health = await request(origin, '/healthz');
    out.server = { version: health?.version ?? null, schema_version: health?.schema_version ?? null };
  } catch {
    add('origin_unreachable', 'fail', msg('connector.doctor.originUnreachable', { url: state.url }));
    return out;
  }
  try {
    const manifest = await request(origin, '/.well-known/smartme.json'),
      published = manifest?.client?.sha256,
      local = localDigest(script);
    // 1.18: a língua do servidor vale para o diagnóstico enquanto SMARTME_LANG não escolher outra.
    adoptServerLanguage(manifest?.language);
    out.connector = { published_sha256: published ?? null, local_sha256: local };
    if (published && local && published !== local)
      add('connector_outdated', 'warn', msg('connector.doctor.connectorOutdated'));
  } catch {
    add('manifest_unavailable', 'warn', msg('connector.doctor.manifestUnavailable'));
  }
  let enrollment;
  try {
    enrollment = await enrollmentState(state, target, { request });
  } catch (error) {
    if (error.status !== 401) throw error;
  }
  if (enrollment?.status === 'pending') {
    add('approval_pending', 'warn', msg('connector.doctor.approvalPending', { code: enrollment.verification_code }));
    return out;
  }
  if (enrollment && enrollment.status !== 'approved') {
    add(`approval_${enrollment.status}`, 'fail', msg('connector.doctor.approvalClosed', { status: enrollment.status }));
    return out;
  }
  try {
    const diagnosis = await request(state, '/api/diagnosis');
    out.diagnosis = { rooms: diagnosis.rooms, consumers: diagnosis.consumers, last_delivery: diagnosis.last_delivery };
    const reported = Array.isArray(diagnosis.findings) ? diagnosis.findings : [];
    for (const item of reported.filter(validFinding))
      if (item.code !== 'ok')
        add(
          item.code,
          item.severity,
          String(item.action ?? ''),
          Number.isSafeInteger(item.count) ? { count: item.count } : {},
        );
    if (reported.some(item => !validFinding(item)))
      add('diagnosis_malformed', 'warn', msg('connector.doctor.diagnosisMalformed'));
  } catch (error) {
    if (error.status === 401) add('credential_refused', 'fail', msg('connector.doctor.credentialRefused'));
    else if (error.status === 404) add('diagnosis_unavailable', 'info', msg('connector.doctor.diagnosisUnavailable'));
    else throw error;
  }
  return out;
}
export async function doctor(
  options,
  { request = requestJson, log = console.log, script = fileURLToPath(import.meta.url) } = {},
) {
  const target = enrollmentTarget(options, { required: true }),
    findings = [],
    // action: texto do servidor ou msg() do conector, gravado como texto na língua do conector.
    add = (code, severity, action, extra = {}) => findings.push({ code, severity, action: String(action), ...extra });
  let state = null,
    remote = {};
  try {
    state = readState(target.file);
  } catch {
    add('identity_unreadable', 'fail', msg('connector.doctor.identityUnreadable'));
  }
  if (state?.credential_kind === 'listen') add('listen_credential', 'fail', msg('connector.doctor.listenCredential'));
  else if (state) remote = await remoteChecks(add, state, target, { request, script });
  if (options['cursor-file']) lockFinding(add, resolve(options['cursor-file']) + '.watch-events.lock', 'watch-events');
  if (options['inbox-dir']) lockFinding(add, join(resolve(options['inbox-dir']), '.watch-inbox.lock'), 'watch-inbox');
  if (options['config-file']) {
    const found = configMentions(resolve(options['config-file']), target.file);
    if (found === null) add('mcp_config_unreadable', 'warn', msg('connector.doctor.configUnreadable'));
    else if (!found) add('mcp_entry_missing', 'warn', msg('connector.doctor.entryMissing'));
  }
  findings.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);
  const worst = findings.find(item => item.severity !== 'info'),
    result = {
      status: worst?.severity ?? 'ok',
      identity: target.identity,
      ...(state ? { origin: state.url } : {}),
      ...remote,
      findings,
      next_action: worst?.action ?? String(msg('connector.doctor.nothingToFix')),
    };
  if (options.json)
    log(JSON.stringify(result).replace(/[\u007f-\u009f]/gu, c => '\\u00' + c.charCodeAt(0).toString(16)));
  else {
    const mark = { fail: '✖', warn: '!', info: '·' };
    log(String(msg('connector.doctor.title', { identity: terminalSafe(result.identity), status: result.status })));
    for (const item of findings) log(`${mark[item.severity]} ${item.code}: ${terminalSafe(item.action)}`);
    log(String(msg('connector.doctor.nextAction', { action: terminalSafe(result.next_action) })));
  }
  return result;
}
