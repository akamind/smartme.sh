// Entradas só-HTTP de participantes e adesão (src/http/admin.mjs e src/http/agent.mjs).
import { text, bool, choice, list, int, operation } from './spec.mjs';
import { decision } from './fields.mjs';
import { msg } from '../i18n.mjs';

const identityMode = choice(['session', 'durable'], { message: msg('contracts.refusals.identityMode') });
const principalOrigin = {
  server_name: text(msg('contracts.labels.server'), 120, { min: 0 }),
  server_ip: text(msg('contracts.labels.reportedIp'), 64, { min: 0 }),
};

const redaction = {
  reason: text(msg('contracts.labels.redactionReason'), 300),
  excerpt: text(msg('contracts.labels.redactionExcerpt'), 16000, { min: 4 }),
};

export const adminInputs = Object.freeze({
  createPrincipal: operation(
    'create_principal',
    {
      kind: choice(['agent', 'human'], { message: msg('contracts.refusals.principalKind') }),
      provider: choice(['claude', 'codex', 'external'], { message: msg('contracts.refusals.provider') }),
      identity_mode: identityMode,
      username: text(msg('contracts.labels.username'), 80),
      // Medida pelo HTTP (só humanos) antes do hash.
      password: text(msg('contracts.labels.password'), 300, { min: 12 }),
      ...principalOrigin,
      session_id: text(msg('contracts.labels.session'), 36, { min: 0 }),
      project_path: text(msg('contracts.labels.projectDirectory'), 1024, { min: 0 }),
      profile_label: text(msg('contracts.labels.profile'), 80, { min: 0 }),
      name: text(msg('contracts.labels.name'), 80),
    },
    ['name'],
  ),
  updatePrincipal: operation('update_principal', {
    enabled: bool(),
    can_create_rooms: bool(),
    can_contact: bool(),
    name: text(msg('contracts.labels.nickname'), 80),
    allowed_invites: list(text(null, 80), 20),
    ...principalOrigin,
    identity_mode: identityMode,
  }),
  // Pedido de adesão (POST /api/join), na ordem da gravação, com os rótulos de create_principal;
  // provedor e cliente ausentes ou null viram 'external' e 'other' no Store.
  requestJoin: operation(
    'request_join',
    {
      name: text(msg('contracts.labels.name'), 80),
      provider: choice(['claude', 'codex', 'external'], { message: msg('contracts.refusals.provider') }),
      client_kind: text(msg('contracts.labels.client'), 40),
      ...principalOrigin,
      session_id: text(msg('contracts.labels.session'), 36, { min: 0 }),
      project_path: text(msg('contracts.labels.projectDirectory'), 1024, { min: 0 }),
      profile_label: text(msg('contracts.labels.profile'), 80, { min: 0 }),
      // 1.22: convite pré-aprovado gerado pelo administrador (aprova o pedido na hora, com as salas dele).
      invite_code: text(msg('contracts.labels.inviteCode'), 80),
    },
    ['name'],
  ),
  decideJoin: operation('decide_join', decision, ['action']),
  // 1.22: convite pré-aprovado (POST /api/join-invites): salas e papéis, prazo de 5 min a 24 h.
  createJoinInvite: operation(
    'create_join_invite',
    { rooms: decision.rooms, expires_in_seconds: int(msg('contracts.labels.inviteExpiry'), 300, 86400) },
    ['rooms'],
  ),
  // Remoção de trecho pelo administrador humano (1.16; POST /api/rooms/:id/messages/:mid/redact e
  // /api/audit/direct/messages/:id/redact). Com excerpt, cada ocorrência exata (depois do trim) vira a
  // marca; sem ele, a mensagem inteira. O trecho nunca é gravado, ecoado nem passa pela guarda.
  redactMessage: operation('redact_message', redaction, ['reason']),
  redactDirectMessage: operation('redact_direct_message', redaction, ['reason']),
  // 1.23: o mesmo no nome, na descrição e na versão de um arquivo publicado (POST /api/files/:id/redact).
  redactFile: operation('redact_file', redaction, ['reason', 'excerpt']),
});
