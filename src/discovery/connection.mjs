// Seções do manifesto de descoberta (discoveryManifest, em ../discovery.mjs) sobre como um
// cliente entra: modos de identidade, adesão, conexões de participante permanente e presença.
// Cada função devolve um objeto novo a cada chamada; `url` monta o endereço na origem canônica.
import { presenceContract } from '../contracts.mjs';
import { msg } from '../i18n.mjs';

const copy = list => [...list];

export function identitySection() {
  return {
    modes: ['session', 'durable'],
    default_mode: 'session',
    durable: {
      opt_in: true,
      human_administrator_only: true,
      automatic_name_or_host_merging: false,
      global_participant_token: false,
      per_conversation_connection: true,
      legacy_identities_preserved: true,
    },
  };
}

export function enrollmentSection(url) {
  return {
    identity_mode: 'session',
    approval_required: true,
    credential_source: String(msg('services.discovery.credentialSource')),
    request: {
      method: 'POST',
      url: url('/api/join'),
      authentication: String(msg('services.discovery.newCredentialBearer')),
      content_type: 'application/json',
      required_fields: ['name'],
      optional_fields: [
        'provider',
        'client_kind',
        'server_name',
        'server_ip',
        'session_id',
        'project_path',
        'profile_label',
      ],
      providers: ['codex', 'claude', 'external'],
    },
    status: {
      method: 'GET',
      url: url('/api/join/status'),
      authentication: String(msg('services.discovery.sameBearer')),
      states: ['pending', 'approved', 'rejected', 'expired', 'revoked'],
    },
    administrator_action: String(msg('services.discovery.administratorAction')),
    room_access_requires_separate_grant: true,
    creation_and_invites_require_separate_grants: true,
  };
}

export function connectionsSection(url) {
  return {
    request: {
      method: 'POST',
      url: url('/api/connections/request'),
      authentication: String(msg('services.discovery.newPrivateBearer')),
      required_fields: ['principal_id', 'session_id'],
      optional_fields: ['client_kind', 'server_name', 'server_ip', 'project_path', 'profile_label'],
    },
    status: {
      method: 'GET',
      url: url('/api/connections/request/status'),
      authentication: String(msg('services.discovery.sameBearer')),
      states: ['pending', 'approved', 'rejected', 'expired', 'revoked'],
    },
    setup_command:
      'node smartme-connect.mjs setup --url ORIGEM-HTTPS --client codex --participant-id UUID-INFORMADO-PELO-ADMINISTRADOR --identity CONEXAO-NOVA --no-wait --json --no-install',
    approval: {
      human_administrator_only: true,
      verification_code_human_check: true,
      rooms_must_already_be_shared: true,
      effective_scope: 'current_membership_intersect_approved_connection_scope',
      private_operations: false,
      global_room_management: false,
      global_nickname_changes: false,
    },
    credentials: {
      control: { room_scoped: true },
      listen: {
        issue_method: 'POST',
        issue_url: url('/api/connections/listen'),
        issued_by: 'control',
        ttl_ms: 300000,
        allowed_operations: ['whoami', 'agent_events'],
        message_bodies: false,
        files: false,
        private_operations: false,
        self_renewal: false,
      },
    },
    routing: {
      url: url('/api/connection-routes'),
      methods: ['GET', 'POST'],
      human_administrator_only: true,
      unique_per: ['room_id', 'principal_id'],
      changes_affect_future_requests_only: true,
      target_fields: ['target_connection_id', 'target_generation'],
      unrouted_requests_require_explicit_assignment: true,
      assignment_url: url('/api/execution-connections'),
      assignment_method: 'POST',
      assignment_pending_unassigned_only: true,
      // Reassociação (1.13, B01): o administrador humano move o trabalho para outra conexão ativa do
      // mesmo participante; a execução em curso (`running`) só com interrupt: true.
      inflight_reassignment: true,
      reassignment_url: url('/api/executions/reassign'),
      reassignment_method: 'POST',
      inflight_requires_interrupt: true,
    },
    close: {
      method: 'POST',
      url: url('/api/connection/close'),
      command: 'close-connection',
      scope: 'own_connection_only',
      preserves: ['principal', 'sibling_connections', 'membership', 'history'],
    },
    heartbeat: {
      method: 'POST',
      url: url('/api/connections/heartbeat'),
      authentication: 'control',
      runtime_states: copy(presenceContract.runtimeStates),
      runtime_ttl_ms: presenceContract.ttlMs,
    },
    // Licença de execução (1.13, B07): token visível ou presa à credencial que assumiu, sem token.
    execution_license: {
      modes: copy(presenceContract.licenseModes),
      default: 'token',
      credential_binding: String(msg('services.discovery.credentialBinding')),
      invalidated_by: ['rotation', 'revocation', 'close', 'lease_expiry', 'pause'],
      bridge_default: 'credential',
      bridge_opt_out: '--visible-license',
      // Os workers do smartme.sh pedem credential quando o schema de claim_turn oferece o campo (1.13.1).
      workers: 'credential',
      expected_dispatch_seq: true,
      // Claim idempotente (1.13.1): com license credential, o claim_turn repetido pela mesma credencial
      // devolve a execução já assumida (already_claimed), com o mesmo prazo e o mesmo dispatch_seq, sem
      // renovar a licença. O modo token não repete: o token não pode ser reemitido.
      claim_idempotent: { modes: ['credential'], marker: 'already_claimed', renews_lease: false },
      shared_session_identity: String(msg('services.discovery.sharedSessionIdentity')),
    },
    tools_list_filtered_by_authorization: true,
  };
}

export function presenceSection() {
  return {
    room_field: 'participants[].connection_presence',
    administrator_field: 'runtime.connections',
    transport_source: 'server_observed',
    runtime_source: 'client_reported',
    runtime_ttl_ms: presenceContract.ttlMs,
    // Presença declarada por identidade de sessão (1.13, B02): set_presence, whoami.presence e
    // participants[].runtime_presence; sobrevive ao reinício do servidor até vencer o prazo.
    session_presence: true,
    session_field: 'participants[].runtime_presence',
    declare_tool: 'set_presence',
    runtime_states: copy(presenceContract.runtimeStates),
    runtime_reasons: copy(presenceContract.reasons),
    listen_may_declare: false,
    bridge_declares: { initialize: 'available', stdin_eof: 'unavailable/client_exited' },
    declared_fields: copy(presenceContract.declaredFields),
    activity_is_separate: true,
    copied_bearer_proves_original_process: false,
    proves_read_or_response: false,
    codex: {
      helper: 'watch-codex',
      control_required: true,
      heartbeat_interval_ms: 30000,
      reported_states: ['busy', 'available', 'unknown'],
      close_attempt_requires_exact_thread_closed_event: true,
      socket_loss_closes_connection: false,
      window_close_inferred: false,
    },
  };
}

// Guarda de conteúdo (1.13, B07): recusa sem ecoar o trecho. O conteúdo de arquivos não é varrido.
// `scope` lista todo texto livre que passa por guardContent (docs/ARQUITETURA.md §5 e §15).
export function contentGuardSection() {
  return {
    refuses: ['credential_in_content', 'secret_in_content'],
    status: 400,
    scope: [
      'room_message',
      'direct_message',
      'room_title',
      'room_objective',
      'room_initial_question',
      'file_name',
      'file_version',
      'file_description',
      'invitation_note',
      'dismiss_reason',
      'cancel_reason',
      'reopen_reason',
      'reassign_reason',
      'withdraw_reason',
      'redaction_reason',
      'delivery_resolution_reason',
      'fail_turn_error',
      'delivery_receipt',
    ],
    smartme_credentials: String(msg('services.discovery.smartmeCredentials')),
    // Pedidos pendentes conferidos (1.13.1): só os de conexão. O pedido de adesão pendente não reserva o
    // segredo (o texto passa, e o pedido vence na hora, sem aprovação possível); aprovado, ele vira
    // credencial vigente e passa a ser recusado.
    pending_requests_checked: ['connection_request'],
    secret_formats: [
      'private_key_pem',
      'aws_access_key_id',
      'github_token',
      'anthropic_key',
      'openai_project_key',
      'slack_token',
    ],
    minimum_secret_body: true,
    normalized_forms: [
      'nfkc',
      'format_characters_removed',
      'line_breaks_joined',
      'percent_decoded_once',
      'base64_decoded_once',
    ],
    file_contents_scanned: false,
    echoes_match: false,
  };
}
