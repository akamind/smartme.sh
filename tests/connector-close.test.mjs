// Quadro `closed` do SSE de agentes (protocolo 2) no conector: antes de encerrar o fluxo por motivo de
// credencial, o servidor informa o motivo e se o mesmo token pode voltar a valer. O smartme.sh é simulado por
// `fetchFn`/`request` injetados e as esperas são controladas pelo teste, sem tocar em globais (o npm
// test roda os arquivos no mesmo processo). Cobre watchAgentEvents, o canal `serve --channel`, o modo
// sob demanda e os receptores, inclusive contra um servidor 1.11.0, que nunca envia o quadro.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { EventEmitter } from 'node:events';
import {
  channelInstructions,
  createState,
  requestJson,
  serve,
  serveOnDemand,
  watchAgentEvents,
  watchEvents,
  watchExternalInbox,
} from '../public/client.mjs';

const ORIGIN = 'https://smartme.example';
const frame = (event, data) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
const closedFrame = (reason, recoverable) => frame('closed', { reason, recoverable });
const cursor = after => frame('cursor', { after_id: after, private_after_id: 0 });
const mention = id => ({ key: 'message:' + id, event: 'mention', room_id: 'room-1', message_id: id });
const sse = text => new Response(text, { headers: { 'Content-Type': 'text/event-stream' } });
const refused = () => new Response('{"error":"CORPO-RECUSADO"}', { status: 401 });
const tick = () => new Promise(resolve => setImmediate(resolve));
// Espera por estado observável sem timers globais (outros arquivos simulam setTimeout e Date).
async function until(predicate, label) {
  for (let i = 0; i < 20000; i++) {
    if (predicate()) return;
    await tick();
  }
  assert.fail('não aconteceu: ' + label);
}
async function settle() {
  for (let i = 0; i < 300; i++) await tick();
}
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-close-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
// Fluxo SSE aberto até o teste encerrá-lo (ou o cliente cancelar), como o servidor real.
function liveStream(signal, text = '') {
  let controller,
    open = true;
  const finish = () => {
    if (!open) return;
    open = false;
    controller.close();
  };
  const body = new ReadableStream({
    start(c) {
      controller = c;
      if (text) c.enqueue(new TextEncoder().encode(text));
    },
    cancel() {
      open = false;
    },
  });
  signal?.addEventListener('abort', finish, { once: true });
  return {
    response: new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }),
    push: chunk => open && controller.enqueue(new TextEncoder().encode(chunk)),
    end: finish,
  };
}

const informUser = ' Informe o usuário. Este aviso não pede mensagem em sala.',
  sessionEnded =
    ' As ferramentas do smartme.sh não funcionam mais nesta sessão; para voltar, o usuário precisa conectar de novo.' +
    informUser,
  retrying =
    'smartme.sh: a credencial desta sessão foi recusada. As ferramentas do smartme.sh vão falhar até um administrador resolver; o canal tenta reconectar em intervalos de até 5 minutos e avisa se voltar.' +
    informUser;
// Contrato do servidor: motivo → recuperável, e o texto que o modelo recebe.
const REASONS = {
  disabled: [
    true,
    'smartme.sh: sua identidade foi desativada. As ferramentas do smartme.sh vão falhar até ela ser reativada; o canal volta sozinho e avisa quando isso acontecer.' +
      informUser,
  ],
  credential_expired: [true, retrying],
  refused: [true, retrying],
  credential_replaced: [false, 'smartme.sh: a credencial desta sessão foi substituída.' + sessionEnded],
  connection_revoked: [false, 'smartme.sh: esta conexão foi revogada.' + sessionEnded],
  connection_closed: [false, 'smartme.sh: esta conexão foi encerrada.' + sessionEnded],
};
const RESTORED =
  'smartme.sh: sua identidade voltou a ser aceita; as ferramentas e os avisos do smartme.sh funcionam de novo. Este aviso não pede mensagem em sala.';
const STATE_INSTRUCTIONS =
  ' Avisos event=connection_refused ou event=connection_restored só informam o estado da conexão com o smartme.sh: repasse ao usuário e não publique em sala.';

// --- watchAgentEvents --------------------------------------------------------------------------

const agent = { id: 'agent-1', kind: 'agent', provider: 'external', enabled: true };
const whoami =
  identity =>
  async (_state, path, { data }) => {
    assert.equal(path, '/mcp');
    assert.equal(data.params?.name, 'whoami');
    return { jsonrpc: '2.0', id: data.id, result: { structuredContent: identity } };
  };
// watchAgentEvents contra um servidor roteirizado: cada GET /api/agent/events usa a próxima fábrica
// de resposta (a última se repete). Sem `extra.wait`, as esperas só são registradas.
async function watchScripted(t, responses, extra = {}) {
  const run = { urls: [], delays: [], delivered: [], closed: [], connected: 0, logs: [] };
  run.cursorFile = join(directory(t), 'cursor.json');
  run.outcome = await watchAgentEvents(
    { url: ORIGIN, token: 'a'.repeat(43) },
    {
      provider: 'external',
      cursorFile: run.cursorFile,
      request: whoami(agent),
      fetchFn: async url => {
        run.urls.push(url);
        return responses[Math.min(run.urls.length, responses.length) - 1]();
      },
      notify: async notice => run.delivered.push(notice.params.meta.key),
      onStreamClosed: info => run.closed.push(info),
      onConnected: () => run.connected++,
      log: line => run.logs.push(JSON.parse(line)),
      // Cede um macrotask a cada espera e limita as reconexões: uma regressão que reconecte sem
      // parar falha (pelo limite ou pelo timeout do teste) em vez de prender o event loop.
      wait: async ms => {
        run.delays.push(ms);
        if (run.delays.length > 200) throw new Error('Reconexões demais: o fluxo não parou.');
        await new Promise(resolve => setImmediate(resolve));
      },
      ...extra,
    },
  );
  return run;
}

test('quadro closed não recuperável: identity_refused imediato, sem reconectar, e onStreamClosed', async t => {
  for (const reason of ['credential_replaced', 'connection_revoked', 'connection_closed']) {
    const run = await watchScripted(t, [
      () => sse(frame('notification', mention(1)) + cursor(1) + closedFrame(reason, false)),
      refused, // Um cliente que insistisse seria recusado.
    ]);
    assert.equal(run.outcome, 'identity_refused', reason);
    assert.equal(run.urls.length, 1, reason + ': nenhuma conexão depois do quadro final');
    assert.deepEqual(run.delays, [], reason + ': sem espera de reconexão');
    assert.deepEqual(run.closed, [{ reason, recoverable: false }]);
    assert.equal(run.connected, 1);
    assert.deepEqual(run.delivered, ['message:1']);
    assert.equal(JSON.parse(readFileSync(run.cursorFile, 'utf8')).after_id, 1);
    assert.deepEqual(
      run.logs.filter(item => ['stream_closed', 'identity_refused', 'reconnecting'].includes(item.event)),
      [
        { component: 'smartme-events', event: 'stream_closed', reason, recoverable: false },
        { component: 'smartme-events', event: 'identity_refused', reason },
      ],
    );
    assert(!JSON.stringify(run.logs).includes('CORPO-RECUSADO'));
  }
});

test('quadro final encerra a leitura mesmo se o servidor não fechar o fluxo', { timeout: 5000 }, async t => {
  const run = await watchScripted(t, [() => liveStream(null, closedFrame('connection_revoked', false)).response]);
  assert.equal(run.outcome, 'identity_refused');
  assert.equal(run.urls.length, 1);
});

test('quadro closed recuperável reconecta como antes; o motivo só vale até o fluxo voltar', async t => {
  // Listen renovada no servidor: o fluxo volta, o motivo é esquecido e a recusa seguinte não o herda.
  const renewed = await watchScripted(t, [
    () => sse(cursor(5) + closedFrame('credential_expired', true)),
    () => sse(frame('notification', mention(6)) + cursor(6)),
    refused,
  ]);
  assert.equal(renewed.outcome, 'identity_refused');
  assert.equal(renewed.urls.length, 3);
  assert.equal(new URL(renewed.urls[1]).searchParams.get('after'), '5');
  assert.deepEqual(renewed.delays, [2000, 2000], 'mesma espera de um fluxo encerrado normalmente');
  assert.deepEqual(renewed.closed, [{ reason: 'credential_expired', recoverable: true }]);
  assert.equal(renewed.connected, 2);
  assert.deepEqual(renewed.delivered, ['message:6']);
  assert.deepEqual(
    renewed.logs.filter(item => item.event === 'identity_refused'),
    [{ component: 'smartme-events', event: 'identity_refused' }],
  );
  // Identidade desativada: a reconexão é tentada, recusada, e o registro leva o motivo do quadro.
  const disabled = await watchScripted(t, [() => sse(cursor(3) + closedFrame('disabled', true)), refused]);
  assert.equal(disabled.outcome, 'identity_refused');
  assert.equal(disabled.urls.length, 2);
  assert.deepEqual(disabled.delays, [2000]);
  assert.deepEqual(disabled.closed, [{ reason: 'disabled', recoverable: true }]);
  assert.deepEqual(
    disabled.logs.filter(item => ['stream_closed', 'identity_refused'].includes(item.event)),
    [
      { component: 'smartme-events', event: 'stream_closed', reason: 'disabled', recoverable: true },
      { component: 'smartme-events', event: 'identity_refused', reason: 'disabled' },
    ],
  );
});

test('quadro closed malformado é pulado com registro, sem derrubar o fluxo; quadro futuro segue ignorado', async t => {
  const invalid = [
    'event: closed\ndata: {"reason":\n\n',
    frame('closed', null),
    frame('closed', ['connection_revoked', false]),
    frame('closed', { recoverable: false }),
    frame('closed', { reason: '', recoverable: false }),
    frame('closed', { reason: 'Disabled', recoverable: true }),
    frame('closed', { reason: 'credential-replaced', recoverable: false }),
    frame('closed', { reason: 'x'.repeat(41), recoverable: false }),
    frame('closed', { reason: 'disabled', recoverable: 'false' }),
    frame('closed', { reason: 'connection_revoked' }),
  ];
  const controller = new AbortController(),
    run = await watchScripted(
      t,
      [
        () =>
          sse(
            frame('notification', mention(1)) +
              invalid.join('') +
              frame('future_frame', { reason: 'connection_revoked', recoverable: false }) +
              frame('notification', mention(2)) +
              cursor(2),
          ),
      ],
      { signal: controller.signal, wait: async () => controller.abort() },
    );
  assert.equal(run.outcome, undefined);
  assert.equal(run.urls.length, 1);
  assert.deepEqual(run.delivered, ['message:1', 'message:2']);
  assert.deepEqual(run.closed, []);
  assert.equal(JSON.parse(readFileSync(run.cursorFile, 'utf8')).after_id, 2);
  assert.deepEqual(
    run.logs.filter(item => item.event !== 'connected'),
    invalid.map(() => ({ component: 'smartme-events', event: 'frame_skipped', frame: 'closed' })),
  );
  for (const value of ['Disabled', 'credential-replaced', 'xxxxxxxx'])
    assert(!JSON.stringify(run.logs).includes(value));
});

// --- serve --channel ---------------------------------------------------------------------------

// smartme.sh simulado para o canal: /mcp (initialize, whoami, ferramentas) e o SSE de agentes. Com
// `enabled` falso tudo recebe 401, como uma credencial desativada, substituída ou revogada.
function channelSmartme(t) {
  const file = join(directory(t), 'claude.json'),
    state = createState(file, { url: ORIGIN, name: 'Claude QA', provider: 'claude' }),
    smartme = { enabled: true, streams: [], events: 0, whoami: 0 };
  const identity = { id: 'claude-1', kind: 'agent', provider: 'claude', enabled: true };
  const fetchFn = async (input, options = {}) => {
    const url = new URL(String(input));
    assert.equal(url.origin, ORIGIN);
    assert.equal(options.headers.Authorization, 'Bearer ' + state.token);
    if (url.pathname === '/api/agent/events') {
      smartme.events++;
      assert.equal(url.searchParams.get('protocol'), '2');
      if (!smartme.enabled) return refused();
      const stream = liveStream(options.signal);
      smartme.streams.push(stream);
      return stream.response;
    }
    assert.equal(url.pathname, '/mcp');
    const data = JSON.parse(options.body);
    if (data.params?.name === 'whoami') smartme.whoami++;
    if (!smartme.enabled) return refused();
    if (data.id === undefined) return new Response(null, { status: 202 });
    const result =
      data.method === 'initialize'
        ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, instructions: 'smartme.sh.' }
        : { structuredContent: data.params?.name === 'whoami' ? identity : {} };
    return Response.json({ jsonrpc: '2.0', id: data.id, result });
  };
  return { file, state, smartme, fetchFn, request: (s, path, o) => requestJson(s, path, { ...o, fetchFn }) };
}
// Espera controlada: cada chamada fica pendente até o teste liberá-la (ou o sinal abortar).
function gate() {
  const calls = [];
  return {
    calls,
    wait: (ms, signal) =>
      new Promise(resolve => {
        calls.push({ ms, resolve });
        signal?.addEventListener('abort', resolve, { once: true });
      }),
    release: async number => {
      await until(() => calls.length >= number, 'espera ' + number);
      calls[number - 1].resolve();
    },
  };
}
// Sessão `serve --channel` sobre o smartme.sh simulado, depois do `initialize`; `initialized()` liga o
// canal. O canal usa o SSE (fetchFn); com `sse: false`, só `request` é injetado e ele cai no polling
// legado.
async function channelSession(t, f, { sse: useSse = true } = {}) {
  const input = new PassThrough(),
    output = new PassThrough(),
    messages = [],
    logs = [],
    waits = gate();
  let buffer = '',
    clock = 1000000;
  output.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      messages.push(JSON.parse(buffer.slice(0, end)));
      buffer = buffer.slice(end + 1);
    }
  });
  t.after(() => input.end());
  const running = serve(f.file, {
    channel: true,
    input,
    output,
    ...(useSse ? { fetchFn: f.fetchFn } : {}),
    request: f.request,
    wait: waits.wait,
    now: () => clock,
    log: line => logs.push(JSON.parse(line)),
  });
  const send = (id, method, params) =>
    input.write(JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params }) + '\n');
  send(1, 'initialize', { protocolVersion: '2025-06-18' });
  await until(() => messages.some(m => m.id === 1), 'initialize');
  return {
    messages,
    logs,
    waits,
    send,
    initialized: () => send(undefined, 'notifications/initialized'),
    hello: () => messages.find(m => m.id === 1),
    channel: () => messages.filter(m => m.method === 'notifications/claude/channel'),
    states: () =>
      messages.filter(
        m => m.method === 'notifications/claude/channel' && m.params.meta.event?.startsWith('connection_'),
      ),
    advance: ms => (clock += ms),
    stop: async () => {
      input.end();
      await running;
    },
  };
}
const stoppedLogs = logs => logs.filter(item => item.event === 'channel_stopped' || item.event === 'channel_failed');

test('serve --channel: cada motivo gera um único aviso connection_refused; motivo final para o canal', async t => {
  for (const [reason, [recoverable, content]] of Object.entries(REASONS)) {
    const f = channelSmartme(t),
      s = await channelSession(t, f);
    s.initialized();
    await until(() => f.smartme.streams.length === 1, reason + ': fluxo aberto');
    f.smartme.enabled = false;
    f.smartme.streams[0].push(closedFrame(reason, recoverable));
    f.smartme.streams[0].end();
    if (recoverable) await s.waits.release(1); // Reconexão do receptor, recusada.
    await until(() => s.states().length === 1, reason + ': aviso connection_refused');
    assert.deepEqual(s.states()[0].params, { content, meta: { event: 'connection_refused', reason } }, reason);
    if (recoverable) {
      // As tentativas seguem com a espera de antes e não repetem o aviso.
      await s.waits.release(2);
      await s.waits.release(3);
      await until(() => s.waits.calls.length === 4, reason + ': tentativas');
      assert.deepEqual(
        s.waits.calls.map(call => call.ms),
        [2000, 5000, 10000, 20000],
      );
      assert.equal(f.smartme.whoami, 3);
      assert.deepEqual(stoppedLogs(s.logs), [
        { component: 'smartme-channel', event: 'channel_stopped', reason: 'identity_refused', close_reason: reason },
        { component: 'smartme-channel', event: 'channel_stopped', reason: 'identity_refused' },
        { component: 'smartme-channel', event: 'channel_stopped', reason: 'identity_refused' },
      ]);
    } else {
      // Motivo final: o supervisor para, sem espera nem tentativa, mesmo com o relógio adiantado.
      await until(() => stoppedLogs(s.logs).length === 1, reason + ': registro');
      await settle();
      s.advance(3600000);
      await settle();
      assert.equal(s.waits.calls.length, 0, reason + ': nenhuma espera depois do quadro final');
      assert.equal(f.smartme.events, 1, reason + ': nenhuma reconexão');
      assert.equal(f.smartme.whoami, 1, reason + ': nenhuma nova tentativa');
      assert.deepEqual(stoppedLogs(s.logs), [
        {
          component: 'smartme-channel',
          event: 'channel_stopped',
          reason: 'identity_refused',
          close_reason: reason,
          final: true,
        },
      ]);
      // As ferramentas seguem no transporte, com a recusa do próprio servidor.
      s.send(2, 'tools/call', { name: 'list_rooms', arguments: {} });
      await until(() => s.messages.some(m => m.id === 2), reason + ': resposta da ferramenta');
      assert.match(s.messages.find(m => m.id === 2).error.message, /^Credencial recusada/);
    }
    assert.equal(s.states().length, 1, reason + ': um aviso só');
    assert(!JSON.stringify([s.messages, s.logs]).includes(f.state.token));
    assert(!JSON.stringify([s.messages, s.logs]).includes('CORPO-RECUSADO'));
    await s.stop();
  }
});

test('serve --channel com identidade desativada: um aviso por recusa, connection_restored na volta e aviso rearmado', async t => {
  const f = channelSmartme(t),
    s = await channelSession(t, f);
  s.initialized();
  await until(() => f.smartme.streams.length === 1, 'primeiro fluxo');
  f.smartme.streams[0].push(frame('notification', mention(1)) + cursor(1));
  await until(() => s.channel().length === 1, 'aviso de atividade');
  f.smartme.enabled = false;
  f.smartme.streams[0].push(closedFrame('disabled', true));
  f.smartme.streams[0].end();
  await s.waits.release(1); // Reconexão do receptor, recusada.
  await until(() => s.states().length === 1, 'aviso de recusa');
  for (const number of [2, 3, 4]) await s.waits.release(number); // Tentativas do supervisor, recusadas.
  await until(() => s.waits.calls.length === 5, 'quinta espera');
  assert.equal(s.states().length, 1, 'as novas tentativas não repetem o aviso');
  assert.equal(f.smartme.whoami, 4);
  f.smartme.enabled = true; // Identidade reativada: o mesmo token volta a valer.
  await s.waits.release(5);
  await until(() => f.smartme.streams.length === 2, 'fluxo de volta');
  f.smartme.streams[1].push(frame('notification', mention(2)) + cursor(2));
  await until(() => s.channel().length === 4, 'aviso depois da volta');
  assert.deepEqual(
    s.channel().map(m => m.params.meta.key ?? m.params.meta),
    ['message:1', { event: 'connection_refused', reason: 'disabled' }, { event: 'connection_restored' }, 'message:2'],
    'a volta é avisada antes dos avisos do fluxo novo',
  );
  assert.equal(s.states()[0].params.content, REASONS.disabled[1]);
  assert.equal(s.states()[1].params.content, RESTORED);
  // Rearmado: o fluxo durou dois minutos, a nova desativação avisa de novo e a espera recomeça.
  s.advance(120000);
  f.smartme.enabled = false;
  f.smartme.streams[1].push(closedFrame('disabled', true));
  f.smartme.streams[1].end();
  await s.waits.release(6);
  await until(() => s.states().length === 3, 'segundo aviso de recusa');
  assert.deepEqual(s.states()[2].params.meta, { event: 'connection_refused', reason: 'disabled' });
  await s.waits.release(7);
  await until(() => s.waits.calls.length === 8, 'tentativa depois do segundo aviso');
  assert.equal(s.states().length, 3);
  assert.deepEqual(
    s.waits.calls.map(call => call.ms),
    [2000, 5000, 10000, 20000, 40000, 2000, 5000, 10000],
  );
  assert(!JSON.stringify([s.messages, s.logs]).includes(f.state.token));
  await s.stop();
});

test('servidor 1.11.0 (sem o quadro): aviso único reason unknown, tentativas continuam e logs de antes', async t => {
  const f = channelSmartme(t),
    s = await channelSession(t, f);
  s.initialized();
  await until(() => f.smartme.streams.length === 1, 'fluxo');
  f.smartme.enabled = false;
  f.smartme.streams[0].end(); // 1.11.0: encerra o fluxo sem quadro.
  await s.waits.release(1); // Reconexão do receptor, recusada.
  await until(() => s.states().length === 1, 'aviso de recusa');
  assert.deepEqual(s.states()[0].params, {
    content: retrying,
    meta: { event: 'connection_refused', reason: 'unknown' },
  });
  await s.waits.release(2);
  await s.waits.release(3);
  await until(() => s.waits.calls.length === 4, 'tentativas');
  assert.equal(s.states().length, 1);
  assert.equal(f.smartme.whoami, 3);
  assert.deepEqual(
    s.logs.filter(item => ['identity_refused', 'channel_stopped', 'stream_closed'].includes(item.event)),
    [
      { component: 'smartme-events', event: 'identity_refused' },
      { component: 'smartme-channel', event: 'channel_stopped', reason: 'identity_refused' },
      { component: 'smartme-events', event: 'identity_refused' },
      { component: 'smartme-channel', event: 'channel_stopped', reason: 'identity_refused' },
      { component: 'smartme-events', event: 'identity_refused' },
      { component: 'smartme-channel', event: 'channel_stopped', reason: 'identity_refused' },
    ],
  );
  await s.stop();
});

test('motivo novo ou recuperação divergente do contrato: o comportamento segue `recoverable`', async t => {
  for (const [reason, recoverable] of [
    ['credential_rotated', false],
    ['disabled', false],
    ['connection_revoked', true],
  ]) {
    const f = channelSmartme(t),
      s = await channelSession(t, f);
    s.initialized();
    await until(() => f.smartme.streams.length === 1, reason + ': fluxo');
    f.smartme.enabled = false;
    f.smartme.streams[0].push(closedFrame(reason, recoverable));
    f.smartme.streams[0].end();
    if (recoverable) await s.waits.release(1);
    await until(() => s.states().length === 1, reason + ': aviso');
    assert.deepEqual(s.states()[0].params, {
      content: recoverable ? retrying : 'smartme.sh: a credencial desta sessão foi recusada.' + sessionEnded,
      meta: { event: 'connection_refused', reason },
    });
    if (recoverable) await until(() => s.waits.calls.length === 2, reason + ': nova tentativa');
    else {
      await settle();
      assert.equal(s.waits.calls.length, 0);
      assert.equal(f.smartme.events, 1);
    }
    await s.stop();
  }
});

test('polling legado (sem SSE) segue como antes: recusa sem aviso de estado e tentativas continuam', async t => {
  const f = channelSmartme(t),
    s = await channelSession(t, f, { sse: false });
  f.smartme.enabled = false;
  s.initialized();
  await s.waits.release(1);
  await until(() => s.waits.calls.length === 2, 'tentativas do polling');
  await settle();
  assert.equal(f.smartme.events, 0, 'o polling não abre o SSE');
  assert.equal(f.smartme.whoami, 2);
  assert.deepEqual(s.states(), []);
  assert.deepEqual(
    s.waits.calls.map(call => call.ms),
    [5000, 10000],
  );
  await s.stop();
});

test('o modelo recebe a orientação sobre os avisos de estado; channelInstructions público não muda', async t => {
  const f = channelSmartme(t),
    s = await channelSession(t, f);
  assert.equal(s.hello().result.instructions, 'smartme.sh.\n' + channelInstructions + STATE_INSTRUCTIONS);
  await s.stop();
  const dir = directory(t),
    input = new PassThrough(),
    output = new PassThrough();
  let text = '';
  output.on('data', chunk => (text += chunk));
  const running = serveOnDemand(
    { url: ORIGIN, channel: true, project: dir, 'state-dir': dir },
    { input, output, log: () => {}, request: async () => assert.fail('nenhuma rede antes de connect') },
  );
  input.end(
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n',
  );
  await running;
  const hello = JSON.parse(text.trim().split('\n')[0]);
  assert(hello.result.instructions.endsWith('aprovação. ' + channelInstructions + STATE_INSTRUCTIONS));
});

// --- modo sob demanda --------------------------------------------------------------------------

test('sob demanda: a recusa leva reason no meta quando o quadro informa; sem quadro, o meta não muda', async t => {
  for (const mode of ['closed', 'plain']) {
    const dir = directory(t),
      input = new PassThrough(),
      output = new PassThrough(),
      messages = [],
      identity = { id: 'claude-demand', kind: 'agent', provider: 'claude', enabled: true };
    let buffer = '',
      streams = 0,
      id = 0;
    output.on('data', chunk => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        messages.push(JSON.parse(buffer.slice(0, end)));
        buffer = buffer.slice(end + 1);
      }
    });
    const rpc = (data, result) => ({ jsonrpc: '2.0', id: data.id, result });
    const request = async (_state, path, { data } = {}) => {
      if (path === '/healthz') return { features: ['session-launch'] };
      if (path === '/api/join') return { status: 'pending', verification_code: 'ABCD-EFGH' };
      if (path === '/api/join/status') return { status: 'approved', participant_id: identity.id };
      if (path === '/api/connection/close') return { closed: true };
      assert.equal(path, '/mcp');
      if (data.method === 'notifications/initialized') return null;
      if (data.method === 'initialize') return rpc(data, { protocolVersion: '2025-06-18' });
      if (data.method === 'tools/list') return rpc(data, { tools: [] });
      assert.equal(data.params.name, 'whoami');
      return rpc(data, { structuredContent: identity });
    };
    const fetchFn = async url => {
      assert.equal(new URL(url).pathname, '/api/agent/events');
      if (++streams > 1) return refused();
      return sse(mode === 'closed' ? closedFrame('connection_revoked', false) : cursor(0));
    };
    const running = serveOnDemand(
      { url: ORIGIN, channel: true, project: dir, 'state-dir': dir },
      { input, output, request, fetchFn, log: () => {}, wait: () => new Promise(resolve => setImmediate(resolve)) },
    );
    t.after(() => input.end());
    const send = (method, params, notify = false) =>
      input.write(JSON.stringify({ jsonrpc: '2.0', ...(notify ? {} : { id: ++id }), method, params }) + '\n');
    send('initialize', { protocolVersion: '2025-06-18' });
    await until(() => messages.some(m => m.id === 1), mode + ': initialize');
    send('notifications/initialized', undefined, true);
    send('tools/call', { name: 'connect', arguments: {} });
    await until(() => messages.some(m => m.id === 2), mode + ': connect');
    const sessionId = messages.find(m => m.id === 2).result.structuredContent.session_id;
    await until(() => messages.some(m => m.params?.meta?.event === 'connection_refused'), mode + ': recusa');
    assert.deepEqual(
      messages.find(m => m.params?.meta?.event === 'connection_refused').params.meta,
      mode === 'closed'
        ? { event: 'connection_refused', session_id: sessionId, reason: 'connection_revoked' }
        : { event: 'connection_refused', session_id: sessionId },
    );
    assert.equal(streams, mode === 'closed' ? 1 : 2);
    input.end();
    await running;
  }
});

// --- receptores --------------------------------------------------------------------------------

test('watch-events: saída 78 como antes; o quadro final dispensa a reconexão e o motivo vai ao stderr', async t => {
  for (const [reason, recoverable] of [
    ['connection_revoked', false],
    ['disabled', true],
  ]) {
    const stateFile = join(directory(t), 'identity.json'),
      parts = [],
      logs = [];
    createState(stateFile, { url: ORIGIN });
    let fetches = 0;
    const code = await watchEvents(
      { 'state-file': stateFile },
      {
        output: new Writable({
          write(chunk, _encoding, callback) {
            parts.push(chunk.toString());
            callback();
          },
        }),
        signals: new EventEmitter(),
        request: whoami(agent),
        fetchFn: async () =>
          ++fetches === 1
            ? sse(frame('notification', mention(1)) + cursor(1) + closedFrame(reason, recoverable))
            : refused(),
        wait: () => new Promise(resolve => setImmediate(resolve)),
        log: line => logs.push(JSON.parse(line)),
      },
    );
    assert.equal(code, 78, reason);
    assert.equal(fetches, recoverable ? 2 : 1, reason);
    assert.deepEqual(
      parts
        .join('')
        .trim()
        .split('\n')
        .map(line => JSON.parse(line).key),
      ['message:1'],
    );
    assert.deepEqual(
      logs.find(item => item.event === 'stream_closed'),
      {
        component: 'smartme-watch-events',
        event: 'stream_closed',
        reason,
        recoverable,
        provider: 'external',
      },
    );
    assert.deepEqual(logs.at(-1), {
      component: 'smartme-watch-events',
      event: 'stopped',
      reason: 'identity_refused',
      provider: 'external',
    });
  }
});

const PRINCIPAL = '11111111-2222-4333-8444-555555555555',
  CONNECTION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
// watch-inbox numa conexão durável: a control emite a listen (K, L, …) e só a listen abre o SSE.
async function inboxRun(t, reason, recoverable) {
  const dir = directory(t),
    stateFile = join(dir, 'control.json'),
    now = 1800000000000,
    signals = new EventEmitter(),
    run = { tokens: [], mints: 0, logs: [] };
  const state = createState(stateFile, {
    url: ORIGIN,
    provider: 'external',
    client_kind: 'antigravity',
    principal_id: PRINCIPAL,
    session_id: 'dddddddd-eeee-4fff-8aaa-bbbbbbbbbbbb',
  });
  const identity = {
    id: PRINCIPAL,
    kind: 'agent',
    provider: 'external',
    enabled: true,
    identity_mode: 'durable',
    connection: { id: CONNECTION, generation: 3, state: 'active', credential_kind: 'control', rooms: [], routing: [] },
  };
  const request = async (s, path, options = {}) => {
    assert.equal(s.token, state.token, 'a control nunca usa o token listen');
    if (path === '/api/connections/heartbeat') return { ok: true };
    if (path === '/api/connections/listen') {
      // Token substituído: a control também perdeu a validade.
      if (!recoverable && run.mints)
        throw Object.assign(new Error('Credencial recusada.'), { clientSafe: true, status: 401 });
      run.mints++;
      return {
        token: String.fromCharCode(74 + run.mints).repeat(43),
        connection_id: CONNECTION,
        generation: 3,
        expires_at: now + 300000,
      };
    }
    assert.equal(path, '/mcp');
    const name = options.data.params.name;
    assert(['whoami', 'report_activity_capability'].includes(name), name);
    const result = { structuredContent: name === 'whoami' ? identity : { support: 'none' } };
    return { jsonrpc: '2.0', id: options.data.id, result };
  };
  run.code = await watchExternalInbox(
    { 'state-file': stateFile, 'cursor-file': join(dir, 'cursor.json'), 'inbox-dir': join(dir, 'inbox') },
    {
      request,
      signals,
      now: () => now,
      log: line => run.logs.push(JSON.parse(line)),
      heartbeatWait: (_ms, signal) => new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })),
      wait: async () => {
        if (run.tokens.length >= 3) signals.emit('SIGTERM');
        await new Promise(resolve => setImmediate(resolve));
      },
      fetchFn: async (_url, options) => {
        const token = options.headers.Authorization.slice('Bearer '.length);
        run.tokens.push(token[0]);
        // K vale até o servidor encerrar o fluxo; depois dele, só a listen renovada (L) abre o SSE.
        if (run.tokens.length === 1) return sse(cursor(0) + closedFrame(reason, recoverable));
        return token === 'L'.repeat(43) ? sse(cursor(0)) : refused();
      },
    },
  );
  run.listen = JSON.parse(readFileSync(stateFile + '.listen.json', 'utf8'));
  return run;
}

test('watch-inbox: credential_expired renova a listen e segue; motivo final sai 78 sem nova emissão', async t => {
  const renewed = await inboxRun(t, 'credential_expired', true);
  assert.equal(renewed.code, 0);
  assert.deepEqual(renewed.tokens, ['K', 'K', 'L'], 'K recusada uma vez, renovação pela control e L no SSE');
  assert.equal(renewed.mints, 2);
  assert.equal(renewed.listen.token, 'L'.repeat(43));
  assert.deepEqual(
    renewed.logs.find(item => item.event === 'stream_closed'),
    {
      component: 'smartme-inbox',
      event: 'stream_closed',
      reason: 'credential_expired',
      recoverable: true,
    },
  );
  assert(!renewed.logs.some(item => item.event === 'stopped_with_error'));
  const replaced = await inboxRun(t, 'credential_replaced', false);
  assert.equal(replaced.code, 78);
  assert.deepEqual(replaced.tokens, ['K'], 'nenhuma reconexão nem renovação depois do quadro final');
  assert.equal(replaced.mints, 1);
  assert.deepEqual(
    replaced.logs.find(item => item.event === 'stream_closed'),
    {
      component: 'smartme-inbox',
      event: 'stream_closed',
      reason: 'credential_replaced',
      recoverable: false,
    },
  );
  for (const run of [renewed, replaced]) assert(!JSON.stringify(run.logs).includes('K'.repeat(43)));
});
