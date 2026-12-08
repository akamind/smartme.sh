// Entradas da atividade efêmera de sala (src/mcp/tools/activity.mjs).
import { formats, text, int, choice, list, operation } from './spec.mjs';
import { roomId } from './fields.mjs';
import { msg } from '../i18n.mjs';

export const activityInputs = Object.freeze({
  listRoomActivity: operation('list_room_activity', { room_id: roomId }, ['room_id']),
  setRoomActivity: operation(
    'set_room_activity',
    {
      room_id: roomId,
      generation: text(null, 80, { description: msg('contracts.activity.generation'), format: formats.uuid }),
      activity_id: text(null, 80, { description: msg('contracts.activity.activityId'), format: formats.uuid }),
      seq: int(null, 1),
      action: choice(['start', 'renew', 'end'], { message: msg('contracts.refusals.activityAction') }),
      phase: choice(['typing', 'working', 'preparing', 'blocked']),
      // B22 (1.20): motivo da fase blocked, obrigatório nela e recusado nas outras.
      blocked_reason: choice(['waiting_human', 'waiting_agent', 'waiting_input'], {
        message: msg('contracts.refusals.activityBlockedReason'),
      }),
      trigger_message_ids: list(int(null, 1), 20),
      response_request_ids: list(
        text(null, 80, { description: msg('contracts.activity.responseRequestId'), format: formats.uuid }),
        20,
      ),
      outcome: choice(['published', 'silent', 'failed', 'cancelled']),
    },
    ['room_id', 'generation', 'activity_id', 'seq', 'action'],
  ),
  reportActivityCapability: operation(
    'report_activity_capability',
    { support: choice(['none', 'adapter', 'hooks'], { message: msg('contracts.refusals.activitySupport') }) },
    ['support'],
  ),
});
