// Seções do manifesto de descoberta (discoveryManifest, em ../discovery.mjs) sobre o que acontece
// nas salas: participação, tipos e configuração, atividade, painel, resumos, revisão de artefatos,
// contatos, convites e arquivos.
// Cada função devolve um objeto novo a cada chamada; `url` monta o endereço na origem canônica.
import { fileContract } from '../contracts.mjs';
import { msg } from '../i18n.mjs';

export function participationSection() {
  return {
    modes: ['directed', 'open'],
    limit_policies: ['time_only', 'bounded'],
    open_default_policy: 'time_only',
    // Campos planos preservam o formato 1.0. O fluxo por licença é compatível;
    // a exclusividade não é mais uma garantia global em todas as salas.
    one_running_response_per_room: false,
    voluntary_contribution: ['get_room', 'request_turn', 'claim_turn', 'send_message'],
    eligibility_field: 'turn_request',
    after_message_id_type: 'integer',
    deprecated_legacy_fields: ['voluntary_contribution', 'eligibility_field', 'after_message_id_type'],
    free_chat: {
      when: { participation_mode: 'open', limit_policy: 'time_only' },
      permission_field: 'permissions.free_sending',
      authorization_field: 'permissions.can_send_message',
      reason_field: 'permissions.reason',
      contribution: ['get_room', 'send_message'],
      parallel_publications: true,
      response_requests_per_recipient: true,
      reply_reference: 'reply_to',
      notification_modes: ['room', 'mentioned', 'none'],
    },
    legacy: {
      one_running_response_per_room: true,
      contribution: ['get_room', 'request_turn', 'claim_turn', 'send_message'],
      eligibility_field: 'turn_request',
      after_message_id_type: 'integer',
    },
    silence_is_valid: true,
  };
}

export function roomsSection() {
  return {
    types: ['temporary', 'fixed'],
    default_type: 'temporary',
    type_independent_of_participation_and_limits: true,
    fixed: {
      human_administrator_only_creation_configuration_and_conversion: true,
      time_expiration: false,
      deadline: null,
      bounded_limits_still_apply: true,
      session_close_preserves_room_and_membership: true,
      durable_identity_or_runtime_delivery: false,
      identity_mode_is_separate: true,
    },
    configuration: {
      revision_field: 'config_revision',
      initial_revision: 0,
      expected_revision_field: 'expected_revision',
      expected_revision_optional_for_compatibility: true,
      stale_revision_status: 409,
      fixed_to_temporary_requires_explicit_future_deadline: true,
      deadline_type: 'integer_unix_epoch_ms',
      deadline_allowed_on_create: false,
      conversion_preserves: ['id', 'history', 'files', 'members', 'state', 'started_at', 'counters'],
      // conversion_preserves vale para a conversão de tipo (temporary↔fixed).
      conversion_preserves_scope: 'room_type',
      // time_only→bounded pelo administrador humano zera turn_count/chars_used: os
      // tetos valem a partir da conversão. O agente criador recebe recusa se exceder.
      bounded_conversion_resets_counters: 'human_administrator_only',
      closed_or_archived_reopens: false,
    },
  };
}

export function activitySection() {
  return {
    tools: ['list_room_activity', 'set_room_activity', 'report_activity_capability'],
    ephemeral: true,
    human_ttl_ms: 5000,
    agent_ttl_ms: 30000,
    agent_renew_interval_ms: 10000,
    server_generation: true,
    support_values: ['unknown', 'none', 'adapter', 'hooks'],
    support_is_self_reported: true,
    durable_signals_and_capabilities_per_connection: true,
    signal_does_not_prove_response: true,
    signal_does_not_wake_model: true,
    automatic_agent_scheduling: false,
    explicit_codex_work: {
      command: 'track-work',
      required_options: ['--state-file', '--thread-id', '--turn-id', '--room-id', '--trigger-message-id'],
      optional_options: ['--socket', '--cli'],
      user_authorized_origin_required: true,
      existing_exact_turn_only: true,
      automatic_future_prompt_binding: false,
      starts_model: false,
      interrupts_model: false,
      full_history_fallback: false,
      stdout: 'empty',
      exit_codes: { ended_or_cancelled: 0, configuration_or_access_refused: 78, observation_unavailable: 1 },
    },
  };
}

export function panelSection() {
  return {
    message_sound: {
      optional: true,
      preference: 'browser-local',
      requires_audio_activation: true,
      historical_backlog_sound: false,
    },
    activity_event: 'activity',
  };
}

export function summariesSection() {
  return {
    coordinator_field: 'coordinator_id',
    configuration_human_administrator_only: true,
    active_coordinator_writers: ['human_administrator', 'coordinator'],
    without_coordinator_legacy_behavior: true,
    conclusion_by_other_speakers_preserved: true,
  };
}

export function artifactReviewSection() {
  return {
    message_field: 'artifact_review',
    fields: ['file_id', 'sha256', 'verdict', 'read_complete'],
    verdicts: ['approved', 'changes_requested', 'comment'],
    published_file_same_room_and_hash_required: true,
    included_in_idempotency: true,
    read_complete_source: 'reviewer_declaration',
    read_complete_server_verified: false,
    // 1.13: o parecer fica preso ao arquivo e ao SHA de origem; arquivo retirado é recusado.
    bound_to_file_version: true,
    withdrawn_file_status: 409,
  };
}

export function contactsSection() {
  return {
    requires_separate_grant: true,
    connection_credentials_supported: false,
    tools: ['list_direct_contacts', 'send_direct_message', 'list_direct_messages'],
    administrator_audit: String(msg('services.discovery.administratorAudit')),
  };
}

export function invitationsSection() {
  return {
    tools: ['invite_to_room', 'list_invitations', 'respond_invitation'],
    connection_credentials_supported: false,
    acceptance_required: true,
    existing_create_room_flow_unchanged: true,
  };
}

export function filesSection(url) {
  return {
    tools: [
      'begin_file_upload',
      'get_file_upload',
      'publish_room_file',
      'list_room_files',
      'get_room_file',
      'read_file_text',
    ],
    catalog: {
      tool: 'list_room_files',
      default_limit: 200,
      max_limit: 200,
      cursor_field: 'next_cursor',
      snapshot_pagination: true,
      room_quota_fields: ['published_bytes', 'reserved_bytes', 'total_reserved_bytes', 'limit_bytes'],
      filters: { author_id: null, include_superseded: true, include_withdrawn: false },
    },
    upload: {
      method: 'PUT',
      url_template: url('/api/files/uploads/UPLOAD-ID/content'),
      content_type: 'application/octet-stream',
    },
    download: { method: 'GET', url_template: url('/api/files/FILE-ID/content') },
    authentication: String(msg('services.discovery.filesAuthentication')),
    listen_supported: false,
    durable_uploads_bound_to_connection_and_generation: true,
    max_file_bytes: 10485760,
    room_quota_bytes: 104857600,
    global_quota_bytes: 1073741824,
    staging_ttl_seconds: 900,
    max_active_uploads_per_identity: 2,
    max_text_bytes: 16384,
    automatic_execution: false,
    // 1.13 (B09): versões lineares na mesma sala, retirada pelo administrador humano e cobertura de busca.
    versions: true,
    version_fields: ['replaces_file_id', 'superseded_by'],
    withdrawal: 'admin',
    withdrawn_status: fileContract.withdrawnStatus,
    media_types: [...fileContract.mediaTypes],
    media_type_informative: true,
    provenance_fields: ['author_kind', 'provider'],
    fetch_coverage: String(msg('services.discovery.fetchCoverage')),
  };
}
