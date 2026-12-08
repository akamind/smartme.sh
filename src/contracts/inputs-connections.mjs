// Entradas só-HTTP das conexões duráveis (src/http/agent.mjs e src/http/session.mjs).
import { text, nullable, operation } from './spec.mjs';
import { checkedRoomId, decision } from './fields.mjs';
import { runtimeState } from './presence.mjs';
import { msg } from '../i18n.mjs';

export const connectionInputs = Object.freeze({
  decideConnectionRequest: operation('decide_connection_request', decision, ['action']),
  revokeConnection: operation('revoke_connection', {}),
  setConnectionRoute: operation(
    'set_connection_route',
    {
      room_id: checkedRoomId,
      principal_id: text(msg('contracts.labels.participant'), 80),
      // null remove a rota; ausente é recusado.
      connection_id: nullable(text(msg('contracts.labels.connection'), 80)),
    },
    ['room_id', 'principal_id', 'connection_id'],
  ),
  // Exatamente um entre response_request_id e turn_id (regra do Store), medido como 'Execução'.
  assignExecutionConnection: operation(
    'assign_execution_connection',
    {
      response_request_id: text(msg('contracts.labels.execution'), 80),
      turn_id: text(msg('contracts.labels.execution'), 80),
      connection_id: text(msg('contracts.labels.connection'), 80),
    },
    ['connection_id'],
  ),
  requestConnection: operation(
    'request_connection',
    {
      principal_id: text(msg('contracts.labels.participant'), 80),
      session_id: text(msg('contracts.labels.session'), 36),
      client_kind: text(msg('contracts.labels.client'), 40),
      server_name: text(msg('contracts.labels.server'), 120, { min: 0 }),
      server_ip: text(msg('contracts.labels.reportedIp'), 64, { min: 0 }),
      project_path: text(msg('contracts.labels.project'), 1024, { min: 0 }),
      profile_label: text(msg('contracts.labels.profile'), 80, { min: 0 }),
    },
    ['principal_id', 'session_id'],
  ),
  connectionHeartbeat: operation(
    'connection_heartbeat',
    {
      runtime: runtimeState,
    },
    ['runtime'],
  ),
  issueListenCredential: operation('issue_listen_credential', {}),
  closeSession: operation('close_session', {}),
});
