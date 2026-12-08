// 1.17: smartme/no-ui-text (tools/eslint/ui-text.mjs). A heurística é pura e testada sem ESLint; a parte
// que depende do AST (destinos de texto, esc(t()), chave literal, exceções) usa o Linter com a
// configuração real e se pula sem as devDependencies, como tests/lint-rules.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { uiTextReason, visibleText } from '../tools/eslint/ui-text.mjs';

test('heurística: acento, texto entre tags, atributo legível e prosa contam; código não', () => {
  for (const [text, reason] of [
    ['Não informado', 'nonAscii'],
    ['conexões', 'nonAscii'],
    ['<small>Receiver offline</small>', 'html'],
    ['<button type="button" data-x="\u0000">Open</button>', 'html'],
    ['<button aria-label="Close" type="button">×</button>', 'attribute'],
    ['<input placeholder="Search rooms">', 'attribute'],
    ['New room', 'prose'],
    ['Close', 'prose'],
    ['Saved: \u0000', 'prose'],
    ['try again later.', 'prose'],
  ])
    assert.equal(uiTextReason(text), reason, text);
  for (const text of [
    'active',
    'button primary',
    'dialog[open]',
    '[data-room-id]',
    'Escape',
    'Enter',
    'Content-Type',
    'Bearer',
    'Codex',
    'Claude Code',
    '<br>',
    '<span class="dot \u0000" aria-hidden="true"></span>',
    '<button title="\u0000" type="button">\u0000</button>',
    '&nbsp;·&nbsp;',
    'GET',
    '/api/rooms/',
  ])
    assert.equal(uiTextReason(text), null, text);
  assert.equal(visibleText('">Abrir</button><span class="x').trim(), 'Abrir');
});

let Linter = null,
  config = null;
try {
  ({ Linter } = await import('eslint'));
  ({ default: config } = await import('../eslint.config.mjs'));
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
}
const skip = Linter ? false : 'eslint não instalado (devDependencies ausentes)';
const root = fileURLToPath(new URL('..', import.meta.url));
const lint = (code, path = 'panel/amostra.js') =>
  new Linter({ cwd: root })
    .verify(code, config, { filename: root + path })
    .filter(message => message.fatal || message.ruleId === 'smartme/no-ui-text')
    .map(message => (message.fatal ? 'fatal: ' + message.message : message.messageId + ':' + message.line));

test('regra: destinos de texto acusam até palavra minúscula sem acento; código e catálogo passam', { skip }, () => {
  assert.deepEqual(
    lint(
      [
        "node.textContent = ok ? 'connected' : 'offline';",
        "toast('saved');",
        "throw new Error('broken');",
        "node.setAttribute('aria-label', 'close');",
        "const html = `<p>${ok ? 'connected' : 'offline'}</p>`;",
        "const label = `<b class=\"${ok ? 'on' : 'off'}\">Bold text</b>`;",
      ].join('\n'),
    ),
    ['fragment:1', 'fragment:1', 'fragment:2', 'fragment:3', 'fragment:4', 'fragment:5', 'fragment:5', 'html:6'],
  );
  assert.deepEqual(
    lint(
      [
        "SmartmeI18n.messages({ 'x.y': { en: 'Open room', 'pt-BR': 'Abrir sala' } });",
        "node.textContent = t('x.y');",
        "if (event.key === 'Escape') close();",
        "document.querySelector('dialog[open] .Header');",
        "node.className = 'button primary';",
        "node.dataset.placeholder = free ? 'free' : 'directed';",
        "db.prepare('SELECT id FROM rooms WHERE room_id=? AND state=?');",
        "const where = 'room_id=? AND recipient_id=?';",
        "res.setHeader('WWW-Authenticate', 'Bearer realm=smartme');",
        "res.setHeader('Connection', 'close');",
        "db.exec(`CREATE TRIGGER t BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'auditoria somente inserção'); END`);",
        "const url = location.origin + '/mcp';",
        "node.textContent = location.origin + '/mcp';",
        'const html = `<p class="${state}">${esc(t(\'x.y\', { name }))}</p>`;',
      ].join('\n'),
    ),
    [],
  );
});

test('regra: t() em modelo HTML só por esc(), e a chave é literal', { skip }, () => {
  assert.deepEqual(
    lint(
      [
        "const a = `<p>${t('x.y')}</p>`;",
        "const b = `<p>${ok ? t('x.y') : t('x.z')}</p>`;",
        'const c = `<p title="${t(\'x.y\')}"></p>`;',
        'const d = t(key);',
        "const e = t('x.' + kind);",
        "const f = `<p>${esc(ok ? t('x.y') : t('x.z'))}</p>`;",
      ].join('\n'),
    ),
    ['unescapedT:1', 'unescapedT:2', 'unescapedT:2', 'unescapedT:3', 'dynamicKey:4', 'dynamicKey:5'],
  );
});

test(
  'regra: vale no painel, na /connect, no script de atividade e (1.18) no servidor e no conector; não no gerado, nos catálogos nem fora deles',
  { skip },
  () => {
    const code = "toast('Nova sala criada.');";
    for (const path of [
      'panel/x.js',
      'public/connect.js',
      'public/panel-activity.js',
      'src/http/x.mjs',
      'src/store/x.mjs',
      'connector/x.mjs',
      'server.mjs',
    ])
      assert.notDeepEqual(lint(code, path), [], path);
    for (const path of [
      'public/app.js',
      'public/i18n.js',
      'public/client.mjs',
      'src/messages/x.mjs',
      'connector/messages.mjs',
      'scripts/x.mjs',
    ])
      assert.deepEqual(lint(code, path), [], path);
  },
);

test(
  'regra no servidor: mensagem de ensure, AppError, codedError, erros e console conta; msg() com chave literal',
  { skip },
  () => {
    assert.deepEqual(
      lint(
        [
          "ensure(ok, 400, 'room not found');",
          'throw new AppError(404, `room ${id} not found`);',
          "throw codedError('license_invalid', 'license expired');",
          "throw new ConfigError('bad origin');",
          "console.error('backup failed');",
          "process.stderr.write('done');",
          "ensure(ok, 400, msg('store.rooms.notFound'));",
          "throw new AppError(404, msg('store.rooms.notFound', { id }));",
          'const key = msg(name);',
        ].join('\n'),
        'src/store/x.mjs',
      ),
      ['fragment:1', 'fragment:2', 'fragment:3', 'fragment:4', 'fragment:5', 'fragment:6', 'dynamicKey:9'],
    );
  },
);
