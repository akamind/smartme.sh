// deploy/nginx.conf (1.13.1): o 502 do socket sem resposta vira o 503 draining do próprio smartme.sh, e só o
// /mcp tem limite por IP (limit_req, 429 JSON). Estático: o vhost rendido, lido como árvore de
// diretivas, contra a resposta de drenagem de src/http.mjs. Real: uma instância temporária do nginx em
// loopback (prefixo, pid, logs e temporários num diretório próprio, processo único), pulado sem nginx
// no PATH; nada do nginx do host é lido, testado ou recarregado.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mcpLimitDefaults, render, resolveVariables, RenderError } from '../deploy/render.mjs';
import { errorCodes } from '../src/contracts.mjs';
import { createHandler } from '../src/http.mjs';
import { Store } from '../src/store.mjs';

const origin = 'https://smartme.example.test';
// Valores sintéticos, como em ops-render (nenhum existe neste host).
const synthetic = {
  SMARTME_ROOT: '/home/smartme-teste',
  SMARTME_ORIGIN: origin,
  SMARTME_LISTEN: '[::1]:8443',
  SMARTME_TLS_CERT: '/etc/ssl/smartme/fullchain.pem',
  SMARTME_TLS_KEY: '/etc/ssl/smartme/privkey.pem',
  SMARTME_USER: 'smartme-svc',
  SMARTME_GROUP: 'www-data',
  SMARTME_PROXY_GROUP: 'nginx',
  SMARTME_NODE: process.execPath,
  SMARTME_BACKUP_DIR: '/var/backups/smartme-teste',
  SMARTME_WORKERS: 'claude,codex',
  SMARTME_AGENT_USER: 'smartme-worker',
  SMARTME_AGENT_GROUP: 'smartme-worker',
  SMARTME_AGENT_HOME: '/home/smartme-worker',
};
const renderNginx = (values = {}) =>
  render(resolveVariables({ ...synthetic, ...values }), { names: ['nginx.conf'] })['nginx.conf'];

// Árvore de diretivas: [{ name, args, children? }]. Aspas (com o conteúdo como argumento) e
// comentários tratados, para que o "{" de um corpo JSON não abra bloco.
function parseNginx(text) {
  const tokens = [];
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (/\s/.test(c)) i++;
    else if (c === '#') while (i < text.length && text[i] !== '\n') i++;
    else if ('{};'.includes(c)) tokens.push({ punct: text[i++] });
    else if (c === "'" || c === '"') {
      let j = i + 1,
        word = '';
      while (j < text.length && text[j] !== c) word += text[j] === '\\' ? text[(j += 2) - 1] : text[j++];
      assert(j < text.length, 'aspas sem fim');
      tokens.push({ word });
      i = j + 1;
    } else {
      let j = i;
      while (j < text.length && !/[\s{};'"]/.test(text[j])) j++;
      tokens.push({ word: text.slice(i, j) });
      i = j;
    }
  }
  let pos = 0;
  const block = () => {
    const items = [];
    while (pos < tokens.length && tokens[pos].punct !== '}') {
      const words = [];
      while (tokens[pos]?.word !== undefined) words.push(tokens[pos++].word);
      const end = tokens[pos++]?.punct;
      assert(end === ';' || end === '{', `diretiva sem fim: ${words.join(' ')}`);
      const item = { name: words[0], args: words.slice(1) };
      if (end === '{') {
        item.children = block();
        assert.equal(tokens[pos++]?.punct, '}', `bloco sem fim: ${words.join(' ')}`);
      }
      items.push(item);
    }
    return items;
  };
  const tree = block();
  assert.equal(pos, tokens.length, '"}" sobrando');
  return tree;
}
const named = (items, name) => items.filter(item => item.name === name);
const flatten = items => items.flatMap(item => [item, ...flatten(item.children ?? [])]);
const plain = items => items.map(({ name, args }) => ({ name, args }));
function vhost(text = renderNginx()) {
  const tree = parseNginx(text);
  const main = named(tree, 'server').find(server => named(server.children, 'listen')[0].args.includes('ssl'));
  const locations = Object.fromEntries(named(main.children, 'location').map(item => [item.args.join(' '), item]));
  return { tree, main, locations };
}

const hstsOf = server =>
  named(server.children, 'add_header').find(item => item.args[0] === 'Strict-Transport-Security');
const errorPage = (server, status) => named(server.children, 'error_page').find(item => item.args[0] === status)?.args;
const headersOf = items =>
  Object.fromEntries(named(items, 'add_header').map(item => [item.args[0].toLowerCase(), item.args.slice(1)]));

// Resposta de drenagem do próprio servidor (src/http.mjs com store.draining): status, cabeçalhos e corpo.
async function smartmeDrainResponse() {
  const store = new Store(':memory:', { log: null });
  store.draining = true;
  const server = createHttpServer(createHandler(store, { origin }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/healthz`);
    return { status: response.status, headers: response.headers, body: await response.text() };
  } finally {
    server.closeAllConnections();
    server.close();
    store.close();
  }
}

test('nginx.conf: 502 sem conexão vira o 503 draining de src/http.mjs, com HSTS, em todas as locations', async () => {
  const { main, locations } = vhost();
  const hsts = hstsOf(main);
  assert.deepEqual(hsts.args, ['Strict-Transport-Security', 'max-age=31536000', 'always']);
  // No server, herdado por todas as locations: nenhuma define error_page própria nem intercepta o smartme.sh.
  assert.deepEqual(errorPage(main, '502'), ['502', '=', '@smartme_down']);
  for (const location of Object.values(locations))
    for (const forbidden of ['error_page', 'proxy_intercept_errors', 'recursive_error_pages'])
      assert.deepEqual(named(flatten(location.children), forbidden), [], `${location.args.join(' ')}: ${forbidden}`);
  const drain = await smartmeDrainResponse();
  assert.equal(drain.status, 503);
  // @smartme_down: sem conexão com o socket, a resposta da drenagem; conectado e perdido, o 502 fica.
  const down = locations['@smartme_down'].children;
  assert.deepEqual(named(down, 'types')[0].children, [], 'types {}: qualquer extensão');
  assert.deepEqual(named(down, 'default_type')[0].args, [drain.headers.get('content-type')]);
  const [unreachable] = named(down, 'if');
  assert.deepEqual(unreachable.args, ['($upstream_connect_time', '=', '-', ')']);
  const [refusal] = named(unreachable.children, 'return');
  assert.equal(refusal.args[0], '503');
  assert.equal(refusal.args[1], drain.body, 'o mesmo corpo da drenagem do servidor');
  assert.deepEqual(JSON.parse(refusal.args[1]), { error: JSON.parse(drain.body).error, code: 'draining' });
  assert.deepEqual(headersOf(unreachable.children), {
    'strict-transport-security': hsts.args.slice(1),
    'retry-after': [drain.headers.get('retry-after'), 'always'],
    'cache-control': [drain.headers.get('cache-control'), 'always'],
    'x-content-type-options': [drain.headers.get('x-content-type-options'), 'always'],
  });
  assert.equal(drain.headers.get('retry-after'), '5');
  assert.deepEqual(plain(named(down, 'return')), [{ name: 'return', args: ['502'] }]);
});

test('nginx.conf: limit_req_zone no nível http, limite só na location = /mcp e 429 rate_limited em JSON', () => {
  const { tree, main, locations } = vhost();
  // Antes de qualquer server: o arquivo é incluído dentro do bloco http do nginx.conf principal.
  assert.deepEqual(
    tree.map(item => item.name),
    ['limit_req_zone', 'server', 'server'],
  );
  assert.deepEqual(tree[0].args, ['$realip_remote_addr', 'zone=smartme_mcp:1m', 'rate=100r/s']);
  assert.deepEqual(Object.keys(locations), [
    '~ ^/api/files/uploads/[a-zA-Z0-9-]+/content$',
    '= /mcp',
    '/',
    '@smartme_down',
    '@smartme_rate_limited',
  ]);
  const mcp = locations['= /mcp'].children;
  assert.deepEqual(plain(mcp.filter(item => item.name.startsWith('limit_req'))), [
    { name: 'limit_req', args: ['zone=smartme_mcp', 'burst=400', 'nodelay'] },
    { name: 'limit_req_status', args: ['429'] },
  ]);
  assert.deepEqual(
    plain(mcp.filter(item => !item.name.startsWith('limit_req'))),
    plain(locations['/'].children),
    'o /mcp usa o mesmo proxy da location /',
  );
  // Nenhuma outra location (SSE, painel, API, arquivos) nem o server levam limite.
  assert.deepEqual(named(main.children, 'limit_req'), []);
  assert.equal(flatten(tree).filter(item => item.name === 'limit_req').length, 1);
  const custom = vhost(renderNginx({ SMARTME_MCP_RATE: '7', SMARTME_MCP_BURST: '9' }));
  assert.deepEqual(custom.tree[0].args, ['$realip_remote_addr', 'zone=smartme_mcp:1m', 'rate=7r/s']);
  assert.deepEqual(named(custom.locations['= /mcp'].children, 'limit_req')[0].args, [
    'zone=smartme_mcp',
    'burst=9',
    'nodelay',
  ]);
  // 429 do limite: no server, como o 502; corpo rate_limited com retry_after_ms e Retry-After coerentes.
  assert.deepEqual(errorPage(main, '429'), ['429', '=', '@smartme_rate_limited']);
  assert.deepEqual(
    named(main.children, 'error_page').map(item => item.args[0]),
    ['502', '429'],
  );
  const limited = locations['@smartme_rate_limited'].children;
  assert.deepEqual(named(limited, 'types')[0].children, []);
  assert.deepEqual(named(limited, 'default_type')[0].args, ['application/json; charset=utf-8']);
  const [answer] = named(limited, 'return');
  assert.equal(answer.args[0], String(errorCodes.rate_limited));
  const body = JSON.parse(answer.args[1]);
  assert.deepEqual(Object.keys(body), ['error', 'code', 'retry_after_ms']);
  assert.equal(body.code, 'rate_limited');
  assert.equal(body.retry_after_ms, 1000);
  assert.match(body.error, /\S/);
  const headers = headersOf(limited);
  assert.deepEqual(headers['strict-transport-security'], hstsOf(main).args.slice(1));
  assert.deepEqual(headers['retry-after'], [String(body.retry_after_ms / 1000), 'always']);
  assert.deepEqual(headers['cache-control'], ['no-store', 'always']);
});

test('INSTALL.md traz o modelo deploy/nginx.conf como ele é', () => {
  // Na árvore exportada, docs/github/INSTALL.md vira INSTALL.md.
  const root = new URL('../', import.meta.url);
  const text = readFileSync(
    new URL(existsSync(new URL('docs/github', root)) ? 'docs/github/INSTALL.md' : 'INSTALL.md', root),
    'utf8',
  );
  const start = text.indexOf('```nginx\n') + '```nginx\n'.length;
  assert(start > '```nginx\n'.length, 'bloco nginx no INSTALL.md');
  assert.equal(text.slice(start, text.indexOf('```', start)), readFileSync(new URL('deploy/nginx.conf', root), 'utf8'));
});

test('render: SMARTME_MCP_RATE e SMARTME_MCP_BURST com padrão, intervalo e só dígitos', () => {
  const vars = resolveVariables(synthetic);
  assert.deepEqual([vars.SMARTME_MCP_RATE, vars.SMARTME_MCP_BURST], [mcpLimitDefaults.rate, mcpLimitDefaults.burst]);
  assert.deepEqual(mcpLimitDefaults, { rate: '100', burst: '400' });
  for (const [key, value] of [
    ['SMARTME_MCP_RATE', '1'],
    ['SMARTME_MCP_RATE', '10000'],
    ['SMARTME_MCP_BURST', '1'],
    ['SMARTME_MCP_BURST', '100000'],
  ])
    assert.equal(resolveVariables({ ...synthetic, [key]: value })[key], value, `${key}=${value}`);
  const refused = {
    SMARTME_MCP_RATE: ['0', '01', '-1', '1.5', '10r/s', '1e3', '+5', '0x10', '10001', '５', '5;', '$x', '{5}'],
    SMARTME_MCP_BURST: ['0', '007', '100001', '1 0', 'nodelay', '5;return', '９'],
  };
  for (const [key, values] of Object.entries(refused))
    for (const value of values)
      assert.throws(
        () => resolveVariables({ ...synthetic, [key]: value }),
        error =>
          error instanceof RenderError &&
          error.message.includes(
            `${key}=${value}: precisa ser um inteiro de 1 a ${key === 'SMARTME_MCP_RATE' ? 10000 : 100000}`,
          ),
        `${key}=${value}`,
      );
});

// ── Instância real do nginx em loopback ────────────────────────────────────────────────────────────

// Versão do nginx no PATH, ou null. O modelo usa "http2 on" (1.25.1 ou mais recente).
function nginxVersion() {
  const out = spawnSync('nginx', ['-v'], { encoding: 'utf8' });
  const found = out.status === 0 && `${out.stderr}${out.stdout}`.match(/nginx\/(\d+)\.(\d+)\.(\d+)/);
  return found ? found.slice(1).map(Number) : null;
}
const atLeast = (version, minimum) => {
  for (let i = 0; i < minimum.length; i++) if (version[i] !== minimum[i]) return version[i] > minimum[i];
  return true;
};
const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitForPort(port, child, stderr) {
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) throw new Error(`o nginx saiu com ${child.exitCode}: ${stderr()}`);
    const open = await new Promise(resolve => {
      const socket = connect(port, '127.0.0.1', () => (socket.destroy(), resolve(true)));
      socket.once('error', () => resolve(false));
    });
    if (open) return;
    await sleep(50);
  }
  throw new Error(`o nginx não escutou em 127.0.0.1:${port}: ${stderr()}`);
}

// Pedido HTTPS ao nginx de teste. `from` escolhe o endereço de origem (127.0.0.x), que é a chave do
// limite; `firstFrame` lê um fluxo SSE até o primeiro quadro e fecha.
function call(port, path, { method = 'GET', headers = {}, body, from = '127.0.0.1', firstFrame = false } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: body === undefined ? headers : { 'Content-Length': Buffer.byteLength(body), ...headers },
        localAddress: from,
        servername: 'smartme.example.test',
        rejectUnauthorized: false,
        agent: false,
      },
      res => {
        let text = '';
        const done = () => resolve({ status: res.statusCode, headers: res.headers, body: text });
        res.setEncoding('utf8');
        res.on('data', chunk => {
          text += chunk;
          if (firstFrame && text.includes('\n\n')) {
            done();
            req.destroy();
          }
        });
        res.on('error', () => {});
        res.on('end', done);
      },
    );
    req.on('error', reject);
    req.setTimeout(10000, () => req.destroy(new Error(`prazo: ${method} ${path}`)));
    req.end(body);
  });
}
const mcpCall = (port, token, name, options = {}) =>
  call(port, options.path ?? '/mcp', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...options.headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }),
    from: options.from,
  });

test(
  'nginx real em loopback: 503 draining sem socket, tráfego e SSE passam, rajada no /mcp recebe 429',
  { timeout: 60000 },
  async t => {
    const version = nginxVersion();
    if (!version) return t.skip('sem nginx no PATH');
    if (!atLeast(version, [1, 25, 1])) return t.skip(`nginx ${version.join('.')} sem "http2 on" (1.25.1+)`);
    // O diretório é o SMARTME_ROOT: o socket (<root>/run/smartme.sock) cabe no sun_path só com caminho curto.
    const dir = mkdtempSync(join(tmpdir(), 'smartme-ngx-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const socket = join(dir, 'run/smartme.sock');
    if (Buffer.byteLength(socket) > 107) return t.skip(`TMPDIR longo demais para um socket Unix (${socket})`);
    for (const sub of ['run', 'logs', 'temp']) mkdirSync(join(dir, sub));
    const cert = join(dir, 'cert.pem'),
      key = join(dir, 'key.pem');
    const openssl = spawnSync(
      'openssl',
      ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1'].concat([
        '-subj',
        '/CN=smartme.example.test',
        '-keyout',
        key,
        '-out',
        cert,
      ]),
      { encoding: 'utf8' },
    );
    if (openssl.error) return t.skip('sem openssl para o certificado autoassinado');
    assert.equal(openssl.status, 0, openssl.stderr);
    const [port, httpPort] = [await freePort(), await freePort()];
    // Limite pequeno para a rajada: 1 pedido por segundo, rajada de 2.
    const rendered = renderNginx({
      SMARTME_ROOT: dir,
      SMARTME_LISTEN: `127.0.0.1:${port}`,
      SMARTME_LISTEN_HTTP: `127.0.0.1:${httpPort}`,
      SMARTME_TLS_CERT: cert,
      SMARTME_TLS_KEY: key,
      SMARTME_SSL_CIPHERS: 'HIGH:!aNULL',
      SMARTME_MCP_RATE: '1',
      SMARTME_MCP_BURST: '2',
    });
    // Só os logs do vhost mudam de lugar (o modelo grava em /var/log/nginx).
    const logs = rendered.split('/var/log/nginx/');
    assert.equal(logs.length, 3, 'access_log e error_log do vhost');
    writeFileSync(join(dir, 'smartme.conf'), logs.join(`${dir}/logs/`));
    // Processo único (sem master nem troca de usuário): o SIGKILL do t.after não deixa workers órfãos.
    const conf = join(dir, 'nginx.conf');
    writeFileSync(
      conf,
      [
        'daemon off;',
        'master_process off;',
        `pid ${dir}/nginx.pid;`,
        `error_log ${dir}/logs/error.log;`,
        'events { worker_connections 128; }',
        'http {',
        ...['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'].map(kind => `  ${kind}_temp_path ${dir}/temp/${kind};`),
        `  access_log ${dir}/logs/access.log;`,
        `  include ${dir}/smartme.conf;`,
        '}',
        '',
      ].join('\n'),
    );
    const args = ['-e', join(dir, 'logs/error.log'), '-p', dir, '-c', conf];
    const check = spawnSync('nginx', [...args, '-t'], { encoding: 'utf8' });
    assert.equal(check.status, 0, `nginx -t: ${check.stderr}`);
    const nginx = spawn('nginx', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let nginxErr = '';
    nginx.stderr.on('data', chunk => (nginxErr += chunk));
    t.after(() => nginx.exitCode === null && nginx.kill('SIGKILL'));
    await waitForPort(port, nginx, () => nginxErr);

    const drain = await smartmeDrainResponse();
    const assertDraining = (response, label, head = false) => {
      assert.equal(response.status, 503, label);
      assert.equal(response.headers['retry-after'], '5', label);
      assert.equal(response.headers['content-type'], 'application/json; charset=utf-8', label);
      assert.equal(response.headers['strict-transport-security'], 'max-age=31536000', label);
      assert.equal(response.headers['cache-control'], 'no-store', label);
      assert.equal(response.body, head ? '' : drain.body, label);
    };
    // 1. Socket ausente (serviço parado ou na poda inicial): 503 draining em todas as locations.
    assertDraining(await call(port, '/'), 'GET /');
    assertDraining(await call(port, '/api/whoami'), 'GET /api/whoami');
    assertDraining(await call(port, '/app.js'), 'GET /app.js (extensão não muda o tipo)');
    assertDraining(await call(port, '/api/agent/events'), 'GET /api/agent/events');
    assertDraining(await mcpCall(port, 'x'.repeat(40), 'whoami'), 'POST /mcp');
    assertDraining(
      await call(port, '/api/files/uploads/abc-123/content', { method: 'PUT', body: Buffer.alloc(100000) }),
      'PUT de bytes do upload',
    );
    assertDraining(await call(port, '/', { method: 'HEAD' }), 'HEAD /', true);
    // Socket que ficou de um processo morto (SIGKILL): conexão recusada, também 503.
    spawnSync(process.execPath, [
      '-e',
      "require('node:net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))",
      socket,
    ]);
    assertDraining(await call(port, '/api/whoami'), 'socket órfão');
    rmSync(socket, { force: true });
    // Conexão aceita e perdida no meio: o pedido pode ter chegado, e o 502 fica (sem Retry-After).
    const dropper = createNetServer(connection => connection.once('data', () => connection.destroy()));
    await new Promise(resolve => dropper.listen(socket, resolve));
    const dropped = await call(port, '/api/whoami');
    await new Promise(resolve => dropper.close(resolve));
    rmSync(socket, { force: true });
    assert.equal(dropped.status, 502);
    assert.match(dropped.headers['content-type'], /^text\/html/);
    assert.equal(dropped.headers['retry-after'], undefined);
    assert.equal(dropped.headers['strict-transport-security'], 'max-age=31536000');

    // 2. Servidor smartme.sh de teste no socket.
    const store = new Store(':memory:', { log: null });
    store.run(
      "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Admin','human','admin','admin',?)",
      Date.now(),
    );
    const agent = store.createPrincipal(store.principal('admin'), { name: 'Agente', provider: 'external' });
    const server = createHttpServer(createHandler(store, { origin, trustUnixProxy: true }));
    await new Promise(resolve => server.listen(socket, resolve));
    const stopSmartme = () => {
      server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    };
    t.after(async () => {
      if (server.listening) await stopSmartme();
      store.close();
    });
    const health = await call(port, '/healthz');
    assert.equal(health.status, 200);
    assert.match(health.headers['x-smartme-request-id'] ?? '', /\S/, 'resposta do smartme.sh');
    const whoami = await mcpCall(port, agent.token, 'whoami');
    assert.equal(whoami.status, 200, whoami.body);
    assert.equal(JSON.parse(whoami.body).result.structuredContent.name, 'Agente');
    const sse = await call(port, '/api/agent/events', {
      headers: { Authorization: `Bearer ${agent.token}` },
      firstFrame: true,
    });
    assert.equal(sse.status, 200);
    assert.match(sse.headers['content-type'], /^text\/event-stream/);
    assert.match(sse.body, /^retry: 3000\n\n/);
    // O 429 do próprio smartme.sh (limite de login) passa como veio: o error_page só troca o que o nginx gera.
    let login;
    for (let i = 0; i < 8 && login?.status !== 429; i++)
      login = await call(port, '/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'ninguem', password: 'senha-errada' }),
      });
    assert.equal(login.status, 429);
    assert.match(login.headers['x-smartme-request-id'] ?? '', /\S/, '429 do smartme.sh');
    assert.equal(login.headers['retry-after'], '60');
    assert.notEqual(JSON.parse(login.body).code, 'rate_limited');

    // 3. Rajada no /mcp a partir de outro endereço (chave nova): 1 + rajada de 2 passam, o resto 429.
    const started = Date.now();
    const burst = await Promise.all(
      Array.from({ length: 20 }, () => mcpCall(port, agent.token, 'whoami', { from: '127.0.0.2' })),
    );
    const allowance = 3 + Math.ceil((Date.now() - started) / 1000);
    const passed = burst.filter(response => response.status === 200),
      limited = burst.filter(response => response.status === 429);
    assert.equal(passed.length + limited.length, burst.length, JSON.stringify(burst.map(r => r.status)));
    assert(passed.length >= 1 && passed.length <= allowance, `passaram ${passed.length} (até ${allowance})`);
    for (const response of limited) {
      assert.deepEqual(JSON.parse(response.body), {
        error: 'Muitas solicitações ao MCP a partir deste endereço. Tente de novo em instantes.',
        code: 'rate_limited',
        retry_after_ms: 1000,
      });
      assert.equal(response.headers['retry-after'], '1');
      assert.equal(response.headers['content-type'], 'application/json; charset=utf-8');
      assert.equal(response.headers['strict-transport-security'], 'max-age=31536000');
    }
    // Com o /mcp esgotado nesse endereço, SSE e o resto passam.
    const sseAfter = await call(port, '/api/agent/events', {
      headers: { Authorization: `Bearer ${agent.token}` },
      from: '127.0.0.2',
      firstFrame: true,
    });
    assert.equal(sseAfter.status, 200);
    for (const response of await Promise.all(
      Array.from({ length: 6 }, () => call(port, '/healthz', { from: '127.0.0.2' })),
    ))
      assert.equal(response.status, 200);
    // A chave é o endereço da conexão: X-Forwarded-For e X-Real-IP do visitante não abrem outra cota.
    const spoofed = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        mcpCall(port, agent.token, 'whoami', {
          from: '127.0.0.3',
          headers: { 'X-Forwarded-For': `198.51.100.${i}`, 'X-Real-IP': `203.0.113.${i}` },
        }),
      ),
    );
    assert(spoofed.filter(response => response.status === 429).length >= 12 - 3 - 1, 'cabeçalho não muda a chave');
    // Caminho que o nginx não casa com a location = /mcp (a barra invertida é um caractere comum para
    // ele), mas que a URL leria como /mcp: o smartme.sh recusa com 400, e a rajada não chega ao MCP.
    for (const path of ['/.\\mcp', '/x\\..\\mcp', '/%2E%2e\\mcp', '/.\\mcp?a=1']) {
      const statuses = (
        await Promise.all(
          Array.from({ length: 20 }, () => mcpCall(port, agent.token, 'whoami', { from: '127.0.0.4', path })),
        )
      ).map(response => response.status);
      assert(
        statuses.every(code => code === 400 || code === 429),
        `${path}: ${JSON.stringify(statuses)}`,
      );
    }

    // 4. Drenagem do próprio smartme.sh passa como veio, com o mesmo corpo do nginx; depois do close, 503 do nginx.
    store.draining = true;
    const draining = await call(port, '/healthz');
    assert.equal(draining.status, 503);
    assert.match(draining.headers['x-smartme-request-id'] ?? '', /\S/, 'veio do smartme.sh');
    assert.equal(draining.body, drain.body);
    await stopSmartme();
    assertDraining(await call(port, '/healthz'), 'depois do close');
    nginx.kill('SIGTERM');
    await once(nginx, 'exit');
  },
);
