// 1.23 (resto do SEG-1132B-02): lista curta de invisíveis recusada no nome
// e na versão de arquivo, no serviço (depois da busca de idempotência) e no schema publicado. Ficam
// aceitos os que são escrita legítima: U+200C e U+200D (persa, escritas índicas, emoji compostos), as tags
// das bandeiras e U+200E/U+200F fora da lista de direção.
import test from 'node:test';
import assert from 'node:assert/strict';
import { formats } from '../src/contracts.mjs';
import { fixture } from './files-1-13-fixture.mjs';

const invisible = ['​', '⁠', '⁡', '⁢', '⁣', '⁤', '᠎', '﻿', ' ', ' ', '­'];
const message = 'O nome e a versão do arquivo não aceitam caracteres invisíveis de formatação nem separador de linha.';
const bytes = Buffer.from('Conteúdo do plano');

test('serviço: invisível da lista no meio do nome ou da versão recebe 400, sem upload reservado', async t => {
  const f = await fixture(t);
  for (const char of invisible) {
    assert.throws(() => f.begin(f.a, bytes, { name: 'pla' + char + 'no.md' }), { status: 400, message }, char);
    assert.throws(() => f.begin(f.a, bytes, { version: 'v' + char + '2' }), { status: 400, message }, char);
  }
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM room_uploads').n, 0);
  // Escrita legítima continua aceita: ZWNJ em persa e emoji composto com ZWJ.
  const file = await f.publish(f.a, bytes, { name: 'می‌خواهم.md', version: '👩‍💻 2' });
  assert.equal(file.name, 'می‌خواهم.md');
});

test('schema: o formato publicado recusa a mesma lista e aceita ZWNJ e ZWJ', () => {
  const name = new RegExp(formats.fileName.pattern, 'u'),
    version = new RegExp(formats.fileVersion.pattern, 'u');
  for (const char of invisible) {
    assert.equal(name.test('pla' + char + 'no.md'), false, 'nome ' + JSON.stringify(char));
    assert.equal(version.test('v' + char + '2'), false, 'versão ' + JSON.stringify(char));
  }
  assert.equal(name.test('می‌خواهم.md'), true);
  assert.equal(version.test('👩‍💻 2'), true);
  // Sem a flag u (validador sem suporte a \p): o padrão só usa faixas \uXXXX.
  assert.doesNotMatch(formats.fileName.pattern, /\\p\{/);
});
