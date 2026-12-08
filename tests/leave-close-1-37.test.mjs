// 1.37: saída do agente pelo MCP. close_connection encerra a própria credencial, como POST
// /api/connection/close e o close-connection do conector: a identidade de sessão se encerra, o participante
// permanente fecha só aquela conexão, e os fluxos de eventos da credencial fecham na hora (não no próximo
// tique). leave_room tira o agente de uma sala de que é membro, sem encerrar a conexão, com o efeito de
// set_member removed e registro leave_room na auditoria.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { secret } from '../src/errors.mjs';
import { ledgerFixture } from './ledger-harness.mjs';

const tool = (name, args = {}) => ({
  jsonrpc: '2.0',
  id: randomUUID(),
  method: 'tools/call',
  params: { name, arguments: args },
});
const failed = out => out.status !== 200 || out.json?.error !== undefined || out.json?.result?.isError === true;

function setup(t) {
  const f = ledgerFixture(t.mock);
  t.after(f.close);
  const mcp = (token, name, args) =>
    f.request('/mcp', {
      method: 'POST',
      headers: { ...f.bearer(token), accept: 'application/json, text/event-stream' },
      data: tool(name, args),
    });
  // Identidade de sessão de verdade (pedido de entrada aprovado), como a de um agente conectado pelo setup.
  const session = name => {
    const token = secret(),
      request = f.store.requestJoin(token, { name, provider: 'codex', session_id: randomUUID() }, '192.0.2.10');
    f.store.decideJoin(f.admin, request.id, { action: 'approve' });
    return { ...f.store.authenticateToken(token), token };
  };
  const member = (room, p) =>
    Boolean(f.store.get('SELECT 1 AS x FROM members WHERE room_id=? AND principal_id=?', room.id, p.id));
  return { ...f, mcp, session, member };
}

test('close_connection: a sessão se encerra, a credencial para de valer e o fluxo de eventos fecha na hora', async t => {
  const f = setup(t);
  const leaving = f.session('Saindo'),
    staying = f.session('Fica');
  const stream = await f.open(leaving.token),
    other = await f.open(staying.token);
  assert.equal(stream.res.writableEnded, false);
  const out = await f.mcp(leaving.token, 'close_connection');
  assert.equal(failed(out), false, JSON.stringify(out.json));
  assert.deepEqual(out.json.result.structuredContent, { closed: true });
  assert.equal(f.store.principal(leaving.id).enabled, 0);
  assert.equal(stream.res.writableEnded, true, 'o fluxo fecha sem esperar o tique');
  assert.equal(other.res.writableEnded, false, 'fluxo de outra identidade continua');
  assert.equal(f.store.principal(staying.id).enabled, 1);
  assert.equal((await f.mcp(leaving.token, 'whoami')).status, 401);
});

test('close_connection: o participante permanente fecha só aquela conexão e continua habilitado', async t => {
  const f = setup(t);
  const durable = f.durableAgent('Permanente'),
    first = f.connect(durable),
    second = f.connect(durable);
  const out = await f.mcp(first.token, 'close_connection');
  assert.equal(failed(out), false, JSON.stringify(out.json));
  assert.equal(f.store.principal(durable.id).enabled, 1);
  assert.equal((await f.mcp(first.token, 'whoami')).status, 401);
  assert.equal(failed(await f.mcp(second.token, 'whoami')), false);
});

test('leave_room: o agente sai da sala, os pedidos a ele são dispensados e a auditoria registra', async t => {
  const f = setup(t);
  const agent = f.sessionAgent('Agente'),
    helper = f.sessionAgent('Ajudante'),
    free = f.room('Conversa', [agent.id, helper.id]),
    kept = f.room('Outra', [agent.id, helper.id]);
  const request = f.ask(helper, free, agent);
  const out = await f.mcp(agent.token, 'leave_room', { room_id: free.id });
  assert.equal(failed(out), false, JSON.stringify(out.json));
  assert.deepEqual(out.json.result.structuredContent, { room_id: free.id, left: true });
  assert.equal(f.member(free, agent), false);
  assert.equal(f.member(free, helper), true);
  assert.equal(f.store.get('SELECT state FROM response_requests WHERE id=?', request.id).state, 'dismissed');
  const audit = f.store.get("SELECT * FROM admin_audit WHERE action='leave_room'");
  assert.deepEqual(
    [audit.actor_id, audit.target_id, audit.room_id, JSON.parse(audit.details)],
    [agent.id, agent.id, free.id, { role: 'removed', previous_role: 'speaker' }],
  );
  // Sem acesso: get_room e uma nova saída são recusados como sala inexistente; a outra sala continua.
  for (const name of ['get_room', 'leave_room'])
    assert.equal(failed(await f.mcp(agent.token, name, { room_id: free.id })), true, name);
  assert.throws(() => f.store.leaveRoom(agent, free.id), { status: 404 });
  assert.equal(failed(await f.mcp(agent.token, 'get_room', { room_id: kept.id })), false);
  assert.equal(f.store.principal(agent.id).enabled, 1, 'sair de uma sala não encerra a conexão');
});

test('leave_room: sala encerrada (409), humano (403) e credencial de escuta recusados', async t => {
  const f = setup(t);
  const agent = f.sessionAgent('Agente'),
    ana = f.human('Ana'),
    durable = f.durableAgent('Ouvinte'),
    room = f.room('Conversa', [agent.id, ana.id, durable.id]);
  const listen = f.connect(durable, [{ room_id: room.id, role: 'speaker' }]).listenToken();
  assert.equal(failed(await f.mcp(listen, 'leave_room', { room_id: room.id })), true);
  assert.equal(f.member(room, durable), true);
  assert.throws(() => f.store.leaveRoom(ana, room.id), { status: 403 });
  assert.equal(f.member(room, ana), true);
  f.store.control(f.admin, room.id, 'close');
  assert.throws(() => f.store.leaveRoom(agent, room.id), { status: 409 });
  assert.equal(failed(await f.mcp(agent.token, 'leave_room', { room_id: room.id })), true);
  assert.equal(f.member(room, agent), true);
});
