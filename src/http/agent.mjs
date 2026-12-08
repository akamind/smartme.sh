import { ensure } from '../store.mjs';
import { inputs, allowedKeys } from '../contracts.mjs';
import { dispatchMcp, dispatchMcpBatch, protocolVersions, mcpMetricLabel, mcpFailed } from '../mcp.mjs';
import { route } from './router.mjs';
import { msg } from '../i18n.mjs';

// Campos aceitos vêm dos contratos (mesmo conjunto das listas literais de antes);
// listen e encerramento não aceitam campo algum. As mensagens de recusa são do HTTP.
const requestFields = allowedKeys(inputs.requestConnection),
  joinFields = allowedKeys(inputs.requestJoin),
  listenFields = allowedKeys(inputs.issueListenCredential),
  heartbeatFields = allowedKeys(inputs.connectionHeartbeat),
  closeFields = allowedKeys(inputs.closeSession);

const callsTool = (message, name) =>
  (Array.isArray(message) ? message : [message]).some(
    call => call?.method === 'tools/call' && call.params?.name === name,
  );

// Fase 5: rotas por bearer. Autenticam antes e de novo depois de ler o corpo
// (revalidação após await). /mcp autentica antes de checar o método: 401 com
// WWW-Authenticate vence 405 com Allow: POST.
export function createAgentRoutes({ store, io, agentStreams }) {
  const { json, body, bearer, clientIp } = io;
  // 1.26 (B30): cada pedido autenticado ao /mcp entra nas métricas pelo rótulo de lista fechada, com o
  // tempo no servidor (da entrada na rota à resposta escrita) e os bytes do corpo.
  const mcp = async ({ req, res }) => {
    const started = performance.now(),
      p = store.authenticateToken(bearer(req));
    store.recordConnection(p, clientIp(req));
    ensure(req.method === 'POST', 405, msg('http.agent.mcpPostOnly'));
    const version = req.headers['mcp-protocol-version'];
    ensure(!version || protocolVersions.includes(version), 400, msg('http.agent.mcpVersion'));
    const accept = req.headers.accept ?? '';
    ensure(
      accept.includes('application/json') && accept.includes('text/event-stream'),
      406,
      msg('http.agent.mcpAccept'),
    );
    // Sem cabeçalho, a MCP manda presumir 2025-03-26, a única versão com lotes.
    const message = await body(req, { allowArray: !version || version === '2025-03-26' }),
      current = store.authenticateToken(bearer(req));
    const result = Array.isArray(message)
      ? await dispatchMcpBatch(store, current, message)
      : await dispatchMcp(store, current, message);
    agentStreams.markMcp(current.id);
    // 1.37: close_connection encerrou a credencial; os fluxos de eventos dela fecham agora, como em
    // POST /api/connection/close, e não só no próximo tique.
    if (callsTool(message, 'close_connection')) agentStreams.reconcile(store.principal(current.id));
    let bytes = 0;
    if (result === null) {
      res.writeHead(202);
      res.end();
    } else bytes = json(res, 200, result) ?? 0;
    store.metrics.request(mcpMetricLabel(message), performance.now() - started, bytes, mcpFailed(result));
  };
  // Esta credencial só identifica o pedido até a aprovação humana.
  // Os endpoints não aceitam cookies como autorização e não revelam salas.
  const join = async ({ req, res }) => {
    const token = bearer(req),
      input = await body(req);
    ensure(
      Object.keys(input).every(key => joinFields.includes(key)),
      400,
      msg('http.request.fieldsNotAllowed'),
    );
    return json(res, 202, store.requestJoin(token, input, clientIp(req)));
  };
  const joinStatus = ({ req, res }) => json(res, 200, store.joinStatus(bearer(req)));
  // Diagnóstico da própria conexão (1.16, B19), para o comando doctor do conector.
  const diagnosis = ({ req, res }) =>
    json(
      res,
      200,
      store.connectionDiagnosis(store.authenticateToken(bearer(req)), { streamsOf: agentStreams.streamsOf }),
    );
  const connectionRequest = async ({ req, res }) => {
    const token = bearer(req),
      input = await body(req);
    ensure(
      Object.keys(input).every(key => requestFields.includes(key)),
      400,
      msg('http.agent.requestFieldsNotAllowed'),
    );
    return json(res, 202, store.requestConnection(token, input, clientIp(req)));
  };
  const requestStatus = ({ req, res }) => json(res, 200, store.connectionRequestStatus(bearer(req)));
  const listenOrHeartbeat = async ({ req, res, path }) => {
    const token = bearer(req);
    store.authenticateToken(token);
    const input = await body(req),
      current = store.authenticateToken(token);
    const fields = path.endsWith('/heartbeat') ? heartbeatFields : listenFields;
    ensure(
      Object.keys(input).every(key => fields.includes(key)),
      400,
      msg('http.request.fieldsNotAllowed'),
    );
    return json(
      res,
      200,
      path.endsWith('/listen') ? store.issueListenCredential(current) : store.connectionHeartbeat(current, input),
    );
  };
  const close = async ({ req, res }) => {
    const token = bearer(req);
    store.authenticateToken(token);
    const input = await body(req),
      p = store.authenticateToken(token);
    ensure(
      Object.keys(input).every(key => closeFields.includes(key)),
      400,
      msg('http.agent.closeOwnSession'),
    );
    const out = store.closeSession(p);
    agentStreams.reconcile(store.principal(p.id));
    return json(res, 200, out);
  };
  return [
    route('*', '/mcp', mcp),
    route('POST', '/api/join', join),
    route('GET', '/api/join/status', joinStatus),
    route('GET', '/api/diagnosis', diagnosis),
    route('POST', '/api/connections/request', connectionRequest),
    route('GET', '/api/connections/request/status', requestStatus),
    route('POST', '/api/connections/listen', listenOrHeartbeat),
    route('POST', '/api/connections/heartbeat', listenOrHeartbeat),
    route('POST', '/api/connection/close', close),
  ];
}
