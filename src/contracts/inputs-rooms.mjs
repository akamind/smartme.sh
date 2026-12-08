// Entradas de salas: configurar, listar, consultar, criar e administrar (src/mcp/tools/rooms.mjs e HTTP).
import { text, int, choice, list, shape, nullable, relabel, operation } from './spec.mjs';
import { roomId, requestKey, cursor } from './fields.mjs';
import { msg } from '../i18n.mjs';

const maxSafe = Number.MAX_SAFE_INTEGER;
const coordinatorId = nullable(
  text(msg('contracts.labels.coordinator'), 80, {
    description: msg('contracts.rooms.coordinatorId'),
  }),
);
const participationMode = choice(['directed', 'open'], {
  message: msg('contracts.refusals.participationMode'),
  description: msg('contracts.rooms.participationMode'),
});
const roomType = choice(['temporary', 'fixed'], {
  message: msg('contracts.refusals.roomType'),
  description: msg('contracts.rooms.roomType'),
});
const limitPolicy = choice(['bounded', 'time_only'], {
  message: msg('contracts.refusals.limitPolicy'),
  description: msg('contracts.rooms.limitPolicy'),
});
const expectedRevision = int(msg('contracts.labels.expectedRevision'), 0, maxSafe, {
  description: msg('contracts.rooms.expectedRevision'),
});
const roomLimits = {
  max_turns: int(msg('contracts.labels.turns'), 1, 50),
  max_chars: int(msg('contracts.labels.textBudget'), 4000, 200000),
  max_seconds: int(msg('contracts.labels.duration'), 30, 10800),
};

export const roomInputs = Object.freeze({
  configureRoom: operation(
    'configure_room',
    {
      room_id: roomId,
      coordinator_id: coordinatorId,
      room_type: roomType,
      title: text(msg('contracts.labels.title'), 120, { description: msg('contracts.rooms.title') }),
      objective: text(msg('contracts.labels.objective'), 8000, {
        description: msg('contracts.rooms.objective'),
      }),
      participation_mode: participationMode,
      limit_policy: limitPolicy,
      ...roomLimits,
      deadline: int(msg('contracts.labels.closingDeadline'), 1, 8640000000000000, {
        description: msg('contracts.rooms.deadline'),
      }),
      expected_revision: expectedRevision,
      extend_seconds: int(msg('contracts.labels.extension'), 1, 7200, {
        description: msg('contracts.rooms.extendSeconds'),
      }),
    },
    ['room_id'],
  ),
  listRooms: operation('list_rooms', {}),
  getRoom: operation('get_room', { room_id: roomId, after_id: cursor(null) }, ['room_id']),
  // 1.37: o agente sai de uma sala por conta própria (só perde acesso; nunca ganha).
  leaveRoom: operation('leave_room', { room_id: roomId }, ['room_id']),
  createRoom: operation(
    'create_room',
    {
      request_key: relabel(requestKey, msg('contracts.labels.creationKey')),
      title: text(msg('contracts.labels.title'), 120, { description: msg('contracts.labels.title') }),
      objective: text(msg('contracts.labels.objective'), 8000, { description: msg('contracts.rooms.createObjective') }),
      coordinator_id: coordinatorId,
      room_type: roomType,
      participation_mode: participationMode,
      limit_policy: limitPolicy,
      participants: list(text(null, 80, { description: msg('contracts.rooms.participant') }), 20),
      initial_question: shape(
        {
          body: text(msg('contracts.labels.message'), 16000, { description: msg('contracts.rooms.initialQuestion') }),
          recipient_id: text(msg('contracts.labels.recipient'), 80, {
            description: msg('contracts.rooms.initialRecipientId'),
          }),
        },
        ['body', 'recipient_id'],
      ),
      ...roomLimits,
    },
    ['title', 'objective'],
  ),
  controlRoom: operation(
    'control_room',
    {
      action: choice(['pause', 'resume', 'close', 'archive'], { message: msg('contracts.refusals.action') }),
      expected_revision: expectedRevision,
    },
    ['action'],
  ),
  // Corpo de PUT /api/rooms/:id/members, fechado pela lista do HTTP: o Store recebe participant_id e
  // role como argumentos, não o objeto.
  setMember: operation(
    'set_member',
    {
      participant_id: text(null, 80),
      role: choice(['speaker', 'observer', 'muted', 'removed'], { message: msg('contracts.refusals.member') }),
    },
    ['participant_id', 'role'],
  ),
});
