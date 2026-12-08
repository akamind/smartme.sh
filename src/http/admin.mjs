import { str, publicPrincipal } from '../store.mjs';
import { inputs, allowedKeys } from '../contracts.mjs';
import { hashPassword } from '../auth.mjs';
import { route } from './router.mjs';
import { notFound } from './io.mjs';
import { msg } from '../i18n.mjs';

const id = '([a-zA-Z0-9-]+)';
// Campos aceitos vêm dos contratos; o identificador da rota (/:id) fica fora.
const createFields = allowedKeys(inputs.createPrincipal),
  updateFields = allowedKeys(inputs.updatePrincipal),
  decideFields = allowedKeys(inputs.decideJoin),
  inviteFields = allowedKeys(inputs.createJoinInvite),
  redactDirectFields = allowedKeys(inputs.redactDirectMessage);

// Fase 8: administração por sessão. /api/participants exige admin ANTES do método
// (não-admin recebe 403 em qualquer método); nas demais rotas o Store confere o
// administrador humano, inclusive na auditoria.
export function createAdminRoutes({ store, io, agentStreams }) {
  const { json, sessionBody, sessionPrincipal, number } = io;
  // Página de auditoria administrativa; padrão e teto de limit ficam no Store.
  function auditPage(url) {
    const page = {};
    if (url.searchParams.has('before_id')) page.before_id = number(url.searchParams.get('before_id'));
    if (url.searchParams.has('limit')) page.limit = number(url.searchParams.get('limit'));
    return page;
  }
  const participants = async ({ req, res, p }) => {
    store.admin(p);
    if (req.method === 'GET')
      return json(res, 200, {
        // runtime_presence com as regras de get_room e list_rooms (participantPresence): o estado
        // declarado da identidade de sessão; null nas demais (a da conexão fica em runtime.connections).
        participants: store.principalsByCreation().map(row => ({
          ...publicPrincipal(row),
          ...store.participantPresence(row),
          ...(row.kind === 'agent' ? { runtime: agentStreams.runtime(row) } : {}),
        })),
      });
    if (req.method === 'POST') {
      const { input: a } = await sessionBody(req, createFields);
      let hash = null;
      if (a.kind === 'human') hash = await hashPassword(str(a.password, msg('http.fields.password'), 300, 12));
      return json(res, 201, store.createPrincipal(sessionPrincipal(req), a, hash));
    }
    throw notFound();
  };
  return [
    route('*', '/api/participants', participants),
    route('PATCH', new RegExp(`^/api/participants/${id}$`), async ({ req, res, params: [target] }) => {
      const { input, principal } = await sessionBody(req, updateFields);
      const out = store.updatePrincipal(principal, target, input);
      agentStreams.reconcile(store.principal(target));
      return json(res, 200, out);
    }),
    // Diagnóstico de conexão do agente (1.16, B19): o mesmo resumo do comando doctor, por conexão ativa.
    route('GET', new RegExp(`^/api/participants/${id}/diagnosis$`), ({ res, params: [target], p }) =>
      json(res, 200, store.participantDiagnosis(p, target, { streamsOf: agentStreams.streamsOf })),
    ),
    route('POST', new RegExp(`^/api/participants/${id}/rotate$`), ({ res, params: [target], p }) => {
      const out = store.rotateToken(p, target);
      agentStreams.reconcile(store.principal(target));
      return json(res, 200, out);
    }),
    route('GET', '/api/requests', ({ res, p }) => json(res, 200, { requests: store.listJoins(p) })),
    // Convite pré-aprovado (1.22): o código sai só na criação.
    route('GET', '/api/join-invites', ({ res, p }) => json(res, 200, store.listJoinInvites(p))),
    route('POST', '/api/join-invites', async ({ req, res }) => {
      const { input, principal } = await sessionBody(req, inviteFields);
      return json(res, 201, store.createJoinInvite(principal, input));
    }),
    route('POST', new RegExp(`^/api/join-invites/${id}/revoke$`), ({ res, params: [target], p }) =>
      json(res, 200, store.revokeJoinInvite(p, target)),
    ),
    route('POST', new RegExp(`^/api/requests/${id}$`), async ({ req, res, params: [target] }) => {
      const { input, principal } = await sessionBody(req, decideFields);
      return json(res, 200, store.decideJoin(principal, target, input));
    }),
    route('GET', '/api/audit/admin', ({ res, url, p }) => json(res, 200, store.adminAuditLog(p, auditPage(url)))),
    route('GET', '/api/audit/direct/access', ({ res, url, p }) =>
      json(res, 200, store.directAuditAccessLog(p, auditPage(url))),
    ),
    route('GET', '/api/audit/direct/threads', ({ res, url, p }) =>
      json(
        res,
        200,
        store.auditDirectThreads(p, {
          ...(url.searchParams.has('before_id') ? { before_id: number(url.searchParams.get('before_id')) } : {}),
          limit: number(url.searchParams.get('limit'), 50),
        }),
      ),
    ),
    route('POST', /^\/api\/audit\/direct\/messages\/([0-9]{1,15})\/redact$/, async ({ req, res, params: [target] }) => {
      const { input, principal } = await sessionBody(req, redactDirectFields);
      return json(res, 200, store.redactDirectMessage(principal, Number(target), input));
    }),
    route('GET', '/api/audit/direct/messages', ({ res, url, p }) =>
      json(
        res,
        200,
        store.auditDirectMessages(p, {
          participant_a: url.searchParams.get('participant_a'),
          participant_b: url.searchParams.get('participant_b'),
          after_id: number(url.searchParams.get('after_id') ?? url.searchParams.get('after'), 0),
          limit: number(url.searchParams.get('limit'), 50),
        }),
      ),
    ),
  ];
}
