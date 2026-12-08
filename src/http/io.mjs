import { randomBytes } from 'node:crypto';
import { AppError, ensure } from '../store.mjs';
import { isMessage, localize, msg, pickLanguage, serverLanguage } from '../i18n.mjs';

// Prazos de recepção. O Node só oferece requestTimeout global (server.mjs, que
// cobre a rota mais longa: o upload); as demais rotas aplicam aqui o prazo curto.
// body() responde 408 ao JSON lento; receiveDeadline derruba o socket de pedido
// ainda incompleto, inclusive em rotas que não leem o corpo. Todo pedido começa
// com o prazo curto; só o PUT de upload já autenticado o estende (files-http).
export const requestDeadlines = Object.freeze({ headersMs: 10000, bodyMs: 15000, uploadMs: 600000 });

// Língua da resposta (1.18): pedido com credencial Bearer (agente) recebe a da instalação (SMARTME_LANG);
// o painel e quem ainda não tem credencial, a do Accept-Language, se for uma das duas (o painel manda a
// escolhida no seletor), senão também a da instalação.
export function responseLanguage(req) {
  if (req?.headers?.authorization) return serverLanguage();
  return pickLanguage(req?.headers?.['accept-language']) ?? serverLanguage();
}

// Recusa esperada de credencial ou ACL: encerra o fluxo sem registrar erro interno.
export const expectedRefusal = error => error instanceof AppError && [401, 403, 404].includes(error.status);

// Id do pedido (1.13): 16 bytes aleatórios em hexadecimal, sem relógio, contador, host ou
// identidade embutidos. Sai no cabeçalho X-Smartme-Request-Id de toda resposta e na linha de falha
// do journal, para o operador achar o pedido que um cliente relata; o cliente não escolhe o id.
const requestIds = new WeakMap();
export function assignRequestId(req, res) {
  const id = randomBytes(16).toString('hex');
  requestIds.set(req, id);
  res.setHeader('X-Smartme-Request-Id', id);
  return id;
}

// Falha de pedido vai para stderr (journal, acesso só root) em uma linha JSON. Erro
// que não é AppError é interno: level error com stack. AppError (já saneado, ex.: 503)
// sai como warn sem stack. Somente método, caminho e id do pedido: nada de query string,
// cabeçalhos, corpo, tokens ou cookies.
export function logRequestFailure(error, req, pathname) {
  const internal = !(error instanceof AppError);
  console.error(
    JSON.stringify({
      level: internal ? 'error' : 'warn',
      message: error?.message ?? String(error),
      ...(internal ? { stack: error?.stack ?? null } : {}),
      method: req.method ?? null,
      pathname: pathname ?? null,
      requestId: requestIds.get(req) ?? null,
    }),
  );
}

// Pedido com corpo ainda incompleto depois do prazo: derruba o socket. Sem isso,
// rotas que não leem o corpo herdariam o requestTimeout longo do upload.
// extend(ms) rearma o prazo a partir de agora (upload já autenticado).
export function receiveDeadline(req, ms) {
  const hasBody = req.headers['content-length'] !== undefined || req.headers['transfer-encoding'] !== undefined;
  if (!hasBody || req.complete !== false) return { extend() {} };
  let timer = null,
    done = false;
  const arm = deadline => {
    if (done) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (req.complete === false) req.socket?.destroy();
    }, deadline);
    timer.unref();
  };
  const clear = () => {
    done = true;
    clearTimeout(timer);
  };
  arm(ms);
  req.once('end', clear);
  req.once('close', clear);
  return { extend: arm };
}

// Fase 1: cabeçalhos de toda resposta, inclusive erros e assets.
export function securityHeaders(res, discoveryHeader) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.setHeader('Link', discoveryHeader);
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  );
}

export const notFound = () => new AppError(404, msg('http.request.notFound'));

// Ajudantes de pedido/resposta de um handler (cookie, prazo de corpo e proxy confiável
// são da instância). Os mesmos objetos vão para files-http.
export function createIo(store, { cookieName, secureCookies, trustUnixProxy, bodyTimeoutMs }) {
  function json(res, status, body) {
    if (res.writableEnded) return;
    const headers = { 'Content-Type': 'application/json; charset=utf-8' };
    // Corpo ainda chegando (ex.: 401 de upload): não manter a conexão para outro pedido.
    if (res.req?.complete === false) headers.Connection = 'close';
    res.writeHead(status, headers);
    // msg() de src/i18n.mjs em qualquer ponto do corpo sai na língua do pedido (o replacer vê o objeto
    // original em this[key], antes do toJSON, que daria a língua do servidor).
    const language = responseLanguage(res.req);
    const text = JSON.stringify(body, function (key, value) {
      const original = this[key];
      return isMessage(original) ? localize(original, language) : value;
    });
    res.end(text);
    // Bytes do corpo, para as métricas do /mcp (1.26).
    return Buffer.byteLength(text);
  }
  // Valor do cookie de sessão, se presente.
  function sessionTokens(req) {
    const pairs = (req.headers.cookie ?? '').split(';').map(x => x.trim().split('='));
    const token = pairs.find(x => x[0] === cookieName)?.[1];
    return token ? [token] : [];
  }
  function session(req) {
    for (const token of sessionTokens(req)) {
      const current = store.session(token);
      if (current) return current;
    }
    return null;
  }
  // Corpo JSON com teto de tamanho e prazo de leitura próprio. Lê pelo iterador
  // assíncrono do pedido sem chamar return(): recusar antes do fim não destrói o
  // socket, e a resposta 408/413 sai com Connection: close.
  // allowArray: só o /mcp na MCP 2025-03-26, que recebe lotes JSON-RPC.
  async function body(req, { allowArray = false } = {}) {
    ensure((req.headers['content-type'] ?? '').split(';')[0] === 'application/json', 415, msg('http.request.sendJson'));
    const unread = (status, message) => Object.assign(new AppError(status, message), { closeConnection: true });
    const chunks = req[Symbol.asyncIterator](),
      parts = [];
    let length = 0,
      timer;
    const deadline = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(unread(408, msg('http.request.timeout'))), bodyTimeoutMs);
    });
    try {
      for (;;) {
        const { value, done } = await Promise.race([chunks.next(), deadline]);
        if (done) break;
        length += value.length;
        if (length > 65536) throw unread(413, msg('http.request.tooLarge'));
        parts.push(value);
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      // Pedido abortado pelo cliente: não há falha interna a registrar.
      throw unread(400, msg('http.request.interrupted'));
    } finally {
      clearTimeout(timer);
    }
    let parsed;
    try {
      parsed = JSON.parse(Buffer.concat(parts).toString('utf8'));
    } catch {
      throw new AppError(400, msg('http.request.invalidJson'));
    }
    ensure(
      parsed && typeof parsed === 'object' && (allowArray || !Array.isArray(parsed)),
      400,
      msg('http.request.sendJsonObject'),
    );
    return parsed;
  }
  function csrf(req, s) {
    ensure(req.headers['x-csrf-token'] === s.csrf, 403, msg('http.request.csrf'));
  }
  function sessionPrincipal(req) {
    const current = session(req);
    ensure(current, 401, msg('core.http.loginRequired'));
    csrf(req, current);
    return current.principal;
  }
  // Lê o corpo antes de revalidar sessão e CSRF (a sessão pode cair durante a leitura).
  async function sessionBody(req, fields) {
    const input = await body(req),
      principal = sessionPrincipal(req);
    if (fields)
      ensure(
        Object.keys(input).every(key => fields.includes(key)),
        400,
        msg('http.request.fieldsNotAllowed'),
      );
    return { input, principal };
  }
  const cookie = (name, token, maxAge) =>
    `${name}=${token}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${maxAge}${secureCookies ? '; Secure' : ''}`;
  function setCookie(res, token, maxAge = 43200) {
    res.setHeader('Set-Cookie', cookie(cookieName, token, maxAge));
  }
  // Saída: o cookie expira na hora.
  function clearCookies(res) {
    res.setHeader('Set-Cookie', cookie(cookieName, '', 0));
  }
  function number(value, fallback = 0) {
    if (value === null || value === undefined) return fallback;
    const n = Number(value);
    ensure(Number.isSafeInteger(n) && n >= 0, 400, msg('http.request.invalidCursor'));
    return n;
  }
  function clientIp(req) {
    return trustUnixProxy && !req.socket.remoteAddress
      ? (req.headers['x-real-ip'] ?? '')
      : (req.socket.remoteAddress ?? '');
  }
  function bearer(req) {
    const authorization = req.headers.authorization ?? '';
    ensure(authorization.startsWith('Bearer '), 401, msg('http.request.authRequired'));
    return authorization.slice(7);
  }
  return {
    cookieName,
    json,
    session,
    sessionTokens,
    body,
    csrf,
    sessionPrincipal,
    sessionBody,
    setCookie,
    clearCookies,
    number,
    clientIp,
    bearer,
  };
}
