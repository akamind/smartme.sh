import { inputs } from '../../contracts.mjs';
import { msg } from '../../i18n.mjs';

// Sinais efêmeros de atividade nas salas e suporte declarado pelo cliente.
export default [
  {
    name: 'list_room_activity',
    description: msg('mcp.tools.listRoomActivity'),
    input: inputs.listRoomActivity,
    read: true,
    handle: ({ store, p }, a) => store.activitySignals.snapshot(p, a.room_id),
  },
  {
    name: 'set_room_activity',
    description: msg('mcp.tools.setRoomActivity'),
    input: inputs.setRoomActivity,
    read: false,
    handle: ({ store, p }, a) => store.activitySignals.update(p, a),
  },
  {
    name: 'report_activity_capability',
    description: msg('mcp.tools.reportActivityCapability'),
    input: inputs.reportActivityCapability,
    read: false,
    handle: ({ store, p }, a) => store.activitySignals.reportCapability(p, a),
  },
];
