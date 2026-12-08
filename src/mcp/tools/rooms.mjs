import { inputs } from '../../contracts.mjs';
import { msg } from '../../i18n.mjs';

// Salas: configurar, listar, consultar e criar.
export default [
  {
    name: 'configure_room',
    description: msg('mcp.tools.configureRoom'),
    input: inputs.configureRoom,
    read: false,
    handle: ({ store, p }, a) => {
      const { room_id: room, ...settings } = a;
      return store.configureRoom(p, room, settings);
    },
  },
  {
    name: 'list_rooms',
    description: msg('mcp.tools.listRooms'),
    input: inputs.listRooms,
    read: true,
    handle: ({ store, p }) => ({ rooms: store.roomList(p) }),
  },
  {
    name: 'leave_room',
    description: msg('mcp.tools.leaveRoom'),
    input: inputs.leaveRoom,
    read: false,
    destructive: true,
    handle: ({ store, p }, a) => store.leaveRoom(p, a.room_id),
  },
  {
    name: 'get_room',
    description: msg('mcp.tools.getRoom'),
    input: inputs.getRoom,
    read: true,
    handle: ({ store, p }, a) => {
      const room = store.roomDetail(p, a.room_id, a.after_id ?? 0);
      return store.fileService ? store.fileService.decorateRoom(p, room) : room;
    },
  },
  {
    name: 'create_room',
    description: msg('mcp.tools.createRoom'),
    input: inputs.createRoom,
    read: false,
    idempotent: true,
    handle: ({ store, p }, a) => store.createRoom(p, a),
  },
];
