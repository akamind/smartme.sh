#!/usr/bin/env node
// Suíte de conformidade do smartme.sh (1.13, B08): roda cenários declarativos (tests/fixtures/conformance/*.json)
// contra um servidor, por HTTP e /mcp, com a identidade de um arquivo privado. Serve para quem escreve
// um cliente fora do Node conferir o que o servidor promete (request_key repetido, claim_turn, SSE do
// protocolo 2, upload com SHA-256 errado, códigos de erro) e para o npm test rodar o mesmo em loopback.
//
//   node scripts/conformance.mjs --url https://SEU-SMARTME --state-file agente.json \
//     [--peer-state-file outro.json] [--room ID] [--only nome] [--scenarios DIR]
//
// Nenhum token em argumento: a credencial vem só do arquivo de identidade (0600, do usuário, com
// `token` e, se houver, `url` igual a --url). --peer-state-file é uma segunda identidade (quem pede ao
// agente); --room, uma sala de chat livre (open + time_only) onde as duas falam. Cenário que precisa
// do que não foi dado sai como skip. Saída: uma linha JSON por cenário e um resumo, sem corpo de
// mensagem nem credencial. Saída 0 sem falhas, 1 com falha, 64 uso inválido, 78 identidade inválida.
import { readFileSync, readdirSync, openSync, fstatSync, closeSync, constants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const scenariosDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'tests', 'fixtures', 'conformance');
const TOKEN = /^[A-Za-z0-9_-]{43,100}$/;
const REQUEST_ID = /^[0-9a-f]{32}$/;

export class ConformanceError extends Error {
  name = 'ConformanceError';
}
const fail = message => {
  throw new ConformanceError(message);
};

// Origem do servidor: https, ou http só em loopback (o token vai no cabeçalho Authorization).
export function checkUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    fail('--url inválida: use a origem do smartme.sh, como https://smartme.exemplo.com.');
  }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
    fail('--url precisa ser https (http só em loopback).');
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    fail('--url precisa ser só a origem, sem caminho, consulta ou credencial.');
  return url.origin;
}

// Arquivo de identidade: regular, do usuário, sem acesso de grupo/outros, sem seguir symlink.
export function readIdentity(file, origin) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    fail('Arquivo de identidade ilegível.');
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || (process.getuid && info.uid !== process.getuid()) || info.mode & 0o077)
      fail('O arquivo de identidade precisa ser um arquivo regular seu com permissão 0600.');
    let state;
    try {
      state = JSON.parse(readFileSync(fd, 'utf8'));
    } catch {
      fail('Arquivo de identidade inválido.');
    }
    if (!TOKEN.test(state?.token ?? '')) fail('Credencial local inválida.');
    if (state.url !== undefined && state.url !== origin)
      fail('O arquivo de identidade é de outro servidor: a credencial não vai para --url.');
    return state.token;
  } finally {
    closeSync(fd);
  }
}

export function loadScenarios(directory = scenariosDir) {
  return readdirSync(directory)
    .filter(name => name.endsWith('.json'))
    .sort()
    .map(name => ({ file: name, ...JSON.parse(readFileSync(join(directory, name), 'utf8')) }));
}

// ---------- Valores e comparações ----------

// "${x}" vira o valor (com tipo); "a-${x}" vira texto. Variáveis: run, room, subject, peer e as salvas.
function fill(value, vars) {
  if (typeof value === 'string') {
    const whole = value.match(/^\$\{([\w.]+)\}$/);
    if (whole) return lookup(vars, whole[1], true);
    return value.replace(/\$\{([\w.]+)\}/g, (_, name) => String(lookup(vars, name, true)));
  }
  if (Array.isArray(value)) return value.map(item => fill(item, vars));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, vars)]));
  return value;
}
function lookup(object, path, required = false) {
  let current = object;
  for (const key of path.split('.')) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, key)) {
      if (required) fail(`Variável ausente: ${path}.`);
      return undefined;
    }
    current = current[key];
  }
  return current;
}
const typeOf = value =>
  value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isSafeInteger(value) ? 'integer' : typeof value;
// Comparador: literal (igualdade profunda) ou {$type}, {$match}, {$absent}, {$present}, {$gte}, {$lte},
// {$contains: [itens]} (cada item casa um elemento da lista), {$not: comparador}. Objeto literal casa
// por subconjunto: chaves a mais na resposta são permitidas (o contrato cresce sem quebrar clientes).
function matches(actual, expected, path, problems) {
  const at = path || 'valor';
  if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
    const keys = Object.keys(expected);
    if (keys.length === 1 && keys[0].startsWith('$')) {
      const [op] = keys,
        arg = expected[op];
      const ok = {
        $type: () => typeOf(actual) === arg,
        $match: () => typeof actual === 'string' && new RegExp(arg).test(actual),
        $absent: () => actual === undefined,
        $present: () => actual !== undefined,
        $gte: () => typeof actual === 'number' && actual >= arg,
        $lte: () => typeof actual === 'number' && actual <= arg,
        $contains: () =>
          Array.isArray(actual) && arg.every(item => actual.some(element => matches(element, item, '', []))),
        $not: () => !matches(actual, arg, '', []),
      }[op];
      if (!ok) fail(`Comparador desconhecido: ${op}.`);
      if (!ok()) problems.push(`${at}: esperado ${JSON.stringify(expected)}, veio ${describe(actual)}`);
      return problems.length === 0;
    }
    if (!actual || typeof actual !== 'object' || Array.isArray(actual)) {
      problems.push(`${at}: esperado objeto, veio ${describe(actual)}`);
      return false;
    }
    for (const key of keys) matches(actual[key], expected[key], path ? `${path}.${key}` : key, problems);
    return problems.length === 0;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length)
      problems.push(`${at}: esperado lista de ${expected.length}, veio ${describe(actual)}`);
    else expected.forEach((item, i) => matches(actual[i], item, `${at}.${i}`, problems));
    return problems.length === 0;
  }
  if (actual !== expected) problems.push(`${at}: esperado ${JSON.stringify(expected)}, veio ${describe(actual)}`);
  return problems.length === 0;
}
// Só tipo e tamanho: nunca o conteúdo, que pode ser corpo de mensagem.
const describe = value =>
  typeof value === 'string' ? `texto(${value.length})` : value === undefined ? 'ausente' : typeOf(value);
function expectAll(checks) {
  const problems = [];
  for (const [actual, expected, path] of checks) if (expected !== undefined) matches(actual, expected, path, problems);
  if (problems.length) fail(problems.slice(0, 3).join('; '));
}

// ---------- Transporte ----------

function createClient({ origin, tokens, fetchFn }) {
  let rpcId = 0;
  // Invariantes de toda resposta: X-Smartme-Request-Id aleatório e nenhuma credencial ecoada.
  function inspect(response, text) {
    const id = response.headers.get('x-smartme-request-id');
    if (!REQUEST_ID.test(id ?? '')) fail(`Resposta sem X-Smartme-Request-Id válido (HTTP ${response.status}).`);
    for (const token of Object.values(tokens))
      if (token && text.includes(token)) fail('A resposta ecoou uma credencial.');
  }
  const authHeader = auth =>
    auth === 'none'
      ? {}
      : { Authorization: 'Bearer ' + (auth === 'invalid' ? randomBytes(32).toString('base64url') : tokens[auth]) };
  async function http({ method = 'GET', path, auth = 'subject', headers = {}, json, text, signal }) {
    const response = await fetchFn(origin + path, {
      method,
      redirect: 'error',
      signal: signal ?? AbortSignal.timeout(15000),
      headers: {
        ...authHeader(auth),
        ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(text !== undefined ? { 'Content-Type': 'application/octet-stream' } : {}),
        ...headers,
      },
      ...(json !== undefined ? { body: JSON.stringify(json) } : text !== undefined ? { body: text } : {}),
    });
    const body = await response.text();
    inspect(response, body);
    let parsed = null;
    try {
      parsed = body ? JSON.parse(body) : null;
    } catch {
      // corpo não JSON (asset)
    }
    return { status: response.status, headers: Object.fromEntries(response.headers), json: parsed };
  }
  async function rpc(method, params, { as = 'subject', headers = {} } = {}) {
    const id = `conformidade-${++rpcId}`;
    const out = await http({
      method: 'POST',
      path: '/mcp',
      auth: as,
      headers: { Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18', ...headers },
      json: { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) },
    });
    if (out.status !== 200) fail(`${method}: HTTP ${out.status}.`);
    if (out.json?.jsonrpc !== '2.0' || out.json.id !== id) fail(`${method}: envelope JSON-RPC inválido.`);
    return out.json;
  }
  // Quadros SSE (event/id/data) até onFrame devolver true, o fim do fluxo ou o prazo.
  async function stream({ path, as = 'subject', onFrame, timeoutMs = 10000 }) {
    const controller = new AbortController(),
      timer = setTimeout(() => controller.abort(), timeoutMs),
      frames = [];
    try {
      const response = await fetchFn(origin + path, {
        headers: { ...authHeader(as), Accept: 'text/event-stream' },
        signal: controller.signal,
        redirect: 'error',
      });
      inspect(response, '');
      if (response.status !== 200) fail(`SSE: HTTP ${response.status}.`);
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const raw = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const frame = { event: 'message', id: null, data: null };
          for (const line of raw.split('\n')) {
            if (line.startsWith('event: ')) frame.event = line.slice(7);
            else if (line.startsWith('id: ')) frame.id = line.slice(4);
            else if (line.startsWith('data: ')) frame.data = JSON.parse(line.slice(6));
          }
          if (raw.startsWith(':')) continue;
          frames.push(frame);
          for (const token of Object.values(tokens))
            if (token && raw.includes(token)) fail('O fluxo ecoou uma credencial.');
          if (await onFrame(frame)) return frames;
        }
      }
      fail('O fluxo terminou antes do quadro esperado.');
    } catch (error) {
      if (controller.signal.aborted && !(error instanceof ConformanceError))
        fail(`O fluxo não trouxe o quadro esperado em ${timeoutMs} ms.`);
      throw error;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
  return { http, rpc, stream };
}

// ---------- Passos ----------

async function runStep(step, vars, client) {
  if (step.sse) return runStream(step, vars, client);
  const s = fill(step, vars);
  if (s.mcp) {
    const out = await client.rpc('tools/call', { name: s.mcp, arguments: s.args ?? {} }, { as: s.as });
    const result = out.result ?? {};
    if (out.error) fail(`${s.mcp}: erro JSON-RPC ${out.error.code}.`);
    const structured = result.structuredContent;
    if (structured?.error?.code === 'not_implemented') fail(`${s.mcp}: o servidor ainda responde not_implemented.`);
    const expect = s.expect ?? {};
    expectAll([
      [result.isError === true, expect.isError ?? false, 'isError'],
      [structured, expect.result, 'structuredContent'],
      [structured?.error, expect.error, 'error'],
      [result.content?.[0]?.text, expect.text, 'text'],
    ]);
    return structured;
  }
  if (s.rpc) {
    const out = await client.rpc(s.rpc, s.params, { as: s.as, headers: s.headers });
    expectAll([
      [out.result, s.expect?.result, 'result'],
      [out.error, s.expect?.error, 'error'],
    ]);
    return out.result ?? out.error;
  }
  if (s.http) {
    const out = await client.http(s.http);
    expectAll([
      [out.status, s.expect?.status, 'status'],
      [out.headers, s.expect?.headers, 'headers'],
      [out.json, s.expect?.json, 'json'],
    ]);
    return out.json;
  }
  fail('Passo sem tipo (mcp, rpc, http ou sse).');
}
// SSE: abre o fluxo; no quadro `ready_on` (ex.: replay_complete, o fluxo em dia) roda os passos de
// `trigger`, cujas variáveis salvas valem no `until`; termina no primeiro quadro que casa `until`. O
// resultado é {frames, last}, conferido por expect.frames.
async function runStream(step, vars, client) {
  const sse = fill(step.sse, vars),
    readyOn = sse.ready_on ?? null;
  let target = readyOn ? null : fill(step.until, vars);
  const frames = await client.stream({
    path: sse.path,
    as: sse.as,
    timeoutMs: sse.timeout_ms,
    onFrame: async frame => {
      if (!target) {
        if (frame.event !== readyOn) return false;
        for (const inner of step.trigger ?? []) await runSaved(inner, vars, client);
        target = fill(step.until, vars);
        return false;
      }
      return matches(frame, target, '', []);
    },
  });
  expectAll([[frames, fill(step.expect?.frames, vars), 'frames']]);
  return { frames, last: frames.at(-1) };
}
async function runSaved(step, vars, client) {
  const out = await runStep(step, vars, client);
  for (const [name, path] of Object.entries(step.save ?? {})) {
    const value = lookup(out, path);
    if (value === undefined) fail(`Nada para salvar em ${name} (${path}).`);
    vars[name] = value;
  }
  return out;
}

// Roda os cenários; devolve [{scenario, status: pass|fail|skip, todo?, step?, reason?}].
export async function runConformance({ url, token, peerToken = null, room = null, scenarios, fetchFn = fetch }) {
  const origin = checkUrl(url);
  const client = createClient({ origin, tokens: { subject: token, peer: peerToken }, fetchFn });
  const results = [];
  for (const scenario of scenarios) {
    const missing = (scenario.requires ?? []).filter(need =>
      need === 'peer' ? !peerToken : need === 'room' ? !room : true,
    );
    const base = { scenario: scenario.name, ...(scenario.todo ? { todo: scenario.todo } : {}) };
    if (missing.length) {
      results.push({ ...base, status: 'skip', reason: `precisa de ${missing.join(', ')}` });
      continue;
    }
    const vars = { run: randomBytes(6).toString('hex'), room };
    let index = 0;
    try {
      vars.subject = await client
        .rpc('tools/call', { name: 'whoami', arguments: {} })
        .then(out => out.result.structuredContent);
      if (peerToken)
        vars.peer = await client
          .rpc('tools/call', { name: 'whoami', arguments: {} }, { as: 'peer' })
          .then(out => out.result.structuredContent);
      for (const step of scenario.steps) {
        index++;
        await runSaved(step, vars, client);
      }
      results.push({ ...base, status: 'pass' });
    } catch (error) {
      const reason = error instanceof ConformanceError ? error.message : `falha do cliente: ${error?.name ?? 'erro'}`;
      results.push({ ...base, status: 'fail', step: index, reason });
    }
  }
  return results;
}

// ---------- CLI ----------

async function main(argv) {
  let options;
  try {
    ({ values: options } = parseArgs({
      args: argv,
      options: {
        url: { type: 'string' },
        'state-file': { type: 'string' },
        'peer-state-file': { type: 'string' },
        room: { type: 'string' },
        only: { type: 'string', multiple: true },
        scenarios: { type: 'string' },
        help: { type: 'boolean' },
      },
      strict: true,
    }));
  } catch (error) {
    console.error(error.message);
    return 64;
  }
  if (options.help) {
    console.log(
      'Uso: node scripts/conformance.mjs --url ORIGEM --state-file ARQUIVO [--peer-state-file ARQUIVO] [--room ID] [--only NOME]',
    );
    return 0;
  }
  if (!options.url || !options['state-file']) {
    console.error('Informe --url e --state-file (a credencial só vem do arquivo de identidade).');
    return 64;
  }
  let origin, token, peerToken, scenarios;
  try {
    origin = checkUrl(options.url);
  } catch (error) {
    console.error(error.message);
    return 64;
  }
  try {
    token = readIdentity(resolve(options['state-file']), origin);
    peerToken = options['peer-state-file'] ? readIdentity(resolve(options['peer-state-file']), origin) : null;
  } catch (error) {
    if (!(error instanceof ConformanceError)) throw error;
    console.error(error.message);
    return 78;
  }
  scenarios = loadScenarios(options.scenarios ? resolve(options.scenarios) : scenariosDir);
  if (options.only) scenarios = scenarios.filter(scenario => options.only.includes(scenario.name));
  const results = await runConformance({ url: origin, token, peerToken, room: options.room ?? null, scenarios });
  for (const result of results) console.log(JSON.stringify(result));
  const count = status => results.filter(result => result.status === status && !result.todo).length;
  const summary = {
    summary: true,
    pass: count('pass'),
    fail: count('fail'),
    skip: count('skip'),
    todo: results.filter(result => result.todo).length,
  };
  console.log(JSON.stringify(summary));
  return summary.fail ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  process.exitCode = await main(process.argv.slice(2));
