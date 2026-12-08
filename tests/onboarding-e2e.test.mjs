// B08 (1.13, F7): onboarding de ponta a ponta, caminho p2. Três clientes se cadastram pelo CLI real sem
// terminal (setup --no-wait --json), o administrador confere o código e aprova pelo painel (HTTP com
// sessão e CSRF), cada cliente retoma a mesma identidade, uma pergunta com menção chega sozinha a cada
// receptor (Codex com App Server falso, Claude pela ponte STDIO com canal, externo por watch-inbox),
// cada um responde pelo MCP, e parar e retomar os receptores não reentrega nada.
//
// Determinismo: servidor real em loopback (createHandler; o conector fala https://ORIGEM e o fetch
// troca a origem pelo loopback), relógio do Store e dos receptores fixo e injetado, esperas de
// reconexão injetadas, e toda sincronização por evento observado (chamada ao App Server falso, aviso
// no STDIO, referência gravada, fluxo SSE aberto), nunca por tempo. O prazo de cada espera só
// existe para o teste falhar com a explicação em vez de pendurar. O servidor da 1.13 anuncia o diário
// (p3) e os receptores entram nele: o caminho p2 tira o diário do manifesto lido pelos receptores
// (como um servidor sem diário), e o cenário do diário roda com o manifesto real.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import timers from 'node:timers';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import {
  requestJson,
  callTool,
  readState,
  watchCodex,
  serve,
  watchExternalInbox,
  writeInboxReference,
} from '../public/client.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)),
  ORIGIN = 'https://smartme-e2e.example.test',
  THREAD = 'thread-e2e-1';

// Defesa: o npm test roda os arquivos no mesmo processo (--test-isolation=none), e um arquivo que deixe
// setInterval/clearInterval globais trocados por mocks (dois t.mock.method do mesmo global restaurados
// na ordem errada; corrigido na origem em activity-http e agent-events-replay, que conferem isso no
// fim) para o tick do SSE do servidor. Durante o teste valem os temporizadores do node:timers; o
// servidor fecha no t.after (ainda com eles, então os intervalos reais são limpos) e o estado global
// volta ao que era.
function realIntervals(t) {
  if (globalThis.setInterval !== timers.setInterval) t.mock.method(globalThis, 'setInterval', timers.setInterval);
  if (globalThis.clearInterval !== timers.clearInterval)
    t.mock.method(globalThis, 'clearInterval', timers.clearInterval);
}

// ledger: false tira o diário do manifesto que os receptores leem (servidor sem diário, caminho p2).
async function harness(t, { ledger = true } = {}) {
  realIntervals(t);
  const dir = mkdtempSync(join(tmpdir(), 'smartme-onboarding-e2e-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Um relógio só: o do Store, injetado nos receptores que o aceitam (fila e canal). O do Codex usa
  // Date.now na elegibilidade, então o relógio é o real; nada no teste vence (sala de 3 h, sessão de
  // 12 h, nenhuma licença assumida).
  const clock = () => Date.now(),
    now = clock();
  const store = new Store(':memory:', { clock });
  store.run("INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Chefe','human','admin',?)", now);
  const admin = store.principal('admin');
  const server = createServer(
    createHandler(store, {
      origin: ORIGIN,
      publicDir: join(root, 'public'),
      secureCookies: false,
      agentEventsTickMs: 20,
    }),
  );
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const loopback = `http://127.0.0.1:${server.address().port}`;
  // Tudo que acontece nos receptores avisa o barramento; until() reavalia a cada aviso.
  const bus = new EventEmitter();
  bus.setMaxListeners(0);
  const changed = () => bus.emit('change');
  const streams = new Set();
  // fetch do conector: mesma origem https, servidor em loopback. Fluxos SSE abertos contam por dono.
  const fetchFor =
    (owner = null) =>
    async (input, init) => {
      const response = await fetch(String(input).replace(ORIGIN, loopback), init);
      if (owner && String(input).includes('/api/agent/events') && response.status === 200) {
        owner.opened++;
        changed();
      }
      if (ledger || new URL(String(input)).pathname !== '/.well-known/smartme.json') return response;
      const manifest = await response.json();
      manifest.notifications.delivery_ledger_implemented = false;
      return new Response(JSON.stringify(manifest), { status: response.status, headers: response.headers });
    };
  const request = (state, path, options = {}) => requestJson(state, path, { ...options, fetchFn: fetchFor() });
  // Espera por evento: reavalia a condição a cada aviso do barramento. O prazo só existe para falhar
  // com diagnóstico (metadados dos receptores, sem corpo nem credencial) em vez de pendurar.
  function until(check, what, guardMs = 20000) {
    const first = check();
    if (first) return Promise.resolve(first);
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        bus.off('change', onChange);
      };
      const onChange = () => {
        let value;
        try {
          value = check();
        } catch (error) {
          cleanup();
          reject(error);
          return;
        }
        if (value) {
          cleanup();
          resolve(value);
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(
          new assert.AssertionError({
            message: `sem ${what}; últimos eventos: ${JSON.stringify(logs.slice(-12))}; esperas: ${waits}`,
          }),
        );
      }, guardMs);
      bus.on('change', onChange);
    });
  }
  const waits = [],
    logs = [];
  // Espera de reconexão injetada: registra e cede a vez (ou termina no abort); nenhum relógio real.
  const wait = (ms, signal) => {
    waits.push(ms);
    return signal?.aborted ? Promise.resolve() : new Promise(resolve => setImmediate(resolve));
  };
  const untilAbort = (_ms, signal) =>
    signal?.aborted
      ? Promise.resolve()
      : new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true }));
  t.after(async () => {
    for (const stop of streams) await stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });

  // Painel do administrador: sessão + CSRF, como o navegador.
  const session = store.addSession(admin);
  async function panel(method, path, body) {
    const response = await fetch(loopback + path, {
      method,
      headers: {
        Cookie: `smartme_session=${session.token}`,
        'X-CSRF-Token': session.csrf,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const json = await response.json();
    assert(response.ok, `${method} ${path}: HTTP ${response.status} ${json.error}`);
    return json;
  }

  // CLI real em outro processo, sem terminal (stdin fechado), sem codex/claude no PATH; a pré-carga
  // só troca a origem pelo loopback no fetch global.
  const bin = join(dir, 'bin'),
    preload = join(dir, 'loopback.mjs');
  mkdirSync(bin);
  writeFileSync(
    preload,
    `const real = globalThis.fetch;
globalThis.fetch = (input, init) => real(String(input).replace(${JSON.stringify(ORIGIN)}, ${JSON.stringify(loopback)}), init);\n`,
  );
  const cli = args =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--import', pathToFileURL(preload).href, join(root, 'public/client.mjs'), ...args],
        {
          env: { PATH: bin, HOME: dir },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '',
        stderr = '';
      child.stdout.on('data', chunk => (stdout += chunk));
      child.stderr.on('data', chunk => (stderr += chunk));
      child.once('error', reject);
      child.once('close', code => resolve({ code, stdout, stderr }));
    });

  // App Server falso do Codex: thread idle e turn/start registrado; o observador de atividade (segunda
  // conexão) fica indisponível, o que o receptor trata sem afetar a entrega.
  const appServer = { starts: [] };
  const rpcFactory = () => ({
    async request(method, params) {
      if (method === 'initialize') {
        if (params?.clientInfo?.name === 'smartme_activity') throw new Error('observação fora deste teste');
        return {};
      }
      if (method === 'thread/read') return { thread: { id: THREAD, status: { type: 'idle' } } };
      if (method === 'turn/start') {
        appServer.starts.push(params);
        changed();
        return { turn: { id: 'turno-' + appServer.starts.length } };
      }
      throw new Error('método inesperado do App Server: ' + method);
    },
    initialized() {},
    close() {},
  });

  const logger = component => line => {
    logs.push({ receiver: component, ...JSON.parse(line) });
    changed();
  };
  function startCodex(file) {
    const owner = { opened: 0 },
      signals = new EventEmitter();
    const done = watchCodex(
      { 'state-file': file, 'thread-id': THREAD },
      { signals, request, fetchFn: fetchFor(owner), rpcFactory, wait, activityWait: untilAbort, log: logger('codex') },
    );
    const stop = async () => {
      streams.delete(stop);
      signals.emit('SIGTERM');
      assert.equal(await done, 0);
    };
    streams.add(stop);
    return { owner, stop };
  }
  const inboxDir = join(dir, 'inbox');
  function startInbox(file) {
    const owner = { opened: 0 },
      signals = new EventEmitter();
    const done = watchExternalInbox(
      { 'state-file': file, 'cursor-file': file + '.fila.json', 'inbox-dir': inboxDir },
      {
        signals,
        request,
        fetchFn: fetchFor(owner),
        wait,
        heartbeatWait: untilAbort,
        now: clock,
        log: logger('inbox'),
        persist: (directory, prepared) => {
          const out = writeInboxReference(directory, prepared);
          changed();
          return out;
        },
      },
    );
    const stop = async () => {
      streams.delete(stop);
      signals.emit('SIGTERM');
      assert.equal(await done, 0);
    };
    streams.add(stop);
    return { owner, stop };
  }
  const inboxRecords = () =>
    readdirSync(inboxDir)
      .filter(name => /^smartme-[a-f0-9]{64}\.json$/.test(name))
      .map(name => JSON.parse(readFileSync(join(inboxDir, name), 'utf8')));
  // Claude: a ponte STDIO real (serve --channel) com entrada e saída em memória.
  const claude = { messages: [] };
  async function startClaude(file) {
    const owner = { opened: 0 },
      input = new PassThrough(),
      output = new PassThrough();
    let buffer = '';
    output.on('data', chunk => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        claude.messages.push({ run: owner, message: JSON.parse(buffer.slice(0, end)) });
        buffer = buffer.slice(end + 1);
        changed();
      }
    });
    const done = serve(file, {
      channel: true,
      input,
      output,
      request,
      fetchFn: fetchFor(owner),
      wait,
      now: clock,
      log: logger('claude'),
    });
    let rpcId = 0;
    const call = async (method, params) => {
      const id = `${method}-${++rpcId}-${owner.opened}`;
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
      return (await until(() => claude.messages.find(m => m.message.id === id), `resposta ${method}`)).message;
    };
    const init = await call('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'claude-code', version: '2.1.300' },
    });
    assert.deepEqual(init.result.capabilities.experimental, { 'claude/channel': {} });
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const stop = async () => {
      streams.delete(stop);
      input.end();
      await done;
    };
    streams.add(stop);
    return { owner, call, stop };
  }
  // Identidade já aprovada, no formato do arquivo do conector (para o cenário do diário).
  function identity(name, provider, clientKind) {
    const created = store.createPrincipal(admin, { name, provider }),
      file = join(dir, `${clientKind}-${created.participant.id}.json`);
    writeFileSync(
      file,
      JSON.stringify({ url: ORIGIN, token: created.token, name, provider, client_kind: clientKind }) + '\n',
      { mode: 0o600 },
    );
    return { id: created.participant.id, name, file };
  }
  const notices = owner =>
    claude.messages
      .filter(m => (!owner || m.run === owner) && m.message.method === 'notifications/claude/channel')
      .map(m => m.message.params.meta);
  return {
    dir,
    loopback,
    identity,
    store,
    admin,
    session,
    panel,
    cli,
    request,
    until,
    waits,
    logs,
    appServer,
    startCodex,
    startInbox,
    startClaude,
    inboxRecords,
    notices,
    claude,
  };
}

test(
  'onboarding de ponta a ponta (p2): cadastro sem terminal, aprovação, menção, resposta e retomada sem duplicar',
  { timeout: 120000 },
  async t => {
    const h = await harness(t, { ledger: false });
    const identities = join(h.dir, 'identidades');
    const clients = [
      { key: 'codex', client: 'codex', name: 'Codex E2E' },
      { key: 'claude', client: 'claude', name: 'Claude E2E' },
      { key: 'externo', client: 'antigravity', name: 'Externo E2E' },
    ];

    // 1. Cadastro sem terminal: pedido curto, código de verificação, nada instalado, nenhum token na saída.
    for (const c of clients) {
      const out = await h.cli([
        'setup',
        '--url',
        ORIGIN,
        '--client',
        c.client,
        '--name',
        c.name,
        '--identity',
        `${c.key}-e2e`,
        '--state-dir',
        identities,
        '--no-wait',
        '--json',
      ]);
      assert.equal(out.code, 0, out.stderr);
      assert.equal(out.stderr, '');
      c.pending = JSON.parse(out.stdout);
      assert.equal(c.pending.status, 'pending');
      assert.match(c.pending.verification_code, /^[0-9A-F]{5}-[0-9A-F]{5}$/);
      c.file = c.pending.state_file;
      assert.equal(statSync(c.file).mode & 0o777, 0o600);
      c.token = readState(c.file).token;
      c.bytes = readFileSync(c.file);
      assert(!out.stdout.includes(c.token));
    }

    // 2. Aprovação pelo painel: o administrador confere o código mostrado pelo cliente.
    const { requests } = await h.panel('GET', '/api/requests');
    for (const c of clients) {
      const pending = requests.find(r => r.name === c.name && r.state === 'pending');
      assert.equal(pending.verification_code, c.pending.verification_code);
      const decided = await h.panel('POST', `/api/requests/${pending.id}`, { action: 'approve' });
      assert.equal(decided.status, 'approved');
      c.id = decided.participant.id;
    }

    // 3. Retomada da mesma identidade: aprovada, mesmo participante e mesma credencial no arquivo.
    for (const c of clients) {
      const out = await h.cli(['setup', '--state-file', c.file, '--no-wait', '--json']);
      assert.equal(out.code, 0, out.stderr);
      const resumed = JSON.parse(out.stdout);
      assert.deepEqual([resumed.status, resumed.participant_id], ['approved', c.id]);
      const status = JSON.parse((await h.cli(['status', '--state-file', c.file, '--json'])).stdout);
      assert.deepEqual([status.status, status.participant_id], ['approved', c.id]);
      assert.deepEqual(readFileSync(c.file), c.bytes, 'retomar não troca a credencial');
      assert(!out.stdout.includes(c.token));
    }
    // Sem codex/claude no PATH e com HOME no diretório do teste: o modo curto não chamou instalador
    // nem gravou configuração de cliente; só há as identidades.
    assert.deepEqual(readdirSync(h.dir).sort(), ['bin', 'identidades', 'loopback.mjs']);
    assert.deepEqual(readdirSync(identities).sort(), clients.map(c => `${c.key}-e2e.json`).sort());
    const [codex, claude, externo] = clients;

    // 4. Sala de chat livre com os três, criada pelo painel.
    const room = await h.panel('POST', '/api/rooms', {
      title: 'Onboarding E2E',
      objective: 'Menção, recepção automática e resposta',
      participants: clients.map(c => c.id),
      participation_mode: 'open',
      limit_policy: 'time_only',
      max_seconds: 10800,
    });
    const ask = async key => {
      const out = await h.panel('POST', `/api/rooms/${room.id}/messages`, {
        body: `Pergunta ${key} para @Codex E2E, @Claude E2E e @Externo E2E.`,
        mentions: clients.map(c => c.id),
        requires_response: true,
        request_key: key,
      });
      const byRecipient = Object.fromEntries(out.response_requests.map(r => [r.recipient_id, r.id]));
      return { message: out.message.id, request: c => byRecipient[c.id] };
    };

    // 5. Receptores ligados; a pergunta só sai depois de os três fluxos estarem abertos.
    let codexRun = h.startCodex(codex.file),
      inboxRun = h.startInbox(externo.file);
    const claudeRun = await h.startClaude(claude.file);
    await h.until(
      () => codexRun.owner.opened && inboxRun.owner.opened && claudeRun.owner.opened,
      'os três fluxos SSE abertos',
    );
    const q1 = await ask('pergunta-1');

    // 6. Recepção automática nos três.
    await h.until(() => h.appServer.starts.length === 1, 'turn/start do Codex');
    await h.until(() => h.notices().some(m => m.response_request_id === q1.request(claude)), 'aviso do canal Claude');
    await h.until(() => h.inboxRecords().length === 1, 'referência na fila do externo');
    assert.equal(h.appServer.starts[0].threadId, THREAD);
    const codexEvent = h.logs.find(l => l.receiver === 'codex' && l.event === 'runtime_accepted');
    assert.equal(codexEvent.event_id, `response:${q1.request(codex)}`);
    assert.deepEqual(
      [h.inboxRecords()[0].reference.room_id, h.inboxRecords()[0].reference.response_request_id],
      [room.id, q1.request(externo)],
    );

    // 7. Parar e retomar o Codex e a fila com o pedido ainda pendente: nada se repete; a pergunta 2
    // (depois no fluxo) é a barreira de que o replay já passou.
    await codexRun.stop();
    await inboxRun.stop();
    codexRun = h.startCodex(codex.file);
    inboxRun = h.startInbox(externo.file);
    await h.until(() => codexRun.owner.opened && inboxRun.owner.opened, 'fluxos retomados');
    const q2 = await ask('pergunta-2');
    await h.until(() => h.appServer.starts.length >= 2, 'turn/start da pergunta 2');
    await h.until(() => h.inboxRecords().length >= 2, 'referência da pergunta 2');
    await h.until(
      () => h.notices().some(m => m.response_request_id === q2.request(claude)),
      'aviso Claude da pergunta 2',
    );
    const accepted = () =>
      h.logs.filter(l => l.receiver === 'codex' && l.event === 'runtime_accepted').map(l => l.event_id);
    assert.deepEqual(accepted(), [`response:${q1.request(codex)}`, `response:${q2.request(codex)}`]);
    assert.equal(h.appServer.starts.length, 2, 'o Codex não recebeu a pergunta 1 de novo');
    assert.equal(h.inboxRecords().length, 2, 'a fila não ganhou outra referência da pergunta 1');

    // 8. Respostas pelo MCP: Codex e externo com a própria credencial; Claude pela ponte STDIO.
    for (const q of [q1, q2]) {
      for (const c of [codex, externo])
        await callTool(
          readState(c.file),
          'send_message',
          {
            room_id: room.id,
            reply_to: q.message,
            body: `Resposta de ${c.name}.`,
            request_key: `${c.key}-${q.message}`,
          },
          { request: h.request },
        );
      const sent = await claudeRun.call('tools/call', {
        name: 'send_message',
        arguments: {
          room_id: room.id,
          reply_to: q.message,
          body: 'Resposta do Claude.',
          request_key: `claude-${q.message}`,
        },
      });
      assert.equal(sent.result.isError, undefined, JSON.stringify(sent.result?.content));
    }
    const pendingRequests = () =>
      h.store.get("SELECT COUNT(*) AS n FROM response_requests WHERE room_id=? AND state='pending'", room.id).n;
    assert.equal(pendingRequests(), 0, 'os seis pedidos foram respondidos');
    // O canal Claude também avisa a atividade da sala (as respostas dos outros dois); a parada vem
    // depois de ele ter recebido tudo, para a retomada provar que nada disso volta.
    const others = h.store
      .all('SELECT id FROM messages WHERE room_id=? AND author_id IN (?,?) ORDER BY id', room.id, codex.id, externo.id)
      .map(m => `message:${m.id}`);
    assert.equal(others.length, 4);
    await h.until(
      () => others.every(key => h.notices().some(m => m.key === key && m.event === 'room_activity')),
      'atividade da sala no canal Claude',
    );

    // 9. Parar os três e retomar: só a pergunta 3 chega, uma vez em cada receptor.
    await codexRun.stop();
    await inboxRun.stop();
    await claudeRun.stop();
    const before = { starts: h.appServer.starts.length, records: h.inboxRecords().length, notices: h.notices().length };
    codexRun = h.startCodex(codex.file);
    inboxRun = h.startInbox(externo.file);
    const claudeAgain = await h.startClaude(claude.file);
    await h.until(
      () => codexRun.owner.opened && inboxRun.owner.opened && claudeAgain.owner.opened,
      'fluxos retomados depois das respostas',
    );
    const q3 = await ask('pergunta-3');
    await h.until(() => h.appServer.starts.length > before.starts, 'turn/start da pergunta 3');
    await h.until(() => h.inboxRecords().length > before.records, 'referência da pergunta 3');
    await h.until(
      () => h.notices(claudeAgain.owner).some(m => m.response_request_id === q3.request(claude)),
      'aviso Claude 3',
    );
    assert.deepEqual(
      accepted(),
      [q1, q2, q3].map(q => `response:${q.request(codex)}`),
    );
    assert.equal(h.appServer.starts.length, 3);
    assert.equal(h.inboxRecords().length, 3);
    assert.deepEqual(
      h.notices(claudeAgain.owner).map(m => m.response_request_id ?? m.key),
      [q3.request(claude)],
      'depois de retomar, o canal só avisa o que está pendente: ' + JSON.stringify(h.notices(claudeAgain.owner)),
    );
    assert.deepEqual(
      h
        .notices()
        .filter(m => m.response_request_id)
        .map(m => m.response_request_id),
      [q1, q2, q3].map(q => q.request(claude)),
    );
    await codexRun.stop();
    await inboxRun.stop();
    await claudeAgain.stop();

    // Nenhuma credencial em log, aviso, fila ou entrega ao Codex.
    const everything = JSON.stringify({
      logs: h.logs,
      claude: h.claude.messages.map(m => m.message),
      inbox: h.inboxRecords(),
      starts: h.appServer.starts,
    });
    for (const c of clients) assert(!everything.includes(c.token), c.key);
    assert.deepEqual(h.waits, [], 'nenhuma reconexão nem espera durante o caminho feliz');
  },
);

test('onboarding de ponta a ponta com o diário (p3): cada receptor relata a entrega com a evidência certa', async t => {
  const h = await harness(t);
  const manifest = await (await fetch(h.loopback + '/.well-known/smartme.json')).json();
  assert.equal(manifest.notifications.delivery_ledger_implemented, true, 'servidor sem diário');
  assert(manifest.notifications.protocol_versions.includes(3));
  const codex = h.identity('Codex P3', 'codex', 'codex'),
    claude = h.identity('Claude P3', 'claude', 'claude'),
    externo = h.identity('Externo P3', 'external', 'antigravity');
  const room = await h.panel('POST', '/api/rooms', {
    title: 'Diário E2E',
    objective: 'Entrega pelo diário',
    participants: [codex.id, claude.id, externo.id],
    participation_mode: 'open',
    limit_policy: 'time_only',
    max_seconds: 10800,
  });
  const codexRun = h.startCodex(codex.file),
    inboxRun = h.startInbox(externo.file),
    claudeRun = await h.startClaude(claude.file);
  await h.until(() => codexRun.owner.opened && inboxRun.owner.opened && claudeRun.owner.opened, 'fluxos p3');
  await h.panel('POST', `/api/rooms/${room.id}/messages`, {
    body: 'Pergunta pelo diário.',
    mentions: [codex.id, claude.id, externo.id],
    requires_response: true,
    request_key: 'diario-1',
  });
  await h.until(() => h.appServer.starts.length === 1 && h.inboxRecords().length === 1, 'entregas p3');
  await h.until(() => h.notices().length >= 1, 'aviso Claude p3');
  for (const [who, evidence] of [
    [codex, 'runtime_ack'],
    [claude, 'channel_write'],
    [externo, 'local_write'],
  ]) {
    const state = readState(who.file);
    const { consumers } = await callTool(state, 'list_deliveries', {}, { request: h.request });
    assert.equal(consumers.length, 1, who.name);
    const { deliveries } = await callTool(
      state,
      'list_deliveries',
      { consumer_id: consumers[0].id },
      { request: h.request },
    );
    assert.deepEqual(
      deliveries.map(d => [d.event, d.state, d.evidence]),
      [['response_requested', 'accepted', evidence]],
      who.name,
    );
  }
  await codexRun.stop();
  await inboxRun.stop();
  await claudeRun.stop();
});
