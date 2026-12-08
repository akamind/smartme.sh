import { AppError } from '../errors.mjs';
import { formats } from '../contracts.mjs';
import { msg } from '../i18n.mjs';

// Validação dos argumentos de tools/call contra o inputSchema publicado. As mensagens e os
// details (code, field, expected_type) são contrato com os clientes MCP. As mensagens saem na língua da
// instalação (catálogo src/messages/mcp.mjs); o nome do formato também é um msg(). Desde a 1.35 a recusa
// leva também um motivo fechado (`reason`, em argumentReasons), que o dispatch publica em
// structuredContent.reason, ao lado de error: os conectores anteriores conferem as três chaves de error.
// pattern publicado (etapa 2b) → nome do formato na recusa; regex compilada uma vez por padrão.
const formatNames = new Map(Object.values(formats).map(({ pattern, name }) => [pattern, name]));
const compiled = new Map();
const matches = (pattern, value) => {
  if (!compiled.has(pattern)) compiled.set(pattern, new RegExp(pattern, 'u'));
  return compiled.get(pattern).test(value);
};
export const argumentReasons = ['type', 'required', 'unknown_field', 'length', 'choice', 'format', 'range', 'items'];
export class ArgumentError extends AppError {
  constructor(message, field, expectedType, reason) {
    super(400, message);
    this.details = { code: 'invalid_arguments', field, expected_type: expectedType };
    this.reason = reason;
  }
}
export function validate(value, s, path = 'arguments') {
  if (Array.isArray(s.type)) {
    if (value === null && s.type.includes('null')) return;
    return validate(value, { ...s, type: s.type.find(type => type !== 'null') }, path);
  }
  const check = (valid, message, reason, field = path, type = s.type) => {
    if (!valid) throw new ArgumentError(message, field, type, reason);
  };
  if (s.type === 'object') {
    check(value && typeof value === 'object' && !Array.isArray(value), msg('mcp.validate.object', { path }), 'type');
    for (const key of Object.keys(value))
      check(Object.hasOwn(s.properties, key), msg('mcp.validate.unknown', { path }), 'unknown_field');
    for (const key of s.required ?? [])
      check(
        Object.hasOwn(value, key),
        msg('mcp.validate.required', { field: `${path}.${key}` }),
        'required',
        `${path}.${key}`,
        s.properties[key].type,
      );
    for (const [key, v] of Object.entries(value)) validate(v, s.properties[key], `${path}.${key}`);
  } else if (s.type === 'string') {
    check(typeof value === 'string', msg('mcp.validate.string', { path }), 'type');
    check(
      value.length >= (s.minLength ?? 0) && value.length <= (s.maxLength ?? Infinity),
      msg('mcp.validate.length', { path }),
      'length',
    );
    check(
      !s.enum || s.enum.includes(value),
      msg('mcp.validate.choice', { path, values: s.enum?.join(', ') }),
      'choice',
    );
    if (s.pattern)
      check(
        matches(s.pattern, value),
        msg('mcp.validate.format', {
          path,
          format: formatNames.get(s.pattern) ?? msg('mcp.validate.publishedPattern'),
        }),
        'format',
      );
  } else if (s.type === 'integer') {
    check(Number.isSafeInteger(value), msg('mcp.validate.integer', { path }), 'type');
    check(
      value >= (s.minimum ?? -Infinity) && value <= (s.maximum ?? Infinity),
      msg('mcp.validate.range', { path }),
      'range',
    );
  } else if (s.type === 'boolean') check(typeof value === 'boolean', msg('mcp.validate.boolean', { path }), 'type');
  else if (s.type === 'array') {
    check(Array.isArray(value), msg('mcp.validate.array', { path }), 'type');
    check(value.length <= (s.maxItems ?? Infinity), msg('mcp.validate.items', { path }), 'items');
    for (const [i, v] of value.entries()) validate(v, s.items, `${path}[${i}]`);
  }
}
