// Modo sob demanda pelo diário de entregas (1.13.2): depois do connect aprovado, o canal recebe como o
// da ponte (channelWatch): consumidor claude-channel, lote num aviso só e relato channel_write. O
// consumidor parado só encerra os avisos automáticos; o fim do STDIO para o receptor antes da presença
// e do encerramento. O smartme.sh é o simulado de connector-ledger-fake.mjs, com o cadastro da sessão.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { serveOnDemand } from '../public/client.mjs';
import { ORIGIN, fakeLedgerSmartme, until, tick } from './connector-ledger-fake.mjs';

const AGENT = 'agent-demand';
const mention = id => ({ event_key: 'message:' + id, event: 'mention', room_id: 'room-1', message_id: id });

// smartme.sh simulado com as rotas da sessão sob demanda (healthz, join, status e encerramento). tools/list
// publica set_presence, e `presenceExit` segura a declaração de saída até o teste liberar.
function demandSmartme() {
  const smartme = fakeLedgerSmartme({ identity: { id: AGENT, kind: 'agent', provider: 'claude', enabled: true } }),
    ledgerRequest = smartme.request;
  smartme.closes = 0;
  smartme.request = async (state, path, init = {}) => {
    if (path === '/healthz') return { features: ['session-launch'] };
    if (path === '/api/join') return { status: 'pending', verification_code: 'ABCDE-12345' };
    if (path === '/api/join/status')
      return { status: 'approved', verification_code: 'ABCDE-12345', participant_id: AGENT };
    if (path === '/api/connection/close') {
      smartme.closes++;
      return { closed: true };
    }
    const data = init.data;
    if (data?.method === 'tools/list')
      return { jsonrpc: '2.0', id: data.id, result: { tools: [{ name: 'whoami' }, { name: 'set_presence' }] } };
    if (
      data?.params?.name === 'set_presence' &&
      data.params.arguments.runtime === 'unavailable' &&
      smartme.presenceExit
    ) {
      smartme.exitDeclared = true;
      await Promise.race([
        smartme.presenceExit,
        new Promise(resolve => init.signal?.addEventListener('abort', resolve, { once: true })),
      ]);
    }
    return ledgerRequest(state, path, init);
  };
  return smartme;
}
function demandRun(t, smartme) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-demand-ledger-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = new PassThrough(),
    output = new PassThrough(),
    messages = [];
  let buffer = '',
    id = 0;
  output.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      messages.push(JSON.parse(buffer.slice(0, end)));
      buffer = buffer.slice(end + 1);
    }
  });
  const running = serveOnDemand(
    { url: ORIGIN, channel: true, project: dir, 'state-dir': dir },
    { input, output, request: smartme.request, fetchFn: smartme.fetchFn, log: () => {}, wait: async () => tick() },
  );
  t.after(async () => {
    input.end();
    await running;
  });
  const send = (method, params) => {
    const request = { jsonrpc: '2.0', id: ++id, method, ...(params ? { params } : {}) };
    input.write(JSON.stringify(request) + '\n');
    return until(() => messages.some(m => m.id === request.id), method).then(() =>
      messages.find(m => m.id === request.id),
    );
  };
  const channel = () => messages.filter(m => m.method === 'notifications/claude/channel');
  return {
    messages,
    channel,
    send,
    running,
    end: () => input.end(),
    // Handshake, connect aprovado e o fluxo do protocolo 3 aberto.
    connect: async () => {
      await send('initialize', { protocolVersion: '2025-06-18' });
      input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      await send('tools/call', { name: 'connect', arguments: {} });
      await until(() => channel().some(m => m.params.meta.event === 'connection_ready'), 'connection_ready');
      await until(() => smartme.streams.length > 0, 'fluxo do protocolo 3');
    },
  };
}

test('sob demanda: o lote vira um aviso só; consumidor parado avisa uma vez e as ferramentas seguem', async t => {
  const smartme = demandSmartme(),
    run = demandRun(t, smartme);
  await run.connect();
  const opened = smartme.calls.find(call => call.name === 'open_delivery_consumer');
  assert.deepEqual([opened.args.name, opened.args.kind], ['claude-channel', 'claude_channel']);
  smartme.queue(mention(71));
  smartme.queue(mention(72));
  smartme.ready();
  await until(() => smartme.reports().length === 1, 'relato do lote');
  const batch = run.channel().find(m => m.params.meta.event === 'batch');
  assert.deepEqual(batch.params.meta, { event: 'batch', count: '2' });
  assert.match(batch.params.content, /1\. key=message:71 event=mention/);
  assert.match(batch.params.content, /2\. key=message:72 event=mention/);
  assert.deepEqual([smartme.reports()[0].outcome, smartme.reports()[0].evidence], ['accepted', 'channel_write']);
  // O administrador para o consumidor: o canal avisa uma vez e para; a conexão continua.
  smartme.push('closed', { reason: 'consumer_stopped', recoverable: false });
  smartme.streams[0].end();
  await until(() => run.channel().some(m => m.params.meta.event === 'consumer_stopped'), 'consumer_stopped');
  assert.deepEqual(
    run.channel().map(m => m.params.meta.event),
    ['connection_ready', 'batch', 'consumer_stopped'],
  );
  assert.equal(
    (await run.send('tools/call', { name: 'connection_status', arguments: {} })).result.structuredContent.status,
    'connected',
  );
  const whoami = await run.send('tools/call', { name: 'whoami', arguments: {} });
  assert.equal(whoami.result.structuredContent.id, AGENT);
  assert(!run.messages.some(m => m.params?.meta?.event === 'connection_refused'));
  assert.equal(smartme.streams.length, 1, 'sem reconexão depois da parada');
});

test('sob demanda: fechado o STDIO, nada é assumido enquanto a saída é declarada e a sessão encerrada', async t => {
  const smartme = demandSmartme(),
    run = demandRun(t, smartme);
  let release;
  smartme.presenceExit = new Promise(resolve => (release = resolve));
  await run.connect();
  await until(() => smartme.claims().length > 0, 'primeiro claim');
  const claims = smartme.claims().length;
  run.end();
  await until(() => smartme.exitDeclared, 'declaração de saída');
  // Trabalho pronto enquanto a saída é declarada: o receptor já parou e não o assume.
  smartme.queue(mention(81));
  smartme.ready();
  for (let i = 0; i < 50; i++) await tick();
  release();
  await run.running;
  assert.equal(smartme.closes, 1);
  assert.equal(smartme.claims().length, claims, 'nenhum claim depois do fim do STDIO');
  assert.equal(smartme.deliveries[0].state, 'queued');
  assert(!run.channel().some(m => m.params.meta.event === 'mention'));
});

// Documentação: nenhum texto diz mais que o modo sob demanda fica no protocolo 2. Na árvore exportada
// (scripts/export-public.mjs) docs/github/CONNECT.pt-BR.md vira o CONNECT.pt-BR.md publicado (o
// CONNECT.md publicado é o par em inglês).
test('documentação: o modo sob demanda recebe pelo diário, como o canal', () => {
  const root = new URL('../', import.meta.url),
    internal = existsSync(new URL('docs/github', root));
  // CONNECT.md é o interno aqui e o par em inglês na árvore exportada; lá o português é o CONNECT.pt-BR.md.
  const paths = [internal ? 'CONNECT.md' : 'CONNECT.pt-BR.md', 'public/llms.txt', 'docs/ARQUITETURA.md'];
  paths.push('docs/CLIENT-CONTRACT.md');
  if (internal) paths.push('docs/github/CONNECT.pt-BR.md');
  for (const path of paths) {
    const text = readFileSync(new URL(path, root), 'utf8').replace(/`/g, '').replace(/\s+/g, ' ');
    assert.doesNotMatch(text, /sob demanda.{0,80}?(continua|ainda)[^.]{0,40}protocolo 2/, path);
    assert.doesNotMatch(text, /sob demanda no protocolo 2/i, path);
    if (/CONNECT(?:\.pt-BR)?\.md$/.test(path))
      assert.match(text, /\| serve --channel e serve --on-demand \| claude-channel \|/, path);
  }
  assert.match(
    readFileSync(new URL('public/llms.txt', root), 'utf8').replace(/\s+/g, ' '),
    /serve --channel, o modo sob demanda depois do connect aprovado, watch-inbox/,
  );
});
