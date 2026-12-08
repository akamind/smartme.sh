// Regras puras compartilhadas por dois ou mais módulos do Store (sem this).
import { isIP } from 'node:net';
import { ensure, digest } from '../errors.mjs';
import { str } from '../validation.mjs';
import { readInput, checkKeys, inputs } from '../contracts.mjs';
import { skeleton } from './confusables.mjs';
import { msg } from '../i18n.mjs';

// Parecer de artefato: chaves, obrigatórios, rótulo do arquivo e vereditos vêm do contrato.
const reviewShape = inputs.sendMessage.fields.artifact_review;
function artifactReview(input) {
  checkKeys(reviewShape, input);
  ensure(
    reviewShape.required.every(key => Object.hasOwn(input, key)),
    400,
    msg('store.rules.reviewIncomplete'),
  );
  const fileId = readInput(reviewShape.fields.file_id, input.file_id),
    sha256 = str(input.sha256, msg('store.rules.shaLabel'), 64, 64).toLowerCase();
  ensure(/^[0-9a-f]{64}$/.test(sha256), 400, msg('store.rules.badSha'));
  readInput(reviewShape.fields.verdict, input.verdict);
  ensure(typeof input.read_complete === 'boolean', 400, msg('store.rules.readCompleteBoolean'));
  return { file_id: fileId, sha256, verdict: input.verdict, read_complete: input.read_complete };
}
function storedArtifactReview(value) {
  if (value === null || value === undefined) return null;
  // Only this optional metadata is recoverable; errors in the rest of the
  // message still propagate through its normal parser.
  try {
    return artifactReview(typeof value === 'string' ? JSON.parse(value) : value);
  } catch {
    return null;
  }
}
const reviewFingerprint = review =>
  review ? [review.file_id, review.sha256, review.verdict, review.read_complete] : null;
const legacyMessageFingerprint = (roomId, body, kind, wantsReply, recipient, turnId, review) =>
  'legacy:' + digest(JSON.stringify([roomId, body, kind, wantsReply, recipient, turnId, reviewFingerprint(review)]));
// Remoção de trecho (redactions.mjs): a impressão do corpo original sai da base, senão quem tem a base
// ou um backup posterior testaria o segredo por força bruta contra o hash. O valor guarda o prefixo
// (legado ou não), que decide o caminho do reenvio em postMessage; nenhum hash hexadecimal coincide
// com ele. Um reenvio com a mesma chave, da mesma conexão e na mesma sala devolve a mensagem removida.
const redactedFingerprint = fingerprint =>
  fingerprint === null || fingerprint.startsWith('legacy:') ? 'legacy:redacted' : 'redacted';
const isRedactedFingerprint = fingerprint => fingerprint === 'redacted' || fingerprint === 'legacy:redacted';
function checkRoomRevision(room, input) {
  if (input.expected_revision === undefined) return;
  readInput(inputs.configureRoom.fields.expected_revision, input.expected_revision);
  ensure(input.expected_revision === room.config_revision, 409, msg('store.rules.revisionChanged'));
}
const adminHuman = p => p?.kind === 'human' && p.role === 'admin';
const contactEnabled = p => !!p?.enabled && (adminHuman(p) || !!p.can_contact);
const fixedRoom = room => room.room_type === 'fixed';
const roomExpired = (room, now) => !fixedRoom(room) && room.deadline !== null && room.deadline <= now;
const startDeadline = (room, now) => (fixedRoom(room) ? null : (room.deadline ?? now + room.max_seconds * 1000));
const freeRoom = room => room.participation_mode === 'open' && room.limit_policy === 'time_only';
// Nickname: sem controles nem formatação invisível; único entre identidades habilitadas. Colide a
// mesma chave (NFKC, minúsculas, espaços colapsados) ou um nome confundível (UTS #39): mesmo
// esqueleto da forma NFKC com espaços colapsados e aparados, dessa forma em minúsculas ou dela em
// maiúsculas. As três comparações pegam "Ivan"×"lvan", "CHEFE"×"Chefe" com um "е" cirílico e
// "Chefe"×"CHEFE" com С, Н e Е cirílicos, sem acusar "Lvan"×"Ivan", que minúsculas depois do
// esqueleto acusariam; a de maiúsculas junta também 0×o e 1×i. O esqueleto tem os espaços
// colapsados e aparados de novo: um ignorável (U+3164) entre espaços ou na ponta some nele e
// deixaria espaço duplo ou nas pontas. Vale na criação, na edição e no set_nickname (quando o nome
// muda), na reativação e na aprovação da adesão; o pedido de adesão não confere, para não revelar
// nomes.
const nicknameKey = name => name.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
const spaced = text => text.replace(/\s+/gu, ' ').trim();
function confusableKeys(name) {
  const base = spaced(name.normalize('NFKC'));
  return [base, base.toLowerCase(), base.toUpperCase()].map(form => spaced(skeleton(form)));
}
// Cs: substituto UTF-16 solitário (o par válido é um só caractere). O node:sqlite o gravaria como
// U+FFFD, outro nome que o conferido na unicidade. U+2800 (BRAILLE PATTERN BLANK) aparece em branco
// e não é Default_Ignorable, espaço nem confundível no Unicode 17: "Chefe" seguido dele passaria ao
// lado de "Chefe". U+1D159 (MUSICAL SYMBOL NULL NOTEHEAD) também aparece em branco. Uso privado (Co) e
// não atribuído (Cn) aparecem em branco ou como um quadrado, conforme a fonte.
const invisible = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\u2800\u{1D159}]/u;
function nickname(value, field = inputs.setNickname.fields.name) {
  ensure(typeof value === 'string' && !invisible.test(value), 400, msg('store.rules.nicknameInvisible'));
  return readInput(field, value);
}
// exceptId: a própria identidade ao renomear; '' quando ainda não existe (criação, adesão).
// Devolve 'exact' (mesma chave, prevalece), 'confusable' ou null (livre).
function nicknameInUse(store, name, exceptId) {
  const key = nicknameKey(name),
    shapes = confusableKeys(name);
  let found = null;
  for (const other of store.all('SELECT id,name FROM principals WHERE enabled=1 AND id<>?', exceptId)) {
    if (nicknameKey(other.name) === key) return 'exact';
    if (found) continue;
    // Cada forma com a mesma forma do outro nome (nunca cruzadas).
    if (confusableKeys(other.name).some((shape, index) => shape === shapes[index])) found = 'confusable';
  }
  return found;
}
// Servidor, IP e sessão informados: rótulos e limites do contrato create_principal (os mesmos
// da edição de participante e do pedido de adesão).
const identityShape = inputs.createPrincipal.fields;
function serverInfo(input, current = {}) {
  const serverName = readInput(identityShape.server_name, input.server_name ?? current.server_name ?? '');
  const serverIp = readInput(identityShape.server_ip, input.server_ip ?? current.server_ip ?? '');
  ensure(!serverIp || isIP(serverIp), 400, msg('store.rules.badIp'));
  return { server_name: serverName, server_ip: serverIp };
}
function sessionInfo(input) {
  const sessionId = readInput(identityShape.session_id, input.session_id ?? '').toLowerCase();
  ensure(
    !sessionId || /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId),
    400,
    msg('store.rules.badSessionId'),
  );
  return {
    session_id: sessionId,
    project_path: readInput(identityShape.project_path, input.project_path ?? ''),
    profile_label: readInput(identityShape.profile_label, input.profile_label ?? ''),
  };
}

export {
  artifactReview,
  storedArtifactReview,
  reviewFingerprint,
  legacyMessageFingerprint,
  redactedFingerprint,
  isRedactedFingerprint,
  checkRoomRevision,
  adminHuman,
  contactEnabled,
  fixedRoom,
  roomExpired,
  startDeadline,
  freeRoom,
  serverInfo,
  sessionInfo,
  nickname,
  nicknameInUse,
  invisible,
};
