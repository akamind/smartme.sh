import { ensure } from '../errors.mjs';
import { str } from '../validation.mjs';
import { msg } from '../i18n.mjs';

// Medidas de entrada do serviço de arquivos, com as mensagens de str() e de number(). label: texto ou msg().
export const number = (n, min, max, label) => {
  ensure(Number.isSafeInteger(n) && n >= min && n <= max, 400, msg('services.files.invalidNumber', { label }));
  return n;
};
export const measureText = (spec, value) => str(value, spec.label, spec.max, spec.min),
  measureNumber = (spec, value) => number(value, spec.min, spec.max, spec.label);
