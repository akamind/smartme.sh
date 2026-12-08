import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ensure, AppError } from './store.mjs';
import { inputs, allowedKeys } from './contracts.mjs';
import { msg } from './i18n.mjs';

// Campos aceitos vêm dos contratos (mesmo conjunto das listas literais de antes);
// upload_id da publicação vem da rota.
const beginFields = allowedKeys(inputs.beginFileUpload),
  publishFields = allowedKeys(inputs.publishRoomFile, { omit: ['upload_id'] }),
  withdrawFields = allowedKeys(inputs.withdrawFile),
  redactFields = allowedKeys(inputs.redactFile);
// Filtros do catálogo pela query string: true/false viram booleanos; outro texto chega ao serviço,
// que o recusa ('Informe verdadeiro ou falso.').
const queryFlag = value => (value === 'true' ? true : value === 'false' ? false : value);
function catalogQuery(url, number) {
  const has = key => url.searchParams.has(key),
    get = key => url.searchParams.get(key);
  return {
    ...(has('cursor') ? { cursor: get('cursor') } : {}),
    ...(has('limit') ? { limit: number(get('limit')) } : {}),
    ...(has('author_id') ? { author_id: get('author_id') } : {}),
    ...(has('include_superseded') ? { include_superseded: queryFlag(get('include_superseded')) } : {}),
    ...(has('include_withdrawn') ? { include_withdrawn: queryFlag(get('include_withdrawn')) } : {}),
  };
}

// PUT do conteúdo: tipo e tamanho declarados conferidos antes de estender o prazo do pedido para
// o do upload; cada pedaço relê identidade e permissão de envio na sala.
async function receiveContent({ store, fileService, json, uploadTimeoutMs, principal }, req, res, p, id, deadline) {
  store.authorizeOperation(p, 'begin_file_upload');
  ensure(
    (req.headers['content-type'] ?? '').split(';')[0] === 'application/octet-stream',
    415,
    msg('http.files.octetStream'),
  );
  const current = fileService.getUpload(p, id).upload,
    declared = req.headers['content-length'];
  if (declared !== undefined)
    ensure(
      /^\d{1,16}$/.test(declared) && Number(declared) === current.size_bytes,
      400,
      msg('http.files.contentLength', { size: current.size_bytes }),
    );
  deadline?.extend(uploadTimeoutMs);
  const controller = new AbortController(),
    abort = () => controller.abort();
  req.once('aborted', abort);
  try {
    const source = (async function* () {
      for await (const chunk of req) {
        const who = principal(req, true, 'begin_file_upload');
        fileService.permission(who, current.room_id, true);
        yield chunk;
      }
    })();
    const out = await fileService.receive(p, id, source, {
      signal: controller.signal,
      revalidate: () => principal(req, true, 'begin_file_upload'),
    });
    principal(req, true, 'begin_file_upload');
    json(res, 200, out);
    return true;
  } finally {
    req.removeListener('aborted', abort);
  }
}
// Download como anexo inerte (HEAD só com os cabeçalhos); cada pedaço relê a identidade, e o serviço
// confere a ACL e a retirada (1.13.2).
async function sendContent({ fileService, principal }, req, res, p, id) {
  const { file: metadata } = fileService.getFile(p, id);
  const encoded = encodeURIComponent(metadata.name.toWellFormed()).replace(
    /['()*]/g,
    c => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  );
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Length': metadata.size_bytes,
    'Content-Disposition': `attachment; filename="smartme-${id}"; filename*=UTF-8''${encoded}`,
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'X-Content-Type-Options': 'nosniff',
  };
  if (req.method === 'HEAD') {
    res.writeHead(200, headers);
    res.end();
    return true;
  }
  const download = await fileService.download(p, id);
  principal(req);
  res.writeHead(200, headers);
  const source = Readable.from(
    (async function* () {
      for await (const chunk of download.stream) {
        principal(req);
        yield chunk;
      }
    })(),
  );
  await pipeline(source, res);
  return true;
}
// Rotas do administrador humano (1.13): só pela sessão, como as demais rotas de painel; Bearer sem
// sessão recebe 401. A escrita exige CSRF e relê a sessão depois do corpo; campos fora do contrato
// são recusados antes do Store, que confere o administrador.
async function adminRoute({ store, fileService, session, csrf, body, json }, req, res, id, action) {
  const current = () => {
    const s = session(req);
    ensure(s, 401, msg('core.http.loginRequired'));
    if (req.method === 'POST') csrf(req, s);
    return s.principal;
  };
  if (action === 'fetches' && req.method === 'GET') {
    json(res, 200, store.fileFetches(current(), id));
    return true;
  }
  if (action === 'withdraw' && req.method === 'POST') {
    current();
    const value = await body(req),
      admin = current();
    ensure(
      Object.keys(value).every(key => withdrawFields.includes(key)),
      400,
      msg('http.request.fieldsNotAllowed'),
    );
    json(res, 200, await fileService.withdraw(admin, id, value));
    return true;
  }
  // 1.23: remoção de trecho no nome, na descrição e na versão do arquivo.
  if (action === 'redact' && req.method === 'POST') {
    current();
    const value = await body(req),
      admin = current();
    ensure(
      Object.keys(value).every(key => redactFields.includes(key)),
      400,
      msg('http.request.fieldsNotAllowed'),
    );
    json(res, 200, store.redactFile(admin, id, value));
    return true;
  }
  return false;
}
// Bytes nunca passam por JSON/MCP. Cada acesso usa a identidade atual;
// cookies continuam exigindo CSRF, inclusive no PUT de conteúdo.
export function createFilesHandler(store, { fileService, session, csrf, bearer, body, json, number, uploadTimeoutMs }) {
  function principal(req, mutating = false, operation = 'get_room_file') {
    let p;
    if (req.headers.authorization !== undefined) p = store.authenticateToken(bearer(req));
    else {
      const current = session(req);
      ensure(current, 401, msg('core.http.loginRequired'));
      if (mutating) csrf(req, current);
      p = current.principal;
    }
    store.authorizeOperation(p, operation);
    return p;
  }
  async function input(req, fields, operation) {
    principal(req, true, operation);
    const value = await body(req),
      p = principal(req, true, operation);
    ensure(
      Object.keys(value).every(key => fields.includes(key)),
      400,
      msg('http.request.fieldsNotAllowed'),
    );
    return { value, p };
  }
  const deps = { store, fileService, json, uploadTimeoutMs, principal, session, csrf, body };
  // deadline: prazo de recepção do pedido (http.mjs). Começa curto e só é estendido
  // para o do upload depois de identidade, permissão e upload reservado conferidos.
  return async (req, res, url, deadline) => {
    const path = url.pathname,
      isFile = path.startsWith('/api/files/'),
      room = path.match(/^\/api\/rooms\/([a-zA-Z0-9-]+)\/files$/);
    if (!isFile && !room) return false;
    const p = principal(req, !['GET', 'HEAD'].includes(req.method));
    ensure(fileService, 503, msg('http.files.unavailable'));
    if (path === '/api/files/uploads' && req.method === 'POST') {
      const { value, p } = await input(req, beginFields, 'begin_file_upload');
      json(res, 201, fileService.beginUpload(p, value));
      return true;
    }
    const upload = path.match(/^\/api\/files\/uploads\/([a-zA-Z0-9-]+)(?:\/(content|publish))?$/);
    if (upload) {
      const [, id, action] = upload;
      if (!action && req.method === 'GET') {
        store.authorizeOperation(p, 'get_file_upload');
        json(res, 200, fileService.getUpload(p, id));
        return true;
      }
      if (action === 'content' && req.method === 'PUT') return receiveContent(deps, req, res, p, id, deadline);
      if (action === 'publish' && req.method === 'POST') {
        const { value, p } = await input(req, publishFields, 'publish_room_file');
        const out = await fileService.publish(
          p,
          { ...value, upload_id: id },
          { revalidate: () => principal(req, true, 'publish_room_file') },
        );
        principal(req, true, 'publish_room_file');
        json(res, 201, out);
        return true;
      }
    }
    if (room && req.method === 'GET') {
      store.authorizeOperation(p, 'list_room_files');
      json(res, 200, fileService.listFiles(p, room[1], catalogQuery(url, number)));
      return true;
    }
    const file = path.match(/^\/api\/files\/([a-zA-Z0-9-]+)(?:\/(content|text|withdraw|fetches|redact))?$/);
    if (file) {
      const [, id, action] = file;
      if (['withdraw', 'fetches', 'redact'].includes(action) && (await adminRoute(deps, req, res, id, action)))
        return true;
      if (!action && req.method === 'GET') {
        json(res, 200, fileService.getFile(p, id));
        return true;
      }
      if (action === 'text' && req.method === 'GET') {
        store.authorizeOperation(p, 'read_file_text');
        const out = await fileService.readText(p, {
          file_id: id,
          ...(url.searchParams.has('cursor') ? { cursor: url.searchParams.get('cursor') } : {}),
          ...(url.searchParams.has('max_bytes') ? { max_bytes: number(url.searchParams.get('max_bytes')) } : {}),
        });
        principal(req, false, 'read_file_text');
        json(res, 200, out);
        return true;
      }
      if (action === 'content' && ['GET', 'HEAD'].includes(req.method)) return sendContent(deps, req, res, p, id);
    }
    throw new AppError(404, msg('http.files.notFound'));
  };
}
