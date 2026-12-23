// Contratos da 1.13.0 (docs/ARQUITETURA.md §7, docs/CLIENT-CONTRACT.md): ordem final das 43 ferramentas e
// suas anotações, forma de cada entrada nova ou alterada (nome, tipo, rótulo, limites, listas e
// obrigatórios), catálogo de códigos de erro, inventário legacySchema sem entrada nova e, no Store,
// as costuras e os campos novos respondendo not_implemented só depois da autorização.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Store, AppError, ensure, secret } from '../src/store.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { TOOL_ORDER, tools } from '../src/mcp/tools/index.mjs';
import {
  inputs,
  legacySchema,
  formats,
  errorCodes,
  codedError,
  notImplemented,
  deliveryContract,
  requestContract,
  presenceContract,
  fileContract,
} from '../src/contracts.mjs';

const newTools = [
  'open_delivery_consumer',
  'claim_deliveries',
  'report_delivery_attempt',
  'list_deliveries',
  'resolve_delivery',
  'stop_delivery_consumer',
  'cancel_response_request',
  'reopen_execution',
  'set_presence',
];
const camel = name => name.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
const formatName = pattern => Object.entries(formats).find(([, format]) => format.pattern === pattern)?.[0];
// Resumo estável de um campo: tipo, rótulo, limites, lista fechada e formato (descrições ficam no ouro).
function summary(spec) {
  switch (spec.kind) {
    case 'text':
      return `text ${spec.label ?? '-'} ${spec.min}-${spec.max}${spec.format ? ' ' + formatName(spec.format.pattern) : ''}`;
    case 'int':
      return `int ${spec.label ?? '-'} ${spec.min}-${spec.max === Number.MAX_SAFE_INTEGER ? 'max' : spec.max}`;
    case 'bool':
      return 'bool';
    case 'choice':
      return `choice ${spec.values.join('|')}${spec.message ? ' / ' + spec.message : ''}`;
    case 'list':
      return `list ${spec.maxItems} [${summary(spec.item)}]`;
    case 'nullable':
      return `nullable ${summary(spec.field)}`;
    case 'shape':
      return Object.fromEntries(Object.entries(spec.fields).map(([key, field]) => [key, summary(field)]));
    default:
      throw new Error(spec.kind);
  }
}
const contract = name => ({ required: [...inputs[camel(name)].required], fields: summary(inputs[camel(name)]) });

test('TOOL_ORDER final: 34 da 1.12 na mesma ordem, as 9 da 1.13 e as 2 da 1.37 ao fim', () => {
  assert.equal(TOOL_ORDER.length, 45);
  assert.deepEqual(TOOL_ORDER.slice(34, 43), newTools);
  assert.deepEqual(TOOL_ORDER.slice(43), ['close_connection', 'leave_room']);
  assert.deepEqual(TOOL_ORDER.slice(0, 2), ['whoami', 'list_room_activity']);
  assert.deepEqual(TOOL_ORDER.slice(30, 34), ['claim_turn', 'turn_status', 'send_message', 'fail_turn']);
  assert.deepEqual(
    tools.map(tool => tool.name),
    TOOL_ORDER,
  );
});

test('anotações das ferramentas novas (§3.1) e destructive só onde o plano manda', () => {
  const listed = dispatchMcp({}, { credential_kind: 'agent' }, { jsonrpc: '2.0', id: 1, method: 'tools/list' }).result
    .tools;
  const flags = Object.fromEntries(
    listed.map(({ name, annotations: a }) => [
      name,
      [a.readOnlyHint, a.idempotentHint, a.destructiveHint, a.openWorldHint].map(Number).join(''),
    ]),
  );
  assert.deepEqual(
    newTools.map(name => [name, flags[name]]),
    [
      ['open_delivery_consumer', '0100'],
      ['claim_deliveries', '0000'],
      ['report_delivery_attempt', '0100'],
      ['list_deliveries', '1100'],
      ['resolve_delivery', '0110'],
      ['stop_delivery_consumer', '0110'],
      ['cancel_response_request', '0110'],
      ['reopen_execution', '0000'],
      ['set_presence', '0100'],
    ],
  );
  assert.deepEqual(
    listed.filter(tool => tool.annotations.destructiveHint).map(tool => tool.name),
    // 1.37: as duas saídas do agente também são destructive (encerram a credencial ou o acesso à sala).
    ['resolve_delivery', 'stop_delivery_consumer', 'cancel_response_request', 'close_connection', 'leave_room'],
  );
  for (const tool of listed)
    assert.equal(typeof tool.description, 'string') && assert(tool.description.length > 80, tool.name);
});

test('contratos das ferramentas novas congelados: campos, rótulos, limites, listas e obrigatórios', () => {
  const uuid = label => `text ${label} 1-80 uuid`;
  assert.deepEqual(contract('open_delivery_consumer'), {
    required: ['name'],
    fields: {
      name: 'text Nome do consumidor 1-64 consumerName',
      kind: 'choice codex|claude_channel|inbox|export|conformance|other / Tipo de consumidor inválido.',
      start: 'choice head|cursor / Início do consumidor inválido.',
      after_id: 'int Cursor de salas 0-max',
      private_after_id: 'int Cursor privado 0-max',
      filters: {
        rooms: 'list 50 [text - 1-80]',
        events: `list 9 [choice ${deliveryContract.events.join('|')}]`,
      },
    },
  });
  assert.deepEqual(contract('claim_deliveries'), {
    required: ['consumer_id', 'instance_id'],
    fields: {
      consumer_id: uuid('Consumidor'),
      instance_id: uuid('Instância'),
      max_items: 'int Itens por tentativa 1-50',
      lease_ms: 'int Prazo da tentativa 10000-600000',
    },
  });
  assert.deepEqual(contract('report_delivery_attempt'), {
    required: ['attempt_id', 'instance_id', 'outcome'],
    fields: {
      attempt_id: uuid('Tentativa'),
      instance_id: uuid('Instância'),
      outcome: 'choice accepted|not_sent|uncertain / Resultado da tentativa inválido.',
      evidence: 'choice runtime_ack|local_write|channel_write / Evidência de entrega inválida.',
      receipt: 'text Recibo 0-200 receipt',
      error_code:
        'choice runtime_unavailable|runtime_rejected|transport_error|timeout|write_failed|delivery_deferred|inapplicable|other / Código de erro da tentativa inválido.',
      accepted_ids: 'list 50 [text - 1-80 uuid]',
      // 1.40: num envio incerto, os itens que com certeza não saíram.
      not_sent_ids: 'list 50 [text - 1-80 uuid]',
      // 1.27: claim seguinte no relato, com os limites do claim_deliveries.
      claim_next: {
        lease_ms: 'int Prazo da tentativa 10000-600000',
        max_items: 'int Itens por tentativa 1-50',
      },
    },
  });
  assert.deepEqual(contract('list_deliveries'), {
    required: [],
    fields: {
      consumer_id: uuid('Consumidor'),
      state: `choice ${deliveryContract.states.join('|')} / Estado de entrega inválido.`,
      cursor: 'text - 1-512 base64url',
      limit: 'int Limite de entregas 1-100',
    },
  });
  assert.deepEqual(contract('resolve_delivery'), {
    required: ['delivery_id', 'decision', 'reason'],
    fields: {
      delivery_id: uuid('Entrega'),
      decision: 'choice mark_accepted|requeue|abandon / Decisão de entrega inválida.',
      reason: 'text Motivo 1-300',
      receipt: 'text Recibo 0-200 receipt',
    },
  });
  assert.deepEqual(contract('stop_delivery_consumer'), {
    required: ['consumer_id', 'reason'],
    fields: {
      consumer_id: uuid('Consumidor'),
      reason: 'choice destination_closed|replaced|user / Motivo de parada inválido.',
    },
  });
  assert.deepEqual(contract('cancel_response_request'), {
    required: ['response_request_id', 'reason'],
    fields: { response_request_id: 'text Pedido de resposta 1-80', reason: 'text Motivo 1-300' },
  });
  assert.deepEqual(contract('reopen_execution'), {
    required: ['reason'],
    fields: {
      response_request_id: 'text Execução 1-80',
      turn_id: 'text Execução 1-80',
      reason: 'text Motivo 1-300',
    },
  });
  assert.deepEqual(contract('set_presence'), {
    required: ['runtime'],
    fields: {
      runtime: 'choice available|busy|unavailable|unknown / Estado de runtime inválido.',
      reason: 'choice client_exited|thread_closed|user / Motivo de presença inválido.',
    },
  });
});

test('operações só-HTTP novas (§3.3) com o corpo ou a consulta congelados', () => {
  assert.deepEqual(contract('admin_deliveries'), {
    required: [],
    fields: {
      principal_id: 'text Participante 1-80',
      consumer_id: 'text Consumidor 1-80 uuid',
      state: `choice ${deliveryContract.states.join('|')} / Estado de entrega inválido.`,
      cursor: 'text - 1-512 base64url',
    },
  });
  assert.deepEqual(contract('reassign_execution'), {
    required: ['connection_id', 'reason'],
    fields: {
      response_request_id: 'text Execução 1-80',
      turn_id: 'text Execução 1-80',
      connection_id: 'text Conexão 1-80',
      interrupt: 'bool',
      uncertain_decision: 'choice abandon|keep / Decisão sobre entrega incerta inválida.',
      reason: 'text Motivo 1-300',
    },
  });
  assert.deepEqual(contract('execution_events'), {
    required: ['job_type', 'job_id'],
    fields: {
      job_type: 'choice turn|response_request / Tipo de execução inválido.',
      job_id: 'text Execução 1-80',
    },
  });
  assert.deepEqual(contract('set_connection_room'), {
    required: ['room_id', 'role'],
    fields: { room_id: 'text Sala 1-80', role: 'nullable choice speaker|observer / Papel de sala inválido.' },
  });
  assert.deepEqual(contract('withdraw_file'), {
    required: ['reason'],
    fields: { reason: 'text Motivo da retirada 1-300' },
  });
});

test('ferramentas alteradas (§3.2): campos novos ao fim, opcionais, e turn_token fora dos obrigatórios', () => {
  const added = (name, keys) => {
    const fields = Object.keys(inputs[camel(name)].fields);
    assert.deepEqual(fields.slice(-keys.length), keys, name);
    for (const key of keys) assert(!inputs[camel(name)].required.includes(key), `${name}.${key} opcional`);
    return Object.fromEntries(keys.map(key => [key, summary(inputs[camel(name)].fields[key])]));
  };
  const within = 'int Prazo de resposta 60-2592000';
  assert.deepEqual(added('claim_turn', ['license']), {
    license: 'choice token|credential / Modo de licença inválido.',
  });
  assert.deepEqual(added('send_message', ['respond_within_seconds']), { respond_within_seconds: within });
  assert.deepEqual(added('ask_question', ['respond_within_seconds']), { respond_within_seconds: within });
  assert.deepEqual(added('publish_room_file', ['respond_within_seconds']), { respond_within_seconds: within });
  assert.deepEqual(added('dismiss_response_request', ['reason']), { reason: 'text Motivo da dispensa 1-300' });
  assert.deepEqual(added('list_response_requests', ['message_id', 'state', 'authored']), {
    message_id: 'int Mensagem 1-max',
    state: 'choice pending|resolved|dismissed / Estado de pedido inválido.',
    authored: 'bool',
  });
  assert.deepEqual(added('begin_file_upload', ['replaces_file_id', 'media_type']), {
    replaces_file_id: 'text Arquivo substituído 1-80',
    media_type: `choice ${fileContract.mediaTypes.join('|')} / Tipo de conteúdo inválido.`,
  });
  assert.deepEqual(added('list_room_files', ['author_id', 'include_superseded', 'include_withdrawn']), {
    author_id: 'text Autor 1-80',
    include_superseded: 'bool',
    include_withdrawn: 'bool',
  });
  assert.deepEqual(inputs.turnStatus.required, ['turn_id']);
  assert.deepEqual(inputs.skipTurn.required, ['turn_id']);
  assert.deepEqual(inputs.failTurn.required, ['turn_id', 'error']);
  assert.equal(fileContract.mediaTypes.length, 10);
  assert.deepEqual(requestContract.limits.respondWithinSeconds, { min: 60, max: 2592000 });
  assert.deepEqual(presenceContract.runtimeStates, ['available', 'busy', 'unavailable', 'unknown']);
  assert.deepEqual(inputs.connectionHeartbeat.fields.runtime.values, presenceContract.runtimeStates);
});

test('listas fechadas do diário e do pedido (§2.2, §3.5) batem com o plano', () => {
  assert.deepEqual(deliveryContract.states, [
    'queued',
    'dispatching',
    'accepted',
    'retry_wait',
    'uncertain',
    'failed',
    'cancelled',
  ]);
  assert.deepEqual(deliveryContract.evidence, [
    'runtime_ack',
    'local_write',
    'channel_write',
    'reconciled',
    'admin_decision',
  ]);
  assert.equal(deliveryContract.stateReasons.length, 19);
  assert.equal(new Set(deliveryContract.stateReasons).size, 19);
  assert.deepEqual(deliveryContract.blockReasons, ['room_paused', 'scope_removed', 'scope_observer']);
  assert.deepEqual(deliveryContract.limits.leaseMs, { min: 10000, max: 600000, default: 120000 });
  assert.equal(deliveryContract.limits.backlogLimit, 2000);
  assert.deepEqual(requestContract.outcomeCodes, ['dismissed', 'cancelled', 'expired', 'room_closed']);
  assert.equal(requestContract.outcomes.length, 8);
  for (const list of [deliveryContract.states, deliveryContract.stateReasons, requestContract.outcomes])
    assert(Object.isFrozen(list));
});

test('legacySchema sem entrada nova: nada das ferramentas, rotas e campos da 1.13', () => {
  const fresh = [
    ...newTools,
    'admin_deliveries',
    'reassign_execution',
    'execution_events',
    'set_connection_room',
    'withdraw_file',
  ];
  const newFields = [
    'claim_turn.license',
    'send_message.respond_within_seconds',
    'ask_question.respond_within_seconds',
    'publish_room_file.respond_within_seconds',
    'dismiss_response_request.reason',
    'list_response_requests.message_id',
    'list_response_requests.state',
    'list_response_requests.authored',
    'begin_file_upload.replaces_file_id',
    'begin_file_upload.media_type',
    'list_room_files.author_id',
    'list_room_files.include_superseded',
    'list_room_files.include_withdrawn',
  ];
  for (const path of Object.keys(legacySchema)) {
    assert(!fresh.includes(path.split('.')[0]), path);
    assert(!newFields.some(field => path === field || path.startsWith(field + '.')), path);
  }
  // A divergência "obrigatório; o Store aceita ausente" saiu com o turn_token opcional no schema.
  for (const path of ['turn_status.turn_token', 'skip_turn.turn_token'])
    assert(!/obrigatório/.test(legacySchema[path].mcp), path);
  // 49 até a 1.15; a 1.16 apertou o Store e tirou 9 (prorrogação, participantes, pergunta inicial, cursor de
  // get_room e as chaves fechadas de seis ferramentas). A 1.20 acrescentou uma de propósito:
  // set_room_activity.blocked_reason (B22), obrigatório só na fase blocked, regra que o schema não publica.
  assert.equal(
    Object.keys(legacySchema).length,
    41,
    'as 49 chaves da 1.12, menos as 9 que a 1.16 alinhou, mais blocked_reason da 1.20',
  );
});

test('catálogo de códigos: lista do plano, status, sem repetição; AppError e ensure levam o código', () => {
  assert.deepEqual(errorCodes, {
    not_implemented: 501,
    consumer_required: 400,
    consumer_not_found: 404,
    delivery_not_found: 404,
    attempt_not_found: 404,
    consumer_stopped: 409,
    attempt_holder_mismatch: 403,
    attempt_already_reported: 409,
    delivery_not_resolvable: 409,
    requeue_limit_reached: 409,
    license_required: 400,
    license_invalid: 409,
    request_not_pending: 409,
    execution_not_reopenable: 409,
    reopen_limit_reached: 409,
    execution_running: 409,
    uncertain_decision_required: 409,
    not_request_author: 403,
    request_deadline_unsupported: 400,
    rate_limited: 429,
    draining: 503,
    credential_in_content: 400,
    secret_in_content: 400,
    file_withdrawn: 410,
    replaces_file_invalid: 409,
  });
  assert(Object.isFrozen(errorCodes));
  const limited = codedError('rate_limited', 'Aguarde.', { retry_after_ms: 1500 });
  assert(limited instanceof AppError);
  assert.deepEqual(
    [limited.status, limited.message, limited.code, limited.retry_after_ms],
    [429, 'Aguarde.', 'rate_limited', 1500],
  );
  assert.throws(
    () => codedError('codigo_inventado', 'x'),
    error => !(error instanceof AppError),
  );
  assert.deepEqual([notImplemented().status, notImplemented().code], [501, 'not_implemented']);
  assert.throws(() => ensure(false, 410, 'Arquivo retirado.', 'file_withdrawn'), {
    status: 410,
    code: 'file_withdrawn',
  });
  assert.equal(Object.hasOwn(new AppError(400, 'Sem código.'), 'code'), false);
});

const call = (store, p, name, args) =>
  dispatchMcp(store, p, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });

test('MCP: código do catálogo em structuredContent.error (com retry_after_ms); código fora dele não sai', () => {
  const failing = error => ({
    authorizeOperation() {},
    openDeliveryConsumer() {
      throw error;
    },
  });
  const agent = { id: 'a', kind: 'agent' };
  const limited = call(
    failing(codedError('rate_limited', 'Aguarde.', { retry_after_ms: 2000 })),
    agent,
    'open_delivery_consumer',
    {
      name: 'inbox',
    },
  ).result;
  assert.deepEqual(limited, {
    isError: true,
    content: [{ type: 'text', text: 'Aguarde.' }],
    structuredContent: { error: { code: 'rate_limited', retry_after_ms: 2000 } },
  });
  const plain = call(
    failing(Object.assign(new AppError(409, 'Ocupado.'), { code: 'lock_busy' })),
    agent,
    'open_delivery_consumer',
    {
      name: 'inbox',
    },
  ).result;
  assert.deepEqual(plain, { isError: true, content: [{ type: 'text', text: 'Ocupado.' }] });
});

// Store real: administrador, observadora humana, agentes de sessão (criador e par), agente
// permanente com credenciais de controle e escuta, sala livre e sala legada, serviço de arquivos.
async function storeFixture(t) {
  const now = 1_000_000,
    dir = mkdtempSync(join(tmpdir(), 'smartme-contracts-113-')),
    store = new Store(':memory:', { clock: () => now });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Chefe','human','admin','chefe',?)",
    now,
  );
  const admin = store.principal('admin'),
    agent = name => store.authenticateToken(store.createPrincipal(admin, { name, session_id: randomUUID() }).token);
  const reader = store.principal(
    store.createPrincipal(admin, { name: 'Leitora', kind: 'human', username: 'leitora' }, 'hash').participant.id,
  );
  const creator = agent('Criador'),
    peer = agent('Par');
  store.updatePrincipal(admin, creator.id, { can_create_rooms: true, allowed_invites: [peer.id] });
  const fresh = store.authenticateToken.bind(store);
  const room = extra =>
    store.createRoom(store.principal(creator.id), {
      title: 'Sala',
      objective: 'F0',
      participants: [peer.id],
      ...extra,
    });
  const free = room({ participation_mode: 'open', limit_policy: 'time_only' }),
    legacy = room({});
  const durable = store.createPrincipal(admin, { name: 'Permanente', identity_mode: 'durable' }).participant;
  store.setMember(admin, free.id, durable.id, 'speaker');
  const controlToken = secret(),
    request = store.requestConnection(
      controlToken,
      { principal_id: durable.id, session_id: randomUUID(), client_kind: 'codex' },
      '127.0.0.1',
    );
  store.decideConnectionRequest(admin, request.id, {
    action: 'approve',
    rooms: [{ room_id: free.id, role: 'speaker' }],
  });
  const control = fresh(controlToken),
    listen = fresh(store.issueListenCredential(control).token);
  const files = await createRoomFileService(store, { rootDir: join(dir, 'files') });
  store.fileService = files;
  return { store, admin, reader, creator: fresh, creatorP: creator, peer, free, legacy, control, listen, files };
}
const result = response => response.result;
const errorCode = response => result(response).structuredContent?.error?.code ?? null;

// Ferramentas novas com teste próprio (F3: set_presence, em tests/presence-session.test.mjs).
const ownTests = new Set(['set_presence']);
test('ferramentas novas: listen recusada antes da costura; sessão e controle passam da autorização', async t => {
  const f = await storeFixture(t);
  const args = {
    open_delivery_consumer: { name: 'inbox' },
    claim_deliveries: { consumer_id: randomUUID(), instance_id: randomUUID() },
    report_delivery_attempt: { attempt_id: randomUUID(), instance_id: randomUUID(), outcome: 'uncertain' },
    list_deliveries: {},
    resolve_delivery: { delivery_id: randomUUID(), decision: 'abandon', reason: 'Conferido' },
    stop_delivery_consumer: { consumer_id: randomUUID(), reason: 'user' },
    cancel_response_request: { response_request_id: randomUUID(), reason: 'Sem uso' },
    reopen_execution: { turn_id: randomUUID(), reason: 'De novo' },
    set_presence: { runtime: 'available' },
  };
  // Implementadas (F2): passam da autorização e recusam o trabalho inexistente, sem código.
  const refusals = {
    cancel_response_request: 'Pedido de resposta não encontrado.',
    reopen_execution: 'Execução não encontrada.',
  };
  // Diário de entregas (F1): IDs inexistentes dão 404 com o código do catálogo.
  const ledger = {
    open_delivery_consumer: null,
    claim_deliveries: 'consumer_not_found',
    report_delivery_attempt: 'attempt_not_found',
    list_deliveries: null,
    resolve_delivery: 'delivery_not_found',
    stop_delivery_consumer: 'consumer_not_found',
  };
  for (const name of newTools) {
    const listen = call(f.store, f.listen, name, args[name]);
    assert.equal(result(listen).isError, true, name);
    assert.equal(
      result(listen).content[0].text,
      'Esta credencial permite somente identidade mínima e escuta de referências.',
      name,
    );
    assert.equal(errorCode(listen), null, name);
    // Com teste próprio: só a recusa da listen continua aqui.
    if (ownTests.has(name)) continue;
    for (const p of [f.peer, f.control]) {
      const out = call(f.store, p, name, args[name]);
      // Diário de entregas (F1): implementado; IDs inexistentes dão 404 com o código do catálogo.
      if (Object.hasOwn(ledger, name)) {
        assert.equal(errorCode(out), ledger[name], name);
        continue;
      }
      assert.deepEqual(
        [result(out).isError, errorCode(out), result(out).content[0].text],
        Object.hasOwn(refusals, name)
          ? [true, null, refusals[name]]
          : [true, 'not_implemented', 'Esta função ainda não está disponível neste servidor.'],
        name,
      );
    }
  }
  // Rotas do administrador: a observadora recebe 403 antes do Store; o administrador, a recusa do
  // diário para o item inexistente (404, F1) e a da entrada vazia nas execuções (400, F2).
  for (const [action, status] of [
    [p => f.store.resolveDelivery(p, { delivery_id: randomUUID(), decision: 'abandon', reason: 'Conferido' }), 404],
    [p => f.store.stopDeliveryConsumer(p, { consumer_id: randomUUID(), reason: 'user' }), 404],
    [p => f.store.adminDeliveries(p, { consumer_id: randomUUID() }), 404],
    [p => f.store.cancelResponseRequest(p, {}), 400],
    [p => f.store.reopenExecution(p, {}), 400],
    [p => f.store.reassignExecution(p, {}), 400],
    [p => f.store.setConnectionRoom(p, 'conexao', {}), 400],
    [p => f.store.executionEvents(p, {}), 400],
  ]) {
    assert.throws(() => action(f.reader), { status: 403, message: 'Apenas o administrador pode realizar esta ação.' });
    assert.throws(() => action(f.admin), status === 501 ? { status, code: 'not_implemented' } : { status });
  }
  assert.equal(f.store.sessionPresence(f.peer).state, 'unknown');
  assert.throws(() => f.store.deliveryStreamState(f.listen, randomUUID()), { status: 404, code: 'consumer_not_found' });
});

test('campos novos das ferramentas alteradas: not_implemented depois da autorização; sem eles, nada muda', async t => {
  const f = await storeFixture(t);
  const peer = f.peer,
    creator = f.creator(f.store.createPrincipal(f.admin, { name: 'Outro' }).token);
  // Pedido de resposta ao par, que segue assumível no fim (licença credential: tests/license-credential.test.mjs).
  f.store.postMessage(f.creatorP, f.free.id, {
    body: 'Pergunta ao par',
    request_key: randomUUID(),
    mentions: [peer.id],
    requires_response: true,
  });
  // Prazo (F2): só com pedido de resposta e só no chat livre (request_deadline_unsupported).
  const unsupported = (p, name, args) =>
    assert.equal(errorCode(call(f.store, p, name, args)), 'request_deadline_unsupported', name);
  unsupported(f.creatorP, 'send_message', {
    room_id: f.free.id,
    request_key: randomUUID(),
    body: 'Oi',
    respond_within_seconds: 60,
  });
  unsupported(f.creatorP, 'send_message', {
    room_id: f.legacy.id,
    request_key: randomUUID(),
    body: 'Oi',
    respond_within_seconds: 60,
  });
  unsupported(f.creatorP, 'ask_question', {
    room_id: f.legacy.id,
    request_key: randomUUID(),
    body: 'Pergunta?',
    recipient_id: peer.id,
    respond_within_seconds: 600,
  });
  // Motivo da dispensa e filtros da lista (F2): implementados.
  assert.equal(
    result(call(f.store, peer, 'dismiss_response_request', { response_request_id: randomUUID(), reason: 'Sem uso' }))
      .content[0].text,
    'Pedido de resposta não encontrado.',
  );
  for (const filter of [{ state: 'resolved' }, { authored: true }])
    assert.deepEqual(result(call(f.store, peer, 'list_response_requests', filter)).structuredContent, {
      response_requests: [],
    });
  const upload = extra => ({
    room_id: f.free.id,
    name: 'a.txt',
    size_bytes: 1,
    sha256: 'a'.repeat(64),
    request_key: randomUUID(),
    ...extra,
  });
  const bytes = Buffer.from('conteúdo'),
    { upload: ready } = f.files.beginUpload(
      f.creatorP,
      upload({ size_bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }),
    );
  await f.files.receive(f.creatorP, ready.id, [bytes]);
  const publish = await call(f.store, f.creatorP, 'publish_room_file', {
    upload_id: ready.id,
    request_key: randomUUID(),
    respond_within_seconds: 60,
  });
  // Implementado na integração (patch da F2 sobre a publicação da F5): sem pedido de resposta, o prazo é recusado.
  assert.equal(errorCode(publish), 'request_deadline_unsupported');
  // Valor fora da lista: a recusa de sempre (400), não a costura.
  assert.equal(
    result(call(f.store, peer, 'claim_turn', { license: 'outra' })).content[0].text,
    'arguments.license: escolha token, credential.',
  );
  assert.throws(() => f.store.claimTurn(peer, null, { license: 'outra' }), {
    status: 400,
    message: 'Modo de licença inválido.',
  });
  // Observadora (sem fala) e sala alheia continuam recusadas antes do campo novo.
  assert.equal(
    result(
      call(f.store, creator, 'send_message', {
        room_id: f.free.id,
        request_key: randomUUID(),
        body: 'Oi',
        respond_within_seconds: 60,
      }),
    ).content[0].text,
    'Sala não encontrada.',
  );
  // Sem os campos novos, as mesmas operações seguem como na 1.12: o pedido continua assumível.
  assert.equal(result(call(f.store, peer, 'list_response_requests', {})).structuredContent.response_requests.length, 1);
  const { turn } = result(call(f.store, peer, 'claim_turn', { include_context: false })).structuredContent;
  assert.match(turn.token, /^[A-Za-z0-9_-]{43}$/);
});
