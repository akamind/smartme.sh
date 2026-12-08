// Painel 1.16.1: ao entrar, abre a primeira sala da lista "Abertas". O servidor ordena as salas pela
// última atividade, e arquivar conta como atividade: antes, a sala recém-arquivada abria sozinha.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { json, panel, room } from './panel-harness.mjs';

const appJs = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const listed = detail => ({ ...detail, messages: undefined });

test('entrada: a sala arquivada mais recente não abre; abre a primeira aberta', async t => {
  const cache = room({ id: 'room-0', title: 'Cache', state: 'archived' }),
    closed = room({ id: 'room-2', title: 'Encerrada', state: 'closed' });
  const p = await panel(t, {
    routes: {
      'GET /api/rooms': () => json(200, { rooms: [listed(cache), listed(closed), listed(room())] }),
      'GET /api/rooms/room-0': () => json(200, cache),
      'GET /api/rooms/room-2': () => json(200, closed),
    },
  });
  assert.equal(p.state().selected?.id, 'room-1');
  assert.equal(
    p.calls.filter(call => call.path === '/api/rooms/room-0' || call.path === '/api/rooms/room-2').length,
    0,
  );
  assert.equal(p.$('conversation-view').hidden, false);
});

test('entrada: só salas encerradas ou arquivadas, nenhuma abre e fica a tela vazia', async t => {
  const cache = room({ id: 'room-0', title: 'Cache', state: 'archived' });
  const p = await panel(t, {
    routes: {
      'GET /api/rooms': () => json(200, { rooms: [listed(cache)] }),
      'GET /api/rooms/room-0': () => json(200, cache),
    },
  });
  assert.equal(p.state().selected, null);
  assert.equal(p.calls.filter(call => call.path === '/api/rooms/room-0').length, 0);
  assert.notEqual(p.$('empty-view').hidden, true);
});

test('entrada: o login e o carregamento usam a mesma escolha, sem state.rooms[0]', () => {
  assert.equal(appJs.match(/firstOpenRoom\(\)/g)?.length, 3, 'definição, carregamento e login');
  assert.doesNotMatch(appJs, /state\.rooms\[0\]/);
});
