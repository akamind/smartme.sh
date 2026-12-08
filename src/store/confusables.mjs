// Esqueleto do UTS #39 §4 (Unicode Security Mechanisms): NFD, remoção de
// Default_Ignorable_Code_Point, troca de cada code point pelo protótipo e NFD de novo. Dois textos
// com o mesmo esqueleto são confundíveis. Protótipos em confusables-data.mjs, gerado do
// confusables.txt do Unicode 17.0.0 (o mesmo Unicode do Node 24, que faz o NFD e a propriedade).
import { prototypes, mappingCount } from './confusables-data.mjs';
import { msg } from '../i18n.mjs';

const code = '[0-9A-F]{4,6}',
  groupFormat = new RegExp(`^${code}(?:\\.${code})*:${code}(?:,${code})*$`),
  character = hex => String.fromCodePoint(Number.parseInt(hex, 16));
// Origem (um code point) → protótipo. Dado malformado falha na carga, nunca vira esqueleto parcial.
const prototypeOf = new Map();
for (const group of prototypes.replace(/\s+/g, '').split(';')) {
  if (!groupFormat.test(group)) throw new Error(msg('store.confusables.malformedGroup', { group: group.slice(0, 40) }));
  const [target, sources] = group.split(':'),
    prototype = target.split('.').map(character).join('');
  for (const source of sources.split(',')) prototypeOf.set(character(source), prototype);
}
if (prototypeOf.size !== mappingCount)
  throw new Error(msg('store.confusables.countMismatch', { found: prototypeOf.size, expected: mappingCount }));

const ignorable = /\p{Default_Ignorable_Code_Point}/gu;
export function skeleton(text) {
  let out = '';
  for (const char of text.normalize('NFD').replace(ignorable, '')) out += prototypeOf.get(char) ?? char;
  return out.normalize('NFD');
}
