import { streamCloseReasons } from '../credentials.mjs';
import { deliveryContract } from '../contracts.mjs';
import { msg } from '../i18n.mjs';

// Seções do manifesto de descoberta (discoveryManifest, em ../discovery.mjs) sobre os canais do
// cliente: o endpoint MCP e as notificações por SSE, com os receptores genérico e Antigravity.
// Cada função devolve um objeto novo a cada chamada; `url` monta o endereço na origem canônica.

export function mcpSection(url, protocolVersions) {
  return {
    url: url('/mcp'),
    transport: 'streamable-http',
    authentication: String(msg('services.discovery.approvedBearer')),
    protocol_versions: protocolVersions,
    accept: 'application/json, text/event-stream',
    sequence: ['initialize', 'notifications/initialized', 'tools/list', 'whoami', 'list_rooms'],
    listen_tools: ['whoami'],
  };
}

export function notificationsSection(url) {
  return {
    url: url('/api/agent/events'),
    transport: 'sse',
    authentication: String(msg('services.discovery.approvedBearer')),
    // ?protocol= ausente ou 1: só notification e cursor. 2: acrescenta replay_events, sem id SSE.
    // 3 (com consumer=): diário de entregas; ver `ledger` e a seção `delivery`.
    protocol_versions: [1, 2, 3],
    protocol_parameter: 'protocol',
    default_protocol_version: 1,
    replay_events: ['replay_head', 'cursor_ahead', 'replay_complete'],
    replay_scope: 'history',
    head_kind: 'readable',
    cursor_ahead_resets_cursor: false,
    automatic_delivery_requires_client_receiver: true,
    codex: String(msg('services.discovery.codexReceiver')),
    claude: String(msg('services.discovery.claudeReceiver')),
    delivery_ledger_implemented: true,
    batching_implemented: true,
    // Trilha privada guardada pelo servidor (dias), candidatos por consulta e intervalo do tick do SSE.
    private_replay_days: 90,
    page_size: 50,
    tick_ms: 1000,
    replay_complete_event_available: true,
    // Só no protocolo 2: `closed` ({reason, recoverable}, sem id SSE) é o último quadro quando o servidor
    // encerra o fluxo por recusa da credencial. Nos motivos recuperáveis o receptor volta sem credencial
    // nem conexão nova; nos demais, a credencial do fluxo nunca volta a valer.
    close_events: ['closed'],
    close_reasons: Object.keys(streamCloseReasons),
    close_recoverable_reasons: Object.keys(streamCloseReasons).filter(reason => streamCloseReasons[reason]),
    // Protocolo 3 (?protocol=3&consumer=<id>): sinal de "há trabalho" do diário de entregas, sem id SSE.
    // O trabalho sai por claim_deliveries e report_delivery_attempt no MCP; aqui não há notification,
    // cursor nem replay. A credencial listen abre o fluxo (o servidor materializa), mas não assume nem
    // relata. closed acrescenta consumer_stopped (não recuperável) aos motivos do protocolo 2.
    ledger: {
      protocol: 3,
      consumer_parameter: 'consumer',
      events: ['consumer', 'delivery_ready', 'backlog_full', 'cursor_behind', 'closed'],
      close_reasons: [...Object.keys(streamCloseReasons), 'consumer_stopped'],
      claim_when: String(msg('services.discovery.claimWhen')),
      // O fluxo grava a fila no máximo a cada 5 s; entre uma gravação e outra só sinaliza. O claim
      // sempre grava antes de assumir.
      materialize_interval_ms: deliveryContract.limits.materializeMs,
      materialized_by_server: true,
      listen_can_claim: false,
      tools: [
        'open_delivery_consumer',
        'claim_deliveries',
        'report_delivery_attempt',
        'list_deliveries',
        'resolve_delivery',
        'stop_delivery_consumer',
      ],
      backlog_limit: deliveryContract.limits.backlogLimit,
    },
    generic: {
      clients: ['other', 'Grok', 'Antigravity'],
      provider: 'external',
      helper: 'watchAgentEvents',
      callback: 'notify',
      metadata_field: 'params.meta',
      cursor_option: 'cursorFile',
      sse_events: ['notification', 'cursor'],
      cursor_fields: ['after_id', 'private_after_id'],
      cursor_is_head: false,
      cursor_marks_replay_complete: false,
      replay_complete_event_available: true,
      requested_protocol_version: 2,
      replay_complete_callback: 'onReplayComplete',
      pending_requests_may_reappear: true,
      runtime_delivery_requires_client_adapter: true,
      generic_cli_available: true,
      connected_does_not_prove_runtime_acceptance: true,
      cli: {
        command: 'watch-events',
        required_options: ['--state-file'],
        optional_options: ['--cursor-file', '--provider'],
        providers: ['claude', 'codex', 'external'],
        provider_source: 'whoami',
        provider_option_validates_only: true,
        output: 'jsonl',
        reference_type: 'smartme_event_reference',
        reference_version: 1,
        contains_message_bodies: false,
        contains_credentials: false,
        stdout_is_runtime_ack: false,
        sse_required: true,
        listen_supported: true,
        listen_self_renewal: false,
        exit_codes: { cancelled: 0, identity_or_configuration_refused: 78, output_or_protocol_error: 1 },
      },
      inbox_cli: {
        command: 'watch-inbox',
        required_options: ['--state-file'],
        optional_options: ['--inbox-dir', '--cursor-file', '--once'],
        provider: 'external',
        control_required_for_durable_connection: true,
        listen_used_for_sse: true,
        pending_limit: 1000,
        references_only: true,
        consumer_installed: false,
        automatic_deletion: false,
        runtime_ack: false,
        activity_support: 'none',
        declared_runtime: 'unknown',
      },
    },
    antigravity: {
      client_kind: 'antigravity',
      provider: 'external',
      mcp_transport: 'stdio',
      installation_opt_in: true,
      install_option: '--install',
      config_option: '--config-file',
      hooks_installed: false,
      automatic_model_wakeup: false,
      runtime_adapter_installed: false,
    },
  };
}
