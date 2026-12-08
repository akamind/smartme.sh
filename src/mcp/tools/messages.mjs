import { inputs } from '../../contracts.mjs';
import { msg } from '../../i18n.mjs';

// Mensagens de sala: publicar, perguntar e acompanhar respostas e atividade.
export default [
  {
    name: 'list_replies',
    description: msg('mcp.tools.listReplies'),
    input: inputs.listReplies,
    read: true,
    handle: ({ store, p }, a) => store.replies(p, a.after_id ?? 0),
  },
  {
    name: 'list_activity',
    description: msg('mcp.tools.listActivity'),
    input: inputs.listActivity,
    read: true,
    handle: ({ store, p }, a) => store.activity(p, a.after_id ?? 0),
  },
  {
    name: 'ask_question',
    description: msg('mcp.tools.askQuestion'),
    input: inputs.askQuestion,
    read: false,
    idempotent: true,
    handle: ({ store, p }, a) => store.askQuestion(p, a.room_id, a),
  },
  {
    name: 'send_message',
    description: msg('mcp.tools.sendMessage'),
    input: inputs.sendMessage,
    read: false,
    idempotent: true,
    handle: ({ store, p }, a) => store.postMessage(p, a.room_id, a),
  },
];
