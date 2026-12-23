import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir, rm, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';
import { inputs } from '../src/contracts.mjs';
import { uploadFile, downloadFile, callTool, requestJson } from '../public/client.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'smartme-file-client-')),
    store = new Store(':memory:');
  store.run(
    "INSERT INTO principals(id,name,kind,role,created_at) VALUES('admin','Admin','human','admin',?)",
    Date.now(),
  );
  const admin = store.principal('admin'),
    actors = ['Autor', 'Leitor', 'Terceiro'].map(name => store.createPrincipal(admin, { name, provider: 'codex' }));
  const [a, b, c] = actors.map(actor => ({
    p: store.authenticateToken(actor.token),
    state: { url: 'https://smartme.example.test', token: actor.token },
  }));
  const room = store.createRoom(admin, {
    title: 'Entrega de arquivos',
    objective: 'Transferência com integridade',
    participants: [a.p.id, b.p.id],
    participation_mode: 'open',
    limit_policy: 'time_only',
  });
  const files = await createRoomFileService(store, { rootDir: join(directory, 'bytes') });
  store.fileService = files;
  const server = createServer(
    createHandler(store, {
      origin: a.state.url,
      publicDir: new URL('../public', import.meta.url).pathname,
      fileService: files,
    }),
  );
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const network = (input, options) => {
    const target = new URL(input);
    assert.equal(target.origin, a.state.url);
    assert.equal(options.redirect, 'error');
    return fetch(base + target.pathname + target.search, options);
  };
  const request = (state, path, options) => requestJson(state, path, { ...options, fetchFn: network });
  const tool = (actor, name, args) => callTool(actor.state, name, args, { request });
  return { directory, store, admin, a, b, c, room, files, network, request, tool, base };
}

test('helper transmite binário por streaming, publica uma entrega idempotente e outro membro baixa com hash/0600', async t => {
  const f = await fixture(t),
    bytes = Buffer.alloc(180321);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  const source = join(f.directory, 'entrega.bin');
  await writeFile(source, bytes);
  const input = {
    room_id: f.room.id,
    path: source,
    request_key: 'entrega-um',
    description: 'Artefato de teste',
    version: '1',
  };
  const result = await uploadFile(f.a.state, input, { fetchFn: f.network });
  assert.equal(result.upload.state, 'published');
  assert.equal(result.file.sha256, hash(bytes));
  assert.equal(result.file.size_bytes, bytes.length);
  assert(!JSON.stringify(result).includes(f.a.state.token));
  assert(!Object.hasOwn(result, 'message'));
  const again = await uploadFile(f.a.state, input, { fetchFn: f.network });
  assert.equal(again.file.id, result.file.id);
  assert.equal(again.duplicate, true);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM room_uploads').n, 1);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM messages').n, 1);
  const destination = join(f.directory, 'recebido.bin'),
    receipt = await downloadFile(f.b.state, { file_id: result.file.id, path: destination }, { fetchFn: f.network });
  assert.deepEqual(await readFile(destination), bytes);
  assert.equal((await stat(destination)).mode & 0o777, 0o600);
  assert.equal(receipt.sha256, hash(bytes));
  await assert.rejects(
    downloadFile(
      f.c.state,
      { file_id: result.file.id, path: join(f.directory, 'nao-autorizado') },
      { fetchFn: f.network },
    ),
  );
  assert(!(await readdir(f.directory)).includes('nao-autorizado'));
});

test('stage-only fica invisível e a mesma chave publica após queda de ACK de bytes e de publicação', async t => {
  const f = await fixture(t),
    source = join(f.directory, 'patch.diff');
  await writeFile(source, 'diff -- teste sem execução\n');
  let lostPut = false,
    lostPublish = false;
  const network = async (input, options) => {
    const result = await f.network(input, options);
    if (options.method === 'PUT' && !lostPut) {
      lostPut = true;
      await result.arrayBuffer();
      throw new Error('ACK dos bytes perdido');
    }
    return result;
  };
  const input = { room_id: f.room.id, path: source, request_key: 'entrega-ack' };
  const staged = await uploadFile(f.a.state, { ...input, publish: false }, { fetchFn: network });
  assert.equal(staged.upload.state, 'ready');
  assert.equal((await f.tool(f.b, 'list_room_files', { room_id: f.room.id })).files.length, 0);
  const request = async (state, path, options) => {
    const out = await f.request(state, path, options);
    if (options.data?.params?.name === 'publish_room_file' && !lostPublish) {
      lostPublish = true;
      throw new Error('ACK da publicação perdido');
    }
    return out;
  };
  const published = await uploadFile(f.a.state, input, { fetchFn: network, request });
  assert(lostPut && lostPublish);
  assert.equal(published.file.id, staged.upload.file_id);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM room_uploads').n, 1);
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM messages').n, 1);
});

test('publicação leva o prazo do pedido e o despacho da licença: resultado antigo é recusado', async t => {
  const f = await fixture(t),
    source = join(f.directory, 'relatorio.txt');
  await writeFile(source, 'conteúdo');
  const asked = await uploadFile(
    f.a.state,
    {
      room_id: f.room.id,
      path: source,
      request_key: 'com-prazo',
      requires_response: true,
      mentions: [f.b.p.id],
      respond_within_seconds: 60,
    },
    { fetchFn: f.network },
  );
  const request = f.store.get('SELECT * FROM response_requests WHERE message_id=?', asked.message_id);
  assert.equal(request.respond_by - request.created_at, 60000);
  const { turn } = await f.tool(f.b, 'claim_turn', { license: 'credential' });
  assert.equal(turn.id, request.id);
  const answer = {
    room_id: f.room.id,
    path: source,
    request_key: 'resposta',
    turn_id: turn.id,
    reply_to: asked.message_id,
  };
  await assert.rejects(
    uploadFile(f.b.state, { ...answer, expected_dispatch_seq: turn.dispatch_seq + 1 }, { fetchFn: f.network }),
    { code: 'license_invalid' },
  );
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM messages').n, 1);
  const published = await uploadFile(
    f.b.state,
    { ...answer, expected_dispatch_seq: turn.dispatch_seq },
    { fetchFn: f.network },
  );
  assert.equal(published.upload.state, 'published');
});

test('uploadFile repassa o tipo e o vínculo de versão que begin_file_upload aceita', async t => {
  const f = await fixture(t),
    source = join(f.directory, 'versao.txt');
  await writeFile(source, 'conteúdo');
  const upload = extra =>
    uploadFile(
      f.a.state,
      { room_id: f.room.id, path: source, request_key: randomUUID(), ...extra },
      { fetchFn: f.network, request: f.request },
    );
  const first = await upload({}),
    second = await upload({ media_type: 'text/plain', replaces_file_id: first.file.id });
  const { file } = f.files.getFile(f.a.p, second.file.id);
  assert.deepEqual([file.media_type, file.replaces_file_id], ['text/plain', first.file.id]);
  // Todo campo da reserva sai no envio: os calculados pelo conector e os informados por quem chama.
  let sent;
  const request = (_state, _path, { data }) => {
    sent = data.params.arguments;
    throw Object.assign(new Error('interrompido pelo teste'), { status: 400 });
  };
  const values = { name: 'n.txt', description: 'd', version: 'v', media_type: 'text/plain', replaces_file_id: 'x' };
  await assert.rejects(
    uploadFile(
      f.a.state,
      { ...values, room_id: f.room.id, path: source, request_key: 'reserva' },
      { fetchFn: f.network, request },
    ),
    /interrompido pelo teste/,
  );
  assert.deepEqual(Object.keys(sent).sort(), Object.keys(inputs.beginFileUpload.fields).sort());
  for (const [key, value] of Object.entries(values)) assert.equal(sent[key], value, key);
});

test('uploadFile repassa todos os campos do contrato de publish_room_file', async t => {
  const f = await fixture(t),
    source = join(f.directory, 'campos.txt');
  await writeFile(source, 'conteúdo');
  const fields = Object.keys(inputs.publishRoomFile.fields).filter(key => !['upload_id', 'request_key'].includes(key));
  let sent;
  const request = (state, path, options) => {
    if (options.data?.params?.name !== 'publish_room_file') return f.request(state, path, options);
    sent = options.data.params.arguments;
    throw Object.assign(new Error('interrompido pelo teste'), { status: 400 });
  };
  const values = Object.fromEntries(fields.map(key => [key, 'valor de ' + key]));
  await assert.rejects(
    uploadFile(
      f.a.state,
      { ...values, room_id: f.room.id, path: source, request_key: 'campos' },
      { fetchFn: f.network, request },
    ),
    /interrompido pelo teste/,
  );
  for (const key of fields) assert.equal(sent[key], values[key], key + ' não chegou ao servidor');
});

test('download não sobrescreve arquivo/symlink, remove temporário em hash inválido e recusa URL de outro host', async t => {
  const f = await fixture(t),
    source = join(f.directory, 'texto.txt'),
    bytes = Buffer.from('conteúdo do teste');
  await writeFile(source, bytes);
  const uploaded = await uploadFile(
    f.a.state,
    { room_id: f.room.id, path: source, request_key: 'seguranca-download' },
    { fetchFn: f.network },
  );
  const fileId = uploaded.file.id,
    destination = join(f.directory, 'existente');
  await writeFile(destination, 'preservado');
  await assert.rejects(
    downloadFile(f.b.state, { file_id: fileId, path: destination }, { fetchFn: f.network }),
    /destino já existe/,
  );
  const symbolic = join(f.directory, 'link');
  await symlink(destination, symbolic);
  await assert.rejects(
    downloadFile(f.b.state, { file_id: fileId, path: symbolic }, { fetchFn: f.network }),
    /destino já existe/,
  );
  assert.equal(await readFile(destination, 'utf8'), 'preservado');
  const bad = join(f.directory, 'hash-invalido');
  await assert.rejects(
    downloadFile(
      f.b.state,
      { file_id: fileId, path: bad },
      {
        fetchFn: async (url, options) =>
          new URL(url).pathname.endsWith('/content')
            ? new Response(Buffer.alloc(bytes.length, 120), { headers: { 'content-length': String(bytes.length) } })
            : f.network(url, options),
      },
    ),
    /SHA-256/,
  );
  assert(!(await readdir(f.directory)).includes('hash-invalido'));
  assert(!(await readdir(f.directory)).some(name => name.endsWith('.part')));
  let binaryCalls = 0;
  const request = async (state, path, options) => {
    const out = await f.request(state, path, options);
    if (out.result?.structuredContent?.file)
      out.result.structuredContent.file.download_url = 'https://terceiro.example/segredo';
    return out;
  };
  await assert.rejects(
    downloadFile(
      f.b.state,
      { file_id: fileId, path: join(f.directory, 'url-invalida') },
      {
        request,
        fetchFn: async () => {
          binaryCalls++;
          assert.fail('Não enviar credencial a endereço do metadata');
        },
      },
    ),
    /Endereço de download inválido/,
  );
  assert.equal(binaryCalls, 0);
});

test('hash/tamanho alterado no envio e fonte não regular não geram publicação', async t => {
  const f = await fixture(t),
    source = join(f.directory, 'mutavel.bin');
  await writeFile(source, 'bytes originais');
  const network = async (url, options) => {
    if (options.method === 'PUT')
      return f.network(url, { ...options, body: Buffer.alloc(Number(options.headers['Content-Length']), 120) });
    return f.network(url, options);
  };
  await assert.rejects(
    uploadFile(f.a.state, { room_id: f.room.id, path: source, request_key: 'hash-errado' }, { fetchFn: network }),
    error => error.request_key === 'hash-errado' && error.status === 422,
  );
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM messages').n, 0);
  await assert.rejects(
    uploadFile(f.a.state, { room_id: f.room.id, path: f.directory, request_key: 'diretorio' }, { fetchFn: f.network }),
    /arquivo regular/,
  );
  const symbolic = join(f.directory, 'fonte-link');
  await symlink(source, symbolic);
  await assert.rejects(
    uploadFile(f.a.state, { room_id: f.room.id, path: symbolic, request_key: 'symlink' }, { fetchFn: f.network }),
  );
});

test('arquivo vazio é verificável e criação concorrente do destino continua sem sobrescrita', async t => {
  const f = await fixture(t),
    source = join(f.directory, 'vazio.txt');
  await writeFile(source, '');
  const result = await uploadFile(
    f.a.state,
    { room_id: f.room.id, path: source, request_key: 'vazio' },
    { fetchFn: f.network },
  );
  const path = join(f.directory, 'zero.txt');
  await downloadFile(f.b.state, { file_id: result.file.id, path }, { fetchFn: f.network });
  assert.equal((await stat(path)).size, 0);
  assert.equal(result.file.sha256, hash(''));
  const raced = join(f.directory, 'concorrente.txt');
  await assert.rejects(
    downloadFile(
      f.b.state,
      { file_id: result.file.id, path: raced },
      {
        fetchFn: async (url, options) => {
          if (new URL(url).pathname.endsWith('/content'))
            await writeFile(raced, 'escritor concorrente', { flag: 'wx' });
          return f.network(url, options);
        },
      },
    ),
    /destino já existe/,
  );
  assert.equal(await readFile(raced, 'utf8'), 'escritor concorrente');
  assert(!(await readdir(f.directory)).some(name => name.endsWith('.part')));
});

test('CLI usa identidade existente, retorna recibos sem conteúdo e exige chave/destino explícitos', async t => {
  const f = await fixture(t),
    source = join(f.directory, 'cli.bin');
  await writeFile(source, Buffer.from([0, 1, 2, 255]));
  const identity = join(f.directory, 'identidade.json');
  await writeFile(identity, JSON.stringify(f.a.state), { mode: 0o600 });
  const preload = join(f.directory, 'transporte.mjs');
  await writeFile(
    preload,
    'const original=globalThis.fetch;globalThis.fetch=(input,options)=>{const url=new URL(input);if(url.origin!=="https://smartme.example.test")throw Error("origem");return original(' +
      JSON.stringify(f.base) +
      '+url.pathname+url.search,options);};',
  );
  const cli = new URL('../public/client.mjs', import.meta.url).pathname,
    run = promisify(execFile);
  const args = ['--import', preload, cli],
    common = ['--state-file', identity, '--json'];
  const uploaded = await run(process.execPath, [
    ...args,
    'upload-file',
    ...common,
    '--room-id',
    f.room.id,
    '--file',
    source,
    '--request-key',
    'cli-um',
  ]);
  const receipt = JSON.parse(uploaded.stdout);
  assert(receipt.file.id);
  assert(!uploaded.stdout.includes(f.a.state.token));
  assert(!uploaded.stderr.includes(f.a.state.token));
  const destination = join(f.directory, 'cli-baixado.bin'),
    downloaded = await run(process.execPath, [
      ...args,
      'download-file',
      ...common,
      '--file-id',
      receipt.file.id,
      '--output',
      destination,
    ]);
  assert.equal(JSON.parse(downloaded.stdout).sha256, receipt.file.sha256);
  assert.deepEqual(await readFile(destination), await readFile(source));
  await assert.rejects(
    run(process.execPath, [...args, 'upload-file', ...common, '--room-id', f.room.id, '--file', source]),
    error => JSON.parse(error.stderr).error.includes('request_key estável'),
  );
  const help = await run(process.execPath, [cli, 'help']);
  assert.match(help.stdout, /upload-file/);
  assert.match(help.stdout, /--stage-only/);
});

// QA-1132B-01: nome ou versão com controle de direção do texto saía como "esperado texto (string JSON)",
// porque o conector refazia a frase pelo tipo. Agora a conferência local recusa antes da rede, com o
// motivo, e a recusa do servidor para um valor que já tem o tipo certo não diz mais "esperado texto".
test('upload-file: nome e versão com controles recusados antes da rede, com o motivo (QA-1132B-01)', async t => {
  const f = await fixture(t),
    source = join(f.directory, 'plano.md');
  await writeFile(source, 'plano');
  let calls = 0;
  const counted = (url, options) => {
    calls++;
    return f.network(url, options);
  };
  const upload = extra =>
    uploadFile(
      f.a.state,
      { room_id: f.room.id, path: source, request_key: randomUUID(), ...extra },
      { fetchFn: counted },
    );
  for (const name of ['a‮gnp.md', 'plano⁦.md', 'plano\u009b.md', 'pla\tno.md'])
    await assert.rejects(upload({ name }), error => {
      assert.equal(error.clientSafe, true);
      assert.match(error.message, /nome de exibição .*sem caminho nem caracteres de controle .*U\+202A a U\+202E/);
      assert.doesNotMatch(error.message, /esperado texto/);
      return true;
    });
  for (const version of ['v1‮', '2⁩', '1\u001b[2J', '1\u0085'])
    await assert.rejects(upload({ version }), error => {
      assert.equal(error.clientSafe, true);
      assert.match(
        error.message,
        /^Use uma versão com até 80 caracteres, sem caracteres de controle .*U\+2066 a U\+2069/,
      );
      return true;
    });
  assert.equal(calls, 0, 'nada vai à rede');
  // Descrição longa: o servidor recusa pelo tamanho e, desde a 1.35, diz o motivo; o conector não diz que faltou texto.
  await assert.rejects(upload({ description: 'x'.repeat(1001) }), error => {
    assert.equal(error.field, 'arguments.description');
    assert.equal(error.expected_type, 'string');
    assert.equal(
      error.message,
      'arguments.description: tamanho fora dos limites do schema da ferramenta (minLength e maxLength).',
    );
    return true;
  });
  // Tipo errado continua com a frase de antes.
  await assert.rejects(
    f.tool(f.a, 'begin_file_upload', {
      room_id: f.room.id,
      name: 'a.md',
      size_bytes: '1',
      sha256: 'a'.repeat(64),
      request_key: randomUUID(),
    }),
    error => error.message === 'arguments.size_bytes: esperado número inteiro seguro (integer JSON), sem aspas.',
  );
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM room_uploads').n, 0);
});

// QA-1132B-02: corte da conexão no meio do download (retirada do arquivo, rede) saía como "Falha
// inesperada no conector smartme.sh (TypeError: terminated)". Agora é recusa legível, e nada fica no destino.
test('download-file cortado no meio: recusa legível, sem destino nem temporário (QA-1132B-02)', async t => {
  const f = await fixture(t),
    source = join(f.directory, 'grande.bin'),
    bytes = Buffer.alloc(100000, 7);
  await writeFile(source, bytes);
  const { file } = await uploadFile(
    f.a.state,
    { room_id: f.room.id, path: source, request_key: 'corte' },
    { fetchFn: f.network },
  );
  // Servidor que anuncia o tamanho inteiro e derruba a conexão depois de 16 KiB, como a retirada.
  const cutting = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) });
    response.write(bytes.subarray(0, 16384), () => setImmediate(() => response.socket.destroy()));
  });
  await new Promise(resolve => cutting.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => cutting.close(resolve)));
  const cutAt = 'http://127.0.0.1:' + cutting.address().port;
  const path = join(f.directory, 'cortado.bin');
  await assert.rejects(
    downloadFile(
      f.b.state,
      { file_id: file.id, path },
      {
        fetchFn: (url, options) =>
          new URL(url).pathname.endsWith('/content')
            ? fetch(cutAt + new URL(url).pathname, options)
            : f.network(url, options),
      },
    ),
    error => {
      assert.equal(error.clientSafe, true, String(error));
      assert.equal(
        error.message,
        'Download interrompido antes do fim (o arquivo pode ter sido retirado ou a conexão caiu). Nada foi gravado no destino.',
      );
      return true;
    },
  );
  const left = await readdir(f.directory);
  assert(!left.includes('cortado.bin'));
  assert(!left.some(name => name.endsWith('.part')));
  // O cancelamento pelo chamador continua como veio, sem virar a recusa acima.
  const controller = new AbortController();
  await assert.rejects(
    downloadFile(
      f.b.state,
      { file_id: file.id, path },
      {
        signal: controller.signal,
        fetchFn: async (url, options) => {
          if (!new URL(url).pathname.endsWith('/content')) return f.network(url, options);
          let sent = false;
          const body = new ReadableStream({
            pull(stream) {
              if (!sent) {
                sent = true;
                return stream.enqueue(bytes.subarray(0, 100));
              }
              controller.abort(new Error('parado pelo chamador'));
              stream.error(new TypeError('terminated'));
            },
          });
          return new Response(body);
        },
      },
    ),
    /parado pelo chamador/,
  );
  assert(!(await readdir(f.directory)).some(name => name.endsWith('.part')));
});

// SEG-1132B-02: o recibo JSON do terminal escapa DEL e C1 (U+0080 a U+009F), que JSON.stringify deixa
// crus. A descrição, sem formato, ainda os aceita; o JSON lido de volta é o mesmo.
test('CLI: recibo de upload-file e download-file com DEL e C1 escapados (SEG-1132B-02)', async t => {
  const f = await fixture(t),
    source = join(f.directory, 'nota.txt');
  await writeFile(source, 'nota');
  const identity = join(f.directory, 'identidade.json');
  await writeFile(identity, JSON.stringify(f.a.state), { mode: 0o600 });
  const preload = join(f.directory, 'transporte.mjs');
  await writeFile(
    preload,
    'const original=globalThis.fetch;globalThis.fetch=(input,options)=>{const url=new URL(input);return original(' +
      JSON.stringify(f.base) +
      '+url.pathname+url.search,options);};',
  );
  const cli = new URL('../public/client.mjs', import.meta.url).pathname,
    run = promisify(execFile),
    description = 'nota \u009b31m \u0085 \u007f fim';
  const common = ['--import', preload, cli];
  const uploaded = await run(process.execPath, [
    ...common,
    'upload-file',
    '--state-file',
    identity,
    '--json',
    '--room-id',
    f.room.id,
    '--file',
    source,
    '--request-key',
    'cli-c1',
    '--description',
    description,
  ]);
  assert.doesNotMatch(uploaded.stdout, /[\u007f-\u009f]/u);
  assert(uploaded.stdout.includes('\\u009b31m \\u0085 \\u007f'));
  const receipt = JSON.parse(uploaded.stdout);
  assert.equal(receipt.file.description, description);
  const downloaded = await run(process.execPath, [
    ...common,
    'download-file',
    '--state-file',
    identity,
    '--json',
    '--file-id',
    receipt.file.id,
    '--output',
    join(f.directory, 'nota-baixada.txt'),
  ]);
  assert.doesNotMatch(downloaded.stdout, /[\u007f-\u009f]/u);
  assert.equal(JSON.parse(downloaded.stdout).file.description, description);
});

test('repetir uma publicação já confirmada devolve o mesmo arquivo depois que a sala passa a exigir licença', async t => {
  const f = await fixture(t),
    source = join(f.directory, 'repetida.txt');
  await writeFile(source, 'conteúdo');
  const receipt = await uploadFile(
    f.a.state,
    { room_id: f.room.id, path: source, request_key: 'repetida', publish: false },
    { fetchFn: f.network, request: f.request },
  );
  const input = { upload_id: receipt.upload.id, request_key: 'publicar', body: 'Entrega confirmada' };
  const { file } = await f.files.publish(f.a.p, input);
  f.store.configureRoom(f.admin, f.room.id, { limit_policy: 'bounded' });
  const again = await f.files.publish(f.a.p, input);
  assert.deepEqual([again.duplicate, again.file.id], [true, file.id]);
  // Outro conteúdo, outra chave ou quem perdeu a sala continuam recusados.
  for (const change of [{ body: 'Outro texto' }, { request_key: 'outra' }])
    await assert.rejects(f.files.publish(f.a.p, { ...input, ...change }), { status: 409 });
  f.store.setMember(f.admin, f.room.id, f.a.p.id, 'removed');
  await assert.rejects(f.files.publish(f.a.p, input), { status: 404 });
});
