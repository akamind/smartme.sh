import test from 'node:test';
import assert from 'node:assert/strict';
import { cliArgs, parseResponse, responseSchema, buildPrompt } from '../src/runner.mjs';
const agents = [{ id: 'codex-01', name: 'Codex' }];
const response = {
  body: 'Sugiro uma fila de eventos.',
  kind: 'conclusion',
  requires_response: false,
  recipient_id: null,
};
test('Codex worker desativa shell, plugins e integrações; não usa bypass', () => {
  const args = cliArgs('codex', responseSchema(agents), '/tmp/schema.json');
  assert(args.includes('read-only'));
  assert(args.includes('--ignore-user-config'));
  for (const flag of ['shell_tool', 'code_mode_host', 'plugins', 'apps', 'multi_agent'])
    assert(args.some((x, i) => x === '--disable' && args[i + 1] === flag));
  assert(!args.some(x => x.includes('bypass')));
});
test('Claude worker desativa ferramentas e usa configuração MCP vazia', () => {
  const args = cliArgs('claude', responseSchema(agents), '/tmp/schema.json');
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert(args.includes('--restricted'));
  assert(args.includes('--strict-mcp-config'));
  assert(args.includes('dontAsk'));
  assert(args.includes('--no-session-persistence'));
  assert.equal(JSON.parse(args[args.indexOf('--settings') + 1]).disableAllHooks, true);
  assert(!args.includes('--dangerously-skip-permissions'));
});
test('parser publica somente resposta final do Codex', () => {
  const out = [
    { type: 'item.completed', item: { type: 'reasoning', text: 'Texto interno' } },
    { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(response) } },
  ]
    .map(JSON.stringify)
    .join('\n');
  assert.deepEqual(parseResponse('codex', out, agents), response);
});
test('parser Claude usa saída estruturada e recusa destinatário não autorizado', () => {
  assert.deepEqual(parseResponse('claude', JSON.stringify({ structured_output: response }), agents), response);
  assert.throws(() =>
    parseResponse(
      'claude',
      JSON.stringify({
        structured_output: { ...response, kind: 'question', requires_response: true, recipient_id: 'intruso' },
      }),
      agents,
    ),
  );
});
test('contexto enviado ao modelo não contém a licença nem credencial do turno', () => {
  const prompt = buildPrompt(
    {
      turn: { id: 'turn', token: 'SEGREDO', request_message_id: 42 },
      room: { objective: 'Teste' },
      other_agents: agents,
      messages: [{ body: 'Mensagem pública' }],
    },
    { name: 'Claude' },
  );
  assert(!prompt.includes('SEGREDO'));
  assert(prompt.includes('Mensagem pública'));
});
