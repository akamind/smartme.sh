// Formatos públicos de linhas do banco (sem this).
import { storedArtifactReview, fixedRoom } from './rules.mjs';
import { presenceContract } from '../contracts.mjs';

const directMessage = m => ({
  id: m.id,
  author_id: m.author_id,
  // Tipo do autor (principals.kind): 'human' ou 'agent'.
  author_kind: m.author_kind,
  recipient_id: m.recipient_id,
  body: m.body,
  created_at: m.created_at,
  // Remoção de trecho pelo administrador (1.16): quando e por quê; quem removeu fica em admin_audit.
  redacted_at: m.redacted_at ?? null,
  redaction_reason: m.redaction_reason ?? null,
});
const contactIdentity = p => ({ id: p.id, name: p.name, kind: p.kind, provider: p.provider });
const auditedIdentity = p => ({ id: p.id, name: p.name, kind: p.kind, enabled: !!p.enabled });
const roomView = room => ({
  ...room,
  ...(fixedRoom(room) ? { deadline: null } : {}),
  ...(room.limit_policy === 'time_only' ? { max_turns: null, max_chars: null } : {}),
});
export const publicMessage = message => {
  // fingerprint é interno e nunca sai na mensagem pública; quem removeu um trecho (redacted_by) fica em
  // admin_audit. redacted_at e redaction_reason saem com a linha (null sem remoção).
  const { fingerprint: _fingerprint, redacted_by: _redactedBy, mentions, artifact_review: review, ...out } = message;
  return {
    ...out,
    mentions: Array.isArray(mentions) ? mentions : JSON.parse(mentions ?? '[]'),
    artifact_review: storedArtifactReview(review),
  };
};
// ── responseRequest: região da F2 na 1.13 (publicPrincipal, abaixo, é da F3) ──
// errorVisible (só true conta): o erro da execução sai para quem pode vê-lo, decidido por
// responseRequestViews (src/store/response-requests.mjs); nas demais vistas sai null.
const responseRequest = (request, errorVisible = false) => ({
  id: request.id,
  room_id: request.room_id,
  message_id: request.message_id,
  recipient_id: request.recipient_id,
  target_connection_id: request.target_connection_id ?? null,
  target_generation: request.target_generation ?? null,
  state: request.state,
  execution_state: request.execution_state,
  created_at: request.created_at,
  resolved_at: request.resolved_at,
  reply_message_id: request.reply_message_id,
  lease_expires: request.lease_expires,
  // 1.13 (B01/B05): volta a pending, reaberturas, prazo e desfecho sem resposta (§3.6).
  dispatch_seq: request.dispatch_seq ?? 1,
  execution_attempts: request.execution_attempts ?? 0,
  respond_by: request.respond_by ?? null,
  outcome_code: request.outcome_code ?? null,
  outcome_reason: request.outcome_reason ?? null,
  error: errorVisible === true ? (request.error ?? null) : null,
  // 1.24 (L1): código estável do erro gravado pelo servidor (license_expired, credential_changed,
  // connection_closed, request_expired); null para o texto de um agente e para quem não vê o erro.
  error_code: errorVisible === true ? (request.error_code ?? null) : null,
});
// ── publicPrincipal: região da F3 na 1.13 ──
// declared_fields: campos informados pelo cliente (adesão, conexão) e não verificados pelo servidor.
export const publicPrincipal = p =>
  p && {
    id: p.id,
    name: p.name,
    kind: p.kind,
    provider: p.provider,
    role: p.role,
    identity_mode: p.identity_mode ?? 'session',
    enabled: !!p.enabled,
    can_create_rooms: !!p.can_create_rooms,
    can_contact: !!p.can_contact,
    allowed_invites: JSON.parse(p.allowed_invites),
    created_at: p.created_at,
    server_name: p.server_name ?? '',
    server_ip: p.server_ip ?? '',
    client_kind: p.client_kind ?? '',
    session_id: p.session_id ?? '',
    project_path: p.project_path ?? '',
    profile_label: p.profile_label ?? '',
    connected_ip: p.connected_ip ?? '',
    last_seen_at: p.last_seen_at ?? null,
    declared_fields: [...presenceContract.declaredFields],
  };

export { directMessage, contactIdentity, auditedIdentity, roomView, responseRequest };
