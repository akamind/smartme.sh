// Receptor com diário de entregas (1.13, F4): watchDeliveries detecta o diário pelo manifesto, abre o
// consumidor importando o cursor antigo uma vez, ouve o SSE protocolo 3, assume, entrega e relata, e
// mantém o diário local de tentativa (<cursor>.attempt.json, 0600, sending antes do runtime). Sem o
// diário no servidor, segue no protocolo 2. O smartme.sh é o simulado de connector-ledger-fake.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watchDeliveries } from '../public/client.mjs';
import { ORIGIN, fakeLedgerSmartme, until, tick } from './connector-ledger-fake.mjs';

const TOKEN = 'CREDENCIAL-QUE-NAO-PODE-IR-PARA-O-LOG-' + 'x'.repeat(10);
const state = { url: ORIGIN, token: TOKEN };
const identity = { id: 'agent-1', kind: 'agent', provider: 'external', enabled: true };
const INSTANCE = '11111111-1111-4111-8111-111111111111';
const mention = id => ({ event_key: 'message:' + id, event: 'mention', room_id: 'room-1', message_id: id });
function journalPath(t) {
  const dir = mkdtempSync(join(tmpdir(), 'smartme-ledger-core-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'cursor.json.attempt.json');
}
const readJournal = file => JSON.parse(readFileSync(file, 'utf8'));
// Diário local como o de uma execução que caiu com a tentativa aberta.
function writeJournal(file, consumerId, attempt) {
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      principal_id: identity.id,
      consumer: { id: consumerId, name: 'test-consumer' },
      attempt: { instance_id: INSTANCE, evidence: 'local_write', accepted: [], ...attempt },
    }),
    { mode: 0o600 },
  );
}
const hasEvent = name => logs => logs.some(item => item.event === name);
// Execução do receptor até `stopWhen` (ou até ele terminar sozinho); devolve resultado, logs e esperas.
// A condição também é conferida a cada linha de log, para parar antes do próximo claim.
async function run(smartme, options = {}, stopWhen) {
  const controller = new AbortController(),
    logs = [],
    waits = [],
    check = () => {
      if (stopWhen && !controller.signal.aborted && stopWhen(logs)) controller.abort();
      return controller.signal.aborted;
    };
  const running = watchDeliveries(state, {
    provider: 'external',
    signal: controller.signal,
    request: smartme.request,
    fetchFn: smartme.fetchFn,
    log: line => {
      logs.push(JSON.parse(line));
      check();
    },
    wait: async ms => {
      waits.push(ms);
      await tick();
    },
    consumer: { name: 'test-consumer', kind: 'other' },
    evidence: 'local_write',
    dispatch: async items => ({ accepted: items.map(item => item.delivery_id) }),
    ...options,
  });
  if (stopWhen) await until(check, 'condição do teste');
  const outcome = await running;
  return { outcome, logs, waits, events: logs.map(item => item.event) };
}
// Fila o lote quando o consumidor existir e avisa pelo SSE; para no primeiro relato.
const queueThenReport = (smartme, items) => logs => {
  if (smartme.streams.length && !smartme.deliveries.length) {
    for (const item of items) smartme.queue(item);
    smartme.ready();
  }
  return hasEvent('attempt_reported')(logs);
};

test('sem o diário no manifesto, segue no protocolo 2 com notify e sem ferramentas do diário', async () => {
  for (const ledger of [false, null]) {
    const smartme = fakeLedgerSmartme({ identity, ledger }),
      seen = [];
    const result = await run(smartme, {
      notify: async () => {},
      cursorFile: '/cursor-p2.json',
      events: async (_state, options) => {
        seen.push(['notify', 'cursorFile', 'onConnected'].filter(key => Object.hasOwn(options, key)));
        return 'identity_refused';
      },
    });
    assert.equal(result.outcome, 'identity_refused', 'o resultado do p2 volta como está');
    assert.deepEqual(seen, [['notify', 'cursorFile', 'onConnected']]);
    assert.deepEqual(smartme.calls, [], 'nenhuma ferramenta do diário');
    assert.deepEqual(smartme.paths, ['/.well-known/smartme.json'], 'detecção só pelo manifesto');
  }
});

test('sem dispatch, consumidor ou evidência válidos, nem consulta o manifesto', async () => {
  for (const options of [{ dispatch: undefined }, { consumer: { name: 'Nome Inválido' } }, { evidence: 'read' }]) {
    const smartme = fakeLedgerSmartme({ identity });
    const result = await run(smartme, { ...options, events: async () => 'p2' });
    assert.equal(result.outcome, 'p2');
    assert.deepEqual(smartme.paths, []);
  }
});

test('manifesto ilegível: o p2 confere de novo ao conectar e passa ao diário quando ele aparece', async () => {
  const smartme = fakeLedgerSmartme({ identity, ledger: null });
  let p2Runs = 0;
  const result = await run(
    smartme,
    {
      events: async (_state, options) => {
        p2Runs++;
        smartme.ledger = true; // o servidor volta (ou é atualizado) antes da primeira conexão do p2
        await options.onConnected();
        assert(options.signal.aborted, 'o p2 é encerrado pela atualização');
      },
    },
    hasEvent('ledger_mode'),
  );
  assert.equal(p2Runs, 1);
  assert(result.events.includes('ledger_available'));
  assert.equal(smartme.calls.filter(call => call.name === 'open_delivery_consumer').length, 1);
});

test('servidor que anuncia o diário mas recusa o p3 espera, confere de novo e cai no p2', async () => {
  const smartme = fakeLedgerSmartme({ identity });
  let protocol3 = 0;
  const fetchFn = async (url, options) => {
    if (new URL(url).searchParams.get('protocol') === '3' && ++protocol3 === 1) {
      smartme.ledger = false; // rollback do servidor entre o manifesto e o fluxo
      return new Response('{}', { status: 400 });
    }
    return smartme.fetchFn(url, options);
  };
  const result = await run(smartme, { fetchFn, events: async () => 'p2' });
  assert.equal(result.outcome, 'p2');
  assert(result.events.includes('ledger_fallback'));
  assert.equal(result.waits.length >= 1, true, 'espera antes de conferir de novo');
});

test('credencial listen não abre consumidor: segue no p2 sem conferir de novo', async () => {
  const listen = {
    ...identity,
    connection: { id: 'conn-1', generation: 1, state: 'active', credential_kind: 'listen' },
  };
  const smartme = fakeLedgerSmartme({ identity: listen });
  let recheck;
  const result = await run(smartme, {
    events: async (_state, options) => {
      await options.onConnected();
      await options.onConnected();
      recheck = smartme.paths.filter(path => path === '/.well-known/smartme.json').length;
      return 'p2';
    },
  });
  assert.equal(result.outcome, 'p2');
  assert.equal(recheck, 1, 'um manifesto só');
  assert(!smartme.calls.some(call => call.name === 'open_delivery_consumer'));
  assert.deepEqual(result.logs.find(item => item.event === 'ledger_fallback').reason, 'listen_credential');
});

test('importa o cursor antigo só na primeira abertura; diário local 0600 com o consumidor', async t => {
  const journalFile = journalPath(t),
    cursorFile = journalFile.replace(/\.attempt\.json$/, '');
  writeFileSync(
    cursorFile,
    JSON.stringify({ principal_id: identity.id, after_id: 41, private_after_id: 7, seen: ['message:41'] }),
    { mode: 0o600 },
  );
  const smartme = fakeLedgerSmartme({ identity });
  await run(smartme, { cursorFile, journalFile }, hasEvent('ledger_mode'));
  await run(smartme, { cursorFile, journalFile }, hasEvent('ledger_mode'));
  assert.deepEqual(
    smartme.calls.filter(call => call.name === 'open_delivery_consumer').map(call => call.args),
    [
      { name: 'test-consumer', kind: 'other', start: 'cursor', after_id: 41, private_after_id: 7 },
      { name: 'test-consumer', kind: 'other' },
    ],
  );
  assert.equal(statSync(journalFile).mode & 0o777, 0o600);
  const journal = readJournal(journalFile);
  assert.equal(journal.principal_id, identity.id);
  assert.equal(journal.consumer.name, 'test-consumer');
  assert.equal(journal.attempt, null);
  assert(!readFileSync(journalFile, 'utf8').includes(TOKEN));
});

test('cursor de outra identidade não é importado: o consumidor começa na cabeça', async t => {
  const journalFile = journalPath(t),
    cursorFile = journalFile.replace(/\.attempt\.json$/, '');
  writeFileSync(cursorFile, JSON.stringify({ principal_id: 'outro', after_id: 41, private_after_id: 7 }), {
    mode: 0o600,
  });
  const smartme = fakeLedgerSmartme({ identity });
  await run(smartme, { cursorFile, journalFile }, hasEvent('ledger_mode'));
  assert.deepEqual(smartme.calls.find(call => call.name === 'open_delivery_consumer').args, {
    name: 'test-consumer',
    kind: 'other',
  });
});

test('delivery_ready assume, grava sending antes do runtime e relata accepted com evidência e recibo', async t => {
  const journalFile = journalPath(t),
    smartme = fakeLedgerSmartme({ identity }),
    phases = [],
    received = [];
  const result = await run(
    smartme,
    {
      journalFile,
      dispatch: async (items, delivery) => {
        received.push(...items.map(item => item.event_key));
        phases.push(readJournal(journalFile).attempt.phase);
        delivery.sending();
        // Aqui seria a chamada ao runtime: o diário local já diz sending.
        phases.push(readJournal(journalFile).attempt.phase);
        return { accepted: items.map(item => item.delivery_id), receipt: 'turn:abc-1' };
      },
    },
    queueThenReport(smartme, [mention(51), mention(52)]),
  );
  assert.deepEqual(received, ['message:51', 'message:52']);
  assert.deepEqual(phases, ['claimed', 'sending']);
  const [report] = smartme.reports();
  assert.deepEqual(
    { outcome: report.outcome, evidence: report.evidence, receipt: report.receipt, partial: 'accepted_ids' in report },
    { outcome: 'accepted', evidence: 'local_write', receipt: 'turn:abc-1', partial: false },
  );
  assert(smartme.deliveries.every(item => item.state === 'accepted'));
  assert.equal(readJournal(journalFile).attempt, null);
  assert.deepEqual(
    { max_items: smartme.claims()[0].args.max_items, lease_ms: smartme.claims()[0].args.lease_ms },
    { max_items: 10, lease_ms: 120000 },
  );
  assert(!JSON.stringify(result.logs).includes(TOKEN));
});

test('recibo fora do padrão fechado não sai no relato', async () => {
  const smartme = fakeLedgerSmartme({ identity });
  await run(
    smartme,
    { dispatch: async items => ({ accepted: items.map(item => item.delivery_id), receipt: 'tem espaço e /barra' }) },
    queueThenReport(smartme, [mention(53)]),
  );
  assert(!Object.hasOwn(smartme.reports()[0], 'receipt'));
});

test('reinício: tentativa claimed vira not_sent e sending vira uncertain, com o instance_id do diário', async t => {
  for (const phase of ['claimed', 'sending']) {
    const journalFile = journalPath(t),
      smartme = fakeLedgerSmartme({ identity }),
      consumerId = smartme.consumer(),
      deliveryId = smartme.queue(mention(61)),
      attemptId = smartme.openAttempt([deliveryId], INSTANCE);
    writeJournal(journalFile, consumerId, { id: attemptId, items: [deliveryId], phase });
    await run(smartme, { journalFile }, hasEvent('attempt_reported'));
    const report = smartme.attempts.get(attemptId).report;
    assert.equal(report.instance_id, INSTANCE, 'relata com a instância que assumiu');
    assert.equal(report.outcome, phase === 'sending' ? 'uncertain' : 'not_sent');
    assert.equal(smartme.deliveries[0].state, phase === 'sending' ? 'uncertain' : 'retry_wait');
    assert.equal(readJournal(journalFile).attempt, null);
  }
});

test('reinício com aceitos item a item relata accepted_ids e uncertain para o resto', async t => {
  const journalFile = journalPath(t),
    smartme = fakeLedgerSmartme({ identity }),
    consumerId = smartme.consumer(),
    first = smartme.queue(mention(71)),
    second = smartme.queue(mention(72)),
    attemptId = smartme.openAttempt([first, second], INSTANCE);
  writeJournal(journalFile, consumerId, { id: attemptId, items: [first, second], phase: 'sending', accepted: [first] });
  await run(smartme, { journalFile }, hasEvent('attempt_reported'));
  const report = smartme.attempts.get(attemptId).report;
  assert.deepEqual(
    { outcome: report.outcome, accepted_ids: report.accepted_ids, evidence: report.evidence },
    { outcome: 'uncertain', accepted_ids: [first], evidence: 'local_write' },
  );
  assert.deepEqual(
    smartme.deliveries.map(item => item.state),
    ['accepted', 'uncertain'],
  );
});

test('reinício com todos os itens aceitos relata accepted sem error_code; repetido depois do relato, duplicate', async t => {
  const original = attemptId => ({
    attempt_id: attemptId,
    instance_id: INSTANCE,
    outcome: 'accepted',
    evidence: 'local_write',
  });
  for (const reportedBefore of [false, true]) {
    const journalFile = journalPath(t),
      smartme = fakeLedgerSmartme({ identity }),
      consumerId = smartme.consumer(),
      ids = [81, 82].map(id => smartme.queue(mention(id))),
      attemptId = smartme.openAttempt(ids, INSTANCE);
    // Queda depois do último accepted(id) e antes de apagar a tentativa do diário (fase claimed).
    writeJournal(journalFile, consumerId, { id: attemptId, items: ids, phase: 'claimed', accepted: ids });
    // O relato original pode ter chegado ao servidor antes da queda: o simulado o guarda como o real.
    if (reportedBefore) {
      const args = original(attemptId);
      Object.assign(smartme.attempts.get(attemptId), {
        state: 'reported',
        signature: JSON.stringify(args),
        report: args,
      });
      for (const item of smartme.deliveries) Object.assign(item, { state: 'accepted', evidence: 'local_write' });
    }
    const { events } = await run(smartme, { journalFile }, logs =>
      logs.some(item => ['attempt_reported', 'attempt_settled'].includes(item.event)),
    );
    assert.deepEqual(
      events.filter(event => event.startsWith('attempt_')),
      ['attempt_reported'],
      'relato aceito (ou duplicate), não recusado',
    );
    const report = smartme.attempts.get(attemptId).report;
    assert.deepEqual(
      [report.outcome, report.error_code, report.accepted_ids, report.evidence],
      ['accepted', undefined, undefined, 'local_write'],
    );
    assert.deepEqual(
      smartme.deliveries.map(item => item.state),
      ['accepted', 'accepted'],
    );
    assert.equal(readJournal(journalFile).attempt, null);
  }
});

test('escrita item a item: sending só com um item em voo; queda entre itens relata not_sent para os não escritos', async t => {
  const journalFile = journalPath(t),
    smartme = fakeLedgerSmartme({ identity }),
    phases = [];
  let crash = null;
  await run(
    smartme,
    {
      journalFile,
      dispatch: async (items, delivery) => {
        for (const item of items) {
          delivery.sending(item.delivery_id);
          phases.push(readJournal(journalFile).attempt.phase);
          delivery.accepted(item.delivery_id);
          const saved = readJournal(journalFile).attempt;
          phases.push(saved.phase);
          crash ??= saved; // a queda logo depois do primeiro item escrito
        }
        return { accepted: items.map(item => item.delivery_id) };
      },
    },
    queueThenReport(smartme, [mention(73), mention(74), mention(75)]),
  );
  assert.deepEqual(phases, ['sending', 'claimed', 'sending', 'claimed', 'sending', 'claimed']);
  assert.equal(crash.accepted.length, 1);
  // Reinício com o diário daquela queda: o escrito é aceito; os que nunca saíram voltam à fila.
  const again = fakeLedgerSmartme({ identity }),
    consumerId = again.consumer(),
    ids = [76, 77, 78].map(id => again.queue(mention(id))),
    attemptId = again.openAttempt(ids, INSTANCE);
  writeJournal(journalFile, consumerId, { id: attemptId, items: ids, phase: crash.phase, accepted: [ids[0]] });
  await run(again, { journalFile }, hasEvent('attempt_reported'));
  const report = again.attempts.get(attemptId).report;
  assert.deepEqual([report.outcome, report.accepted_ids], ['not_sent', [ids[0]]]);
  assert.deepEqual(
    again.deliveries.map(item => item.state),
    ['accepted', 'retry_wait', 'retry_wait'],
  );
});

test('relato decidido que falhou é repetido como está no reinício; já relatado (409) encerra', async t => {
  const journalFile = journalPath(t),
    smartme = fakeLedgerSmartme({ identity });
  let refuseReport = true;
  const request = async (s, path, options) => {
    if (refuseReport && options.data?.params?.name === 'report_delivery_attempt')
      throw Object.assign(new Error('Credencial recusada.'), { clientSafe: true, status: 401 });
    return smartme.request(s, path, options);
  };
  const first = await run(
    smartme,
    {
      journalFile,
      request,
      dispatch: async (items, delivery) => {
        delivery.sending();
        return { accepted: items.map(item => item.delivery_id), receipt: 'turn-9' };
      },
    },
    logs => {
      if (smartme.streams.length && !smartme.deliveries.length) {
        smartme.queue(mention(81));
        smartme.ready();
      }
      return hasEvent('identity_refused')(logs) || false;
    },
  );
  void first;
  const pending = readJournal(journalFile).attempt;
  assert.deepEqual(pending.report, { receipt: 'turn-9', outcome: 'accepted', evidence: 'local_write' });
  refuseReport = false;
  await run(smartme, { journalFile }, hasEvent('attempt_reported'));
  assert.deepEqual(smartme.reports()[0].receipt, 'turn-9', 'o aceite com recibo não vira uncertain');
  assert.equal(smartme.deliveries[0].state, 'accepted');
  // O mesmo diário de novo (relato perdido no caminho de volta): 409 encerra sem repetir.
  writeJournal(journalFile, [...smartme.consumers.keys()][0], {
    ...pending,
    report: { outcome: 'not_sent', error_code: 'other' },
  });
  const again = await run(smartme, { journalFile }, hasEvent('attempt_settled'));
  assert.equal(again.logs.find(item => item.event === 'attempt_settled').reason, 'attempt_already_reported');
  assert.equal(readJournal(journalFile).attempt, null);
});

test('aceite parcial: accepted_ids com evidência, o resto adiado volta à fila e o próximo claim espera', async () => {
  const smartme = fakeLedgerSmartme({ identity });
  const result = await run(
    smartme,
    {
      dispatch: async (items, delivery) => {
        delivery.sending();
        return { accepted: [items[0].delivery_id], rest: 'not_sent', error_code: 'delivery_deferred' };
      },
    },
    queueThenReport(smartme, [mention(91), mention(92), mention(93)]),
  );
  const [report] = smartme.reports();
  assert.deepEqual(
    { outcome: report.outcome, error_code: report.error_code, accepted: report.accepted_ids.length },
    { outcome: 'not_sent', error_code: 'delivery_deferred', accepted: 1 },
  );
  assert.deepEqual(
    smartme.deliveries.map(item => item.state),
    ['accepted', 'queued', 'queued'],
  );
  void result;
  // Só adiado (nada aceito): o despacho espera antes do próximo claim, com backoff.
  const deferring = fakeLedgerSmartme({ identity });
  const slow = await run(
    deferring,
    { dispatch: async () => ({ accepted: [], rest: 'not_sent', error_code: 'delivery_deferred' }) },
    logs => {
      if (deferring.streams.length && !deferring.deliveries.length) {
        deferring.queue(mention(94));
        deferring.ready();
      }
      return logs.filter(item => item.event === 'attempt_reported').length >= 2;
    },
  );
  assert(slow.waits.includes(2000), 'backoff de adiamento antes do segundo claim');
  assert.equal(deferring.deliveries[0].attempts, 0, 'adiamento não gasta tentativa');
});

test('exceção antes do envio relata not_sent; depois, uncertain; fatal é relançada depois do relato', async () => {
  const cases = [
    {
      sending: false,
      error: Object.assign(new Error('ERRO-SECRETO-1'), { code: 'write_failed' }),
      outcome: 'not_sent',
      code: 'write_failed',
    },
    { sending: false, error: new Error('ERRO-SECRETO-2'), outcome: 'not_sent', code: 'other' },
    {
      sending: false,
      error: Object.assign(new Error('ERRO-SECRETO-3'), { retryable: true }),
      outcome: 'not_sent',
      code: 'delivery_deferred',
    },
    { sending: true, error: new Error('ERRO-SECRETO-4'), outcome: 'uncertain', code: 'transport_error' },
  ];
  for (const item of cases) {
    const smartme = fakeLedgerSmartme({ identity });
    const result = await run(
      smartme,
      {
        dispatch: async (_items, delivery) => {
          if (item.sending) delivery.sending();
          throw item.error;
        },
      },
      queueThenReport(smartme, [mention(95)]),
    );
    const [report] = smartme.reports();
    assert.deepEqual([report.outcome, report.error_code], [item.outcome, item.code]);
    assert(result.events.includes('dispatch_failed'));
    assert(!JSON.stringify(result.logs).includes(item.error.message), 'a mensagem da exceção não vai ao log');
  }
  // Fatal: relatada como uncertain e relançada.
  const smartme = fakeLedgerSmartme({ identity });
  smartme.consumer();
  smartme.queue(mention(96));
  await assert.rejects(
    run(smartme, {
      dispatch: async (_items, delivery) => {
        delivery.sending();
        throw Object.assign(new Error('saída fechada'), { fatal: true });
      },
    }),
    /saída fechada/,
  );
  assert.equal(smartme.reports()[0].outcome, 'uncertain');
  assert.equal(smartme.deliveries[0].state, 'uncertain');
});

test('item malformado não chega à entrega: a tentativa volta not_sent', async () => {
  const smartme = fakeLedgerSmartme({ identity });
  let dispatched = 0;
  await run(
    smartme,
    {
      dispatch: async items => {
        dispatched++;
        return { accepted: items.map(item => item.delivery_id) };
      },
    },
    queueThenReport(smartme, [{ event_key: 'message:1', event: 'desconhecido', room_id: 'room-1' }]),
  );
  assert.equal(dispatched, 0);
  assert.deepEqual(
    { outcome: smartme.reports()[0].outcome, code: smartme.reports()[0].error_code },
    { outcome: 'not_sent', code: 'other' },
  );
});

test('claim com tentativa aberta ou servidor encerrando espera retry_after_ms antes de tentar de novo', async () => {
  const smartme = fakeLedgerSmartme({ identity });
  smartme.consumer();
  const blocker = smartme.queue(mention(97));
  smartme.openAttempt([blocker], '33333333-3333-4333-8333-333333333333');
  const open = await run(smartme, {}, logs => logs.some(item => item.event === 'claim_waiting'));
  assert.deepEqual(
    open.logs.find(item => item.event === 'claim_waiting'),
    { component: 'smartme-deliveries', event: 'claim_waiting', reason: 'attempt_open', wait_ms: 3000 },
  );
  const draining = fakeLedgerSmartme({ identity });
  draining.draining = true;
  const drained = await run(draining, {}, logs => logs.filter(item => item.event === 'claim_waiting').length >= 2);
  assert(drained.waits.includes(5000));
});

test('quadro closed consumer_stopped encerra com consumer_stopped; motivo final de credencial, identity_refused', async () => {
  for (const [reason, expected] of [
    ['consumer_stopped', 'consumer_stopped'],
    ['credential_replaced', 'identity_refused'],
  ]) {
    const smartme = fakeLedgerSmartme({ identity });
    const running = run(smartme);
    await until(() => smartme.streams.length > 0, 'fluxo p3');
    smartme.push('closed', { reason, recoverable: false });
    smartme.streams[0].end();
    const result = await running;
    assert.equal(result.outcome, expected);
    assert(result.events.includes('stream_closed'));
  }
});

test('consumidor parado na abertura encerra sem assumir nada', async () => {
  const smartme = fakeLedgerSmartme({
    identity,
    tools: {
      open_delivery_consumer: () => ({
        consumer: { id: '44444444-4444-4444-8444-444444444444', name: 'test-consumer', state: 'stopped' },
        created: false,
      }),
    },
  });
  const result = await run(smartme);
  assert.equal(result.outcome, 'consumer_stopped');
  assert(!smartme.calls.some(call => call.name === 'claim_deliveries'));
});

test('quadros do p3 malformados são pulados com log; backlog_full e cursor_behind só números', async () => {
  const smartme = fakeLedgerSmartme({ identity });
  const result = await run(smartme, {}, logs => {
    if (smartme.streams.length === 1 && !smartme.pushed) {
      smartme.pushed = true;
      smartme.streams[0].push('event: delivery_ready\ndata: {nao-json\n\n');
      smartme.push('backlog_full', { limit: 2000, open: 2000, extra: 'SEGREDO' });
      smartme.push('cursor_behind', { track: 'private', private_after_id: 3, max_pruned_id: 9 });
    }
    return hasEvent('cursor_behind')(logs);
  });
  assert(result.logs.some(item => item.event === 'frame_skipped' && item.frame === 'delivery_ready'));
  assert.deepEqual(
    result.logs.find(item => item.event === 'backlog_full'),
    {
      component: 'smartme-deliveries',
      event: 'backlog_full',
      limit: 2000,
      open: 2000,
    },
  );
  assert(!JSON.stringify(result.logs).includes('SEGREDO'));
});
