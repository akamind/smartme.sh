// Coleta dos testes-ouro (docs/ARQUITETURA.md §14). Lê o comportamento
// público de uma árvore do smartme.sh (raiz em `rootUrl`) e devolve o conteúdo de cada arquivo-ouro.
// Usado por tests/golden.test.mjs (comparação) e por tests/fixtures/golden/write.mjs (gravação
// explícita). Nunca grava nada por conta própria.
//
// Determinismo: relógio fixo no Store, IDs de rota fictícios e fixos, uma base em memória nova
// por linha da matriz (e por sonda de campos), credenciais novas por célula, ordem de chaves
// ordenada. O conteúdo dos corpos 2xx não entra (pode trazer instantes); só status, mensagem
// de erro e os cabeçalhos Allow/WWW-Authenticate.
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

export const GOLDEN_FILES = [
  'store-api.json',
  'http-routes.json',
  'http-edges.json',
  'http-field-lists.json',
  'mcp-initialize.json',
  'mcp-tools.json',
  'mcp-tools-listen.json',
  'mcp-tools-control.json',
  'client-exports.json',
];
const CLOCK = 1800000000000,
  ID = 'golden-x',
  METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
  AUTHS = ['anonymous', 'bearer', 'session', 'session_csrf'],
  SENTINEL = '__golden_campo_desconhecido__',
  PROBE_VALUES = [null, 'x', {}, []],
  ORIGIN = 'https://smartme.example',
  HOSTILE = 'https://golden-hostil.example';
// Dimensões extras (http-edges.json), sugeridas pelo security-auditor no gate do S4.
// Métodos sem corpo; o inventado só existe aqui: o parser HTTP do Node recusaria antes do handler.
const EDGE_SECTIONS = {
  observer: { methods: METHODS, auths: ['observer', 'observer_csrf'] },
  origin: {
    methods: METHODS,
    auths: [
      'hostile_anonymous',
      'hostile_bearer',
      'hostile_session_csrf',
      'same_anonymous',
      'same_bearer',
      'same_session_csrf',
    ],
  },
  bearer_cookie: { methods: METHODS, auths: ['bearer_session', 'bearer_session_csrf'] },
  methods: { methods: ['OPTIONS', 'TRACE', 'GOLDEN'], auths: AUTHS },
};
// Variantes do alvo do pedido (req.url cru), testadas com GET e POST nos 4 acessos básicos.
const lastSlash = path => path.lastIndexOf('/');
export const PATH_VARIANTS = {
  slash: path => (path === '/' ? null : path + '/'),
  upper: path => (path.toUpperCase() === path ? null : path.toUpperCase()),
  dot: path => '/x/..' + path,
  double_leading: path => '/' + path,
  double_inner: path =>
    lastSlash(path) > 0 ? path.slice(0, lastSlash(path)) + '/' + path.slice(lastSlash(path)) : null,
  percent: path => {
    if (path.includes('-')) return path.replace('-', '%2D');
    const at = path.slice(lastSlash(path) + 1).search(/[a-z]/);
    if (at < 0) return null;
    const i = lastSlash(path) + 1 + at;
    return path.slice(0, i) + '%' + path.charCodeAt(i).toString(16).toUpperCase() + path.slice(i + 1);
  },
  query: path => path + '?golden=1',
};
const PATH_METHODS = ['GET', 'POST'];
// Mensagens de recusa por campo fora da lista (HTTP e Store) em fase2-base.
const FIELD_REJECTIONS = new Set([
  'Há campos não permitidos nesta operação.',
  'Há campos não permitidos nesta solicitação.',
  'O encerramento aceita somente a própria sessão.',
  'Argumentos desconhecidos ou inválidos.',
  'Argumentos de conexão inválidos.',
  'Argumentos de atividade desconhecidos ou inválidos.',
  'Opções de catálogo inválidas.',
]);
export const ROUTES = [
  '/',
  '/painel',
  '/app.js',
  '/styles.css',
  '/icon.svg',
  '/client.mjs',
  '/connect',
  '/connect.js',
  '/panel-activity.js',
  '/i18n.js',
  '/llms.txt',
  '/.well-known/smartme.json',
  '/healthz',
  '/nao-existe',
  '/mcp',
  '/api/join',
  '/api/join/status',
  '/api/diagnosis',
  '/api/connections/request',
  '/api/connections/request/status',
  '/api/connections/listen',
  '/api/connections/heartbeat',
  '/api/connection/close',
  '/api/agent/events',
  '/api/login',
  '/api/me',
  '/api/connections',
  '/api/connection-requests',
  `/api/connection-requests/${ID}`,
  `/api/connections/${ID}/revoke`,
  `/api/connections/${ID}/rooms`,
  '/api/connection-routes',
  '/api/execution-connections',
  // 1.13: diário de entregas e ciclo da execução (rotas ligadas na F0 como costuras).
  '/api/deliveries',
  `/api/deliveries/${ID}/resolve`,
  `/api/delivery-consumers/${ID}/stop`,
  '/api/executions/reassign',
  '/api/executions/reopen',
  '/api/executions/events',
  `/api/response-requests/${ID}/cancel`,
  '/api/logout',
  '/api/events',
  '/api/direct/contacts',
  '/api/direct/messages',
  '/api/audit/admin',
  '/api/audit/direct/access',
  '/api/audit/direct/threads',
  '/api/audit/direct/messages',
  '/api/audit/direct/messages/1/redact',
  '/api/invitations',
  `/api/invitations/${ID}/respond`,
  '/api/participants',
  `/api/participants/${ID}`,
  `/api/participants/${ID}/rotate`,
  `/api/participants/${ID}/diagnosis`,
  '/api/requests',
  `/api/requests/${ID}`,
  '/api/rooms',
  `/api/rooms/${ID}`,
  `/api/rooms/${ID}/messages`,
  `/api/rooms/${ID}/messages/1/redact`,
  `/api/rooms/${ID}/control`,
  `/api/rooms/${ID}/members`,
  `/api/rooms/${ID}/export`,
  `/api/rooms/${ID}/activity`,
  `/api/rooms/${ID}/files`,
  '/api/files/uploads',
  `/api/files/uploads/${ID}`,
  `/api/files/uploads/${ID}/content`,
  `/api/files/uploads/${ID}/publish`,
  `/api/files/${ID}`,
  `/api/files/${ID}/content`,
  `/api/files/${ID}/text`,
  `/api/files/${ID}/withdraw`,
  `/api/files/${ID}/fetches`,
  '/api/nao-existe',
];

const sorted = object => Object.fromEntries(Object.entries(object).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
const describe = value =>
  typeof value === 'function'
    ? { type: 'function', arity: value.length }
    : { type: typeof value, value: JSON.parse(JSON.stringify(value)) };

// Resposta em memória: guarda status, cabeçalhos e corpo.
class Response extends Writable {
  constructor() {
    super();
    this.statusCode = 200;
    this.headers = {};
    this.headersSent = false;
    this.output = '';
  }
  setHeader(key, value) {
    this.headers[key.toLowerCase()] = value;
  }
  getHeader(key) {
    return this.headers[key.toLowerCase()];
  }
  writeHead(status, headers = {}) {
    this.statusCode = status;
    for (const [key, value] of Object.entries(headers)) this.setHeader(key, value);
    this.headersSent = true;
    return this;
  }
  _write(chunk, _encoding, callback) {
    this.output += chunk.toString();
    callback();
  }
}

async function loadTree(rootUrl) {
  const load = path => import(new URL(path, rootUrl).href);
  // Contratos (fonte única dos campos desde a 1.11); uma árvore mais antiga (--root) não os tem.
  const contracts = existsSync(new URL('src/contracts.mjs', rootUrl)) ? load('src/contracts.mjs') : null;
  const [storeModule, httpModule, mcpModule, filesModule, clientModule, contractsModule] = await Promise.all([
    load('src/store.mjs'),
    load('src/http.mjs'),
    load('src/mcp.mjs'),
    load('src/room-file-service.mjs'),
    load('public/client.mjs'),
    contracts,
  ]);
  return {
    storeModule,
    httpModule,
    mcpModule,
    filesModule,
    clientModule,
    contractsModule,
    publicDir: fileURLToPath(new URL('public/', rootUrl)),
    rootUrl,
  };
}

// Base nova com administrador humano de ID fixo e serviço de arquivos num diretório temporário.
async function fixture(tree) {
  const { Store } = tree.storeModule;
  const store = new Store(':memory:', { clock: () => CLOCK, log: null });
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,can_create_rooms,created_at) VALUES('golden-admin','Chefe','human','admin','chefe',1,?)",
    CLOCK,
  );
  const directory = await mkdtemp(join(tmpdir(), 'smartme-golden-'));
  const fileService = await tree.filesModule.createRoomFileService(store, { rootDir: directory });
  store.fileService = fileService;
  const handler = tree.httpModule.createHandler(store, { origin: ORIGIN, publicDir: tree.publicDir, fileService });
  const admin = store.principal('golden-admin');
  let agents = 0,
    observer = null;
  const bearer = () => {
    const made = store.createPrincipal(admin, { name: 'Agente ' + ++agents, provider: 'codex' });
    return { authorization: 'Bearer ' + made.token };
  };
  const session = (principal, csrf) => {
    const created = store.addSession(principal);
    return { cookie: '__Host-smartme_session=' + created.token, ...(csrf ? { 'x-csrf-token': created.csrf } : {}) };
  };
  // Observadora humana (não administradora), criada na primeira vez que é pedida.
  const observerPrincipal = () =>
    (observer ??= store.principal(
      store.createPrincipal(admin, { name: 'Observadora', kind: 'human', username: 'observadora' }, 'hash-fixo')
        .participant.id,
    ));
  const credentials = auth => {
    const origin = auth.startsWith('hostile_') ? HOSTILE : auth.startsWith('same_') ? ORIGIN : null,
      base = origin ? auth.slice(auth.indexOf('_') + 1) : auth;
    const headers =
      base === 'bearer'
        ? bearer()
        : base === 'session' || base === 'session_csrf'
          ? session(admin, base === 'session_csrf')
          : base === 'observer' || base === 'observer_csrf'
            ? session(observerPrincipal(), base === 'observer_csrf')
            : base === 'bearer_session' || base === 'bearer_session_csrf'
              ? { ...bearer(), ...session(admin, base === 'bearer_session_csrf') }
              : {};
    return origin ? { ...headers, origin } : headers;
  };
  return {
    store,
    handler,
    credentials,
    close: async () => {
      store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

// Um pedido. Fluxo (SSE) que segue aberto: registra o status e fecha.
let stderrCount = 0,
  attributedStderr = 0;
async function call(handler, method, path, headers, body) {
  const before = stderrCount;
  const req = new PassThrough();
  const withBody = body !== undefined;
  Object.assign(req, {
    method,
    url: path,
    headers: { ...(withBody ? { 'content-type': 'application/json' } : {}), ...headers },
    socket: { remoteAddress: '127.0.0.1' },
  });
  const res = new Response();
  const handling = handler(req, res);
  req.end(withBody ? JSON.stringify(body) : undefined);
  await handling;
  const stream = !res.writableEnded;
  if (stream) {
    res.destroy();
    await new Promise(resolve => setImmediate(resolve));
  }
  let error;
  if (!stream && res.statusCode >= 400)
    try {
      error = JSON.parse(res.output).error;
    } catch {
      // Corpo sem JSON.
    }
  return {
    status: res.statusCode,
    ...(stream ? { stream: true } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(res.headers.allow !== undefined ? { allow: res.headers.allow } : {}),
    ...(res.headers['www-authenticate'] !== undefined ? { www_authenticate: res.headers['www-authenticate'] } : {}),
    ...(stderrCount > before ? { stderr_lines: stderrCount - before } : {}),
  };
}
const attribute = cell => {
  attributedStderr += cell.stderr_lines ?? 0;
  return cell;
};

// Falhas internas/avisos do handler vão para stderr; durante a coleta, ficam contados aqui.
async function quietly(fn) {
  const original = console.error,
    start = stderrCount,
    attributedStart = attributedStderr;
  console.error = () => stderrCount++;
  try {
    const value = await fn();
    return { value, stderrLines: stderrCount - start, attributed: attributedStderr - attributedStart };
  } finally {
    console.error = original;
  }
}

// http-edges.json: célula como texto curto ("403 | Origem não autorizada.", "200 stream",
// "405 allow=POST | …", "500 stderr=1 | …") e uma linha por rota, para o arquivo caber em
// revisão. A Origin correta não é gravada célula a célula: grava-se só onde ela difere do
// mesmo pedido sem Origin (vazio na base), e a matriz sem Origin já está em http-routes.json.
const encode = cell =>
  [
    cell.status,
    cell.stream ? 'stream' : null,
    cell.allow !== undefined ? 'allow=' + cell.allow : null,
    cell.www_authenticate !== undefined ? 'www-authenticate=' + cell.www_authenticate : null,
    cell.stderr_lines ? 'stderr=' + cell.stderr_lines : null,
  ]
    .filter(part => part !== null)
    .join(' ') + (cell.error !== undefined ? ' | ' + cell.error : '');
const encodeRow = row =>
  Object.fromEntries(Object.entries(row).map(([key, cell]) => [key, key === 'target' ? cell : encode(cell)]));
function edgesFile(edges, rows) {
  const pick = (row, prefix) =>
    Object.fromEntries(
      Object.entries(row)
        .filter(([auth]) => auth.startsWith(prefix))
        .map(([auth, cell]) => [auth.slice(prefix.length), cell]),
    );
  const hostile = {},
    sameDifferences = {};
  for (const [key, row] of Object.entries(edges.origin)) {
    hostile[key] = encodeRow(pick(row, 'hostile_'));
    for (const [auth, cell] of Object.entries(pick(row, 'same_')))
      if (encode(cell) !== encode(rows[key][auth]))
        sameDifferences[key] = { ...sameDifferences[key], [auth]: encode(cell) };
  }
  const sections = {
    observer: edges.observer,
    origin_hostile: hostile,
    origin_same_differences: sameDifferences,
    bearer_cookie: edges.bearer_cookie,
    methods: edges.methods,
    paths: edges.paths,
  };
  const about = {
    origin_hostile: HOSTILE,
    origin_same: ORIGIN,
    sections: {
      observer: 'sessão de observadora humana (sem e com CSRF), 6 métodos',
      origin_hostile: 'Origin hostil: anônimo, bearer e sessão com CSRF, 6 métodos',
      origin_same_differences: 'Origin correta: só células que diferem do pedido sem Origin (http-routes.json)',
      bearer_cookie: 'bearer e cookie de sessão juntos (sem e com CSRF), 6 métodos',
      methods: 'OPTIONS, TRACE e o método inventado GOLDEN, sem corpo, 4 acessos',
      paths: 'variantes do alvo cru (' + Object.keys(PATH_VARIANTS).join(', ') + '), GET e POST, 4 acessos',
    },
    cells: Object.fromEntries(
      Object.entries(sections).map(([name, section]) => [
        name,
        Object.values(section).reduce((n, row) => n + Object.keys(row).filter(key => key !== 'target').length, 0),
      ]),
    ),
  };
  const line = value => JSON.stringify(value);
  const body = Object.entries(sections).map(([name, section]) => {
    const entries = Object.entries(section).map(
      ([key, row]) => `    ${line(key)}: ${line(name.startsWith('origin_') ? row : encodeRow(row))}`,
    );
    return `  ${line(name)}: {${entries.length ? '\n' + entries.join(',\n') + '\n  ' : ''}}`;
  });
  return `{\n  "about": ${JSON.stringify(about, null, 2).replace(/\n/g, '\n  ')},\n${body.join(',\n')}\n}\n`;
}

function storeApi(tree) {
  const { Store } = tree.storeModule;
  const prototype = Object.fromEntries(
    Object.getOwnPropertyNames(Store.prototype)
      .filter(name => name !== 'constructor')
      .map(name => {
        const descriptor = Object.getOwnPropertyDescriptor(Store.prototype, name);
        return [name, typeof descriptor.value === 'function' ? descriptor.value.length : 'accessor'];
      }),
  );
  const exportsOf = module =>
    sorted(
      Object.fromEntries(
        Object.keys(module).map(name => {
          if (name === 'MIGRATIONS')
            return [
              name,
              {
                type: 'object',
                value: module[name].map(step => ({ version: step.version, idempotent: step.idempotent })),
              },
            ];
          return [name, describe(module[name])];
        }),
      ),
    );
  return {
    store_prototype: sorted(prototype),
    store_prototype_count: Object.keys(prototype).length,
    exports: {
      'src/store.mjs': exportsOf(tree.storeModule),
      'src/http.mjs': exportsOf(tree.httpModule),
      'src/mcp.mjs': exportsOf(tree.mcpModule),
    },
  };
}

const bodyFor = method => (['GET', 'HEAD', 'OPTIONS', 'TRACE', 'GOLDEN'].includes(method) ? undefined : {});

// Uma base nova por caminho. Nela, em ordem: a matriz principal, as dimensões extras e a
// assinatura do campo sentinela das sondas de campos (credenciais novas a cada pedido; a
// inversão completa da ordem dá o mesmo ouro).
async function httpRoutes(tree) {
  const rows = {},
    edges = Object.fromEntries([...Object.keys(EDGE_SECTIONS), 'paths'].map(name => [name, {}])),
    signatures = [];
  for (const path of ROUTES) {
    const f = await fixture(tree);
    try {
      const cells = async (method, target, auths) => {
        const out = {};
        for (const auth of auths)
          out[auth] = attribute(await call(f.handler, method, target, f.credentials(auth), bodyFor(method)));
        return out;
      };
      for (const method of METHODS) rows[method + ' ' + path] = await cells(method, path, AUTHS);
      for (const [section, { methods, auths }] of Object.entries(EDGE_SECTIONS))
        for (const method of methods) edges[section][method + ' ' + path] = await cells(method, path, auths);
      for (const [variant, make] of Object.entries(PATH_VARIANTS)) {
        const target = make(path);
        if (target === null) continue;
        for (const method of PATH_METHODS)
          edges.paths[`${variant} ${method} ${path}`] = { target, ...(await cells(method, target, AUTHS)) };
      }
      if (path.startsWith('/api/'))
        for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
          for (const auth of ['bearer', 'session_csrf']) {
            const signature = await call(f.handler, method, path, f.credentials(auth), { [SENTINEL]: 1 });
            if (signature.status === 400 && FIELD_REJECTIONS.has(signature.error))
              signatures.push({ method, path, auth, signature });
          }
    } finally {
      await f.close();
    }
  }
  return { rows, edges, signatures };
}

// Universo de nomes de campo para as sondas: literais em listas de campos do HTTP e do Store
// e as propriedades dos esquemas MCP. Só a gravação o calcula; a comparação usa o gravado.
// Universo das sondas de campos: as listas literais do HTTP, as listas de fields/plain/object do Store
// e dos serviços, os campos de entrada do contrato e as propriedades dos schemas MCP. Os módulos foram
// divididos em pastas (src/http/, src/store/, src/connections/, src/files/) e as listas foram para o
// contrato (allowedKeys): a varredura lê as pastas e o contrato, senão o universo encolheria. Arquivo
// ou pasta ausente (árvore antiga em --root) é ignorado.
function fieldUniverse(tree, mcpTools) {
  const words = new Set();
  const source = file => readFileSync(new URL(file, tree.rootUrl), 'utf8');
  const files = entries =>
    entries.flatMap(entry => {
      const url = new URL(entry, tree.rootUrl);
      if (!existsSync(url)) return [];
      if (!entry.endsWith('/')) return [entry];
      return readdirSync(url)
        .filter(name => name.endsWith('.mjs'))
        .sort()
        .map(name => entry + name);
    });
  const literals = text => (text.match(/'[a-z][a-z0-9_]*'/g) ?? []).map(word => word.slice(1, -1));
  for (const file of files(['src/http.mjs', 'src/http/', 'src/files-http.mjs']))
    for (const list of source(file).match(/\[\s*(?:'[a-z][a-z0-9_]*'\s*,?\s*)+\]/g) ?? [])
      for (const word of literals(list)) words.add(word);
  for (const file of files([
    'src/store.mjs',
    'src/store/',
    'src/principal-connections.mjs',
    'src/connections/',
    'src/room-activity.mjs',
    'src/room-file-service.mjs',
    'src/files/',
  ]))
    for (const list of source(file).match(/(?:fields|plain|object)\([^,()]+,\s*(?:new Set\()?\[[^\]]*\]/g) ?? [])
      for (const word of literals(list.slice(list.indexOf('[')))) words.add(word);
  for (const contract of Object.values(tree.contractsModule?.inputs ?? {}))
    for (const name of Object.keys(contract.fields ?? {})) words.add(name);
  for (const tool of mcpTools) for (const name of Object.keys(tool.inputSchema?.properties ?? {})) words.add(name);
  return [...words].sort();
}

// Universo varrido do código de uma árvore, com as ferramentas MCP dadas (golden.test usa as gravadas).
export async function scanUniverse(rootUrl, mcpTools) {
  return fieldUniverse(await loadTree(rootUrl), mcpTools);
}

// Só as combinações cuja assinatura do sentinela é uma recusa de campo; base nova para cada uma.
async function fieldLists(tree, universe, signatures) {
  const lists = {};
  for (const { method, path, auth, signature } of signatures) {
    const f = await fixture(tree);
    try {
      const headers = f.credentials(auth),
        probe = body => call(f.handler, method, path, headers, body),
        same = out => out.status === signature.status && out.error === signature.error;
      const accepted = [];
      for (const key of universe) {
        let rejected = true;
        for (const value of PROBE_VALUES)
          if (!same(await probe({ [key]: value }))) {
            rejected = false;
            break;
          }
        if (!rejected) accepted.push(key);
      }
      lists[`${method} ${path}`] = { ...lists[`${method} ${path}`], [auth]: { rejection: signature.error, accepted } };
    } finally {
      await f.close();
    }
  }
  return { universe, sentinel: SENTINEL, probe_values: PROBE_VALUES, routes: sorted(lists) };
}

// MCP pelo HTTP real, com credenciais de agente comum, de controle e de escuta: corpo exato. O de
// controle tem ouro próprio (mcp-tools-control.json) desde a 1.13: a F3 filtra a lista pela
// autorização da credencial.
async function mcpRaw(tree) {
  const f = await fixture(tree);
  try {
    const { store } = f,
      admin = store.principal('golden-admin');
    // O agente comum tem a concessão de criar salas: desde a 1.13 o tools/list esconde create_room
    // sem ela, e mcp-tools.json continua sendo a lista completa (o universo de campos sai dela).
    const agent = store.createPrincipal(admin, { name: 'Agente MCP', provider: 'codex' }),
      agentToken = agent.token;
    store.updatePrincipal(admin, agent.participant.id, { can_create_rooms: true });
    const durable = store.createPrincipal(admin, { name: 'Durável MCP', identity_mode: 'durable' }).participant;
    const controlToken = tree.storeModule.secret();
    const request = store.requestConnection(
      controlToken,
      { principal_id: durable.id, session_id: '00000000-0000-4000-8000-000000000001', client_kind: 'codex' },
      '127.0.0.1',
    );
    store.decideConnectionRequest(admin, request.id, { action: 'approve', rooms: [] });
    const listenToken = store.issueListenCredential(store.authenticateToken(controlToken)).token;
    const rpc = async (token, message) => {
      const req = new PassThrough();
      Object.assign(req, {
        method: 'POST',
        url: '/mcp',
        headers: {
          authorization: 'Bearer ' + token,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-protocol-version': '2025-11-25',
        },
        socket: { remoteAddress: '127.0.0.1' },
      });
      const res = new Response();
      const handling = f.handler(req, res);
      req.end(JSON.stringify(message));
      await handling;
      if (res.statusCode !== 200) throw new Error(`MCP ${message.method}: HTTP ${res.statusCode} ${res.output}`);
      return res.output;
    };
    const initialize = await rpc(agentToken, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'golden', version: '1.0.0' } },
    });
    const tools = await rpc(agentToken, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const controlTools = await rpc(controlToken, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const listenTools = await rpc(listenToken, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    return { initialize, tools, controlTools, listenTools };
  } finally {
    await f.close();
  }
}

function clientExports(tree) {
  const module = tree.clientModule;
  return {
    count: Object.keys(module).length,
    exports: sorted(Object.fromEntries(Object.keys(module).map(name => [name, describe(module[name])]))),
  };
}

// Conteúdo de cada arquivo-ouro (string exata). `universe`: o universo gravado no ouro de
// campos; sem ele, é recalculado a partir do código da árvore (só na gravação).
export async function collect(rootUrl, { universe } = {}) {
  const tree = await loadTree(rootUrl);
  const { value, stderrLines, attributed } = await quietly(async () => {
    const mcp = await mcpRaw(tree);
    const http = await httpRoutes(tree),
      fields = await fieldLists(
        tree,
        universe ?? fieldUniverse(tree, JSON.parse(mcp.tools).result.tools),
        http.signatures,
      );
    return {
      'store-api.json': storeApi(tree),
      'http-routes.json': http.rows,
      'http-edges.json': edgesFile(http.edges, http.rows),
      'http-field-lists.json': fields,
      'mcp-initialize.json': mcp.initialize,
      'mcp-tools.json': mcp.tools,
      'mcp-tools-listen.json': mcp.listenTools,
      'mcp-tools-control.json': mcp.controlTools,
      'client-exports.json': clientExports(tree),
    };
  });
  // MCP é byte a byte (corpo exato da resposta); os demais, JSON com 2 espaços e quebra final.
  const files = Object.fromEntries(
    Object.entries(value).map(([name, content]) => [
      name,
      typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n',
    ]),
  );
  // stderrLines: linhas em stderr na coleta inteira; attributed: as que caíram dentro de uma
  // célula da matriz (e estão gravadas no ouro como stderr=n).
  return { files, stderrLines, attributed };
}
