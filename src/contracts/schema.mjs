// inputSchema do MCP e leitura de campos com as mensagens do Store (src/contracts.mjs é a fachada).
import { ensure } from '../errors.mjs';
import { str, integer, flag, fields } from '../validation.mjs';
import { formats } from './spec.mjs';
import { legacySchema } from './legacy.mjs';

// inputSchema do MCP, na ordem de chaves publicada em tools/list (comparada byte a byte). As descrições
// ficam como msg() (src/i18n.mjs) e viram texto na saída (tools/list, JSON.stringify).
export function toInputSchema(shapeSpec) {
  return jsonSchema(shapeSpec, shapeSpec.operation);
}
// Lê um campo como o Store, com as mesmas mensagens: text → str() (devolve aparado), int →
// integer(), bool → flag(), choice → ensure(refusal), nullable → null ou o campo. fallback
// substitui só undefined e também é validado (como integer()); quem trata null como ausente passa
// `valor ?? padrão`. limits troca min/max por uma regra de estado ou papel que o Store decide
// (ex.: prazo futuro, teto do administrador). Campo sem rótulo/mensagem não tem leitura: erro.
export function readInput(field, value, fallback, limits = {}) {
  const current = value === undefined ? fallback : value,
    min = limits.min ?? field.min,
    max = limits.max ?? field.max;
  switch (field.kind) {
    case 'text':
      return str(current, labelOf(field), max, min);
    case 'int':
      return integer(value, fallback, min, max, labelOf(field));
    case 'bool':
      return flag(value, fallback);
    case 'choice':
      // eslint-disable-next-line smartme/no-ui-text -- erro de programação (contrato mal declarado)
      if (!field.refusal) throw new Error('Escolha sem mensagem de recusa no contrato.');
      ensure(field.values.includes(current), 400, field.refusal);
      return current;
    case 'nullable':
      return value === null ? null : readInput(field.field, value, fallback, limits);
    default:
      // eslint-disable-next-line smartme/no-ui-text -- erro de programação (contrato mal declarado)
      throw new Error(`Contrato sem leitura genérica: ${field.kind}`);
  }
}
function labelOf(field) {
  // eslint-disable-next-line smartme/no-ui-text -- erro de programação (contrato mal declarado)
  if (!field.label) throw new Error('Campo sem rótulo de mensagem no contrato.');
  return field.label;
}
// fields() com as chaves do contrato: mesma recusa do Store ('Argumentos desconhecidos ou inválidos.').
export function checkKeys(shapeSpec, input, { omit = [] } = {}) {
  fields(input, allowedKeys(shapeSpec, { omit }));
}
// Chaves aceitas por uma operação, na ordem do contrato (para fields() e listas do HTTP).
export function allowedKeys(shapeSpec, { omit = [] } = {}) {
  return Object.keys(shapeSpec.fields).filter(key => !omit.includes(key));
}
function jsonSchema(field, path) {
  const out = baseSchema(field, path);
  for (const [key, value] of Object.entries(legacySchema[path]?.schema ?? {}))
    if (value === undefined) delete out[key];
    else out[key] = value;
  return out;
}
const described = ({ description }) => (description === undefined ? {} : { description });
function baseSchema(field, path) {
  switch (field.kind) {
    case 'text':
      return {
        type: 'string',
        ...described(field),
        ...(field.min > 0 ? { minLength: field.min } : {}),
        maxLength: field.max,
        ...(field.format ? { pattern: field.format.pattern } : {}),
      };
    case 'int':
      return {
        type: 'integer',
        minimum: field.min,
        ...(field.max === Number.MAX_SAFE_INTEGER ? {} : { maximum: field.max }),
        ...described(field),
      };
    case 'bool':
      return { type: 'boolean', ...described(field) };
    case 'choice':
      return { type: 'string', enum: [...field.values], ...described(field) };
    case 'sha256':
      return { type: 'string', minLength: 64, maxLength: 64, pattern: formats.sha256.pattern, ...described(field) };
    case 'nullable': {
      const { type, description, ...limits } = baseSchema(field.field, path);
      return { type: [type, 'null'], ...limits, ...(description === undefined ? {} : { description }) };
    }
    case 'list':
      return { type: 'array', items: jsonSchema(field.item, `${path}[]`), maxItems: field.maxItems };
    case 'shape':
      return {
        type: 'object',
        properties: Object.fromEntries(
          Object.entries(field.fields).map(([key, item]) => [key, jsonSchema(item, `${path}.${key}`)]),
        ),
        required: [...field.required],
        additionalProperties: false,
      };
    default:
      // eslint-disable-next-line smartme/no-ui-text -- erro de programação (contrato mal declarado)
      throw new Error(`Contrato sem tradução para JSON Schema: ${field.kind}`);
  }
}
