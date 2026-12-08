// Construtores do contrato de entrada e formatos estáticos (src/contracts.mjs é a fachada).
// Cada construtor devolve uma especificação congelada; rótulo, descrição e recusa são texto ou msg()
// (src/i18n.mjs), e o nome de cada formato é um msg().
import { msg } from '../i18n.mjs';

const spec = (kind, props) => Object.freeze({ kind, ...props });
// Formatos estáticos que o Store confere e o schema MCP publica como pattern (etapa 2b). name
// entra na recusa do MCP ("arguments.x: formato inválido; esperado <name>."). Mesmo critério do
// Store, inclusive maiúsculas e espaços que o Store apara; readInput não os aplica (o Store mantém
// a própria recusa).
const format = (pattern, name) => Object.freeze({ pattern, name });
// Nome e versão de arquivo como o Store mede, depois do trim: sem controle C0, DEL ou C1 (U+0080 a
// U+009F; C1 desde a 1.13.2, SEG-1132B-02) nem controle de direção do texto (U+202A a U+202E e U+2066 a
// U+2069, 1.13.2: o nome aparece no catálogo e no parecer, e um RLO inverteria o que vem depois). O nome
// também não leva barra nem barra invertida. Forma linear (classes disjuntas, sem quantificador
// ambíguo): espaços nas pontas; no meio, entre caracteres visíveis, só espaço que não é controle (\t a
// \r só nas pontas, que o Store apara).
// 1.23: lista curta de invisíveis de formatação e separadores de linha (U+200B, U+2060 a U+2064, U+180E,
// U+FEFF no meio, U+2028, U+2029, U+00AD), fora do meio do texto; U+200C e U+200D (escrita legítima) ficam.
const controls = '\\u0000-\\u001f\\u007f-\\u009f',
  bidiControls = '\\u202a-\\u202e\\u2066-\\u2069',
  invisibles = '\\u200b\\u2060-\\u2064\\u180e\\ufeff\\u2028\\u2029\\u00ad',
  gap = `[^\\S\\u0009-\\u000d${invisibles}]`;
const trimmedText = excluded => `^\\s*(?:[^\\s${excluded}](?:${gap}*[^\\s${excluded}])*\\s*)?$`;
export const formats = Object.freeze({
  uuid: format('^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$', 'UUID'),
  sha256: format('^[0-9a-fA-F]{64}$', msg('contracts.formats.sha256')),
  fileName: format(trimmedText(`\\\\/${controls}${bidiControls}${invisibles}`), msg('contracts.formats.fileName')),
  // Versão de arquivo: texto livre, sem controles, como o nome (direção do texto e C0 a C1, 1.13.2).
  fileVersion: format(trimmedText(controls + bidiControls + invisibles), msg('contracts.formats.fileVersion')),
  base64url: format('^[A-Za-z0-9_-]+$', msg('contracts.formats.base64url')),
  // Diário de entregas (1.13): nome do consumidor e recibo opaco do destino.
  consumerName: format('^[a-z0-9][a-z0-9._:-]{0,63}$', msg('contracts.formats.consumerName')),
  receipt: format('^[A-Za-z0-9._:-]*$', msg('contracts.formats.receipt')),
});
// format: um de formats (publicado como pattern depois de maxLength).
export const text = (label, max, { min = 1, description, format } = {}) =>
  spec('text', { label, min, max, description, format });
export const int = (label, min, max = Number.MAX_SAFE_INTEGER, { description } = {}) =>
  spec('int', { label, min, max, description });
export const bool = ({ description } = {}) => spec('bool', { description });
// message: a recusa do Store para valor fora da lista (sem ela, readInput não lê o campo), um msg().
// A especificação guarda o msg() em refusal, que readInput entrega ao ensure (o HTTP responde na língua
// do pedido), e expõe message como texto na língua da instalação, como antes da 1.18.
export const choice = (values, { description, message } = {}) =>
  Object.freeze(
    Object.defineProperty(
      { kind: 'choice', values: Object.freeze([...values]), description, refusal: message },
      'message',
      { enumerable: true, get: () => (message === undefined ? undefined : String(message)) },
    ),
  );
export const list = (item, maxItems) => spec('list', { item, maxItems });
export const shape = (fields, required = []) =>
  spec('shape', { fields: Object.freeze({ ...fields }), required: Object.freeze([...required]) });
// SHA-256 hexadecimal de 64 caracteres.
export const sha256 = (label, { description } = {}) => spec('sha256', { label, description });
// Texto que aceita null (ex.: remover o coordenador).
export const nullable = field => spec('nullable', { field });
// Mesmo campo, rótulo de mensagem diferente por operação.
export const relabel = (field, label) => spec(field.kind, { ...field, label });
export const operation = (name, fields, required = []) =>
  spec('shape', { ...shape(fields, required), operation: name });
