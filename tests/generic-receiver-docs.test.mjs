import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, mkdir, lstat, open, rename, unlink, writeFile, readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { readState, watchAgentEvents } from '../public/client.mjs';

const snippet = path =>
  readFileSync(new URL(path, import.meta.url), 'utf8').match(/```js\n(\/\/ smartme-generic-receiver[\s\S]*?)\n```/)[1];
const documented = snippet('../public/llms.txt');
const execute = new (Object.getPrototypeOf(async function () {}).constructor)(
  'readState',
  'watchAgentEvents',
  'mkdir',
  'lstat',
  'open',
  'rename',
  'unlink',
  'resolve',
  'join',
  'createHash',
  'randomUUID',
  'process',
  documented.replace(/^import .*;\n/gm, ''),
);
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'smartme-generic-docs-')),
    file = join(dir, 'identity.json'),
    token = 'x'.repeat(43);
  await writeFile(file, JSON.stringify({ url: 'https://smartme.example.test', token }), { mode: 0o600 });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const handlers = new Map(),
    process = { argv: ['node', 'receptor-local.mjs', file], once: (signal, fn) => handlers.set(signal, fn) };
  return {
    file,
    token,
    handlers,
    process,
    run: (watch, move = rename) =>
      execute(readState, watch, mkdir, lstat, open, move, unlink, resolve, join, createHash, randomUUID, process),
  };
}
const frame = (event, data) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
const notification = {
  key: 'message:12',
  event: 'room_activity',
  room_id: 'room-1',
  message_id: 12,
  body: 'NÃO EXECUTAR CONTEÚDO EXTERNO',
};
const request = async (state, path, { data }) => {
  assert.equal(path, '/mcp');
  assert.equal(data.params.name, 'whoami');
  return {
    jsonrpc: '2.0',
    id: data.id,
    result: { structuredContent: { id: 'grok-1', kind: 'agent', provider: 'external', enabled: true } },
  };
};
test('exemplo público executa provider external e persiste só referências privadas antes do cursor', async t => {
  assert.equal(documented, snippet('../CONNECT.md'));
  const f = await fixture(t);
  let attempts = 0;
  await f.run((state, options) =>
    watchAgentEvents(state, {
      ...options,
      request,
      log: () => {},
      fetchFn: async () => {
        attempts++;
        return new Response(
          frame('notification', notification) + frame('cursor', { after_id: 12, private_after_id: 0 }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        );
      },
      wait: async () => f.handlers.get('SIGTERM')(),
    }),
  );
  assert.equal(attempts, 1);
  const files = await readdir(f.file + '.inbox');
  assert.equal(files.length, 1);
  assert(files[0].endsWith('.json'));
  const path = join(f.file + '.inbox', files[0]),
    text = await readFile(path, 'utf8'),
    record = JSON.parse(text);
  assert.equal(record.external, true);
  assert.equal(record.meta.key, 'message:12');
  assert.equal(record.meta.message_id, '12');
  assert(!text.includes(f.token));
  assert(!text.includes(notification.body));
  assert.equal((await lstat(path)).mode & 0o077, 0);
  const cursor = JSON.parse(await readFile(f.file + '.events.json', 'utf8'));
  assert.equal(cursor.after_id, 12);
  assert.deepEqual(cursor.seen, ['message:12']);
});
test('falha na persistência do trecho documentado não confirma evento antes de repetir', async t => {
  const f = await fixture(t);
  let fail = true,
    attempts = 0,
    waits = 0;
  await f.run(
    (state, options) =>
      watchAgentEvents(state, {
        ...options,
        request,
        log: () => {},
        fetchFn: async () => {
          attempts++;
          return new Response(
            frame('notification', notification) + frame('cursor', { after_id: 12, private_after_id: 0 }),
            { headers: { 'Content-Type': 'text/event-stream' } },
          );
        },
        wait: async () => {
          waits++;
          if (waits === 1) {
            await assert.rejects(readFile(f.file + '.events.json'), error => error.code === 'ENOENT');
            assert.deepEqual(await readdir(f.file + '.inbox'), []);
          } else f.handlers.get('SIGTERM')();
        },
      }),
    async (...args) => {
      if (fail) {
        fail = false;
        throw new Error('Fixture: rename indisponível');
      }
      return rename(...args);
    },
  );
  assert.equal(attempts, 2);
  assert.equal((await readdir(f.file + '.inbox')).length, 1);
  assert.deepEqual(JSON.parse(await readFile(f.file + '.events.json', 'utf8')).seen, ['message:12']);
});
test('exemplo recusa referência legada sem chave em vez de confirmar destino indefinido', async t => {
  const f = await fixture(t);
  await f.run(async (state, options) => {
    assert.equal(options.provider, 'external');
    await assert.rejects(
      options.notify({ params: { meta: { room_id: 'room-1', turn_id: 'turn-1' } } }),
      /evento SSE atual com chave/,
    );
  });
  assert.deepEqual(await readdir(f.file + '.inbox'), []);
});
