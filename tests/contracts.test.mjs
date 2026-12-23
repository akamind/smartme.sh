// Registro MCP e contratos de entrada (docs/ARQUITETURA.md §7): o registro MCP e os
// contratos de entrada.
// - Registro: 43 ferramentas na ordem publicada (as 9 da 1.13 ao fim); cada uma chama o mesmo método
//   do Store com os mesmos argumentos; ferramenta síncrona responde sem Promise; nenhum `if (name ===`.
// - Contratos: geram byte a byte o inputSchema publicado (ouro mcp-tools.json) e as listas de
//   campos do HTTP; o inventário legacySchema de divergências MCP × Store fica fixado aqui, e as
//   sondas no Store real provam o rótulo e os limites de cada campo medido e cada divergência.
//   Divergência nova (no Store, no schema ou no inventário) falha este teste.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Store, AppError } from '../src/store.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { TOOL_ORDER, tools, toolByName } from '../src/mcp/tools/index.mjs';
import { ArgumentError, validate } from '../src/mcp/validate.mjs';
import { inputs, legacySchema, toInputSchema, allowedKeys, readInput, checkKeys, formats } from '../src/contracts.mjs';

const golden = name => JSON.parse(readFileSync(new URL('./fixtures/golden/' + name, import.meta.url), 'utf8'));
const goldenTools = golden('mcp-tools.json').result.tools;

// ---------- Registro MCP ----------

const toolsCall = (name, args) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name, arguments: args },
});
// Store de mentira que registra as chamadas: cada propriedade é um caminho chamável
// (store.activitySignals.update, store.fileService.publish…). publish/readText devolvem Promise,
// como o serviço de arquivos real; todo o resto devolve um valor síncrono.
function recordingStore() {
  const calls = [];
  const node = path =>
    new Proxy(function () {}, {
      get: (_, key) => (key === 'then' ? undefined : node([...path, key])),
      apply: (_, __, args) => {
        const name = path.join('.');
        calls.push([name, args]);
        if (name === 'fileService.publish' || name === 'fileService.readText')
          return Promise.resolve({ file: { id: 'arquivo-publicado' } });
        return { from: name };
      },
    });
  return { store: node([]), calls };
}
const caller = { id: 'agente', kind: 'agent', credential_kind: 'agent' };
// Ferramenta → argumentos válidos → chamadas esperadas no Store (sem authorizeOperation).
const wiring = [
  ['whoami', {}, [['whoami', [caller]]]],
  ['list_room_activity', { room_id: 'sala' }, [['activitySignals.snapshot', [caller, 'sala']]]],
  [
    'set_room_activity',
    { room_id: 'sala', generation: randomUUID(), activity_id: randomUUID(), seq: 1, action: 'start' },
    [['activitySignals.update', [caller, '$args']]],
  ],
  ['report_activity_capability', { support: 'hooks' }, [['activitySignals.reportCapability', [caller, '$args']]]],
  ['set_nickname', { name: 'Codex-X' }, [['setNickname', [caller, '$args']]]],
  ['list_contacts', {}, [['contacts', [caller]]]],
  ['list_direct_contacts', {}, [['directContacts', [caller]]]],
  [
    'send_direct_message',
    { recipient_id: 'b', body: 'oi', request_key: 'k' },
    [['sendDirectMessage', [caller, '$args']]],
  ],
  ['list_direct_messages', { peer_id: 'b', after_id: 3 }, [['directMessages', [caller, '$args']]]],
  [
    'invite_to_room',
    { room_id: 'sala', recipient_id: 'b', role: 'observer', request_key: 'k' },
    [['inviteToRoom', [caller, '$args']]],
  ],
  ['list_invitations', {}, [['listInvitations', [caller, '$args']]]],
  [
    'respond_invitation',
    { invitation_id: 'c', decision: 'accept', request_key: 'k' },
    [['respondInvitation', [caller, '$args']]],
  ],
  ['list_private_activity', { after_id: 7 }, [['privateInbox', [caller, 7]]]],
  ['list_response_requests', { room_id: 'sala' }, [['listResponseRequests', [caller, '$args']]]],
  ['dismiss_response_request', { response_request_id: 'r' }, [['dismissResponseRequest', [caller, '$args']]]],
  [
    'begin_file_upload',
    { room_id: 'sala', name: 'a.txt', size_bytes: 1, sha256: 'a'.repeat(64), request_key: 'k' },
    [['fileService.beginUpload', [caller, '$args']]],
  ],
  ['get_file_upload', { upload_id: 'u' }, [['fileService.getUpload', [caller, 'u']]]],
  [
    'list_room_files',
    { room_id: 'sala', limit: 5, cursor: 'c' },
    [['fileService.listFiles', [caller, 'sala', { limit: 5, cursor: 'c' }]]],
  ],
  ['get_room_file', { file_id: 'f' }, [['fileService.getFile', [caller, 'f']]]],
  [
    'publish_room_file',
    { upload_id: 'u', request_key: 'k' },
    [
      ['fileService.publish', [caller, '$args']],
      ['active', [caller]],
      ['fileService.getFile', [caller, 'arquivo-publicado']],
    ],
  ],
  [
    'read_file_text',
    { file_id: 'f' },
    [
      ['fileService.readText', [caller, '$args']],
      ['active', [caller]],
      ['fileService.getFile', [caller, 'arquivo-publicado']],
    ],
  ],
  ['list_replies', {}, [['replies', [caller, 0]]]],
  ['list_activity', {}, [['activity', [caller, 0]]]],
  [
    'configure_room',
    { room_id: 'sala', title: 'Novo', extend_seconds: 60 },
    [['configureRoom', [caller, 'sala', { title: 'Novo', extend_seconds: 60 }]]],
  ],
  [
    'request_turn',
    { room_id: 'sala', after_message_id: 9, reason: 'Acrescenta dados' },
    [['requestTurn', [caller, 'sala', '$args']]],
  ],
  ['skip_turn', { turn_id: 't', turn_token: 'x' }, [['skipTurn', [caller, '$args']]]],
  ['list_rooms', {}, [['roomList', [caller]]]],
  [
    'get_room',
    { room_id: 'sala' },
    [
      ['roomDetail', [caller, 'sala', 0]],
      ['fileService.decorateRoom', [caller, { from: 'roomDetail' }]],
    ],
  ],
  ['create_room', { request_key: 'k', title: 'T', objective: 'O' }, [['createRoom', [caller, '$args']]]],
  [
    'ask_question',
    { room_id: 'sala', request_key: 'k', body: 'Pergunta?', recipient_id: 'b' },
    [['askQuestion', [caller, 'sala', '$args']]],
  ],
  [
    'claim_turn',
    {},
    [['claimTurn', [caller, null, { includeContext: true, responseRequestId: null, license: 'token' }]]],
  ],
  ['turn_status', { turn_id: 't', turn_token: 'x', expected_dispatch_seq: 3 }, [['turnStatus', [caller, 't', 'x', 3]]]],
  ['send_message', { room_id: 'sala', request_key: 'k', body: 'Oi' }, [['postMessage', [caller, 'sala', '$args']]]],
  [
    'fail_turn',
    { turn_id: 't', turn_token: 'x', error: 'falhou', expected_dispatch_seq: 3 },
    [['failTurn', [caller, 't', 'x', 'falhou', 3]]],
  ],
  ['open_delivery_consumer', { name: 'codex:principal' }, [['openDeliveryConsumer', [caller, '$args']]]],
  [
    'claim_deliveries',
    { consumer_id: randomUUID(), instance_id: randomUUID(), max_items: 5 },
    [['claimDeliveries', [caller, '$args']]],
  ],
  [
    'report_delivery_attempt',
    { attempt_id: randomUUID(), instance_id: randomUUID(), outcome: 'not_sent', error_code: 'timeout' },
    [['reportDeliveryAttempt', [caller, '$args']]],
  ],
  ['list_deliveries', { limit: 10 }, [['listDeliveries', [caller, '$args']]]],
  [
    'resolve_delivery',
    { delivery_id: randomUUID(), decision: 'abandon', reason: 'Destino conferido' },
    [['resolveDelivery', [caller, '$args']]],
  ],
  [
    'stop_delivery_consumer',
    { consumer_id: randomUUID(), reason: 'user' },
    [['stopDeliveryConsumer', [caller, '$args']]],
  ],
  [
    'cancel_response_request',
    { response_request_id: 'r', reason: 'Não é mais preciso' },
    [['cancelResponseRequest', [caller, '$args']]],
  ],
  ['reopen_execution', { turn_id: 't', reason: 'Tentar de novo' }, [['reopenExecution', [caller, '$args']]]],
  ['set_presence', { runtime: 'busy' }, [['setPresence', [caller, '$args']]]],
  // 1.37: saída do agente.
  ['close_connection', {}, [['closeSession', [caller]]]],
  ['leave_room', { room_id: 'sala' }, [['leaveRoom', [caller, 'sala']]]],
];
const asyncTools = ['publish_room_file', 'read_file_text'];

test('registro MCP: 45 ferramentas na ordem publicada, sem nome repetido', () => {
  assert.equal(TOOL_ORDER.length, 45);
  assert.equal(new Set(TOOL_ORDER).size, 45);
  assert.deepEqual(
    tools.map(tool => tool.name),
    TOOL_ORDER,
  );
  assert.deepEqual(
    wiring.map(([name]) => name),
    TOOL_ORDER,
  );
  assert.deepEqual(
    goldenTools.map(tool => tool.name),
    TOOL_ORDER,
  );
  for (const tool of tools)
    assert.deepEqual(Object.keys(tool), [
      'name',
      'description',
      'inputSchema',
      'read',
      'idempotent',
      'destructive',
      'needsFiles',
      'handle',
    ]);
});

test('registro MCP: cada ferramenta chama o mesmo método do Store com os mesmos argumentos', async () => {
  for (const [name, args, expected] of wiring) {
    const { store, calls } = recordingStore();
    const response = dispatchMcp(store, caller, toolsCall(name, args));
    // Síncrona: o resultado já está em .result, sem await (os testes e o HTTP contam com isso).
    assert.equal(response instanceof Promise, asyncTools.includes(name), name);
    const { result } = await response;
    assert.equal(result.isError, undefined, name);
    assert.deepEqual(calls[0], ['authorizeOperation', [caller, name]], name);
    assert.deepEqual(
      calls.slice(1),
      expected.map(([method, values]) => [method, values.map(value => (value === '$args' ? args : value))]),
      name,
    );
  }
});

test('registro MCP: ferramenta síncrona não devolve Promise, nem no erro', () => {
  const { store } = recordingStore();
  const ok = dispatchMcp(store, caller, toolsCall('whoami', {}));
  assert(!(ok instanceof Promise));
  assert.deepEqual(ok.result.structuredContent, { from: 'whoami' });
  const invalid = dispatchMcp(store, caller, toolsCall('list_rooms', { extra: 1 }));
  assert(!(invalid instanceof Promise));
  assert.equal(invalid.result.isError, true);
  const failing = {
    authorizeOperation() {},
    roomList() {
      throw new AppError(409, 'Sala em conflito.');
    },
  };
  const conflict = dispatchMcp(failing, caller, toolsCall('list_rooms', {}));
  assert(!(conflict instanceof Promise));
  assert.deepEqual(conflict.result.content, [{ type: 'text', text: 'Sala em conflito.' }]);
  const noFiles = dispatchMcp({ authorizeOperation() {} }, caller, toolsCall('get_room_file', { file_id: 'f' }));
  assert(!(noFiles instanceof Promise));
  assert.equal(noFiles.result.content[0].text, 'Arquivos indisponíveis neste servidor.');
});

test('registro MCP: despacho sem if por nome de ferramenta em src/mcp/**', () => {
  const root = new URL('../src/mcp/', import.meta.url);
  const sources = readdirSync(root, { recursive: true })
    .filter(file => file.endsWith('.mjs'))
    .map(file => [file, readFileSync(new URL(file, root), 'utf8')]);
  assert(sources.length >= 10, 'módulos do registro encontrados');
  for (const [file, source] of sources) assert(!/\bif\s*\(\s*name\s*===/.test(source), file);
});

// ---------- Contratos → inputSchema ----------

const camel = name => name.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());

// Operações só-HTTP (Onda 2, S3′; request_join no B16; as cinco últimas na 1.13), depois das 43 do MCP.
const httpOnly = [
  'decide_connection_request',
  'revoke_connection',
  'set_connection_route',
  'assign_execution_connection',
  'request_connection',
  'connection_heartbeat',
  'issue_listen_credential',
  'close_session',
  'control_room',
  'set_member',
  'create_principal',
  'update_principal',
  'request_join',
  'decide_join',
  'admin_deliveries',
  'reassign_execution',
  'execution_events',
  'set_connection_room',
  'withdraw_file',
  'redact_message',
  'redact_direct_message',
  'create_join_invite',
  'redact_file',
];

test('contratos: uma operação por ferramenta MCP e por operação só-HTTP, com o nome de protocolo', () => {
  assert.deepEqual(Object.keys(inputs), [...TOOL_ORDER, ...httpOnly].map(camel));
  for (const name of [...TOOL_ORDER, ...httpOnly]) assert.equal(inputs[camel(name)].operation, name);
  for (const name of httpOnly) assert.equal(toolByName.get(name), undefined, `${name} não é ferramenta MCP`);
});

// Etapa 2b: campos cujo schema publicado ganha `pattern` (logo depois de maxLength), com a regra de
// formato que o Store já aplica. É a lista exata da diferença esperada no ouro mcp-tools.json; o
// resto do schema fica byte a byte igual. Depois da regravação do ouro o teste continua valendo.
const schema2b = {
  set_room_activity: [
    ['generation', formats.uuid],
    ['activity_id', formats.uuid],
    ['response_request_ids[]', formats.uuid],
  ],
  begin_file_upload: [
    ['name', formats.fileName],
    ['sha256', formats.sha256],
    // 1.13.2 (SEG-2): a versão recusa os controles de direção do texto, como o nome.
    ['version', formats.fileVersion],
  ],
  list_room_files: [['cursor', formats.base64url]],
  send_message: [['artifact_review.sha256', formats.sha256]],
};
// Fragmento do campo no caminho ('a.b' aninha em properties; 'x[]' é items) com pattern após maxLength.
function withPattern(inputSchema, path, pattern) {
  const copy = structuredClone(inputSchema),
    parts = path.split('.');
  let holder = copy.properties,
    key;
  parts.forEach((part, index) => {
    const name = part.replace('[]', ''),
      [owner, field] = part.endsWith('[]') ? [holder[name], 'items'] : [holder, name];
    if (index < parts.length - 1) holder = owner[field].properties;
    else [holder, key] = [owner, field];
  });
  holder[key] = Object.fromEntries(
    Object.entries(holder[key]).flatMap(([name, value]) =>
      name === 'pattern'
        ? []
        : name === 'maxLength'
          ? [
              [name, value],
              ['pattern', pattern],
            ]
          : [[name, value]],
    ),
  );
  return copy;
}

test('contratos geram o inputSchema do ouro byte a byte, mais o pattern da etapa 2b', () => {
  for (const tool of goldenTools) {
    const expected = (schema2b[tool.name] ?? []).reduce(
      (schema, [path, { pattern }]) => withPattern(schema, path, pattern),
      tool.inputSchema,
    );
    assert.equal(JSON.stringify(toInputSchema(inputs[camel(tool.name)])), JSON.stringify(expected), tool.name);
    assert.equal(JSON.stringify(toolByName.get(tool.name).inputSchema), JSON.stringify(expected), tool.name);
  }
  // Todo pattern publicado vem de `formats` (a recusa do MCP nomeia o formato).
  const published = JSON.stringify(goldenTools.map(tool => toolByName.get(tool.name).inputSchema));
  const patterns = [...published.matchAll(/"pattern":("(?:[^"\\]|\\.)*")/g)].map(([, value]) => JSON.parse(value));
  // 7 até a 1.12; a 1.13 acrescenta 12 (UUIDs do diário, nome de consumidor, recibo e cursor), e a
  // 1.13.2, a versão de arquivo; a 1.40, os UUIDs de not_sent_ids.
  assert.equal(patterns.length, 21);
  for (const pattern of patterns)
    assert(
      Object.values(formats).some(f => f.pattern === pattern),
      pattern,
    );
});

test('allowedKeys lista as chaves do contrato na ordem, com omissões', () => {
  assert.deepEqual(allowedKeys(inputs.requestTurn), ['room_id', 'after_message_id', 'reason']);
  assert.deepEqual(allowedKeys(inputs.requestTurn, { omit: ['room_id'] }), ['after_message_id', 'reason']);
  for (const tool of goldenTools)
    assert.deepEqual(allowedKeys(inputs[camel(tool.name)]), Object.keys(tool.inputSchema.properties), tool.name);
});

// Rota com lista de campos no HTTP (ouro http-field-lists.json) → [credenciais, contrato, chaves
// que vêm do caminho]. S4′ troca a lista literal por allowedKeys(contrato, { omit }); o B16 fecha
// criação de sala, membros, criação e edição de participante e adesão (pedido e decisão).
const httpBodies = {
  'PATCH /api/participants/golden-x': [['session_csrf'], inputs.updatePrincipal, []],
  'PATCH /api/rooms/golden-x': [['session_csrf'], inputs.configureRoom, ['room_id']],
  'POST /api/connection-requests/golden-x': [['session_csrf'], inputs.decideConnectionRequest, []],
  'POST /api/connection-routes': [['session_csrf'], inputs.setConnectionRoute, []],
  'POST /api/connections/golden-x/rooms': [['session_csrf'], inputs.setConnectionRoom, []],
  'POST /api/deliveries/golden-x/resolve': [['session_csrf'], inputs.resolveDelivery, ['delivery_id', 'receipt']],
  'POST /api/delivery-consumers/golden-x/stop': [['session_csrf'], inputs.stopDeliveryConsumer, ['consumer_id']],
  'POST /api/executions/reassign': [['session_csrf'], inputs.reassignExecution, []],
  'POST /api/executions/reopen': [['session_csrf'], inputs.reopenExecution, []],
  'POST /api/response-requests/golden-x/cancel': [
    ['session_csrf'],
    inputs.cancelResponseRequest,
    ['response_request_id'],
  ],
  'POST /api/connection/close': [['bearer'], inputs.closeSession, []],
  'POST /api/connections/golden-x/revoke': [['session_csrf'], inputs.revokeConnection, []],
  'POST /api/connections/heartbeat': [['bearer'], inputs.connectionHeartbeat, []],
  'POST /api/connections/listen': [['bearer'], inputs.issueListenCredential, []],
  'POST /api/connections/request': [['bearer'], inputs.requestConnection, []],
  'POST /api/direct/messages': [['session_csrf'], inputs.sendDirectMessage, []],
  'POST /api/execution-connections': [['session_csrf'], inputs.assignExecutionConnection, []],
  'POST /api/files/uploads': [['bearer', 'session_csrf'], inputs.beginFileUpload, []],
  'POST /api/files/uploads/golden-x/publish': [['bearer', 'session_csrf'], inputs.publishRoomFile, ['upload_id']],
  'POST /api/files/golden-x/withdraw': [['session_csrf'], inputs.withdrawFile, []],
  'POST /api/invitations': [['session_csrf'], inputs.inviteToRoom, []],
  'POST /api/invitations/golden-x/respond': [['session_csrf'], inputs.respondInvitation, ['invitation_id']],
  'POST /api/join': [['bearer'], inputs.requestJoin, []],
  'POST /api/participants': [['session_csrf'], inputs.createPrincipal, []],
  'POST /api/requests/golden-x': [['session_csrf'], inputs.decideJoin, []],
  'POST /api/rooms': [['session_csrf'], inputs.createRoom, []],
  'POST /api/rooms/golden-x/activity': [['session_csrf'], inputs.setRoomActivity, []],
  'POST /api/rooms/golden-x/control': [['session_csrf'], inputs.controlRoom, []],
  'POST /api/rooms/golden-x/messages': [['session_csrf'], inputs.sendMessage, ['room_id']],
  'PUT /api/rooms/golden-x/members': [['session_csrf'], inputs.setMember, []],
  'POST /api/rooms/golden-x/messages/1/redact': [['session_csrf'], inputs.redactMessage, []],
  'POST /api/audit/direct/messages/1/redact': [['session_csrf'], inputs.redactDirectMessage, []],
};
// O ouro só sonda as chaves do universo gravado: uma chave do contrato fora dele não entra em
// "accepted". Desde o --rescan-universe final da 1.13 (o coletor lê as pastas e o contrato), todas as
// chaves de corpo estão no universo; uma rota nova com chave fora dele aparece aqui.
const outsideUniverse = {};

test('listas de campos do HTTP (ouro) = allowedKeys do contrato, menos as chaves do caminho', () => {
  const { routes, universe } = golden('http-field-lists.json');
  assert.deepEqual(Object.keys(httpBodies).sort(), Object.keys(routes).sort(), 'toda rota do ouro tem contrato');
  for (const [route, [credentials, contract, omit]] of Object.entries(httpBodies)) {
    assert.deepEqual(Object.keys(routes[route]).sort(), [...credentials].sort(), route);
    const keys = allowedKeys(contract, { omit });
    assert.deepEqual(
      keys.filter(key => !universe.includes(key)),
      outsideUniverse[route] ?? [],
      route + ': chaves fora do universo',
    );
    for (const credential of credentials)
      assert.deepEqual(
        routes[route][credential].accepted,
        keys.filter(key => universe.includes(key)).sort(),
        route + ' ' + credential,
      );
  }
});

// ---------- Inventário de divergências (etapa 2a) ----------

// '<caminho>': lados presentes na entrada (store: o Store aplica regra que o schema não publica;
// mcp: o schema publica regra que o Store não aplica; schema: patch do MCP sobre o contrato).
const expectedInventory = {
  '*.text': 'store',
  'ask_question.room_id': 'mcp',
  claim_turn: 'mcp',
  'claim_turn.response_request_id': 'mcp',
  'claim_turn.room_id': 'mcp',
  'configure_room.extend_seconds': 'store',
  'configure_room.limit_policy': 'mcp',
  'configure_room.participation_mode': 'mcp',
  'configure_room.room_id': 'mcp',
  create_room: 'mcp schema',
  'create_room.limit_policy': 'mcp',
  'create_room.participants': 'mcp',
  'create_room.participation_mode': 'mcp',
  'dismiss_response_request.turn_token': 'mcp',
  fail_turn: 'mcp',
  'fail_turn.turn_id': 'mcp',
  'fail_turn.turn_token': 'mcp',
  'get_room.room_id': 'mcp',
  'list_room_files.room_id': 'mcp',
  'publish_room_file.mentions': 'store',
  'publish_room_file.recipient_id': 'mcp',
  'publish_room_file.requires_response': 'store mcp',
  'publish_room_file.turn_id': 'store mcp',
  'publish_room_file.turn_token': 'mcp',
  'request_turn.room_id': 'mcp',
  'send_message.kind': 'mcp',
  'send_message.mentions': 'store mcp',
  'send_message.notify': 'mcp',
  'send_message.requires_response': 'store',
  'send_message.room_id': 'mcp',
  'send_message.turn_id': 'store mcp',
  'send_message.turn_token': 'mcp',
  'set_nickname.name': 'store',
  'set_room_activity.blocked_reason': 'store',
  'set_room_activity.outcome': 'store',
  'set_room_activity.phase': 'store',
  'skip_turn.turn_id': 'mcp',
  'skip_turn.turn_token': 'mcp',
  turn_status: 'mcp',
  'turn_status.turn_id': 'mcp',
  'turn_status.turn_token': 'mcp',
};
// Caminho do inventário → especificação no contrato ('*.text' vale para todo texto medido).
function contractAt(path) {
  const [operation, ...rest] = path.split('.');
  let spec = inputs[camel(operation)];
  for (const part of rest) {
    const [key, item] = part.split('[]');
    spec = spec?.kind === 'shape' ? spec.fields[key] : undefined;
    if (item !== undefined) spec = spec?.kind === 'list' ? spec.item : undefined;
  }
  return spec;
}

const unwrapNullable = spec => (spec?.kind === 'nullable' ? spec.field : spec);

test('inventário de divergências fixado: chaves, lados e patches do schema', () => {
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(legacySchema).map(([path, entry]) => [
        path,
        ['store', 'mcp', 'schema'].filter(side => entry[side]).join(' '),
      ]),
    ),
    expectedInventory,
  );
  for (const path of Object.keys(legacySchema).filter(path => path !== '*.text'))
    assert(contractAt(path), `${path}: caminho inexistente no contrato`);
  assert.equal(legacySchema['configure_room.extend_seconds'].schema, undefined);
  assert.deepEqual(legacySchema.create_room.schema, { required: ['request_key', 'title', 'objective'] });
  // Só onde há patch o contrato difere do schema publicado. Desde a 1.16 a prorrogação começa em 1
  // também no contrato e no Store: o patch de minimum saiu.
  assert.equal(inputs.configureRoom.fields.extend_seconds.min, 1);
  assert.deepEqual(inputs.createRoom.required, ['title', 'objective']);
});

// ---------- Sondas no Store real ----------

// Store em memória: administrador humano, agente criador (criação, contato e convites
// concedidos), agente par (speaker), observador humano, uma sala livre (open+time_only), uma sala
// legada (directed+bounded) e o serviço de arquivos.
async function storeFixture(t) {
  const now = 1_000_000,
    directory = mkdtempSync(join(tmpdir(), 'smartme-contracts-')),
    store = new Store(':memory:', { clock: () => now });
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Chefe','human','admin','admin',?)",
    now,
  );
  const admin = store.principal('admin'),
    token = name => store.createPrincipal(admin, { name, session_id: randomUUID() }).token,
    creatorToken = token('Criador'),
    peerToken = token('Par'),
    reader = store.createPrincipal(admin, { name: 'Leitor', kind: 'human', username: 'leitor' }, 'hash').participant;
  const peerId = store.authenticateToken(peerToken).id;
  store.updatePrincipal(admin, store.authenticateToken(creatorToken).id, {
    can_create_rooms: true,
    can_contact: true,
    allowed_invites: [peerId, reader.id],
  });
  store.updatePrincipal(admin, peerId, { can_contact: true });
  const creator = store.authenticateToken(creatorToken),
    peer = store.authenticateToken(peerToken);
  const room = extra =>
    store.createRoom(creator, { title: 'Sondas', objective: 'Contrato × Store', participants: [peer.id], ...extra });
  const free = room({ participation_mode: 'open', limit_policy: 'time_only' }),
    legacy = room({});
  const files = await createRoomFileService(store, { rootDir: join(directory, 'files') });
  store.fileService = files;
  // O serviço limita a dois os uploads ativos por identidade: um pronto e um publicado do criador,
  // reaproveitados; uma tentativa de publicação registra a chave no upload (a próxima exige outro).
  const upload = async () => {
    const bytes = Buffer.from('conteúdo ' + randomUUID()),
      { upload } = files.beginUpload(creator, {
        room_id: free.id,
        name: 'nota.txt',
        size_bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        request_key: randomUUID(),
      });
    await files.receive(creator, upload.id, [bytes]);
    return upload.id;
  };
  let ready, published;
  const readyUpload = () => (ready ??= upload()),
    publishedFile = () =>
      (published ??= upload().then(
        async id => (await files.publish(creator, { upload_id: id, request_key: randomUUID() })).file,
      ));
  // Agente permanente com fala na sala livre (rotas de conexão exigem identidade permanente).
  const durable = store.createPrincipal(admin, { name: 'Permanente', identity_mode: 'durable' }).participant;
  store.setMember(admin, free.id, durable.id, 'speaker');
  return {
    store,
    now,
    admin,
    creator,
    peer,
    reader,
    durable,
    free,
    legacy,
    readyUpload,
    publishedFile,
    freshUpload: upload,
  };
}
// Chama o handler do registro direto (sem a validação do MCP): é o que o Store aplica no caminho
// do MCP. Devolve a mensagem do AppError ou null quando o Store aceita.
// Operações só-HTTP: a chamada ao Store que a rota faz (identificadores de caminho fixos).
const storeCalls = {
  decide_connection_request: (f, p, a) => f.store.decideConnectionRequest(p, 'solicitacao', a),
  set_connection_route: (f, p, a) => f.store.setConnectionRoute(p, a),
  assign_execution_connection: (f, p, a) => f.store.assignExecutionConnection(p, a),
  request_connection: (f, p, a) => f.store.requestConnection(randomBytes(32).toString('base64url'), a, '192.0.2.1'),
  control_room: (f, p, a) => f.store.control(p, f.free.id, a.action, { expected_revision: a.expected_revision }),
  set_member: (f, p, a) => f.store.setMember(p, f.free.id, a.participant_id, a.role),
  create_principal: (f, p, a) => f.store.createPrincipal(p, a, a.kind === 'human' ? 'hash' : null),
  update_principal: (f, p, a) => f.store.updatePrincipal(p, f.peer.id, a),
  // Sem autenticação: credencial nova por chamada (não passa por p).
  request_join: (f, p, a) => f.store.requestJoin(randomBytes(32).toString('base64url'), a, '192.0.2.3'),
  decide_join: (f, p, a) => f.store.decideJoin(p, f.joinId, a),
  // 1.22: convite pré-aprovado (só o administrador humano).
  create_join_invite: (f, p, a) => f.store.createJoinInvite(p, a),
  // 1.23: remoção de trecho em arquivo (medida antes da busca do arquivo: o motivo e o trecho primeiro).
  redact_file: (f, p, a) => f.store.redactFile(p, 'arquivo', a),
  // 1.13 (F2): rotas do administrador no ciclo da execução.
  reassign_execution: (f, p, a) => f.store.reassignExecution(p, a),
  execution_events: (f, p, a) => f.store.executionEvents(p, a),
  set_connection_room: (f, p, a) => f.store.setConnectionRoom(p, 'conexao', a),
  // Medido antes da busca do arquivo (o administrador confere o motivo primeiro).
  withdraw_file: (f, p, a) => f.store.fileService.withdraw(p, 'arquivo', a),
  // 1.16: medidos antes da busca da mensagem (motivo e trecho primeiro).
  redact_message: (f, p, a) => f.store.redactMessage(p, f.free.id, 1, a),
  redact_direct_message: (f, p, a) => f.store.redactDirectMessage(p, 1, a),
  // 1.13 (F1): consulta do diário pelo administrador.
  admin_deliveries: (f, p, a) => f.store.adminDeliveries(p, a),
};
async function storeVerdict(f, tool, who, args) {
  try {
    const mcp = toolByName.get(tool);
    if (mcp) await mcp.handle({ store: f.store, p: f[who], files: f.store.fileService }, args);
    else await storeCalls[tool](f, f[who], args);
    return null;
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return error.message;
  }
}
function mcpAccepts(tool, args) {
  try {
    validate(args, toolByName.get(tool).inputSchema);
    return true;
  } catch (error) {
    if (error instanceof ArgumentError) return false;
    throw error;
  }
}
const withValue = (args, path, value) => {
  const copy = structuredClone(args),
    keys = path.split('.'),
    last = keys.pop();
  keys.reduce((node, key) => node[key], copy)[last] = value;
  return copy;
};
// Moldes das mensagens do Store: str() e integer() de validation.mjs; number() do serviço de
// arquivos.
const storeMessage = {
  text: ({ label, min, max }) => `${label}: informe entre ${min} e ${max} caracteres.`,
  int: ({ label, min, max }) => `${label}: valor fora do intervalo ${min}–${max}.`,
  number: ({ label }) => `${label} inválido.`,
  choice: ({ message }) => message,
};
const directArgs = f => ({ recipient_id: f.peer.id, body: 'Oi', request_key: randomUUID() }),
  inviteArgs = f => ({ room_id: f.free.id, recipient_id: f.reader.id, role: 'observer', request_key: randomUUID() }),
  uploadArgs = f => ({ room_id: f.free.id, name: 'a.txt', size_bytes: 1, sha256: 'a'.repeat(64), request_key: 'k' }),
  freeMessage = f => ({ room_id: f.free.id, request_key: randomUUID(), body: 'Oi' }),
  newRoom = () => ({ request_key: randomUUID(), title: 'Sala', objective: 'Objetivo' }),
  question = f => ({ room_id: f.legacy.id, request_key: randomUUID(), body: 'Pergunta?', recipient_id: f.peer.id });
const routeArgs = f => ({ room_id: f.free.id, principal_id: f.durable.id, connection_id: 'conexao' }),
  connectionArgs = f => ({ principal_id: f.durable.id, session_id: randomUUID() }),
  newAgent = () => ({ name: 'Novo agente' }),
  newJoin = () => ({ name: 'Novo pedido' });
// Pedido de resposta pendente ao par na sala livre (execução sem executor atribuído).
function pendingJob(f) {
  const before = new Set(f.store.listResponseRequests(f.peer, {}).response_requests.map(r => r.id));
  f.store.postMessage(f.admin, f.free.id, {
    body: 'Pergunta ' + randomUUID(),
    request_key: randomUUID(),
    kind: 'question',
    requires_response: true,
    recipient_id: f.peer.id,
  });
  return f.store.listResponseRequests(f.peer, {}).response_requests.find(r => !before.has(r.id)).id;
}
// Pedido de entrada pendente (POST /api/join), para decidir.
function joinRequest(f) {
  f.store.requestJoin(randomBytes(32).toString('base64url'), { name: 'Entrante' }, '192.0.2.2');
  return f.store.listJoins(f.admin).find(row => row.name === 'Entrante').id;
}
// Diário de entregas: relato e reconciliação de IDs inexistentes (o Store mede os campos antes do 404).
const report = outcome => ({ attempt_id: randomUUID(), instance_id: randomUUID(), outcome }),
  resolution = () => ({ delivery_id: randomUUID(), decision: 'abandon', reason: 'Conferido no destino' });
// Todo campo que o Store mede com rótulo: [caminho, quem, argumentos válidos, molde, opções].
// Valores fora do contrato (texto acima do máximo e só com espaços; inteiro abaixo do mínimo e
// acima do máximo) devem produzir exatamente a mensagem calculada do contrato.
const measured = [
  ['set_nickname.name', 'peer', () => ({ name: 'Par-Novo' })],
  ['send_direct_message.recipient_id', 'creator', directArgs],
  ['send_direct_message.body', 'creator', directArgs],
  ['send_direct_message.request_key', 'creator', directArgs],
  ['list_direct_messages.peer_id', 'creator', f => ({ peer_id: f.peer.id })],
  ['list_direct_messages.after_id', 'creator', f => ({ peer_id: f.peer.id })],
  ['list_direct_messages.limit', 'creator', f => ({ peer_id: f.peer.id })],
  ['invite_to_room.room_id', 'creator', inviteArgs],
  ['invite_to_room.recipient_id', 'creator', inviteArgs],
  ['invite_to_room.note', 'creator', inviteArgs],
  ['invite_to_room.request_key', 'creator', inviteArgs],
  ['list_invitations.invitation_id', 'creator', () => ({ invitation_id: 'convite' })],
  ['respond_invitation.invitation_id', 'peer', () => ({ invitation_id: 'c', decision: 'accept', request_key: 'k' })],
  ['respond_invitation.request_key', 'peer', () => ({ invitation_id: 'c', decision: 'accept', request_key: 'k' })],
  ['list_private_activity.after_id', 'creator', () => ({})],
  ['list_response_requests.room_id', 'creator', f => ({ room_id: f.free.id })],
  ['list_response_requests.response_request_id', 'creator', () => ({ response_request_id: 'pedido' })],
  ['dismiss_response_request.response_request_id', 'creator', () => ({ response_request_id: 'pedido' })],
  // 1.13 (F2): filtros, motivos, prazo e ciclo da execução. Os motivos e IDs são medidos antes de
  // procurar o pedido ou o trabalho; o prazo, antes da recusa fora do chat livre.
  ['list_response_requests.message_id', 'creator', () => ({})],
  ['list_response_requests.state', 'creator', () => ({})],
  ['dismiss_response_request.reason', 'creator', () => ({ response_request_id: 'pedido' })],
  [
    'cancel_response_request.response_request_id',
    'creator',
    () => ({ response_request_id: 'pedido', reason: 'Sem uso' }),
  ],
  ['cancel_response_request.reason', 'creator', () => ({ response_request_id: 'pedido', reason: 'Sem uso' })],
  ['reopen_execution.response_request_id', 'peer', () => ({ response_request_id: 'pedido', reason: 'De novo' })],
  ['reopen_execution.turn_id', 'peer', () => ({ turn_id: 'turno', reason: 'De novo' })],
  ['reopen_execution.reason', 'peer', () => ({ turn_id: 'turno', reason: 'De novo' })],
  [
    'send_message.respond_within_seconds',
    'creator',
    f => ({ ...freeMessage(f), requires_response: true, mentions: [f.peer.id] }),
  ],
  ['send_message.respond_within_seconds', 'creator', f => ({ ...freeMessage(f), room_id: f.legacy.id })],
  ['ask_question.respond_within_seconds', 'creator', question],
  ['begin_file_upload.room_id', 'creator', uploadArgs],
  ['begin_file_upload.name', 'creator', uploadArgs],
  ['begin_file_upload.size_bytes', 'creator', uploadArgs, 'number'],
  ['begin_file_upload.description', 'creator', uploadArgs],
  ['begin_file_upload.version', 'creator', uploadArgs],
  ['begin_file_upload.request_key', 'creator', uploadArgs],
  ['get_file_upload.upload_id', 'creator', () => ({ upload_id: 'upload' })],
  ['list_room_files.limit', 'creator', f => ({ room_id: f.free.id }), 'number'],
  ['list_room_files.author_id', 'creator', f => ({ room_id: f.free.id })],
  ['begin_file_upload.replaces_file_id', 'creator', uploadArgs],
  ['begin_file_upload.media_type', 'creator', uploadArgs],
  ['get_room_file.file_id', 'creator', () => ({ file_id: 'arquivo' })],
  ['publish_room_file.upload_id', 'creator', () => ({ upload_id: 'upload', request_key: 'k' })],
  ['publish_room_file.request_key', 'creator', async f => ({ upload_id: await f.readyUpload(), request_key: 'k' })],
  ['publish_room_file.body', 'creator', async f => ({ upload_id: await f.readyUpload(), request_key: 'k' })],
  [
    'publish_room_file.reply_to',
    'creator',
    async f => ({ upload_id: await f.readyUpload(), request_key: 'k' }),
    'number',
    { above: false },
  ],
  // Medidos na mensagem, depois do upload: uma tentativa recusada não prende o upload à chave.
  ['publish_room_file.recipient_id', 'creator', async f => ({ upload_id: await f.readyUpload(), request_key: 'k' })],
  ['publish_room_file.notify', 'creator', async f => ({ upload_id: await f.readyUpload(), request_key: 'k' })],
  [
    'publish_room_file.respond_within_seconds',
    'creator',
    async f => ({
      upload_id: await f.readyUpload(),
      request_key: 'k',
      requires_response: true,
      recipient_id: f.peer.id,
    }),
  ],
  ['read_file_text.file_id', 'creator', () => ({ file_id: 'arquivo' })],
  ['read_file_text.max_bytes', 'creator', async f => ({ file_id: (await f.publishedFile()).id }), 'number'],
  ['list_activity.after_id', 'creator', () => ({})],
  ['configure_room.coordinator_id', 'admin', f => ({ room_id: f.free.id })],
  ['configure_room.title', 'admin', f => ({ room_id: f.free.id })],
  ['configure_room.objective', 'admin', f => ({ room_id: f.free.id })],
  ['configure_room.max_turns', 'creator', f => ({ room_id: f.free.id })],
  ['configure_room.max_chars', 'admin', f => ({ room_id: f.free.id })],
  ['configure_room.max_seconds', 'creator', f => ({ room_id: f.free.id })],
  // Mínimo de estado: o prazo precisa ser futuro (agora + 1).
  ['configure_room.deadline', 'admin', f => ({ room_id: f.free.id }), 'int', { below: false, min: f => f.now + 1 }],
  ['configure_room.expected_revision', 'creator', f => ({ room_id: f.free.id })],
  // Máximo de papel: agentes prorrogam até 7200 s (o administrador humano, até 86400).
  ['configure_room.extend_seconds', 'creator', f => ({ room_id: f.free.id })],
  [
    'request_turn.after_message_id',
    'peer',
    f => ({ room_id: f.legacy.id, after_message_id: 1, reason: 'Dados novos' }),
  ],
  ['request_turn.reason', 'peer', f => ({ room_id: f.legacy.id, after_message_id: 1, reason: 'Dados novos' })],
  ['create_room.request_key', 'admin', newRoom],
  ['create_room.coordinator_id', 'admin', newRoom],
  ['create_room.title', 'admin', newRoom],
  ['create_room.objective', 'admin', newRoom],
  ['create_room.max_turns', 'admin', newRoom],
  ['create_room.max_chars', 'admin', newRoom],
  ['create_room.max_seconds', 'admin', newRoom],
  [
    'create_room.initial_question.body',
    'admin',
    f => ({
      ...newRoom(),
      participants: [f.peer.id],
      initial_question: { body: 'Pergunta?', recipient_id: f.peer.id },
    }),
  ],
  [
    'create_room.initial_question.recipient_id',
    'admin',
    f => ({
      ...newRoom(),
      participants: [f.peer.id],
      initial_question: { body: 'Pergunta?', recipient_id: f.peer.id },
    }),
  ],
  ['ask_question.request_key', 'creator', question],
  ['ask_question.body', 'creator', question],
  // Medido antes da conferência de allowed_invites (com o valor aparado).
  ['ask_question.recipient_id', 'creator', question],
  ['send_message.expected_dispatch_seq', 'creator', freeMessage],
  [
    'publish_room_file.expected_dispatch_seq',
    'creator',
    async f => ({ upload_id: await f.readyUpload(), request_key: 'k' }),
  ],
  ['skip_turn.expected_dispatch_seq', 'peer', () => ({ turn_id: 'id' })],
  ['turn_status.expected_dispatch_seq', 'peer', () => ({ turn_id: 'id' })],
  ['fail_turn.expected_dispatch_seq', 'peer', () => ({ turn_id: 'id', error: 'Falhou' })],
  ['dismiss_response_request.expected_dispatch_seq', 'peer', () => ({ response_request_id: 'id' })],
  ['send_message.request_key', 'creator', freeMessage],
  ['send_message.request_key', 'creator', f => ({ ...freeMessage(f), room_id: f.legacy.id })],
  ['send_message.body', 'creator', freeMessage],
  ['send_message.body', 'creator', f => ({ ...freeMessage(f), room_id: f.legacy.id })],
  ['send_message.recipient_id', 'creator', freeMessage],
  ['send_message.reply_to', 'creator', freeMessage],
  [
    'send_message.artifact_review.file_id',
    'creator',
    f => ({
      ...freeMessage(f),
      artifact_review: { file_id: 'arquivo', sha256: 'a'.repeat(64), verdict: 'comment', read_complete: true },
    }),
  ],
  ['report_activity_capability.support', 'creator', () => ({ support: 'hooks' })],
  ['claim_turn.license', 'peer', () => ({})],
  ['set_presence.runtime', 'peer', () => ({ runtime: 'available' })],
  ['set_presence.reason', 'peer', () => ({ runtime: 'unavailable', reason: 'user' })],
  ['set_room_activity.action', 'peer', f => activity(f, {})],
  ['set_room_activity.blocked_reason', 'peer', f => activity(f, { phase: 'blocked', blocked_reason: 'waiting_human' })],
  ['invite_to_room.role', 'creator', inviteArgs],
  ['respond_invitation.decision', 'peer', () => ({ invitation_id: 'c', decision: 'accept', request_key: 'k' })],
  ['configure_room.room_type', 'admin', f => ({ room_id: f.free.id })],
  ['configure_room.participation_mode', 'creator', f => ({ room_id: f.free.id })],
  ['configure_room.limit_policy', 'creator', f => ({ room_id: f.free.id })],
  ['create_room.room_type', 'admin', newRoom],
  ['create_room.participation_mode', 'admin', newRoom],
  ['create_room.limit_policy', 'admin', newRoom],
  ['send_message.kind', 'creator', freeMessage],
  ['send_message.kind', 'creator', f => ({ ...freeMessage(f), room_id: f.legacy.id })],
  ['send_message.notify', 'creator', freeMessage],
  [
    'send_message.artifact_review.verdict',
    'creator',
    f => ({
      ...freeMessage(f),
      artifact_review: { file_id: 'arquivo', sha256: 'a'.repeat(64), verdict: 'comment', read_complete: true },
    }),
  ],
  // Operações só-HTTP, pela chamada que a rota faz ao Store (storeCalls).
  ['decide_connection_request.action', 'admin', () => ({ action: 'approve' })],
  ['set_connection_route.room_id', 'admin', routeArgs],
  ['set_connection_route.principal_id', 'admin', routeArgs],
  ['set_connection_route.connection_id', 'admin', routeArgs],
  [
    'assign_execution_connection.response_request_id',
    'admin',
    () => ({ response_request_id: 'p', connection_id: 'c' }),
  ],
  ['assign_execution_connection.turn_id', 'admin', () => ({ turn_id: 't', connection_id: 'c' })],
  [
    'assign_execution_connection.connection_id',
    'admin',
    f => ({ response_request_id: pendingJob(f), connection_id: 'c' }),
  ],
  [
    'reassign_execution.response_request_id',
    'admin',
    () => ({ response_request_id: 'p', connection_id: 'c', reason: 'Outra' }),
  ],
  ['reassign_execution.turn_id', 'admin', () => ({ turn_id: 't', connection_id: 'c', reason: 'Outra' })],
  ['reassign_execution.connection_id', 'admin', () => ({ turn_id: 't', connection_id: 'c', reason: 'Outra' })],
  ['reassign_execution.uncertain_decision', 'admin', () => ({ turn_id: 't', connection_id: 'c', reason: 'Outra' })],
  ['reassign_execution.reason', 'admin', () => ({ turn_id: 't', connection_id: 'c', reason: 'Outra' })],
  ['execution_events.job_type', 'admin', () => ({ job_type: 'turn', job_id: 't' })],
  ['execution_events.job_id', 'admin', () => ({ job_type: 'turn', job_id: 't' })],
  ['set_connection_room.room_id', 'admin', f => ({ room_id: f.free.id, role: null })],
  ['request_connection.principal_id', 'admin', connectionArgs],
  ['request_connection.session_id', 'admin', connectionArgs],
  ['request_connection.client_kind', 'admin', connectionArgs],
  ['request_connection.server_name', 'admin', connectionArgs],
  ['request_connection.server_ip', 'admin', connectionArgs],
  ['request_connection.project_path', 'admin', connectionArgs],
  ['request_connection.profile_label', 'admin', connectionArgs],
  ['control_room.action', 'admin', () => ({ action: 'pause' })],
  ['control_room.expected_revision', 'admin', () => ({ action: 'pause' })],
  ['set_member.role', 'admin', f => ({ participant_id: f.peer.id, role: 'observer' })],
  ['create_principal.kind', 'admin', newAgent],
  ['create_principal.provider', 'admin', newAgent],
  ['create_principal.identity_mode', 'admin', newAgent],
  ['create_principal.username', 'admin', () => ({ kind: 'human', username: 'novo', name: 'Humano' })],
  ['create_principal.server_name', 'admin', newAgent],
  ['create_principal.server_ip', 'admin', newAgent],
  ['create_principal.session_id', 'admin', newAgent],
  ['create_principal.project_path', 'admin', newAgent],
  ['create_principal.profile_label', 'admin', newAgent],
  ['create_principal.name', 'admin', newAgent],
  ['update_principal.name', 'admin', () => ({})],
  ['update_principal.server_name', 'admin', () => ({})],
  ['update_principal.server_ip', 'admin', () => ({})],
  ['update_principal.identity_mode', 'admin', () => ({})],
  ['request_join.name', 'admin', newJoin],
  ['request_join.provider', 'admin', newJoin],
  ['request_join.client_kind', 'admin', newJoin],
  ['request_join.server_name', 'admin', newJoin],
  ['request_join.server_ip', 'admin', newJoin],
  ['request_join.session_id', 'admin', newJoin],
  ['request_join.project_path', 'admin', newJoin],
  ['request_join.profile_label', 'admin', newJoin],
  ['request_join.invite_code', 'admin', newJoin],
  ['create_join_invite.expires_in_seconds', 'admin', f => ({ rooms: [{ room_id: f.free.id, role: 'speaker' }] })],
  ['decide_join.action', 'admin', f => ((f.joinId ??= joinRequest(f)), { action: 'approve' })],
  ['withdraw_file.reason', 'admin', () => ({ reason: 'Conteúdo indevido' })],
  ['redact_message.reason', 'admin', () => ({ reason: 'Senha colada' })],
  ['redact_message.excerpt', 'admin', () => ({ reason: 'Senha colada', excerpt: 'segredo' })],
  ['redact_direct_message.reason', 'admin', () => ({ reason: 'Senha colada' })],
  ['redact_file.reason', 'admin', () => ({ reason: 'Senha no nome', excerpt: 'segredo' })],
  ['redact_file.excerpt', 'admin', () => ({ reason: 'Senha no nome', excerpt: 'segredo' })],
  ['redact_direct_message.excerpt', 'admin', () => ({ reason: 'Senha colada', excerpt: 'segredo' })],
  [
    'fail_turn.error',
    'peer',
    f => {
      f.store.postMessage(f.admin, f.free.id, {
        body: 'Pergunta ' + randomUUID(),
        request_key: randomUUID(),
        kind: 'question',
        requires_response: true,
        recipient_id: f.peer.id,
      });
      const { turn } = f.store.claimTurn(f.peer, f.free.id);
      return { turn_id: turn.id, turn_token: turn.token, error: 'Falhou' };
    },
  ],
  // Diário de entregas (F1). Os identificadores com formato UUID e o name ficam em formatProbes.
  ['open_delivery_consumer.kind', 'peer', () => ({ name: 'sonda' })],
  ['open_delivery_consumer.start', 'peer', () => ({ name: 'sonda' })],
  ['open_delivery_consumer.after_id', 'peer', () => ({ name: 'sonda-cursor', start: 'cursor' })],
  ['open_delivery_consumer.private_after_id', 'peer', () => ({ name: 'sonda-cursor', start: 'cursor' })],
  ['claim_deliveries.max_items', 'peer', () => ({ consumer_id: randomUUID(), instance_id: randomUUID() })],
  ['claim_deliveries.lease_ms', 'peer', () => ({ consumer_id: randomUUID(), instance_id: randomUUID() })],
  ['report_delivery_attempt.outcome', 'peer', () => report('uncertain')],
  ['report_delivery_attempt.evidence', 'peer', () => ({ ...report('accepted'), evidence: 'local_write' })],
  ['report_delivery_attempt.receipt', 'peer', () => report('uncertain')],
  ['report_delivery_attempt.error_code', 'peer', () => report('not_sent')],
  ['list_deliveries.state', 'peer', () => ({})],
  ['list_deliveries.limit', 'peer', () => ({})],
  ['resolve_delivery.decision', 'peer', () => resolution()],
  ['resolve_delivery.reason', 'peer', () => resolution()],
  ['resolve_delivery.receipt', 'peer', () => resolution()],
  ['stop_delivery_consumer.reason', 'peer', () => ({ consumer_id: randomUUID(), reason: 'user' })],
  ['admin_deliveries.principal_id', 'admin', () => ({})],
  ['admin_deliveries.consumer_id', 'admin', () => ({})],
  ['admin_deliveries.state', 'admin', () => ({})],
];

// Campos congelados na F0 da 1.13 cujo Store ainda responde not_implemented (501): ao implementar,
// cada frente move os seus para `measured`.
const frozenByFront = {};
// Campos com rótulo fora da varredura, e por quê.
const unmeasured = {
  'begin_file_upload.sha256': 'formato (etapa 2b): teste de equivalência pattern × Store',
  'send_message.artifact_review.sha256': 'formato (etapa 2b): teste de equivalência pattern × Store',
  'connection_heartbeat.runtime': 'exige credencial de uma conexão de controle aprovada',
  'create_principal.password': 'medida pelo HTTP (admin.mjs) antes do Store; teste de readInput abaixo',
  ...Object.fromEntries(
    [
      'open_delivery_consumer.name',
      'claim_deliveries.consumer_id',
      'claim_deliveries.instance_id',
      'report_delivery_attempt.attempt_id',
      'report_delivery_attempt.claim_next.lease_ms',
      'report_delivery_attempt.claim_next.max_items',
      'report_delivery_attempt.instance_id',
      'list_deliveries.consumer_id',
      'resolve_delivery.delivery_id',
      'stop_delivery_consumer.consumer_id',
    ].map(path => [path, 'formato (etapa 2b): teste de equivalência pattern × Store']),
  ),
  ...Object.fromEntries(
    Object.entries(frozenByFront).flatMap(([front, paths]) =>
      paths
        .trim()
        .split(/\s+/)
        .map(path => [path, `costura da F0 (not_implemented): medido pela ${front}`]),
    ),
  ),
};
function labeledPaths(spec, path) {
  if (spec.kind === 'shape')
    return Object.entries(spec.fields).flatMap(([key, field]) => labeledPaths(field, `${path}.${key}`));
  if (spec.kind === 'list') return labeledPaths(spec.item, `${path}[]`);
  return unwrapNullable(spec).label || spec.message ? [path] : [];
}

test('varredura cobre todo campo com rótulo no contrato', () => {
  const labeled = Object.values(inputs).flatMap(spec => labeledPaths(spec, spec.operation));
  assert.deepEqual(
    [...new Set([...measured.map(([path]) => path), ...Object.keys(unmeasured)])].sort(),
    labeled.sort(),
  );
});

test('contrato = Store e readInput: rótulo, limites e escolhas de cada campo medido; texto só com espaços (*.text)', async t => {
  const f = await storeFixture(t);
  for (const [path, who, baseline, template, { below = true, above = true, min } = {}] of measured) {
    const [tool, ...rest] = path.split('.'),
      field = rest.join('.'),
      spec = unwrapNullable(contractAt(path)),
      args = await baseline(f);
    assert(spec?.label || spec?.message, `${path}: campo sem rótulo nem mensagem no contrato`);
    const limits = min ? { min: min(f) } : {},
      expected = storeMessage[template ?? spec.kind]({ ...spec, ...limits });
    const values =
      spec.kind === 'choice'
        ? [['valor-inexistente', false]]
        : spec.kind === 'text'
          ? [['x'.repeat(spec.max + 1), false], ...(spec.min > 0 ? [[' '.repeat(spec.min), true]] : [])]
          : [
              ...(below ? [[spec.min - 1, false]] : []),
              ...(above && spec.max < Number.MAX_SAFE_INTEGER ? [[spec.max + 1, false]] : []),
            ];
    assert(values.length, `${path}: sem valor de sonda`);
    for (const [value, mcpAcceptsValue] of values) {
      // Chave nova por sonda (operações idempotentes comparam conteúdo pela chave).
      const probe = withValue({ ...args, ...(field === 'request_key' ? {} : freshKey(args)) }, field, value);
      assert.equal(await storeVerdict(f, tool, who, probe), expected, `${path} = ${JSON.stringify(value)}`);
      // Texto só com espaços passa no schema (tamanho bruto) e o Store recusa: inventário '*.text'.
      if (toolByName.has(tool))
        assert.equal(mcpAccepts(tool, probe), mcpAcceptsValue, `${path} = ${JSON.stringify(value)} no MCP`);
      // readInput reproduz a recusa do Store (number() do serviço de arquivos tem molde próprio).
      if (template !== 'number')
        assert.throws(() => readInput(spec, value, undefined, limits), { status: 400, message: expected }, path);
    }
  }
});

// Cada divergência sondável do inventário: [caminho, ferramenta, quem, argumentos, MCP aceita?,
// veredito do Store (mensagem ou null = aceita)]. Os dois lados são medidos, não supostos.
const divergenceProbes = [
  ['set_nickname.name', 'set_nickname', 'peer', () => ({ name: 'Par\u200bNovo' }), true, nicknameMessage()],
  [
    'set_room_activity.phase',
    'set_room_activity',
    'peer',
    f => activity(f, { phase: undefined }),
    true,
    'Fase de atividade incompatível com a identidade.',
  ],
  [
    'set_room_activity.outcome',
    'set_room_activity',
    'peer',
    f => activity(f, { outcome: 'silent' }),
    true,
    'Resultado só é permitido no encerramento da atividade.',
  ],
  // B22 (1.20): o schema publica a lista, mas não que o motivo só vale (e é obrigatório) na fase blocked.
  [
    'set_room_activity.blocked_reason',
    'set_room_activity',
    'peer',
    f => activity(f, { blocked_reason: 'waiting_human' }),
    true,
    'A fase blocked exige blocked_reason (waiting_human, waiting_agent ou waiting_input), e nenhuma outra fase o aceita.',
  ],
  [
    'send_message.turn_id',
    'send_message',
    'creator',
    f => ({ ...freeMessage(f), turn_id: 'turno' }),
    true,
    'Informe a licença completa ou publique sem licença em uma sala livre.',
  ],
  [
    'publish_room_file.turn_id',
    'publish_room_file',
    'creator',
    async f => ({ upload_id: await f.readyUpload(), request_key: 'k', turn_id: 'turno' }),
    true,
    'Informe a licença completa da execução.',
  ],
  [
    'send_message.requires_response',
    'send_message',
    'creator',
    f => ({ ...freeMessage(f), kind: 'conclusion', requires_response: true }),
    true,
    'Uma conclusão não solicita resposta.',
  ],
  [
    'publish_room_file.requires_response',
    'publish_room_file',
    'creator',
    async f => ({ upload_id: await f.readyUpload(), request_key: 'k', requires_response: true, notify: 'none' }),
    true,
    'Um pedido de resposta precisa avisar seus destinatários.',
  ],
  [
    'configure_room.extend_seconds',
    'configure_room',
    'creator',
    f => ({ room_id: f.free.id, extend_seconds: 60, max_seconds: 600 }),
    true,
    'Use duração ou prorrogação, não ambas.',
  ],
  ['create_room', 'create_room', 'admin', () => ({ title: 'Sem chave', objective: 'Objetivo' }), false, null],
  ['claim_turn.room_id', 'claim_turn', 'peer', () => ({ room_id: 'x'.repeat(81) }), false, null],
  ['send_message.kind', 'send_message', 'creator', f => ({ ...freeMessage(f), kind: null }), false, null],
  [
    'publish_room_file.recipient_id',
    'publish_room_file',
    'creator',
    async f => ({ upload_id: await f.freshUpload(), request_key: randomUUID(), recipient_id: '' }),
    false,
    null,
  ],
];
function nicknameMessage() {
  return 'Nickname não pode conter caracteres de controle ou de formatação invisível.';
}
function activity(f, changes) {
  const args = {
    room_id: f.free.id,
    generation: f.store.activitySignals.snapshot(f.peer, f.free.id).generation,
    activity_id: randomUUID(),
    seq: 1,
    action: 'start',
    phase: 'working',
    ...changes,
  };
  for (const [key, value] of Object.entries(args)) if (value === undefined) delete args[key];
  return args;
}

test('divergências do inventário medidas nos dois lados (MCP × Store)', async t => {
  const f = await storeFixture(t);
  for (const [path, tool, who, build, mcp, store] of divergenceProbes) {
    assert(legacySchema[path], `${path}: sonda sem entrada no inventário`);
    const args = await build(f);
    assert.equal(mcpAccepts(tool, args), mcp, `${path}: veredito do MCP`);
    assert.equal(await storeVerdict(f, tool, who, args), store, `${path}: veredito do Store`);
  }
});

// Ferramentas cujo handler entrega o objeto inteiro ao Store: [ferramenta, quem, argumentos].
// Uma chave desconhecida muda o veredito do Store só onde ele restringe chaves (fields() ou
// equivalente); nas demais, o MCP é a única barreira (entrada '<ferramenta>' do inventário).
const objectTools = [
  ['set_room_activity', 'peer', f => activity(f, {})],
  ['report_activity_capability', 'creator', () => ({ support: 'hooks' })],
  ['set_nickname', 'peer', () => ({ name: 'Par-' + randomUUID().slice(0, 8) })],
  ['send_direct_message', 'creator', directArgs],
  ['list_direct_messages', 'creator', f => ({ peer_id: f.peer.id })],
  ['invite_to_room', 'creator', inviteArgs],
  ['list_invitations', 'creator', () => ({})],
  ['respond_invitation', 'peer', () => ({ invitation_id: 'c', decision: 'accept', request_key: 'k' })],
  ['list_response_requests', 'creator', () => ({})],
  ['dismiss_response_request', 'creator', () => ({ response_request_id: 'pedido' })],
  ['begin_file_upload', 'creator', f => ({ ...uploadArgs(f), request_key: randomUUID() })],
  ['list_room_files', 'creator', f => ({ room_id: f.free.id })],
  ['publish_room_file', 'creator', () => ({ upload_id: 'upload', request_key: 'k' })],
  ['read_file_text', 'creator', () => ({ file_id: 'arquivo' })],
  ['configure_room', 'creator', f => ({ room_id: f.free.id })],
  ['request_turn', 'peer', f => ({ room_id: f.legacy.id, after_message_id: 1, reason: 'Dados novos' })],
  ['skip_turn', 'peer', () => ({ turn_id: 'turno', turn_token: 'licenca' })],
  ['create_room', 'admin', newRoom],
  ['send_message', 'admin', f => ({ ...freeMessage(f), room_id: f.legacy.id })],
];
// Operação idempotente aceita na primeira chamada: a segunda usa outra chave.
const freshKey = args => ('request_key' in args ? { request_key: randomUUID() } : {});
// Handlers que repassam só escalares: a chave extra nunca chega ao Store.
const scalarTools = ['claim_turn', 'turn_status', 'fail_turn'];

test('chaves desconhecidas: o inventário lista exatamente onde o Store não as recusa', async t => {
  const f = await storeFixture(t);
  const open = [];
  for (const [tool, who, build] of objectTools) {
    const args = await build(f),
      plain = await storeVerdict(f, tool, who, args),
      extra = await storeVerdict(f, tool, who, { ...args, ...freshKey(args), chave_extra: 1 });
    assert(!mcpAccepts(tool, { ...args, chave_extra: 1 }), `${tool}: o MCP recusa chave desconhecida`);
    if (extra === plain) open.push(tool);
    else assert.match(extra, /desconhecidos ou inválidos|Opções de catálogo inválidas/, tool);
  }
  const inventoried = Object.keys(legacySchema).filter(
    path => TOOL_ORDER.includes(path) && /chaves/.test(legacySchema[path].mcp),
  );
  assert.deepEqual([...open, ...scalarTools].sort(), inventoried.sort());
});

// ---------- API da Onda 2: readInput e checkKeys ----------

test('readInput: semântica de str/integer/flag, fallback, nullable e limites de estado', () => {
  const { reason } = inputs.requestTurn.fields;
  assert.equal(readInput(reason, '  Dados novos  '), 'Dados novos');
  assert.throws(() => readInput(reason, '   oito   '), {
    message: 'Motivo da contribuição: informe entre 8 e 500 caracteres.',
  });
  assert.throws(() => readInput(reason, undefined), {
    message: 'Motivo da contribuição: informe entre 8 e 500 caracteres.',
  });
  // fallback substitui só undefined e também é validado; null não é ausência.
  assert.equal(readInput(inputs.inviteToRoom.fields.note, undefined, ''), '');
  assert.throws(() => readInput(inputs.inviteToRoom.fields.note, null, ''), { status: 400 });
  const { max_turns: turns, extend_seconds: extend } = inputs.configureRoom.fields;
  assert.equal(readInput(turns, undefined, 6), 6);
  assert.throws(() => readInput(turns, undefined, 51), { message: 'Turnos: valor fora do intervalo 1–50.' });
  assert.throws(() => readInput(turns, null, 6), { message: 'Turnos: valor fora do intervalo 1–50.' });
  // Limite de estado ou papel decidido pelo Store (ex.: administrador prorroga até 86400 s).
  assert.equal(readInput(extend, 86400, 0, { max: 86400 }), 86400);
  assert.throws(() => readInput(extend, 86400, 1), { message: 'Prorrogação: valor fora do intervalo 1–7200.' });
  assert.throws(() => readInput(turns, 3, undefined, { min: 4 }), { message: 'Turnos: valor fora do intervalo 4–50.' });
  assert.equal(readInput(inputs.claimTurn.fields.include_context, undefined), false);
  assert.equal(readInput(inputs.claimTurn.fields.include_context, undefined, true), true);
  assert.throws(() => readInput(inputs.claimTurn.fields.include_context, 'sim'), {
    message: 'Informe verdadeiro ou falso.',
  });
  const coordinator = inputs.configureRoom.fields.coordinator_id;
  assert.equal(readInput(coordinator, null), null);
  assert.equal(readInput(coordinator, ' agente '), 'agente');
  assert.throws(() => readInput(coordinator, ''), { message: 'Coordenador: informe entre 1 e 80 caracteres.' });
  assert.equal(readInput(inputs.sendMessage.fields.kind, undefined, 'message'), 'message');
  assert.throws(() => readInput(inputs.sendMessage.fields.kind, 'nota'), { message: 'Tipo de mensagem inválido.' });
  // Senha de observador: o HTTP mede antes do hash (admin.mjs) e usa o valor aparado.
  const { password } = inputs.createPrincipal.fields;
  assert.equal(readInput(password, '  senha-bem-longa  '), 'senha-bem-longa');
  assert.throws(() => readInput(password, 'curta'), { message: 'Senha: informe entre 12 e 300 caracteres.' });
  assert.equal(readInput(inputs.setConnectionRoute.fields.connection_id, null), null);
  assert.throws(() => readInput(inputs.setConnectionRoute.fields.connection_id, undefined), {
    message: 'Conexão: informe entre 1 e 80 caracteres.',
  });
  // Sem rótulo ou mensagem não há leitura genérica: erro de programação, não 400.
  for (const field of [
    inputs.claimTurn.fields.room_id,
    inputs.setRoomActivity.fields.phase,
    inputs.beginFileUpload.fields.sha256,
    inputs.sendMessage.fields.mentions,
    inputs.sendMessage.fields.artifact_review,
  ])
    assert.throws(
      () => readInput(field, 'x'),
      error => !(error instanceof AppError),
    );
});

test('checkKeys reproduz fields() do Store com as chaves do contrato', async t => {
  const f = await storeFixture(t);
  const restricted = [
    ['set_nickname', 'peer', () => ({ name: 'Par-Novo' })],
    ['send_direct_message', 'creator', directArgs],
    ['list_direct_messages', 'creator', g => ({ peer_id: g.peer.id })],
    ['invite_to_room', 'creator', inviteArgs],
    ['list_invitations', 'creator', () => ({})],
    ['respond_invitation', 'peer', () => ({ invitation_id: 'c', decision: 'accept', request_key: 'k' })],
    ['list_response_requests', 'creator', () => ({})],
    ['dismiss_response_request', 'creator', () => ({ response_request_id: 'pedido' })],
    ['configure_room', 'creator', g => ({ room_id: g.free.id }), ['room_id']],
    ['send_message', 'creator', freeMessage],
    // B16: criação de sala, de participante, edição e adesão (pedido e decisão).
    ['create_room', 'admin', newRoom],
    ['create_principal', 'admin', newAgent],
    ['update_principal', 'admin', () => ({ can_contact: true })],
    ['request_join', 'admin', newJoin],
    ['decide_join', 'admin', g => ((g.joinId ??= joinRequest(g)), { action: 'reject' })],
  ];
  for (const [tool, who, build, omit = []] of restricted) {
    const contract = inputs[camel(tool)],
      extra = { ...(await build(f)), chave_extra: 1 },
      message = await storeVerdict(f, tool, who, extra);
    assert.equal(message, 'Argumentos desconhecidos ou inválidos.', tool);
    const settings = Object.fromEntries(Object.entries(extra).filter(([key]) => !omit.includes(key)));
    assert.throws(() => checkKeys(contract, settings, { omit }), { status: 400, message }, tool);
    const { chave_extra: _extra, ...valid } = settings;
    checkKeys(contract, valid, { omit });
  }
  assert.throws(() => checkKeys(inputs.requestTurn, null), { message: 'Argumentos desconhecidos ou inválidos.' });
});

// ---------- Etapa 2b: formatos publicados como pattern ----------

const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e';
const uuidSamples = [
  [uuid, true],
  [uuid.toUpperCase(), true],
  [uuid.replace('-469f-', '-069f-'), false],
  [uuid.replace('-a165-', '-c165-'), false],
  [uuid.replaceAll('-', ''), false],
  [`{${uuid}}`, false],
  [` ${uuid}`, false],
  [`urn:uuid:${uuid}`, false],
];
const hexSamples = [
  ['a'.repeat(64), true],
  ['ABCDEF0123456789'.repeat(4), true],
  ['g'.repeat(64), false],
  [' ' + 'a'.repeat(63), false],
  ['a'.repeat(63) + '\n', false],
];
const nameSamples = [
  ['relatório final.pdf', true],
  [' \ta.txt\n', true],
  ['\u00a0a.txt\u00a0', true],
  // C1 (U+0080 a U+009F) no meio: recusado desde a 1.13.2 (SEG-1132B-02), depois da idempotência.
  ['a\u0085b.txt', false],
  ['a\u009bb.txt', false],
  ['a/b.txt', false],
  ['a\\b.txt', false],
  ['a\u0007b.txt', false],
  ['a\u007fb.txt', false],
  ['a\tb.txt', false],
  // Espaço de controle (\t a \r) só vale nas pontas, que o Store apara; no meio é recusado.
  ['a \t b.txt', false],
  ['a\u000bb.txt', false],
  ['\r\na.txt \t', true],
  ['a  b.txt', true],
  ['﻿a.txt', true],
  // 1.23: separador de linha no meio passou a ser recusado (lista curta de invisíveis).
  ['a\u2028b.txt', false],
  ['a\u200bb.txt', false],
  ['a\u200cb.txt', true],
];
// Versão (1.13.2, SEG-1132B-02): como o nome, sem controles no texto aparado, mas com barra.
const versionSamples = [
  ['', true],
  ['v1.2/rc', true],
  [' \t2\n', true],
  ['1\u00a0beta', true],
  ['1\u001b[31m', false],
  ['1\u007f', false],
  ['1\u009b2', false],
  ['1\t2', false],
  ['1\u0085', false],
];
const controlRefusal =
  'O nome e a versão do arquivo não aceitam caracteres de controle (U+0000 a U+001F e U+007F a U+009F).';
const cursorSamples = [
  [Buffer.from('{}').toString('base64url'), true],
  [Buffer.from('{"v":1}').toString('base64url'), true],
  ['e30=', false],
  ['e3/0', false],
  ['e3+0', false],
  ['e3 0', false],
];
const review = sha => ({ file_id: 'arquivo', sha256: sha, verdict: 'comment', read_complete: true });
// [ferramenta, campo na recusa do MCP, quem, argumentos com o valor, recusa(s) do Store para o valor, formato,
// amostras [valor, válido]]
// 1.23: recusa da lista curta de invisíveis no nome e na versão de arquivo.
const invisibleRefusal =
  'O nome e a versão do arquivo não aceitam caracteres invisíveis de formatação nem separador de linha.';
const formatProbes = [
  [
    'set_room_activity',
    'generation',
    'peer',
    (f, v) => activity(f, { generation: v }),
    'Informe a geração UUID obtida no snapshot da sala.',
    formats.uuid,
    uuidSamples,
  ],
  [
    'set_room_activity',
    'activity_id',
    'peer',
    (f, v) => activity(f, { activity_id: v }),
    'Identificador de atividade deve ser UUID.',
    formats.uuid,
    uuidSamples,
  ],
  [
    'set_room_activity',
    'response_request_ids[0]',
    'peer',
    (f, v) => activity(f, { response_request_ids: [v] }),
    'Referências de atividade inválidas.',
    formats.uuid,
    uuidSamples,
  ],
  [
    'begin_file_upload',
    'sha256',
    'creator',
    (f, v) => ({ ...uploadArgs(f), request_key: randomUUID(), sha256: v }),
    'Informe SHA-256 em hexadecimal.',
    formats.sha256,
    hexSamples,
  ],
  [
    'send_message',
    'artifact_review.sha256',
    'creator',
    (f, v) => ({ ...freeMessage(f), artifact_review: review(v) }),
    // O tamanho é medido após trim antes do formato: espaço nas pontas cai na mensagem de tamanho.
    ['SHA-256 inválido.', 'SHA-256 do arquivo: informe entre 64 e 64 caracteres.'],
    formats.sha256,
    hexSamples,
  ],
  [
    'begin_file_upload',
    'name',
    'creator',
    (f, v) => ({ ...uploadArgs(f), request_key: randomUUID(), name: v }),
    ['Use somente o nome de exibição do arquivo, sem caminho.', controlRefusal, invisibleRefusal],
    formats.fileName,
    nameSamples,
  ],
  [
    'begin_file_upload',
    'version',
    'creator',
    (f, v) => ({ ...uploadArgs(f), request_key: randomUUID(), version: v }),
    [controlRefusal, invisibleRefusal],
    formats.fileVersion,
    versionSamples,
  ],
  [
    'list_room_files',
    'cursor',
    'creator',
    (f, v) => ({ room_id: f.free.id, cursor: v }),
    'Cursor de catálogo inválido.',
    formats.base64url,
    cursorSamples,
  ],
  // Diário de entregas (F1): o formato recusa com 400; o UUID válido e inexistente cai no 404.
  ...[
    ['claim_deliveries', 'consumer_id', v => ({ consumer_id: v, instance_id: uuid }), 'Consumidor'],
    ['claim_deliveries', 'instance_id', v => ({ consumer_id: uuid, instance_id: v }), 'Instância'],
    ['report_delivery_attempt', 'attempt_id', v => ({ ...report('uncertain'), attempt_id: v }), 'Tentativa'],
    ['report_delivery_attempt', 'instance_id', v => ({ ...report('uncertain'), instance_id: v }), 'Instância'],
    ['list_deliveries', 'consumer_id', v => ({ consumer_id: v }), 'Consumidor'],
    ['resolve_delivery', 'delivery_id', v => ({ ...resolution(), delivery_id: v }), 'Entrega'],
    ['stop_delivery_consumer', 'consumer_id', v => ({ consumer_id: v, reason: 'user' }), 'Consumidor'],
  ].map(([tool, field, build, label]) => [
    tool,
    field,
    'peer',
    (f, v) => build(v),
    `${label}: informe um UUID.`,
    formats.uuid,
    uuidSamples,
  ]),
  [
    'report_delivery_attempt',
    'accepted_ids[0]',
    'peer',
    (f, v) => ({ ...report('not_sent'), evidence: 'local_write', accepted_ids: [v] }),
    'accepted_ids: informe até 50 UUIDs de entrega.',
    formats.uuid,
    uuidSamples,
  ],
  [
    'report_delivery_attempt',
    'not_sent_ids[0]',
    'peer',
    (f, v) => ({ ...report('uncertain'), not_sent_ids: [v] }),
    'not_sent_ids: informe até 50 UUIDs de entrega, só com outcome uncertain.',
    formats.uuid,
    uuidSamples,
  ],
  [
    'open_delivery_consumer',
    'name',
    'peer',
    (f, v) => ({ name: v }),
    'Nome do consumidor: use letras minúsculas, dígitos, ponto, _, : e -, começando por letra ou dígito.',
    formats.consumerName,
    [
      ['codex:thread-1', true],
      ['0.x_y:z-w', true],
      ['a'.repeat(64), true],
      ['Inbox', false],
      [' inbox', false],
      ['inbox ', false],
      ['-inbox', false],
      ['.inbox', false],
      ['in box', false],
      ['inbox/1', false],
      ['ínbox', false],
    ],
  ],
  [
    'report_delivery_attempt',
    'receipt',
    'peer',
    (f, v) => ({ ...report('uncertain'), receipt: v }),
    'Recibo: use letras, dígitos, ponto, _, : e -.',
    formats.receipt,
    [
      ['turn-1', true],
      ['a.b_c:d-E9', true],
      ['', true],
      ['a b', false],
      ['a/b', false],
      ['recibo\n', false],
      ['ç', false],
    ],
  ],
];
function mcpRejection(tool, args) {
  try {
    validate(args, toolByName.get(tool).inputSchema);
    return null;
  } catch (error) {
    if (!(error instanceof ArgumentError)) throw error;
    return { message: error.message, details: error.details };
  }
}

test('etapa 2b: o pattern publicado aceita e recusa exatamente o que o formato do Store aceita e recusa', async t => {
  const f = await storeFixture(t);
  for (const [tool, field, who, build, rejections, format, samples] of formatProbes)
    for (const [value, valid] of samples) {
      const args = build(f, value),
        label = `${tool}.${field} = ${JSON.stringify(value)}`;
      const verdict = await storeVerdict(f, tool, who, args);
      assert.equal(![rejections].flat().includes(verdict), valid, `${label} no Store: ${verdict}`);
      const rejection = mcpRejection(tool, args);
      if (valid) assert.equal(rejection, null, `${label} no MCP`);
      else
        // A recusa do MCP nomeia o campo e o formato esperado, no formato estruturado de sempre.
        assert.deepEqual(
          rejection,
          {
            message: `arguments.${field}: formato inválido; esperado ${format.name}.`,
            details: { code: 'invalid_arguments', field: `arguments.${field}`, expected_type: 'string' },
          },
          `${label} no MCP`,
        );
    }
});

test('Store usa o valor aparado de room_id em begin_file_upload e list_response_requests', async t => {
  const f = await storeFixture(t),
    padded = ` ${f.free.id} `;
  const upload = { ...uploadArgs(f), room_id: padded, request_key: randomUUID() };
  assert(mcpAccepts('begin_file_upload', upload));
  assert.equal(await storeVerdict(f, 'begin_file_upload', 'creator', upload), null);
  const lookup = { response_request_id: pendingJob(f), room_id: padded };
  assert(mcpAccepts('list_response_requests', lookup));
  assert.equal(await storeVerdict(f, 'list_response_requests', 'peer', lookup), null);
});

// A regra do Store para o nome (room-file-service: mede o texto aparado e recusa barra, barra
// invertida, controle C0 e DEL, e desde a 1.13.2 os controles C1 e os de direção do texto), conferida
// contra o Store real nas amostras acima (os controles de direção, em files-bidi-name.test.mjs).
// Controles na classe de propósito: é a lista proibida do Store.
// 1.23: e a lista curta de invisíveis de formatação e separadores de linha no texto aparado.
const invisibleFormat = /[\u200b\u2060-\u2064\u180e\ufeff\u2028\u2029\u00ad]/u;
const storeFileNameRule = value =>
  // eslint-disable-next-line no-control-regex
  !/[\\/\u0000-\u001f\u007f-\u009f]/u.test(value.trim()) &&
  !/[\u202a-\u202e\u2066-\u2069]/u.test(value) &&
  !invisibleFormat.test(value.trim());
// A da versão (1.13.2, SEG-1132B-02): a mesma, com barra e barra invertida aceitas.
const storeFileVersionRule = value =>
  // eslint-disable-next-line no-control-regex
  !/[\u0000-\u001f\u007f-\u009f]/u.test(value.trim()) &&
  !/[\u202a-\u202e\u2066-\u2069]/u.test(value) &&
  !invisibleFormat.test(value.trim());

test('etapa 2b: pattern do nome de arquivo = regra do Store em todas as strings curtas (diferencial)', () => {
  const pattern = new RegExp(formats.fileName.pattern, 'u'),
    alphabet = ['a', ' ', '\t', '\n', '\u000b', ' ', '﻿', ' ', '/', '\\', '\u0001', '\u007f', '\u0085', '\u202e'];
  for (const [value, valid] of nameSamples) assert.equal(storeFileNameRule(value), valid, JSON.stringify(value));
  let checked = 0;
  const walk = (value, depth) => {
    checked++;
    assert.equal(pattern.test(value), storeFileNameRule(value), JSON.stringify(value));
    if (depth < 4) for (const char of alphabet) walk(value + char, depth + 1);
  };
  walk('', 0);
  assert.equal(checked, 41371);
});

test('pattern da versão de arquivo = regra do Store em todas as strings curtas (diferencial, 1.13.2)', () => {
  const pattern = new RegExp(formats.fileVersion.pattern, 'u'),
    alphabet = [
      'a',
      ' ',
      '\t',
      '\n',
      '\u000b',
      '\u00a0',
      '\ufeff',
      '/',
      '\\',
      '\u0001',
      '\u007f',
      '\u0085',
      '\u009f',
      '\u2067',
    ];
  for (const [value, valid] of versionSamples) assert.equal(storeFileVersionRule(value), valid, JSON.stringify(value));
  let checked = 0;
  const walk = (value, depth) => {
    checked++;
    assert.equal(pattern.test(value), storeFileVersionRule(value), JSON.stringify(value));
    if (depth < 4) for (const char of alphabet) walk(value + char, depth + 1);
  };
  walk('', 0);
  assert.equal(checked, 41371);
});

test('validate.mjs confere maxLength antes do pattern', () => {
  const upload = name => ({ room_id: 'sala', name, size_bytes: 1, sha256: 'a'.repeat(64), request_key: 'k' });
  for (const name of ['/'.repeat(161), ' '.repeat(99_999) + '/'])
    assert.deepEqual(mcpRejection('begin_file_upload', upload(name)), {
      message: 'arguments.name: texto fora do tamanho permitido.',
      details: { code: 'invalid_arguments', field: 'arguments.name', expected_type: 'string' },
    });
  const cursor = { room_id: 'sala', cursor: 'a'.repeat(513) + '=' };
  assert.equal(mcpRejection('list_room_files', cursor).message, 'arguments.cursor: texto fora do tamanho permitido.');
});

test('patterns publicados são lineares: 100 mil caracteres maliciosos em menos de 50 ms', () => {
  const n = 100_000,
    half = n / 2;
  const hostile = [
    ' '.repeat(n - 1) + '/',
    ' '.repeat(half) + '\t'.repeat(half - 1) + '/',
    'a' + ' '.repeat(n - 3) + '\tb',
    'a '.repeat(half - 1) + '\tb',
    'a \t'.repeat(n / 4) + '/',
    'a' + '\t '.repeat(half - 1) + 'b',
    '\t'.repeat(n - 2) + 'x/',
    'a'.repeat(n - 1) + '!',
    '0'.repeat(n),
    '0f8fad5b-d9cb-469f-a165-'.repeat(n / 25),
  ];
  for (const [name, { pattern }] of Object.entries(formats)) {
    const regex = new RegExp(pattern, 'u');
    for (const [index, value] of hostile.entries()) {
      let best = Infinity;
      for (let run = 0; run < 3; run++) {
        const start = performance.now();
        regex.test(value);
        best = Math.min(best, performance.now() - start);
      }
      assert(best < 50, `${name}, entrada ${index}: ${best.toFixed(1)} ms`);
    }
  }
});
