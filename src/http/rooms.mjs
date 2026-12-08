import { ensure } from '../store.mjs';
import { inputs, allowedKeys } from '../contracts.mjs';
import { route } from './router.mjs';
import { msg } from '../i18n.mjs';

const room = action => new RegExp(`^/api/rooms/([a-zA-Z0-9-]+)${action ? '/' + action : ''}$`);
// Campos aceitos vêm dos contratos (mesmo conjunto das listas literais de antes).
// room_id do sinal de atividade continua aceito e conferido com a rota; o da mensagem
// vem só da rota. PATCH da sala não filtra no HTTP (o Store recusa).
const activityFields = allowedKeys(inputs.setRoomActivity),
  messageFields = allowedKeys(inputs.sendMessage, { omit: ['room_id'] }),
  controlFields = allowedKeys(inputs.controlRoom),
  createFields = allowedKeys(inputs.createRoom),
  memberFields = allowedKeys(inputs.setMember),
  redactFields = allowedKeys(inputs.redactMessage);
// Remoção de trecho (1.16): sala e mensagem vêm da rota.
const redactPath = /^\/api\/rooms\/([a-zA-Z0-9-]+)\/messages\/([0-9]{1,15})\/redact$/;

// Fase 8: salas por sessão (/api/rooms/:id/files fica em files-http, fase 4).
export function createRoomRoutes({ store, io, fileService }) {
  const { json, sessionBody, number } = io;
  return [
    route('GET', '/api/rooms', ({ res, p }) => json(res, 200, { rooms: store.roomList(p) })),
    route('POST', '/api/rooms', async ({ req, res }) => {
      const { input, principal } = await sessionBody(req, createFields);
      return json(res, 201, store.createRoom(principal, input));
    }),
    route('GET', room('activity'), ({ res, params, p }) =>
      json(res, 200, store.activitySignals.snapshot(p, params[0])),
    ),
    route('POST', room('activity'), async ({ req, res, params: [id] }) => {
      const { input, principal } = await sessionBody(req, activityFields);
      ensure(input.room_id === undefined || input.room_id === id, 400, msg('http.rooms.activityRoom'));
      return json(res, 200, store.activitySignals.update(principal, { ...input, room_id: id }));
    }),
    route('PATCH', room(), async ({ req, res, params: [id] }) => {
      const { input, principal } = await sessionBody(req);
      return json(res, 200, store.configureRoom(principal, id, input));
    }),
    route('GET', room(), ({ res, url, params: [id], p }) => {
      const detail = store.roomDetail(
        p,
        id,
        number(url.searchParams.get('after')),
        number(url.searchParams.get('before'), null),
      );
      return json(res, 200, fileService ? fileService.decorateRoom(p, detail) : detail);
    }),
    route('POST', room('messages'), async ({ req, res, params: [id] }) => {
      const { input, principal } = await sessionBody(req, messageFields);
      return json(res, 201, store.postMessage(principal, id, input));
    }),
    route('POST', room('control'), async ({ req, res, params: [id] }) => {
      const { input, principal } = await sessionBody(req, controlFields);
      return json(res, 200, store.control(principal, id, input.action, { expected_revision: input.expected_revision }));
    }),
    route('POST', redactPath, async ({ req, res, params: [id, messageId] }) => {
      const { input, principal } = await sessionBody(req, redactFields);
      return json(res, 200, store.redactMessage(principal, id, Number(messageId), input));
    }),
    route('PUT', room('members'), async ({ req, res, params: [id] }) => {
      const { input, principal } = await sessionBody(req, memberFields);
      return json(res, 200, store.setMember(principal, id, input.participant_id, input.role));
    }),
    route('GET', room('export'), ({ res, params: [id], p }) => {
      const r = store.member(p, id);
      const rows = store.roomMessagesForExport(id);
      const text =
        `# ${r.title}\n\n${r.objective}\n\n` +
        rows.map(m => `## ${m.author_name} — ${new Date(m.created_at).toISOString()}\n\n${m.body}\n`).join('\n');
      res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': `attachment; filename="smartme-${id}.md"`,
      });
      return res.end(text);
    }),
  ];
}
