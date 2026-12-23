// QA do gate da 1.9.1 (Onda 3). (1) Formatos publicados como pattern no MCP, ponta a ponta pelo
// dispatchMcp: a recusa sai no MCP, nomeia o campo e o formato, e o Store não é alcançado; o
// que o pattern aceita (SHA-256 com maiúsculas) chega ao Store normalizado. Falha em 3f076df.
// (2) Regra de nickname: inteira na criação pelo administrador; no pedido de entrada só os
// caracteres e, na aprovação, a unicidade (lacuna pré-existente, fechada na rodada final da 1.9.1).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { Store, secret } from '../src/store.mjs';
import { dispatchMcp } from '../src/mcp.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'smartme-qa-onda3-mcp-')),
    store = new Store(':memory:');
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  store.run(
    "INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Chefe','human','admin',?)",
    Date.now(),
  );
  const admin = store.principal('admin'),
    agent = store.authenticateToken(store.createPrincipal(admin, { name: 'Agente', provider: 'codex' }).token);
  const room = store.createRoom(admin, {
    title: 'Formatos',
    objective: 'Pattern no MCP',
    participants: [agent.id],
    participation_mode: 'open',
    limit_policy: 'time_only',
    max_seconds: 10800,
  });
  store.fileService = await createRoomFileService(store, { rootDir: directory });
  const rpc = async (method, params) =>
    (await dispatchMcp(store, agent, { jsonrpc: '2.0', id: 1, method, params })).result;
  const call = (name, args) => rpc('tools/call', { name, arguments: args });
  return { store, admin, agent, room, rpc, call };
}
// Caminhos de campo com pattern no inputSchema publicado ('a.b' = properties aninhadas; '[]' = items).
function patterned(tools) {
  const out = [];
  const walk = (schema, path) => {
    if (!schema || typeof schema !== 'object') return;
    if (schema.pattern !== undefined) out.push(path);
    for (const [key, child] of Object.entries(schema.properties ?? {})) walk(child, path ? path + '.' + key : key);
    if (schema.items) walk(schema.items, path + '[]');
  };
  for (const tool of tools) walk(tool.inputSchema, tool.name);
  return out.sort();
}

test('tools/list publica pattern exatamente nos 7 campos da etapa 2b, nos 13 do diário e na versão de arquivo', async t => {
  const f = await fixture(t),
    { tools } = await f.rpc('tools/list');
  assert.deepEqual(patterned(tools), [
    'begin_file_upload.name',
    'begin_file_upload.sha256',
    'begin_file_upload.version',
    'claim_deliveries.consumer_id',
    'claim_deliveries.instance_id',
    'list_deliveries.consumer_id',
    'list_deliveries.cursor',
    'list_room_files.cursor',
    'open_delivery_consumer.name',
    'report_delivery_attempt.accepted_ids[]',
    'report_delivery_attempt.attempt_id',
    'report_delivery_attempt.instance_id',
    'report_delivery_attempt.not_sent_ids[]',
    'report_delivery_attempt.receipt',
    'resolve_delivery.delivery_id',
    'resolve_delivery.receipt',
    'send_message.artifact_review.sha256',
    'set_room_activity.activity_id',
    'set_room_activity.generation',
    'set_room_activity.response_request_ids[]',
    'stop_delivery_consumer.consumer_id',
  ]);
});

test('valor fora do formato é recusado no MCP com o nome do formato, sem chegar ao Store', async t => {
  const f = await fixture(t);
  const cases = [
    ['begin_file_upload', 'sha256', 'SHA-256 hexadecimal de 64 caracteres', { sha256: 'z'.repeat(64) }],
    ['begin_file_upload', 'name', 'nome de arquivo sem barras nem controles', { name: 'pasta/a.txt' }],
    ['list_room_files', 'cursor', 'cursor base64url', null],
  ];
  for (const [tool, field, format, change] of cases) {
    const args =
      tool === 'begin_file_upload'
        ? {
            room_id: f.room.id,
            name: 'a.txt',
            size_bytes: 1,
            sha256: 'a'.repeat(64),
            request_key: randomUUID(),
            ...change,
          }
        : { room_id: f.room.id, cursor: '%%%' };
    const out = await f.call(tool, args);
    assert.equal(out.isError, true, `${tool}.${field}`);
    assert.equal(out.content[0].text, `arguments.${field}: formato inválido; esperado ${format}.`);
    assert.deepEqual(out.structuredContent?.error, {
      code: 'invalid_arguments',
      field: `arguments.${field}`,
      expected_type: 'string',
    });
  }
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM room_uploads').n, 0, 'nenhuma recusa chegou a reservar upload');
});

test('SHA-256 com maiúsculas passa pelo pattern e o Store grava minúsculas', async t => {
  const f = await fixture(t),
    bytes = Buffer.from('maiúsculas pelo MCP');
  const out = await f.call('begin_file_upload', {
    room_id: ' ' + f.room.id + ' ',
    name: 'm.txt',
    size_bytes: bytes.length,
    sha256: hash(bytes).toUpperCase(),
    request_key: randomUUID(),
  });
  assert.notEqual(out.isError, true, out.content?.[0]?.text);
  const upload = JSON.parse(out.content[0].text).upload;
  assert.equal(upload.sha256, hash(bytes));
  assert.equal(upload.room_id, f.room.id, 'room_id aparado');
});

// Lacuna anterior à 1.9.1, fechada na rodada final: o pedido de entrada recusa controles e
// formatação invisível; a unicidade entre identidades habilitadas é conferida na aprovação
// (inclusive para quem foi criado depois do pedido).
test('pedido de entrada e aprovação aplicam a mesma regra de nickname da criação', async t => {
  const f = await fixture(t);
  assert.throws(
    () => f.store.requestJoin(secret(), { name: 'Chefe​', provider: 'codex' }, '192.0.2.1'),
    error =>
      error.status === 400 &&
      error.message === 'Nickname não pode conter caracteres de controle ou de formatação invisível.',
  );
  // Unicidade não é conferida no pedido (sem autenticação, revelaria quais nomes existem): o
  // homônimo do administrador fica pendente e só a aprovação o recusa.
  const homonym = f.store.requestJoin(secret(), { name: 'CHEFE', provider: 'codex' }, '192.0.2.2');
  assert.equal(homonym.status, 'pending');
  assert.throws(
    () => f.store.decideJoin(f.admin, homonym.id, { action: 'approve' }),
    error =>
      error.status === 409 &&
      error.message === 'Já existe participante com esse nome; recuse o pedido e peça um novo com outro nome.',
  );
  const join = f.store.requestJoin(secret(), { name: 'Recém-chegado', provider: 'codex' }, '192.0.2.3');
  f.store.createPrincipal(f.admin, { name: 'recém-chegado' });
  assert.throws(
    () => f.store.decideJoin(f.admin, join.id, { action: 'approve' }),
    error =>
      error.status === 409 &&
      error.message === 'Já existe participante com esse nome; recuse o pedido e peça um novo com outro nome.',
  );
  assert.equal(f.store.get("SELECT COUNT(*) AS n FROM principals WHERE name='Recém-chegado'").n, 0);
  assert.equal(f.store.decideJoin(f.admin, join.id, { action: 'reject' }).status, 'rejected');
});
