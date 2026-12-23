// Entradas de licenças, execuções e pedidos de resposta (src/mcp/tools/turns.mjs). Desde a 1.13 o
// turn_token é opcional no schema: o Store o exige na licença por token (mesmas mensagens) e o
// dispensa só na licença credential do mesmo trabalho (claim_turn com license=credential).
import { text, int, bool, choice, operation } from './spec.mjs';
import { roomId, checkedRoomId, expectedDispatchSeq } from './fields.mjs';
import { msg } from '../i18n.mjs';

export const turnInputs = Object.freeze({
  listResponseRequests: operation('list_response_requests', {
    room_id: checkedRoomId,
    response_request_id: text(msg('contracts.labels.replyRequest'), 80, {
      description: msg('contracts.fields.responseRequestId'),
    }),
    message_id: int(msg('contracts.labels.message'), 1, Number.MAX_SAFE_INTEGER, {
      description: msg('contracts.turns.messageId'),
    }),
    state: choice(['pending', 'resolved', 'dismissed'], {
      message: msg('contracts.refusals.requestState'),
      description: msg('contracts.turns.state'),
    }),
    authored: bool({ description: msg('contracts.turns.authored') }),
  }),
  dismissResponseRequest: operation(
    'dismiss_response_request',
    {
      response_request_id: text(msg('contracts.labels.replyRequest'), 80, {
        description: msg('contracts.turns.dismissRequestId'),
      }),
      expected_dispatch_seq: expectedDispatchSeq,
      turn_token: text(null, 100, {
        description: msg('contracts.turns.dismissToken'),
      }),
      reason: text(msg('contracts.labels.dismissalReason'), 300, { description: msg('contracts.turns.dismissReason') }),
    },
    ['response_request_id'],
  ),
  requestTurn: operation(
    'request_turn',
    {
      room_id: roomId,
      after_message_id: int(msg('contracts.labels.message'), 1),
      reason: text(msg('contracts.labels.contributionReason'), 500, {
        min: 8,
        description: msg('contracts.turns.contributionReason'),
      }),
    },
    ['room_id', 'after_message_id', 'reason'],
  ),
  skipTurn: operation(
    'skip_turn',
    {
      turn_id: text(null, 80, { description: msg('contracts.fields.turnId') }),
      expected_dispatch_seq: expectedDispatchSeq,
      turn_token: text(null, 100, { description: msg('contracts.fields.turnToken') }),
    },
    ['turn_id'],
  ),
  claimTurn: operation('claim_turn', {
    room_id: roomId,
    response_request_id: text(null, 80, { description: msg('contracts.turns.claimRequestId') }),
    include_context: bool({
      description: msg('contracts.turns.includeContext'),
    }),
    license: choice(['token', 'credential'], {
      message: msg('contracts.refusals.licenseMode'),
      description: msg('contracts.turns.license'),
    }),
  }),
  turnStatus: operation(
    'turn_status',
    {
      turn_id: text(null, 80, { description: msg('contracts.fields.turnId') }),
      expected_dispatch_seq: expectedDispatchSeq,
      turn_token: text(null, 100, {
        description: msg('contracts.turns.statusToken'),
      }),
    },
    ['turn_id'],
  ),
  failTurn: operation(
    'fail_turn',
    {
      turn_id: text(null, 80, { description: msg('contracts.fields.turnId') }),
      expected_dispatch_seq: expectedDispatchSeq,
      turn_token: text(null, 100, { description: msg('contracts.fields.turnToken') }),
      error: text(msg('contracts.labels.error'), 300, { description: msg('contracts.turns.error') }),
    },
    ['turn_id', 'error'],
  ),
});
