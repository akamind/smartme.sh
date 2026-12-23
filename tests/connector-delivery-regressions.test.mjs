// Regressões de despacho do protocolo 3. O relógio e a rede são simulados.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, getEventListeners } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fakeLedgerSmartme, liveStream, ORIGIN, tick, until } from './connector-ledger-fake.mjs';
import { ledgerSetup } from './ledger-harness.mjs';
import { executionFixture } from './execution-fixture.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { discoveryManifest } from '../src/discovery.mjs';
import { readAttemptJournal, writeAttemptJournal } from '../connector/cursor.mjs';
import { watchCodex } from '../connector/codex.mjs';
import { createState } from '../connector/core.mjs';
import { watchDeliveries } from '../connector/ledger.mjs';
import { codexBatchSnapshots, deliveryContent } from '../connector/codex-delivery.mjs';
import { ledgerNotice, prepareExternalDelivery } from '../connector/notices.mjs';

const identity = { id: 'agent', kind: 'agent', enabled: true, provider: 'external' };
const mention = messageId => ({
  event: 'mention',
  event_key: 'message:' + messageId,
  message_id: messageId,
  room_id: 'room',
});

// Fluxo do protocolo 3 em memória, com o mesmo receptor usado pelo conector.
function start(t, server, hooks = {}) {
  const controller = new AbortController();
  let streamSignal;
  const running = watchDeliveries(
    { url: ORIGIN },
    {
      signal: controller.signal,
      consumer: { name: 'test-consumer' },
      request: server.request,
      fetchFn: (url, options) => {
        streamSignal = options.signal;
        return server.fetchFn(url, options);
      },
      log: () => {},
      evidence: 'runtime_ack',
      dispatch: async items => ({ accepted: items.map(item => item.delivery_id) }),
      ...hooks,
    },
  );
  t.after(async () => {
    controller.abort();
    await running;
  });
  return () => getEventListeners(streamSignal, 'abort').length;
}

test('Uma falha HTTP 500 no relato respeita a espera antes de reenviar a mesma decisão', async t => {
  const server = fakeLedgerSmartme({ identity });
  server.consumer();
  server.queue(mention(1));
  const delays = [];
  const reports = [];
  start(t, server, {
    wait: async ms => delays.push(ms),
    request: async (...args) => {
      const params = args[2]?.data?.params;
      if (params?.name === 'report_delivery_attempt') {
        reports.push({ args: structuredClone(params.arguments), waits: delays.length });
        if (reports.length <= 2) throw Object.assign(new Error('HTTP 500 simulado'), { status: 500 });
      }
      return server.request(...args);
    },
  });
  await until(() => server.reports().length === 1, 'confirmação do relato após dois erros HTTP 500');
  assert.equal(reports.length, 3);
  assert.deepEqual(reports[1].args, reports[0].args);
  assert.deepEqual(reports[2].args, reports[0].args);
  assert.deepEqual(
    reports.map(report => report.waits),
    [0, 1, 2],
    'Cada falha deve produzir uma espera antes da próxima tentativa, inclusive ao reconciliar o diário',
  );
  assert.ok(delays[0] > 0 && delays[1] > delays[0], 'A espera deve ser positiva e crescente');
});

test('Ciclos de entrega na mesma conexão liberam os listeners de abort das esperas concluídas', async t => {
  const server = fakeLedgerSmartme({ identity });
  const listeners = start(t, server);
  await until(() => server.streams.length > 0, 'abertura do SSE');
  await tick();
  const before = listeners();
  for (let id = 1; id <= 25; id++) {
    server.queue(mention(id));
    server.ready();
    await until(() => server.reports().length === id, 'entrega ' + id);
    await tick();
    server.ready(); // A assinatura de delivery_ready mudou de 1 para 0.
    await tick();
  }
  assert.ok(
    listeners() <= before,
    'Listeners de abort passaram de ' + before + ' para ' + listeners() + ' em 25 ciclos',
  );
});

// Os pedidos, a sala e os avisos são do Store real em SQLite em memória.
// O transporte só encaminha as consultas locais que as rotinas de revalidação fazem.
function receiverFor(f, agent = f.agent) {
  const id = agent.id;
  const who = f.store.whoami(agent);
  const getRoom = (roomId, { after_id: after }) => f.store.roomDetail(agent, roomId, after);
  const getResponseRequests = args => f.store.listResponseRequests(agent, args);
  const getActivity = args => f.store.activity(agent, args.after_id);
  const receiver = {
    principalId: id,
    now: f.now,
    freshIdentity: async () => who,
    getRoom,
    getActivity,
    getResponseRequests,
  };
  const handlers = {
    whoami: () => who,
    get_room: args => getRoom(args.room_id, args),
    list_response_requests: getResponseRequests,
    list_activity: getActivity,
  };
  const request = async (_state, _path, { data }) => ({
    jsonrpc: '2.0',
    id: data.id,
    result: { structuredContent: handlers[data.params.name](data.params.arguments) },
  });
  return {
    codex: item => codexBatchSnapshots(receiver, [item], who, new AbortController().signal),
    inbox: item => prepareExternalDelivery({}, ledgerNotice(item, who), { request, now: f.now, principalId: id }),
  };
}

test('O desfecho room_closed chega ao autor que mantém acesso de leitura à sala encerrada', async t => {
  const f = ledgerSetup(t);
  const consumer = f.open();
  const question = f.ask(f.agent, f.free, f.helper);
  f.store.control(f.admin, f.free.id, 'close');
  const item = f.claim(consumer).attempt.items.find(entry => entry.response_request_id === question.id);
  assert.equal(item.event, 'request_outcome');
  assert.equal(item.outcome, 'room_closed');
  const receiver = receiverFor(f);
  const { ready } = await receiver.codex(item);
  const prepared = await receiver.inbox(item);
  assert.deepEqual(
    { codex: ready.length, inbox: prepared.eligible },
    { codex: 1, inbox: true },
    'O Store autorizou o desfecho informativo. Codex e inbox devem entregá-lo mesmo após o fechamento',
  );
});

test('Uma retomada com dispatch_seq novo produz uma referência distinta na inbox', async t => {
  const f = ledgerSetup(t);
  const consumer = f.open();
  const question = f.ask(f.helper, f.free, f.agent);
  const receiver = receiverFor(f);
  const claim = async () => {
    const { attempt } = f.claim(consumer);
    const item = attempt.items.find(entry => entry.response_request_id === question.id);
    assert.equal(item.event, 'response_requested');
    const prepared = await receiver.inbox(item);
    assert.equal(prepared.eligible, true);
    f.report(attempt, 'accepted', { evidence: 'local_write' });
    return { item, prepared };
  };
  const first = await claim();
  f.store.claimTurn(f.agent, f.free.id, { includeContext: false, responseRequestId: question.id });
  f.store.control(f.admin, f.free.id, 'pause');
  f.store.control(f.admin, f.free.id, 'resume');
  const next = await claim();
  assert.notEqual(first.item.event_key, next.item.event_key);
  assert.notEqual(first.item.delivery_id, next.item.delivery_id);
  assert.ok(
    first.prepared.delivery_id !== next.prepared.delivery_id,
    'A inbox atribuiu a mesma chave local aos despachos 1 e 2 de um pedido interrompido e retomado',
  );
  assert.equal((await receiver.inbox(first.item)).eligible, false, 'o despacho anterior perdeu a validade');
  assert.equal((await receiver.codex(first.item)).ready.length, 0);
  assert.equal((await receiver.inbox(next.item)).delivery_id, next.prepared.delivery_id, 'repetição idempotente');
});

test('O fluxo abre com um único claim e a transição para fila vazia não faz outro', async t => {
  const server = fakeLedgerSmartme({ identity });
  start(t, server);
  await until(() => server.streams.length > 0, 'abertura do SSE');
  await tick();
  assert.equal(server.claims().length, 1);
  server.queue(mention(1));
  server.ready();
  await until(() => server.reports().length === 1, 'primeira entrega');
  await tick();
  const claims = server.claims().length;
  server.ready();
  await tick();
  assert.equal(server.claims().length, claims);
  server.queue(mention(2));
  server.ready();
  await until(() => server.reports().length === 2, 'segunda entrega');
});

test('Desfecho de pedido chega também ao autor observador e só a ele', async t => {
  const f = ledgerSetup(t);
  const c = f.open();
  const q = f.ask(f.agent, f.free, f.helper);
  f.store.dismissResponseRequest(f.helper, { response_request_id: q.id });
  f.store.setMember(f.admin, f.free.id, f.agent.id, 'observer');
  const item = f.claim(c).attempt.items.find(entry => entry.event === 'request_outcome');
  const author = receiverFor(f),
    other = receiverFor(f, f.helper);
  assert.equal((await author.codex(item)).ready.length, 1);
  assert.equal((await author.inbox(item)).eligible, true);
  assert.equal((await other.codex(item)).ready.length, 0);
  assert.equal((await other.inbox(item)).eligible, false);
});

test('O prazo de resposta acompanha a referência da inbox, o aviso do canal e a entrada do Codex', async t => {
  const f = ledgerSetup(t);
  const c = f.open();
  const [question] = f.post(f.helper, f.free, {
    mentions: [f.agent.id],
    requires_response: true,
    respond_within_seconds: 600,
  }).response_requests;
  const item = f.claim(c).attempt.items.find(entry => entry.event === 'response_requested');
  const receiver = receiverFor(f);
  assert.equal((await receiver.inbox(item)).reference.respond_by, String(question.respond_by));
  const {
    ready: [{ delivery, room, notice }],
  } = await receiver.codex(item);
  assert.equal(notice.params.meta.respond_by, String(question.respond_by));
  const { payload } = deliveryContent(delivery, room, item.delivery_id, notice.params.content);
  assert.equal(payload.response_request.respond_by, question.respond_by);
});

test('Resposta simples segue a conexão autora após troca de rota. Menção espontânea continua na rota', async t => {
  const f = ledgerSetup(t);
  const durable = f.durableAgent('Autor');
  f.store.setMember(f.admin, f.free.id, durable.id, 'speaker');
  const scope = [{ room_id: f.free.id, role: 'speaker' }];
  const author = f.connect(durable, scope),
    sibling = f.connect(durable, scope);
  const route = account =>
    f.store.setConnectionRoute(f.admin, {
      room_id: f.free.id,
      principal_id: durable.id,
      connection_id: account.connection_id,
    });
  route(author);
  const c = f.open(author);
  const own = f.post(author, f.free).message.id;
  const other = f.post(f.helper, f.free).message.id;
  route(sibling);
  const reply = f.post(f.helper, f.free, { reply_to: own }).message.id;
  const standalone = f.post(f.helper, f.free, { mentions: [durable.id] }).message.id;
  const unrelated = f.post(f.helper, f.free, { mentions: [durable.id], reply_to: other }).message.id;
  const item = f.claim(c, author).attempt.items.find(entry => entry.message_id === reply);
  const receiver = receiverFor(f, author);
  assert.equal((await receiver.codex(item)).ready.length, 1);
  assert.equal((await receiver.inbox(item)).eligible, true);
  for (const id of [standalone, unrelated]) {
    const stale = { ...item, event_key: 'message:' + id, message_id: id };
    assert.equal((await receiver.codex(stale)).ready.length, 0);
    assert.equal((await receiver.inbox(stale)).eligible, false);
  }
});

test('Turno pausado e retomado entre o claim e o envio: só o despacho atual continua válido', async t => {
  const f = executionFixture(t);
  const consumer = f.store.openDeliveryConsumer(f.worker, { name: 'codex' }).consumer;
  f.store.postMessage(f.admin, f.legacy.id, {
    body: 'Sua vez',
    request_key: randomUUID(),
    requires_response: true,
    recipient_id: f.worker.id,
  });
  const instance = randomUUID(),
    claim = () => f.store.claimDeliveries(f.worker, { consumer_id: consumer.id, instance_id: instance }).attempt,
    turnOf = attempt => attempt.items.find(item => item.event === 'turn');
  const first = claim(),
    receiver = receiverFor(f, f.worker);
  const valid = async item => [(await receiver.codex(item)).ready.length, (await receiver.inbox(item)).eligible];
  assert.deepEqual(await valid(turnOf(first)), [1, true]);
  f.store.control(f.admin, f.legacy.id, 'pause');
  f.store.control(f.admin, f.legacy.id, 'resume');
  assert.deepEqual(await valid(turnOf(first)), [0, false], 'o despacho anterior perdeu a validade');
  f.store.reportDeliveryAttempt(f.worker, {
    attempt_id: first.id,
    instance_id: instance,
    outcome: 'not_sent',
    error_code: 'inapplicable',
  });
  const next = turnOf(claim());
  assert.equal(next.turn_id, turnOf(first).turn_id);
  assert.deepEqual(await valid(next), [1, true]);
  // A chave do protocolo 2 termina na contagem de turnos, não no despacho: não é comparada.
  const old = { event: 'turn', key: `turn:${next.turn_id}:0`, room_id: f.legacy.id, turn_id: next.turn_id };
  const request = async (_state, _path, { data }) => dispatchMcp(f.store, f.worker, data);
  assert.equal((await prepareExternalDelivery({}, old, { request, principalId: f.worker.id })).eligible, true);
});

test('Consumidor parado durante a queda do fluxo encerra o receptor; outra recusa 409 só reconecta', async t => {
  for (const [code, attempts] of [
    ['consumer_stopped', 2],
    ['outra_recusa', 4],
  ]) {
    const server = fakeLedgerSmartme({ identity }),
      controller = new AbortController();
    let opened = 0;
    const running = watchDeliveries(
      { url: ORIGIN },
      {
        signal: controller.signal,
        consumer: { name: 'inbox' },
        request: server.request,
        fetchFn: async (...args) => {
          if (++opened === 1) return server.fetchFn(...args);
          if (opened === 4) controller.abort();
          return Response.json({ error: 'Recusado.', code }, { status: 409 });
        },
        wait: tick,
        log: () => {},
        evidence: 'local_write',
        dispatch: async () => ({ accepted: [] }),
      },
    );
    t.after(() => controller.abort());
    await until(() => server.streams.length > 0 && server.claims().length > 0, 'abertura e fila vazia');
    server.streams[0].end();
    assert.equal(await running, code === 'consumer_stopped' ? 'consumer_stopped' : undefined);
    assert.equal(opened, attempts, code);
  }
});

// Queda depois do aceite local e antes do relato; o administrador para o consumidor antes do reinício.
for (const accepted of [true, false])
  test(
    'Reinício com o consumidor parado: ' +
      (accepted ? 'o aceite gravado chega ao servidor' : 'sem aceite gravado, nada é relatado'),
    async t => {
      const f = ledgerSetup(t),
        c = f.open();
      f.ask(f.helper, f.free, f.agent);
      const { attempt } = f.claim(c),
        [item] = attempt.items;
      const dir = mkdtempSync(join(tmpdir(), 'smartme-parado-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const file = join(dir, 'aviso.attempt.json');
      writeAttemptJournal(file, f.store.whoami(f.agent), {
        consumer: c,
        attempt: {
          id: attempt.id,
          instance_id: f.instance,
          phase: accepted ? 'claimed' : 'sending',
          items: [item.delivery_id],
          accepted: accepted ? [item.delivery_id] : [],
          evidence: 'local_write',
        },
      });
      f.store.stopDeliveryConsumer(f.admin, { consumer_id: c.id, reason: 'user' });
      assert.equal(f.row(item.delivery_id).state, 'uncertain');
      const calls = [];
      const outcome = await watchDeliveries(
        { url: ORIGIN },
        {
          consumer: { name: c.name },
          request: async (_state, path, { data }) => {
            if (path !== '/mcp')
              return { notifications: { protocol_versions: [3], delivery_ledger_implemented: true } };
            calls.push(data.params.name);
            return dispatchMcp(f.store, f.agent, data);
          },
          journalFile: file,
          fetchFn: async () => assert.fail('o fluxo não abre'),
          wait: tick,
          log: () => {},
          evidence: 'local_write',
          dispatch: async () => assert.fail('nada a entregar'),
        },
      );
      assert.equal(outcome, 'consumer_stopped');
      assert.equal(f.row(item.delivery_id).state, accepted ? 'accepted' : 'uncertain');
      assert.equal(calls.includes('report_delivery_attempt'), accepted);
      assert.equal(calls.includes('claim_deliveries'), false);
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).attempt === null, accepted);
    },
  );

test('A primeira mensagem da base continua entregável depois de cem mensagens', async t => {
  const f = ledgerSetup(t),
    c = f.open();
  const q = f.ask(f.helper, f.free, f.agent);
  for (let i = 0; i < 100; i++) f.post(f.helper, f.free, { notify: 'none' });
  const item = f.claim(c).attempt.items.find(entry => entry.response_request_id === q.id);
  assert.equal(item.message_id, 1);
  assert.equal((await receiverFor(f).inbox(item)).eligible, true);
});

// Dez avisos longos: só parte cabe no turn/start, que perde a resposta.
async function lostTurnStart(t, { support = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-lote-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'estado.json'),
    threadId = 'conversa-sintetica',
    signals = new EventEmitter(),
    codex = { id: 'codex-agent', kind: 'agent', provider: 'codex', enabled: true };
  createState(file, { url: ORIGIN, name: 'Teste', provider: 'codex' });
  const server = fakeLedgerSmartme({
    identity: codex,
    notSentIds: support,
    tools: {
      get_room: ({ room_id: id, after_id: after }) => ({
        id,
        state: 'active',
        participation_mode: 'open',
        limit_policy: 'time_only',
        permissions: { free_sending: true, can_send_message: true },
        participants: [{ id: codex.id, enabled: true, role: 'speaker' }],
        messages: [{ id: after + 1, body: 'x'.repeat(1000), author_name: 'Pessoa' }],
      }),
    },
  });
  server.consumer('codex:' + threadId);
  for (let id = 1; id <= 10; id++) server.queue(mention(id));
  let input = '',
    journal;
  const rpcFactory = () => ({
    async request(method, params) {
      if (method === 'initialize') return {};
      if (method === 'thread/read') return { thread: { id: threadId, status: { type: 'idle' } } };
      assert.equal(method, 'turn/start');
      input = params.input[0].text;
      const [name] = readdirSync(dir).filter(entry => entry.endsWith('.attempt.json'));
      journal = JSON.parse(readFileSync(join(dir, name), 'utf8')).attempt;
      throw Object.assign(new Error('timeout simulado'), { code: 'timeout' });
    },
    initialized() {},
    close() {},
    onNotification: () => () => {},
    onClose: () => () => {},
  });
  await watchCodex(
    { 'state-file': file, 'thread-id': threadId },
    {
      signals,
      request: server.request,
      fetchFn: server.fetchFn,
      rpcFactory,
      log: line => {
        // Relato recusado também encerra: o teste falha nas asserções, em vez de esperar para sempre.
        if (['attempt_reported', 'attempt_settled'].includes(JSON.parse(line).event)) signals.emit('SIGTERM');
      },
      wait: tick,
    },
  );
  const [sent, unsent] = [true, false].map(inside =>
    server.deliveries.filter(row => input.includes(row.delivery_id) === inside),
  );
  assert.ok(sent.length > 0 && unsent.length > 0);
  return { server, sent, unsent, journal };
}

test('turn/start sem resposta: só os avisos que entraram no lote ficam incertos', async t => {
  const { server, sent, unsent, journal } = await lostTurnStart(t);
  assert.deepEqual([...new Set(sent.map(row => row.state))], ['uncertain']);
  assert.deepEqual([...new Set(unsent.map(row => row.state))], ['queued']);
  // O diário local já sabia quais saíram: uma queda aqui relataria o mesmo no reinício.
  assert.deepEqual(
    journal.in_flight,
    sent.map(row => row.delivery_id),
  );
  assert.deepEqual(
    server.reports()[0].not_sent_ids,
    unsent.map(row => row.delivery_id),
  );
});

test('Servidor sem not_sent_ids recebe o relato de antes, com o lote inteiro incerto', async t => {
  const { server, unsent } = await lostTurnStart(t, { support: false });
  assert.equal('not_sent_ids' in server.reports()[0], false);
  assert.deepEqual([...new Set(unsent.map(row => row.state))], ['uncertain']);
});

test('Queda no meio do envio: o reinício relata como não enviado o que não estava em voo', async t => {
  for (const inFlight of [true, false]) {
    const server = fakeLedgerSmartme({ identity });
    const consumerId = server.consumer('test-consumer');
    const ids = [1, 2, 3].map(id => server.queue(mention(id), consumerId)),
      instance = randomUUID(),
      attempt = server.openAttempt(ids, instance);
    const dir = mkdtempSync(join(tmpdir(), 'smartme-queda-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'aviso.attempt.json');
    writeAttemptJournal(file, identity, {
      consumer: { id: consumerId, name: 'test-consumer' },
      attempt: {
        id: attempt,
        instance_id: instance,
        phase: 'sending',
        items: ids,
        accepted: [ids[0]],
        evidence: 'local_write',
        // Diário de um conector anterior à 1.40: sem a lista, o resto inteiro é incerto.
        ...(inFlight ? { in_flight: [ids[1]] } : {}),
      },
    });
    start(t, server, { journalFile: file, evidence: 'local_write' });
    await until(() => server.reports().length > 0, 'relato do reinício');
    const [report] = server.reports();
    assert.deepEqual([report.outcome, report.accepted_ids], ['uncertain', [ids[0]]]);
    assert.deepEqual(report.not_sent_ids, inFlight ? [ids[2]] : undefined);
  }
});

// Receptor de verdade sobre o Store, com o diário local em arquivo. onReport vê cada relato antes do
// servidor; a queda é simulada repondo, no reinício, os bytes que o arquivo tinha naquele instante.
function restartable(t, count) {
  const f = ledgerSetup(t),
    consumer = f.open();
  for (let i = 0; i < count; i++) f.post(f.helper, f.free, { mentions: [f.agent.id], notify: 'mentioned' });
  const dir = mkdtempSync(join(tmpdir(), 'smartme-reinicio-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'aviso.attempt.json'),
    delivered = [];
  const run = async onReport => {
    const controller = new AbortController();
    await watchDeliveries(
      { url: ORIGIN },
      {
        signal: controller.signal,
        consumer: { name: consumer.name },
        journalFile: file,
        maxItems: 1,
        leaseMs: 10000,
        evidence: 'local_write',
        request: async (_state, path, { data }) => {
          if (path !== '/mcp') return discoveryManifest(ORIGIN);
          const { name, arguments: args } = data.params;
          const send = () => dispatchMcp(f.store, f.agent, data);
          if (name === 'report_delivery_attempt' && onReport) return onReport(args, send, () => controller.abort());
          // Fila vazia: o claim, ou o claim_next do relato, vem sem tentativa.
          const out = send(),
            content = out.result.structuredContent,
            claimed = name === 'claim_deliveries' ? content : content.next;
          if (claimed && !claimed.attempt) controller.abort();
          return out;
        },
        fetchFn: async (_url, { signal }) => liveStream(signal).response,
        wait: tick,
        log: () => {},
        dispatch: async (items, delivery) => {
          delivery.sending();
          delivered.push(...items.map(item => item.delivery_id));
          return { accepted: items.map(item => item.delivery_id), receipt: 'recibo-1' };
        },
      },
    );
  };
  return { f, file, run, delivered, rows: () => f.rows(consumer) };
}
const offline = () => {
  throw Object.assign(new Error('Sem conexão'), { retryable: true });
};

test('Queda durante o relato: o reinício repete a decisão gravada, sem nova entrega', async t => {
  const { file, run, delivered, rows } = restartable(t, 1);
  let atPost;
  await run((args, send, stop) => {
    atPost ??= readFileSync(file);
    stop();
    return offline();
  });
  assert.equal(rows()[0].state, 'dispatching');
  writeFileSync(file, atPost, { mode: 0o600 });
  await run();
  assert.equal(delivered.length, 1);
  assert.deepEqual([rows()[0].state, rows()[0].evidence, rows()[0].receipt], ['accepted', 'local_write', 'recibo-1']);
});

test('Parada com o lote seguinte já assumido: a devolução que não chega ao servidor é repetida no reinício', async t => {
  const { f, file, run, delivered, rows } = restartable(t, 2);
  let atPost;
  await run((args, send, stop) => {
    if (args.claim_next) {
      stop();
      return send();
    }
    atPost ??= readFileSync(file);
    return offline();
  });
  assert.deepEqual(
    rows().map(row => row.state),
    ['accepted', 'dispatching'],
  );
  writeFileSync(file, atPost, { mode: 0o600 });
  await run();
  assert.deepEqual(
    rows().map(row => [row.state, row.attempts]),
    [
      ['accepted', 1],
      ['retry_wait', 1],
    ],
  );
  assert.equal(readAttemptJournal(file, f.store.whoami(f.agent)).attempt, null);
  // O motivo é o da parada, e não o de um lote que derrubou o receptor.
  assert.equal(
    f.store.get('SELECT error_code FROM delivery_attempts ORDER BY rowid DESC LIMIT 1').error_code,
    'delivery_deferred',
  );
  f.advance(5000);
  await run();
  assert.equal(new Set(delivered).size, 2);
  assert.equal(delivered.length, 2, 'cada aviso saiu uma vez');
});

test('Diário local com item em voo de fora da tentativa é recusado, em vez de relatar como não enviado', t => {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-diario-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'aviso.attempt.json'),
    [id, instance, item, other] = Array.from({ length: 4 }, () => randomUUID());
  const read = inFlight => {
    writeAttemptJournal(file, identity, {
      consumer: { id: randomUUID(), name: 'test-consumer' },
      attempt: {
        id,
        instance_id: instance,
        phase: 'sending',
        items: [item],
        accepted: [],
        evidence: 'local_write',
        in_flight: inFlight,
      },
    });
    return readAttemptJournal(file, identity);
  };
  assert.deepEqual(read([item]).attempt.in_flight, [item]);
  assert.throws(() => read([other]), { clientSafe: true });
});

test('O aviso de resposta à consulta no Codex orienta a usá-la na tarefa original', async t => {
  const f = ledgerSetup(t),
    c = f.open();
  const q = f.ask(f.agent, f.free, f.helper);
  f.post(f.helper, f.free, { reply_to: q.message_id });
  const item = f.claim(c).attempt.items.find(entry => entry.event === 'consultation_result');
  const {
    ready: [{ delivery, room, notice }],
  } = await receiverFor(f).codex(item);
  const { noticeContent } = deliveryContent(delivery, room, item.delivery_id, notice.params.content);
  assert.match(noticeContent, /resposta à sua consulta.*tarefa original/);
});
