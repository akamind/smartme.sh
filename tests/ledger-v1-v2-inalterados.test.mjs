// Diário de entregas (1.13, F1): os protocolos 1 e 2 do SSE de agentes ficam idênticos byte a byte.
// A captura tests/fixtures/agent-events/r113-f0.json foi gravada na tag r113-f0 (antes do protocolo 3)
// com o cenário de tests/fixtures/agent-events/capture.mjs: todos os tipos de aviso, cursores do
// cliente (inclusive no futuro), conexão durável com control e listen, pausa e retomada, desativação,
// revogação e as recusas antes do fluxo. Este teste só compara.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { capture } from './fixtures/agent-events/capture.mjs';

const recorded = JSON.parse(readFileSync(new URL('./fixtures/agent-events/r113-f0.json', import.meta.url), 'utf8'));

test('protocolos 1 e 2: a saída do cenário é a mesma de r113-f0, byte a byte', async t => {
  const current = await capture(t.mock);
  assert.deepEqual(Object.keys(current), Object.keys(recorded));
  for (const name of Object.keys(recorded))
    if (name === 'refusals') assert.deepEqual(current.refusals, recorded.refusals);
    else {
      assert.equal(current[name].status, recorded[name].status, name);
      assert.equal(current[name].ended, recorded[name].ended, name);
      assert.equal(current[name].output, recorded[name].output, name);
    }
});
