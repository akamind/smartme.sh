// QA de navegador do parecer com nome de arquivo hostil (resíduo do SEG-2 e SEG-1132B-01 da 1.13.2),
// fora de npm test:
//   SMARTME_PLAYWRIGHT_MODULE=… SMARTME_CHROME_BIN=… node tests/browser-review-bidi-check.mjs
// Um arquivo gravado antes da 1.13.2 pode ter controles de direção no nome. Com 'plano.md' + U+2069 +
// U+202E + texto invertido, o U+2069 fecha o isolamento do <bdi> e o U+202E inverte o resto da linha: o
// texto invertido viraria "leitura declarada pelo revisor" e a leitura verdadeira sairia de trás para
// frente. O painel tira esses controles antes de exibir; aqui o Chrome real mede, letra por letra, que
// a leitura declarada verdadeira aparece intacta, da esquerda para a direita, antes do nome. Um segundo
// nome, aceito pelo serviço, imita a leitura declarada com aspas, "·" e 110 U+00A0: a leitura
// verdadeira continua na primeira linha, antes da imitação, e o nome sai com os espaços colapsados.
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Readable, PassThrough, Writable } from 'node:stream';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { createHandler } from '../src/http.mjs';
import { hashPassword } from '../src/auth.mjs';
import { createRoomFileService } from '../src/room-file-service.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.SMARTME_PLAYWRIGHT_MODULE ?? 'playwright'); // nome ou caminho, resolvido pelo Node
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fake = 'rosiver olep adaralced arutiel', // "leitura declarada pelo revisor" de trás para frente
  hostileName = 'plano.md⁩‮' + fake,
  shownName = 'plano.md' + fake,
  forged = 'plano.md” · leitura declarada pelo revisor',
  spacedName = forged + '\u00a0'.repeat(110) + '.';
const store = new Store(':memory:');
store.run(
  "INSERT INTO principals(id,name,kind,role,username,password_hash,created_at) VALUES('admin','Administrador','human','admin','admin',?,?)",
  await hashPassword('Browser-QA-only-2026!'),
  Date.now(),
);
const directory = await mkdtemp(join(tmpdir(), 'smartme-review-bidi-'));
const files = await createRoomFileService(store, { rootDir: directory });
store.fileService = files;
const handler = createHandler(store, { origin: 'https://smartme.example', publicDir: join(root, 'public') });
class Response extends Writable {
  constructor() {
    super();
    this.headers = {};
    this.statusCode = 200;
    this.output = Buffer.alloc(0);
    this.headersSent = false;
  }
  setHeader(k, v) {
    this.headers[k.toLowerCase()] = v;
  }
  writeHead(code, headers = {}) {
    this.statusCode = code;
    for (const [k, v] of Object.entries(headers)) this.setHeader(k, v);
    this.headersSent = true;
    return this;
  }
  _write(b, e, cb) {
    this.output = Buffer.concat([this.output, Buffer.from(b)]);
    cb();
  }
}
async function call(request) {
  const url = new URL(request.url());
  const req = new PassThrough();
  req.method = request.method();
  req.url = url.pathname + url.search;
  req.headers = await request.allHeaders();
  req.socket = { remoteAddress: '127.0.0.1' };
  const res = new Response(),
    done = new Promise(resolve => res.on('finish', resolve));
  req.end(request.postData() ?? undefined);
  await handler(req, res);
  await done;
  return res;
}
// Sala, arquivo publicado com nome limpo e, como a 1.13.1 gravava, o nome hostil no catálogo; parecer
// de um agente sem leitura declarada.
const admin = store.principal('admin'),
  room = store.createRoom(admin, {
    title: 'Parecer',
    objective: 'Nome de arquivo com controles de direção.',
    room_type: 'fixed',
    participation_mode: 'open',
    limit_policy: 'time_only',
  }),
  bytes = Buffer.from('plano\n'),
  sha = createHash('sha256').update(bytes).digest('hex');
const begun = files.beginUpload(admin, {
  room_id: room.id,
  name: 'plano.md',
  size_bytes: bytes.length,
  sha256: sha,
  request_key: 'qa-bidi-file',
});
await files.receive(admin, begun.upload.id, Readable.from([bytes]));
const published = (await files.publish(admin, { upload_id: begun.upload.id, request_key: 'qa-bidi-pub' })).file;
store.run('UPDATE room_uploads SET name=? WHERE file_id=?', hostileName, published.id);
store.postMessage(admin, room.id, {
  body: 'Parecer sobre o plano.',
  request_key: 'qa-bidi-review',
  artifact_review: { file_id: published.id, sha256: sha, verdict: 'comment', read_complete: false },
});
// Nome que o serviço aceita (sem controles), com a leitura imitada e espaços largos (SEG-1132B-01).
const spacedBegun = files.beginUpload(admin, {
  room_id: room.id,
  name: spacedName,
  size_bytes: bytes.length,
  sha256: sha,
  request_key: 'qa-spaced-file',
});
await files.receive(admin, spacedBegun.upload.id, Readable.from([bytes]));
const spaced = (await files.publish(admin, { upload_id: spacedBegun.upload.id, request_key: 'qa-spaced-pub' })).file;
store.postMessage(admin, room.id, {
  body: 'Mudanças no plano.',
  request_key: 'qa-spaced-review',
  artifact_review: { file_id: spaced.id, sha256: sha, verdict: 'changes_requested', read_complete: false },
});
let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.SMARTME_CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    timeout: 15000,
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  await context.addInitScript(() => {
    window.EventSource = class {
      constructor() {
        queueMicrotask(() => this.onopen?.());
      }
      addEventListener() {}
      close() {}
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('https://smartme.example/**', async route => {
    const res = await call(route.request());
    await route.fulfill({ status: res.statusCode, headers: res.headers, body: res.output });
  });
  await page.goto('https://smartme.example', { waitUntil: 'domcontentloaded' });
  await page.locator('#login-form [name=username]').fill('admin');
  await page.locator('#login-form [name=password]').fill('Browser-QA-only-2026!');
  await page.locator('#login-form [type=submit]').click();
  await page.locator('#app-view').waitFor({ state: 'visible' });
  await page.locator(`[data-room="${room.id}"]`).first().click();
  await page.locator('#conversation-view').waitFor({ state: 'visible' });
  // O parecer refaz com o nome assim que o catálogo da sala chega.
  const [text, spacedText] = [0, 1].map(index => page.locator('.artifact-review-text').nth(index));
  await page.waitForFunction(() => document.querySelectorAll('.artifact-review-text bdi').length === 2, null, {
    timeout: 10000,
  });
  if (process.env.SMARTME_QA_SHOTS)
    for (const [index, name] of [
      [0, 'review-bidi.png'],
      [1, 'review-spaced.png'],
    ])
      await page
        .locator('.artifact-review')
        .nth(index)
        .screenshot({ path: join(process.env.SMARTME_QA_SHOTS, name) });
  // Posição de cada letra da frase e da leitura declarada verdadeira, no Chrome real.
  const measure = locator =>
    locator.evaluate(node => {
      const boxes = element => {
        const out = [];
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        for (let current = walker.nextNode(); current; current = walker.nextNode())
          for (let i = 0; i < current.length; i++) {
            const range = document.createRange();
            range.setStart(current, i);
            range.setEnd(current, i + 1);
            const rect = range.getBoundingClientRect();
            if (rect.width > 0) out.push({ char: current.data[i], left: rect.left, right: rect.right, top: rect.top });
          }
        return out;
      };
      const read = node.querySelector('.artifact-review-read'),
        name = node.querySelector('bdi');
      const all = boxes(node);
      return {
        all,
        reading: boxes(read),
        name: boxes(name),
        readText: read.textContent,
        // Linhas: o selo da leitura (fonte menor, borda) desloca o topo das letras em poucos pixels.
        lines: all
          .map(box => box.top)
          .sort((a, b) => a - b)
          .filter((top, index, tops) => index === 0 || top - tops[index - 1] > 8).length,
        firstTop: Math.min(...all.map(box => box.top)),
      };
    });
  const layout = await measure(text);
  assert.equal(layout.readText, 'leitura não declarada');
  assert.equal(layout.lines, 1, 'a frase cabe numa linha a 1440 px');
  // Ordem visual: cada letra de "leitura não declarada" à direita da anterior, e o nome inteiro à
  // direita da leitura.
  const reading = layout.reading.filter(box => box.char.trim());
  for (let i = 1; i < reading.length; i++)
    assert(
      reading[i].left >= reading[i - 1].right - 0.5,
      `letra ${i} da leitura fora de ordem: ${JSON.stringify(reading)}`,
    );
  const readEnd = Math.max(...layout.reading.map(box => box.right));
  assert(
    layout.name.every(box => box.left >= readEnd - 0.5),
    'a leitura declarada verdadeira fica antes do nome',
  );
  assert.equal(await text.locator('bdi').textContent(), shownName, 'o nome sai sem os controles');
  assert.equal(await text.innerText(), `Parecer Comentário · leitura não declarada: “${shownName}”`);
  // SEG-1132B-01: a leitura verdadeira na primeira linha, antes da imitada; espaços largos colapsados.
  const spacedLayout = await measure(spacedText);
  assert(
    spacedLayout.reading.every(box => box.top - spacedLayout.firstTop < 8),
    'a leitura verdadeira fica na primeira linha',
  );
  const spacedReadEnd = Math.max(...spacedLayout.reading.map(box => box.right));
  assert(spacedLayout.name.every(box => box.top - spacedLayout.firstTop > 8 || box.left >= spacedReadEnd - 0.5));
  assert.equal(await spacedText.locator('bdi').textContent(), forged + ' .');
  assert.equal(await spacedText.innerText(), `Parecer Mudanças pedidas · leitura não declarada: “${forged} .”`);
  assert.equal(
    await spacedText.locator('.artifact-review-read').evaluate(node => getComputedStyle(node).borderTopStyle),
    'solid',
    'a leitura verdadeira tem estilo próprio',
  );
  assert.deepEqual(errors, []);
  console.log('QA do parecer com nome de arquivo hostil passou.');
} finally {
  await browser?.close();
  store.close();
  await rm(directory, { recursive: true, force: true });
}
