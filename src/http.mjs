import { AppError, ensure } from './store.mjs';
import { msg } from './i18n.mjs';
import { errorCodes, codedError } from './contracts.mjs';
import { parseOrigin } from './config.mjs';
import { discoveryLinks } from './discovery.mjs';
import { createFilesHandler } from './files-http.mjs';
import {
  requestDeadlines,
  receiveDeadline,
  logRequestFailure,
  securityHeaders,
  assignRequestId,
  notFound,
  createIo,
} from './http/io.mjs';
import { match } from './http/router.mjs';
import { createAgentStreams } from './http/agent-streams.mjs';
import { createPublicRoutes } from './http/public.mjs';
import { createAgentRoutes } from './http/agent.mjs';
import { createAgentEventRoutes } from './http/agent-events.mjs';
import { createLogin } from './http/login.mjs';
import { createSessionRoutes } from './http/session.mjs';
import { createPanelEventRoutes } from './http/panel-events.mjs';
import { createAdminRoutes } from './http/admin.mjs';
import { createRoomRoutes } from './http/rooms.mjs';
import { createDeliveryRoutes } from './http/deliveries.mjs';
import { createExecutionRoutes } from './http/executions.mjs';

export { requestDeadlines };

// Alvo que nem relativo a http://localhost vira URL (ex.: `//`, autoridade vazia) é
// pedido malformado do cliente: 400, sem log de falha interna. O caminho também precisa chegar na
// forma canônica, igual ao pathname calculado (1.13.1): a URL lê a barra invertida como `/` e resolve
// `.`, `..` e `%2e`, e o nginx casa a location pelo caminho dele, em que a barra invertida é um
// caractere comum. Sem isso, `/.\mcp` caía na location / do vhost, fora do limite do /mcp, e o smartme.sh
// atendia o MCP. Fragmento e alvo absoluto também mudariam o caminho.
function requestUrl(req) {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    throw new AppError(400, msg('core.http.badAddress'));
  }
  const target = String(req.url),
    query = target.indexOf('?');
  ensure((query < 0 ? target : target.slice(0, query)) === url.pathname, 400, msg('core.http.badAddress'));
  return url;
}

// Retry-After (segundos) em todo 429 e no 503 de drenagem. A recusa que sabe o prazo leva
// retry_after_ms (codedError); sem ele, 60 s, a menor janela dos limites por taxa do Store.
const defaultRetryAfterSeconds = 60;
function retryAfterSeconds(error) {
  const ms = error.retry_after_ms;
  return Number.isSafeInteger(ms) && ms >= 0 ? Math.max(1, Math.ceil(ms / 1000)) : defaultRetryAfterSeconds;
}
// Recusas previstas com 5xx, que não são falha do servidor: a costura ainda não implementada e a
// drenagem do encerramento (o journal já tem a linha do SIGTERM).
const expectedServerRefusals = new Set(['not_implemented', 'draining']);

// Handler HTTP em fases explícitas; a ordem entre elas é a regra de segurança:
//  1. cabeçalhos de segurança, Link e X-Smartme-Request-Id em toda resposta;
//  2. Origin presente e diferente da origem configurada → 403, antes de tudo;
//     encerramento em curso (store.draining) → 503 draining com Retry-After, igual para
//     qualquer rota e credencial (não revela estado nem existência);
//  3. rotas públicas (descoberta, saúde, assets);
//  4. arquivos (files-http autentica por bearer ou sessão+CSRF por conta própria);
//  5. rotas por bearer (MCP, adesão, conexões, SSE de agentes) — cookie não autoriza;
//  6. POST /api/login;
//  7. portão de sessão, ANTES de casar rota: fora de /api/ → 404; sem sessão → 401;
//     método diferente de GET/HEAD sem CSRF válido → 403;
//  8. rotas de sessão e de administração (o Store confere o admin humano);
//  9. 404.
// Em cada fase vale a primeira rota que casa; método errado não casa e segue adiante.
// Estado (limitador de login, fluxos SSE, presença) é desta instância.
// A origem não tem padrão: vem de SMARTME_ORIGIN (server.mjs) ou do teste; ausente ou inválida, a
// construção lança ConfigError em vez de servir comparando Origin com um domínio alheio.
export function createHandler(
  store,
  {
    origin: configuredOrigin,
    publicDir,
    secureCookies = true,
    trustUnixProxy = false,
    fileService = store.fileService,
    bodyTimeoutMs = requestDeadlines.bodyMs,
    uploadTimeoutMs = requestDeadlines.uploadMs,
    sseDrainTimeoutMs = 5000,
    // Intervalo entre páginas do SSE de agentes; só os testes encurtam.
    agentEventsTickMs = 1000,
    loginDelayBaseMs = 1000,
    loginTrackedMax = 100000,
    // Verificação de senha injetável só nos testes (1.23: fila por usuário).
    loginVerify = undefined,
  } = {},
) {
  const origin = parseOrigin(configuredOrigin);
  const cookieName = secureCookies ? '__Host-smartme_session' : 'smartme_session';
  const discoveryHeader = discoveryLinks(origin);
  const io = createIo(store, { cookieName, secureCookies, trustUnixProxy, bodyTimeoutMs });
  const agentStreams = createAgentStreams(store);
  const deps = { store, io, origin, publicDir, fileService, agentStreams, sseDrainTimeoutMs, agentEventsTickMs };
  const filesHandler = createFilesHandler(store, {
    fileService,
    session: io.session,
    csrf: io.csrf,
    bearer: io.bearer,
    body: io.body,
    json: io.json,
    number: io.number,
    uploadTimeoutMs,
  });
  const publicRoutes = createPublicRoutes(deps),
    bearerRoutes = [...createAgentRoutes(deps), ...createAgentEventRoutes(deps)],
    login = createLogin({ store, io, loginDelayBaseMs, loginTrackedMax, verify: loginVerify }),
    sessionRoutes = [
      ...createSessionRoutes(deps),
      ...createPanelEventRoutes(deps),
      ...createAdminRoutes(deps),
      ...createRoomRoutes(deps),
      ...createDeliveryRoutes(deps),
      ...createExecutionRoutes(deps),
    ];

  return async function handler(req, res) {
    securityHeaders(res, discoveryHeader);
    assignRequestId(req, res);
    let requestPath = null;
    try {
      const url = requestUrl(req),
        path = url.pathname;
      requestPath = path;
      const deadline = receiveDeadline(req, 2 * bodyTimeoutMs);
      const run = (found, extra = {}) => found.handler({ req, res, url, path, params: found.params, ...extra });
      if (req.headers.origin) ensure(req.headers.origin === origin, 403, msg('core.http.badOrigin'));
      const busy = store.acceptingWork();
      if (busy) throw codedError('draining', msg('core.http.draining'), busy);
      let found = match(publicRoutes, req.method, path);
      if (found) return await run(found);
      if (await filesHandler(req, res, url, deadline)) return;
      found = match(bearerRoutes, req.method, path);
      if (found) return await run(found);
      if (path === '/api/login' && req.method === 'POST') return await login({ req, res });
      ensure(path.startsWith('/api/'), 404, msg('core.http.notFound'));
      const s = io.session(req);
      ensure(s, 401, msg('core.http.loginRequired'));
      if (!['GET', 'HEAD'].includes(req.method)) io.csrf(req, s);
      found = match(sessionRoutes, req.method, path);
      if (found) return await run(found, { s, p: s.principal });
      throw notFound();
    } catch (error) {
      // AppError 5xx (warn) só é registrado com o cliente ainda conectado: a queda do
      // cliente no meio de um upload também termina em 5xx e não é falha do servidor. As
      // recusas previstas (costura da 1.13, drenagem) não são registradas.
      if (
        !(error instanceof AppError) ||
        (error.status >= 500 && !expectedServerRefusals.has(error.code) && req.socket?.destroyed !== true)
      )
        logRequestFailure(error, req, requestPath);
      if (res.headersSent) return res.end();
      const draining = error instanceof AppError && error.code === 'draining';
      // Drenagem: a conexão fecha depois da resposta, e o cliente reconecta ao processo novo.
      if (error.closeConnection || draining) res.setHeader('Connection', 'close');
      if (error.status === 429 || draining) res.setHeader('Retry-After', String(retryAfterSeconds(error)));
      if (error.status === 401 && req.url?.startsWith('/mcp'))
        res.setHeader('WWW-Authenticate', 'Bearer realm="smartme"');
      if (error.status === 405) res.setHeader('Allow', 'POST');
      // Recusa com código do catálogo (src/contracts/errors.mjs) leva `code` ao lado da mensagem.
      return io.json(res, error.status ?? 500, {
        // Na língua do pedido (io.json localiza o msg() guardado em .i18n).
        error: error instanceof AppError ? (error.i18n ?? error.message) : msg('core.http.internal'),
        ...(error instanceof AppError && Object.hasOwn(errorCodes, error.code) ? { code: error.code } : {}),
      });
    }
  };
}
