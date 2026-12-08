import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { FakeElement, panel } from './panel-harness.mjs';

// Opções com que o node:assert inspeciona os dois lados de uma comparação que falha.
const assertInspect = {
  compact: false,
  customInspect: false,
  depth: 1000,
  maxArrayLength: Infinity,
  showHidden: false,
  showProxy: false,
  sorted: true,
  getters: true,
};

test('harness: um elemento inspecionado não arrasta a árvore pelo parentNode nem pelo childNodes', () => {
  const root = new FakeElement('main');
  for (let i = 0; i < 60; i++) {
    const section = new FakeElement('section');
    for (let j = 0; j < 4; j++) section.append(new FakeElement('p'));
    root.append(section);
  }
  const leaf = root.childNodes[0].childNodes[0];
  assert.equal(leaf.parentNode, root.childNodes[0]);
  assert.equal(root.childNodes.length, 60);
  assert.equal(Object.keys(leaf).includes('parentNode'), false);
  assert.equal(Object.keys(root).includes('childNodes'), false);
  // Só a inspeção é medida, nunca o diff: se a correção for revertida, este teste
  // falha em milissegundos em vez de levar o processo a gigabytes.
  const leafSize = inspect(leaf, assertInspect).length;
  const rootSize = inspect(root, assertInspect).length;
  assert.ok(leafSize < 20_000, `inspeção de uma folha com ${leafSize} caracteres`);
  assert.ok(rootSize < 2 * leafSize, `a raiz (${rootSize}) não deve arrastar os 300 descendentes (folha: ${leafSize})`);
});

test('harness: um elemento do painel não arrasta o documento pelo documentRoot', async t => {
  const p = await panel(t);
  for (const id of ['members-dialog', 'room-invite']) {
    const size = inspect(p.$(id), assertInspect).length;
    assert.ok(size < 20_000, `inspeção de #${id} com ${size} caracteres`);
  }
});
