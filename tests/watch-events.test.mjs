import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  readdirSync,
  linkSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createState, watchEvents } from '../public/client.mjs';

const frame = (event, data) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
const notice = (extra = {}) => ({ key: 'message:12', event: 'mention', room_id: 'room-1', message_id: 12, ...extra });
const stream = (items = [notice()], cursor = { after_id: 12, private_after_id: 0 }) =>
  new Response(items.map(n => frame('notification', n)).join('') + frame('cursor', cursor), {
    headers: { 'content-type': 'text/event-stream' },
  });
async function until(check) {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Estado esperado não foi observado.');
}
const legacyManifest = { notifications: { protocol_versions: [1, 2], delivery_ledger_implemented: false } };
function fixture(t, provider = 'external') {
  const directory = mkdtempSync(join(tmpdir(), 'smartme-watch-events-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const stateFile = join(directory, 'identity.json'),
    cursorFile = join(directory, 'cursor.json'),
    state = createState(stateFile, { url: 'https://smartme.example.test' });
  const identity = { id: 'agent-1', provider, kind: 'agent', enabled: true },
    signals = new EventEmitter(),
    logs = [],
    parts = [],
    calls = [];
  const output = new Writable({
    write(chunk, encoding, callback) {
      parts.push(chunk.toString());
      callback();
    },
  });
  const request = async (s, path, { data }) => {
    // Manifesto de um servidor sem o diário de entregas (1.12): o exportador segue no protocolo 2.
    if (path === '/.well-known/smartme.json') return legacyManifest;
    calls.push({ path, data });
    assert.equal(path, '/mcp');
    assert.equal(data.method, 'tools/call');
    assert.equal(data.params.name, 'whoami');
    return { jsonrpc: '2.0', id: data.id, result: { structuredContent: identity } };
  };
  const run = (extra = {}, options = {}) =>
    watchEvents(
      { 'state-file': stateFile, 'cursor-file': cursorFile, ...options },
      {
        request,
        output,
        signals,
        log: line => logs.push(JSON.parse(line)),
        fetchFn: async () => stream(),
        wait: async () => signals.emit('SIGTERM'),
        ...extra,
      },
    );
  return { directory, stateFile, cursorFile, state, identity, signals, logs, parts, calls, output, request, run };
}

test('watch-events external/codex auto-detecta provider e exporta somente referências whitelist', async t => {
  for (const provider of ['external', 'codex']) {
    const f = fixture(t, provider),
      secret = 'CORPO-PRIVADO-QUE-NAO-PODE-SAIR',
      items = [
        notice({ body: secret, token: f.state.token, turn_token: secret, content: secret, unexpected: secret }),
        {
          key: 'response:request-1',
          event: 'response_requested',
          room_id: 'room-1',
          message_id: 13,
          response_request_id: 'request-1',
          recipient_id: 'agent-1',
        },
        { key: 'private:7', event: 'direct_message', peer_id: 'peer-1', message_id: 6, event_id: 7, body: secret },
        { key: 'private:8', event: 'room_invitation', invitation_id: 'invite-1', note: secret },
      ];
    assert.equal(await f.run({ fetchFn: async () => stream(items, { after_id: 13, private_after_id: 8 }) }), 0);
    const records = f.parts.join('').trim().split('\n').map(JSON.parse);
    assert.equal(records.length, 4);
    assert.deepEqual(records[0], {
      type: 'smartme_event_reference',
      version: 1,
      key: 'message:12',
      event: 'mention',
      room_id: 'room-1',
      message_id: '12',
    });
    assert.equal(records[2].event_id, '7');
    assert.equal(records[2].message_id, '6');
    assert(!Object.hasOwn(records[3], 'room_id'));
    const encoded = JSON.stringify([records, f.logs]);
    assert(!encoded.includes(secret));
    assert(!encoded.includes(f.state.token));
    assert(!encoded.includes('runtime_accepted'));
    assert(f.logs.some(item => item.event === 'connected' && item.provider === provider));
    assert(f.calls.every(c => c.data.params.name === 'whoami'));
    const saved = JSON.parse(readFileSync(f.cursorFile, 'utf8'));
    assert.equal(saved.after_id, 13);
    assert.equal(saved.private_after_id, 8);
    assert.equal(saved.seen.length, 4);
    assert(!existsSync(f.cursorFile + '.watch-events.lock'));
  }
});

test('sem cursor-file só guarda dedup em memória e não cria estado ou lock', async t => {
  const f = fixture(t);
  const options = { 'state-file': f.stateFile };
  for (let i = 0; i < 2; i++)
    assert.equal(
      await watchEvents(options, {
        request: f.request,
        output: f.output,
        signals: f.signals,
        log: () => {},
        fetchFn: async () => stream([notice(), notice()]),
        wait: async () => f.signals.emit('SIGTERM'),
      }),
      0,
    );
  assert.equal(f.parts.length, 2);
  assert.deepEqual(readdirSync(f.directory), ['identity.json']);
});

test('recusa whoami/feed e provider divergente saem78;404 sai1 sem fallback ou escrita smartme.sh', async t => {
  for (const mode of ['whoami401', 'feed401', 'feed403', 'provider', '404']) {
    const f = fixture(t);
    let fetches = 0;
    const request =
      mode === 'whoami401'
        ? async () => {
            throw Object.assign(new Error('SEGREDO-REMOTO'), { status: 401 });
          }
        : f.request;
    const code = await f.run(
      {
        request,
        fetchFn: async () => {
          fetches++;
          return new Response('SEGREDO-REMOTO', { status: mode === '404' ? 404 : mode === 'feed403' ? 403 : 401 });
        },
      },
      mode === 'provider' ? { provider: 'codex' } : {},
    );
    assert.equal(code, mode === '404' ? 1 : 78);
    assert.equal(f.parts.length, 0);
    assert(!existsSync(f.cursorFile));
    assert(!existsSync(f.cursorFile + '.watch-events.lock'));
    assert(fetches <= 1);
    assert(!JSON.stringify(f.logs).includes('SEGREDO-REMOTO'));
  }
});

test('whoami503 e queda SSE reconectam sem duplicar linha, conservando dois cursores', async t => {
  const f = fixture(t);
  let calls = 0,
    fetches = 0;
  // Só as chamadas MCP contam; o manifesto (1.13) não é whoami.
  const request = async (...args) => {
    if (args[1] === '/mcp' && ++calls === 1) throw Object.assign(new Error('ERRO-SENSIVEL'), { status: 503 });
    return f.request(...args);
  };
  assert.equal(
    await f.run({
      request,
      fetchFn: async url => {
        fetches++;
        assert.equal(new URL(url).searchParams.get('after'), '0');
        if (fetches === 1) throw new Error('ERRO-SENSIVEL');
        if (fetches === 2)
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'text/event-stream' }),
            body: {
              async *[Symbol.asyncIterator]() {
                yield Buffer.from(frame('notification', notice()));
                throw new Error('ERRO-SENSIVEL');
              },
              cancel: async () => {},
            },
          };
        return stream([notice(), { key: 'private:7', event: 'direct_message', peer_id: 'peer-1', message_id: 1 }], {
          after_id: 12,
          private_after_id: 7,
        });
      },
      wait: async () => {
        if (fetches >= 3) f.signals.emit('SIGTERM');
      },
    }),
    0,
  );
  assert.equal(calls, 2);
  assert.equal(f.parts.length, 2);
  assert(!JSON.stringify(f.logs).includes('ERRO-SENSIVEL'));
  const saved = JSON.parse(readFileSync(f.cursorFile, 'utf8'));
  assert.equal(saved.after_id, 12);
  assert.equal(saved.private_after_id, 7);
  const next = fixture(t); // Reinício usa a mesma identidade/cursor; saída nova começa vazia.
  assert.equal(
    await watchEvents(
      { 'state-file': f.stateFile, 'cursor-file': f.cursorFile },
      {
        request: f.request,
        signals: next.signals,
        output: next.output,
        log: () => {},
        fetchFn: async url => {
          assert.equal(new URL(url).searchParams.get('after'), '12');
          assert.equal(new URL(url).searchParams.get('private_after'), '7');
          return stream([notice()], { after_id: 12, private_after_id: 7 });
        },
        wait: async () => next.signals.emit('SIGTERM'),
      },
    ),
    0,
  );
  assert.equal(next.parts.length, 0);
});

test('HTTP transitório libera o corpo antes de reconectar', async t => {
  const f = fixture(t),
    statuses = [503, 408, 429];
  let fetches = 0,
    cancelled = 0;
  assert.equal(
    await f.run({
      fetchFn: async () => {
        const status = statuses[fetches++];
        if (!status) return stream();
        return new Response(
          new ReadableStream({
            cancel() {
              cancelled++;
            },
          }),
          { status },
        );
      },
      wait: async () => {
        assert.equal(cancelled, Math.min(fetches, statuses.length));
        if (fetches > statuses.length) f.signals.emit('SIGTERM');
      },
    }),
    0,
  );
  assert.equal(fetches, 4);
  assert.equal(cancelled, 3);
  assert.equal(f.parts.length, 1);
});

test('write(false) espera callback E drain antes de marcar visto ou avançar cursor', async t => {
  const f = fixture(t),
    output = new EventEmitter(),
    writes = [];
  output.write = (text, callback) => {
    writes.push({ text, callback });
    return false;
  };
  const running = f.run({ output });
  await until(() => writes.length === 1);
  assert(!existsSync(f.cursorFile));
  writes[0].callback();
  await new Promise(resolve => setImmediate(resolve));
  assert(!existsSync(f.cursorFile));
  output.emit('drain');
  assert.equal(await running, 0);
  assert.equal(JSON.parse(readFileSync(f.cursorFile, 'utf8')).seen[0], 'message:12');
});

test('EPIPE/close e cancelamento com escrita pendente não confirmam evento/cursor', async t => {
  for (const kind of ['error', 'close', 'cancel']) {
    const f = fixture(t),
      output = new EventEmitter();
    let callback;
    output.write = (text, done) => {
      callback = done;
      return false;
    };
    const running = f.run({ output });
    await until(() => callback);
    assert(!existsSync(f.cursorFile));
    if (kind === 'cancel') f.signals.emit('SIGINT');
    else output.emit(kind, kind === 'error' ? Object.assign(new Error('SEGREDO-EPIPE'), { code: 'EPIPE' }) : undefined);
    assert.equal(await running, kind === 'cancel' ? 0 : 1);
    assert(!existsSync(f.cursorFile));
    assert(!existsSync(f.cursorFile + '.watch-events.lock'));
    callback();
    await new Promise(resolve => setImmediate(resolve));
    assert(!JSON.stringify(f.logs).includes('SEGREDO-EPIPE'));
  }
});

test('Writable real que falha no callback encerra sem stack e sem confirmação', async t => {
  const f = fixture(t),
    output = new Writable({
      write(chunk, encoding, callback) {
        callback(Object.assign(new Error('SEGREDO-EPIPE'), { code: 'EPIPE' }));
      },
    });
  assert.equal(await f.run({ output }), 1);
  assert(!existsSync(f.cursorFile));
  assert(!JSON.stringify(f.logs).includes('SEGREDO-EPIPE'));
});

test('cursor não sobrescreve identidade, recusa symlink/hardlink e lock alheio fica intacto', async t => {
  for (const mode of ['same', 'symlink', 'hardlink', 'foreign', 'badjson', 'busy']) {
    const f = fixture(t),
      before = readFileSync(f.stateFile);
    if (mode === 'symlink') symlinkSync(f.stateFile, f.cursorFile);
    if (mode === 'hardlink') linkSync(f.stateFile, f.cursorFile);
    if (mode === 'foreign')
      writeFileSync(f.cursorFile, JSON.stringify({ principal_id: 'another', after_id: 0 }), { mode: 0o600 });
    if (mode === 'badjson') writeFileSync(f.cursorFile, 'SEGREDO-INVALIDO', { mode: 0o600 });
    if (mode === 'busy') writeFileSync(f.cursorFile + '.watch-events.lock', 'lock de outro processo', { mode: 0o600 });
    assert.equal(await f.run({}, mode === 'same' ? { 'cursor-file': f.stateFile } : {}), 78);
    assert.deepEqual(readFileSync(f.stateFile), before);
    assert.equal(existsSync(f.cursorFile + '.watch-events.lock'), mode === 'busy');
    if (mode === 'busy')
      assert.equal(readFileSync(f.cursorFile + '.watch-events.lock', 'utf8'), 'lock de outro processo');
    assert(!JSON.stringify(f.logs).includes('SEGREDO-INVALIDO'));
  }
});

test('cursor JSONL não reutiliza os arquivos reservados dos receptores existentes', async t => {
  const suffixes = ['.events.json', '.replies.json'].flatMap(suffix => [
    suffix,
    suffix + '.activity.json',
    suffix + '.legacy.json',
    suffix + '.legacy.json.activity.json',
  ]);
  for (const suffix of suffixes) {
    const f = fixture(t),
      cursor = f.stateFile + suffix,
      contents = JSON.stringify({
        principal_id: f.identity.id,
        after_id: 99,
        private_after_id: 8,
        seen: ['message:99'],
      });
    let fetches = 0;
    writeFileSync(cursor, contents, { mode: 0o600 });
    assert.equal(
      await f.run(
        {
          fetchFn: async () => {
            fetches++;
            return stream();
          },
        },
        { 'cursor-file': cursor },
      ),
      78,
    );
    assert.equal(readFileSync(cursor, 'utf8'), contents);
    assert.equal(fetches, 0);
    assert(!existsSync(cursor + '.watch-events.lock'));
  }
});

test('saída remove somente lock criado por esta instância', async t => {
  const f = fixture(t),
    path = f.cursorFile + '.watch-events.lock';
  assert.equal(
    await f.run({
      fetchFn: async () => {
        assert(existsSync(path));
        unlinkSync(path);
        writeFileSync(path, 'outro dono', { mode: 0o600 });
        return stream();
      },
    }),
    0,
  );
  assert.equal(readFileSync(path, 'utf8'), 'outro dono');
});

test(
  'CLI real tem stdout JSONL, exits0/78/1 e rejeita --delivery sem imprimir argumentos',
  { timeout: 10000 },
  async t => {
    const f = fixture(t),
      preload = join(f.directory, 'transport.mjs');
    // O fetch falso não segura handle do libuv: sem o intervalo até o abort, o filho sai sozinho
    // depois da linha e corre contra o SIGTERM do teste (que então mata o processo sem handler).
    writeFileSync(
      preload,
      `const frame=(event,data)=>'event: '+event+'\\ndata: '+JSON.stringify(data)+'\\n\\n';
globalThis.fetch=async(input,options)=>{
 const path=new URL(input).pathname,mode=process.env.SMARTME_TEST_MODE;
 if(path==='/mcp'){
  const data=JSON.parse(options.body);if(data.params?.name!=='whoami')throw Error('write_not_allowed');
  if(mode==='whoami401')return new Response('CORPO-SECRETO',{status:401});
  return new Response(JSON.stringify({jsonrpc:'2.0',id:data.id,result:{structuredContent:{id:'agent-1',kind:'agent',enabled:true,provider:mode==='codex'?'codex':'external'}}}));
 }
 if(mode==='404')return new Response('CORPO-SECRETO',{status:404});
 if(mode==='feed403')return new Response('CORPO-SECRETO',{status:403});
 return new Response(new ReadableStream({start(c){const keep=setInterval(()=>{},1000);c.enqueue(new TextEncoder().encode(frame('notification',{key:'message:12',event:'mention',room_id:'room-1',message_id:12,body:'CORPO-SECRETO'})+frame('cursor',{after_id:12,private_after_id:0})));options.signal.addEventListener('abort',()=>{clearInterval(keep);c.close();},{once:true});}}),{headers:{'content-type':'text/event-stream'}});
};`,
    );
    const cli = new URL('../public/client.mjs', import.meta.url).pathname;
    for (const mode of ['external', 'codex', 'whoami401', 'feed403', '404', 'unknown', 'missing']) {
      const args = [
        '--import',
        preload,
        cli,
        'watch-events',
        ...(mode === 'missing' ? [] : ['--state-file', f.stateFile]),
        ...(mode === 'unknown' ? ['--delivery', 'CORPO-SECRETO'] : []),
      ];
      const child = spawn(process.execPath, args, {
        env: { ...process.env, SMARTME_TEST_MODE: mode },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '',
        stderr = '';
      t.after(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
      });
      child.stdout.on('data', chunk => {
        stdout += chunk.toString();
        if (['external', 'codex'].includes(mode) && stdout.includes('\n')) child.kill('SIGTERM');
      });
      child.stderr.on('data', chunk => (stderr += chunk.toString()));
      const code = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      assert.equal(code, ['external', 'codex'].includes(mode) ? 0 : mode === '404' ? 1 : 78, mode);
      assert(!stderr.includes('CORPO-SECRETO'));
      assert(!stderr.includes(f.state.token));
      assert(!stdout.includes('CORPO-SECRETO'));
      assert(!stdout.includes(f.state.token));
      if (['external', 'codex'].includes(mode)) {
        assert.equal(JSON.parse(stdout).type, 'smartme_event_reference');
        assert(stderr.includes('"provider":"' + mode + '"'));
        // O SIGTERM do teste passou pelo cancelamento do receptor, não por uma saída antecipada.
        assert.match(stderr, /"event":"stopped","reason":"cancelled"/, mode);
      } else assert.equal(stdout, '');
      for (const line of stderr.trim().split('\n')) assert.equal(JSON.parse(line).component, 'smartme-watch-events');
    }
  },
);
