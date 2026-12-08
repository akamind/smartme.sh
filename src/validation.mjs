import { ensure } from './errors.mjs';
import { msg } from './i18n.mjs';

// Validação de entrada compartilhada. Depende só de ./errors.mjs e ./i18n.mjs; as mensagens são contrato.
// name: o rótulo do campo, texto ou msg() (sai na língua da resposta).
export function str(value, name, max = 200, min = 1) {
  ensure(
    typeof value === 'string' && value.trim().length >= min && value.length <= max,
    400,
    msg('core.validation.length', { field: name, min, max }),
  );
  return value.trim();
}
export function integer(value, fallback, min, max, name) {
  const n = value === undefined ? fallback : value;
  ensure(Number.isSafeInteger(n) && n >= min && n <= max, 400, msg('core.validation.range', { field: name, min, max }));
  return n;
}
export function flag(value, fallback = false) {
  if (value === undefined) return fallback;
  ensure(typeof value === 'boolean', 400, msg('core.validation.boolean'));
  return value;
}
export function fields(input, allowed) {
  ensure(
    input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      Object.keys(input).every(key => allowed.includes(key)),
    400,
    msg('core.validation.fields'),
  );
}
