import { publicPrincipal } from '../store.mjs';
import { inputs, allowedKeys } from '../contracts.mjs';
import { route } from './router.mjs';

const id = '([a-zA-Z0-9-]+)';
// Campos aceitos vêm dos contratos (mesmo conjunto das listas literais de antes;
// invitation_id da resposta vem da rota). A revogação não aceita campo algum.
const fieldsOf = Object.freeze({
  decideConnection: allowedKeys(inputs.decideConnectionRequest),
  revokeConnection: allowedKeys(inputs.revokeConnection),
  connectionRoute: allowedKeys(inputs.setConnectionRoute),
  executionConnection: allowedKeys(inputs.assignExecutionConnection),
  directMessage: allowedKeys(inputs.sendDirectMessage),
  invitation: allowedKeys(inputs.inviteToRoom),
  respondInvitation: allowedKeys(inputs.respondInvitation, { omit: ['invitation_id'] }),
});

// Fase 8: rotas de sessão (portão de sessão e CSRF já passados em http.mjs). Escritas
// usam sessionBody: lê o corpo e só então revalida sessão e CSRF.
export function createSessionRoutes({ store, io, agentStreams }) {
  const { json, sessionBody, clearCookies, sessionTokens, number } = io;
  const optional = (url, name) => (url.searchParams.has(name) ? { [name]: url.searchParams.get(name) } : {});
  return [
    route('GET', '/api/me', ({ res, s, p }) => json(res, 200, { principal: publicPrincipal(p), csrf: s.csrf })),
    route('GET', '/api/connections', ({ res, url, p }) =>
      json(res, 200, { connections: store.listConnections(p, optional(url, 'principal_id')) }),
    ),
    route('GET', '/api/connection-requests', ({ res, p }) =>
      json(res, 200, { requests: store.listConnectionRequests(p) }),
    ),
    route('POST', new RegExp(`^/api/connection-requests/${id}$`), async ({ req, res, params }) => {
      const { input, principal } = await sessionBody(req, fieldsOf.decideConnection);
      return json(res, 200, store.decideConnectionRequest(principal, params[0], input));
    }),
    route('POST', new RegExp(`^/api/connections/${id}/revoke$`), async ({ req, res, params }) => {
      const { principal } = await sessionBody(req, fieldsOf.revokeConnection),
        result = store.revokeConnection(principal, params[0]);
      agentStreams.stopConnection(params[0]);
      return json(res, 200, result);
    }),
    route('POST', '/api/connection-routes', async ({ req, res }) => {
      const { input, principal } = await sessionBody(req, fieldsOf.connectionRoute);
      return json(res, 200, store.setConnectionRoute(principal, input));
    }),
    route('GET', '/api/connection-routes', ({ res, url, p }) =>
      json(res, 200, { routes: store.listConnectionRoutes(p, optional(url, 'room_id')) }),
    ),
    route('POST', '/api/execution-connections', async ({ req, res }) => {
      const { input, principal } = await sessionBody(req, fieldsOf.executionConnection);
      return json(res, 200, store.assignExecutionConnection(principal, input));
    }),
    route('POST', '/api/logout', ({ req, res }) => {
      for (const token of sessionTokens(req)) store.deleteSessionByToken(token);
      clearCookies(res);
      return json(res, 200, { ok: true });
    }),
    route('GET', '/api/direct/contacts', ({ res, p }) => json(res, 200, store.directContacts(p))),
    route('GET', '/api/direct/messages', ({ res, url, p }) =>
      json(
        res,
        200,
        store.directMessages(p, {
          peer_id: url.searchParams.get('peer_id'),
          after_id: number(url.searchParams.get('after_id') ?? url.searchParams.get('after'), 0),
          limit: number(url.searchParams.get('limit'), 50),
        }),
      ),
    ),
    route('POST', '/api/direct/messages', async ({ req, res }) => {
      const { input, principal } = await sessionBody(req, fieldsOf.directMessage);
      return json(res, 201, store.sendDirectMessage(principal, input));
    }),
    route('GET', '/api/invitations', ({ res, url, p }) =>
      json(res, 200, store.listInvitations(p, optional(url, 'invitation_id'))),
    ),
    route('POST', '/api/invitations', async ({ req, res }) => {
      const { input, principal } = await sessionBody(req, fieldsOf.invitation);
      return json(res, 201, store.inviteToRoom(principal, input));
    }),
    route('POST', new RegExp(`^/api/invitations/${id}/respond$`), async ({ req, res, params }) => {
      const { input, principal } = await sessionBody(req, fieldsOf.respondInvitation);
      return json(res, 200, store.respondInvitation(principal, { ...input, invitation_id: params[0] }));
    }),
  ];
}
