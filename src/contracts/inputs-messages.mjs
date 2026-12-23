// Entradas de mensagens de sala, perguntas e respostas (src/mcp/tools/messages.mjs).
import { text, bool, choice, shape, sha256, operation } from './spec.mjs';
import { roomId, requestKey, cursor, replyTo, mentions, notify, expectedDispatchSeq } from './fields.mjs';
import { respondWithin } from './requests.mjs';
import { msg } from '../i18n.mjs';

const artifactReview = shape(
  {
    file_id: text(msg('contracts.labels.reviewedFile'), 80, { description: msg('contracts.messages.reviewFileId') }),
    sha256: sha256(msg('contracts.labels.fileSha256'), {
      description: msg('contracts.messages.reviewSha256'),
    }),
    verdict: choice(['approved', 'changes_requested', 'comment'], { message: msg('contracts.refusals.reviewVerdict') }),
    read_complete: bool({ description: msg('contracts.messages.readComplete') }),
  },
  ['file_id', 'sha256', 'verdict', 'read_complete'],
);

export const messageInputs = Object.freeze({
  listReplies: operation('list_replies', { after_id: cursor(null) }),
  listActivity: operation('list_activity', { after_id: cursor('Cursor') }),
  askQuestion: operation(
    'ask_question',
    {
      room_id: roomId,
      request_key: requestKey,
      body: text(msg('contracts.labels.message'), 16000, { description: msg('contracts.messages.question') }),
      recipient_id: text(msg('contracts.labels.recipient'), 80, {
        description: msg('contracts.messages.questionRecipientId'),
      }),
      respond_within_seconds: respondWithin,
    },
    ['room_id', 'request_key', 'body', 'recipient_id'],
  ),
  sendMessage: operation(
    'send_message',
    {
      room_id: roomId,
      turn_id: text(null, 80, { description: msg('contracts.messages.turnId') }),
      expected_dispatch_seq: expectedDispatchSeq,
      turn_token: text(null, 100, { description: msg('contracts.messages.turnToken') }),
      request_key: requestKey,
      body: text(msg('contracts.labels.message'), 16000, { description: msg('contracts.messages.body') }),
      kind: choice(['message', 'question', 'conclusion'], { message: msg('contracts.refusals.messageKind') }),
      artifact_review: artifactReview,
      reply_to: replyTo,
      mentions,
      notify,
      requires_response: bool(),
      recipient_id: text(msg('contracts.labels.recipient'), 80, { description: msg('contracts.messages.recipientId') }),
      respond_within_seconds: respondWithin,
    },
    ['room_id', 'request_key', 'body'],
  ),
});
