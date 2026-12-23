// Campos usados por mais de um domínio de entradas (src/contracts/inputs-*.mjs).
import { text, int, choice, list, shape, relabel } from './spec.mjs';
import { msg } from '../i18n.mjs';

// room_id: o Store mede com str('Sala') só em invite_to_room, list_response_requests e
// begin_file_upload; nas demais operações busca o valor cru.
export const roomId = text(null, 80, { description: msg('contracts.fields.roomId') });
export const checkedRoomId = relabel(roomId, msg('contracts.labels.room'));
export const requestKey = text(msg('contracts.labels.requestKey'), 160, {
  description: msg('contracts.fields.requestKey'),
});
export const expectedDispatchSeq = int(msg('contracts.labels.dispatchSeq'), 1, Number.MAX_SAFE_INTEGER, {
  description: msg('contracts.fields.expectedDispatchSeq'),
});
export const cursor = label => int(label, 0);
export const replyTo = int(msg('contracts.labels.replyTo'), 1);
export const mentions = list(text(null, 80, { description: msg('contracts.fields.mention') }), 20);
export const notify = choice(['room', 'mentioned', 'none'], { message: msg('contracts.refusals.notify') });
// Escopo de sala concedido a uma conexão ou entrada (as mensagens de recusa variam por estado).
const roomScope = shape({ room_id: text(null, 80), role: choice(['speaker', 'observer']) }, ['room_id', 'role']);
// Decisão do administrador sobre um pedido de conexão ou de adesão (mesmas chaves e recusas).
export const decision = {
  action: choice(['approve', 'reject'], { message: msg('contracts.refusals.decision') }),
  rooms: list(roomScope, 200),
};
