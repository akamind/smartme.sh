import { inputs } from '../../contracts.mjs';
import { msg } from '../../i18n.mjs';

// Presença declarada do runtime (1.13, B02).
export default [
  {
    name: 'set_presence',
    description: msg('mcp.tools.setPresence'),
    input: inputs.setPresence,
    read: false,
    idempotent: true,
    handle: ({ store, p }, a) => store.setPresence(p, a),
  },
];
