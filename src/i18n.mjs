// Textos do servidor em duas línguas (1.18), no formato do painel (public/i18n.js): cada área registra as
// próprias chaves em src/messages/<área>.mjs, com en e pt-BR lado a lado; mudar um texto é mudar os dois,
// e tests/i18n-server-1-18.test.mjs recusa chave sem uma das línguas, com campos diferentes ou sem uso.
//
// msg(chave, campos) devolve o texto adiado: vira string na língua do servidor (SMARTME_LANG) quando é
// usado como texto (AppError, String(), template), e o HTTP o devolve na língua do pedido do painel
// (Accept-Language) por localize(). Campo que é outro msg() (um rótulo) sai na mesma língua.
// Plural: { one, other } no lugar do texto, escolhido por campos.count (só 1 é one).
// Fundação: importa só os catálogos (dados puros, sem import).
import catalogs from './messages/index.mjs';

export const languages = Object.freeze(['en', 'pt-BR']);
// Instalação anterior à 1.18 não declara SMARTME_LANG e continua em português; o modelo público
// (deploy/smartme.env.example) traz SMARTME_LANG=en.
export const defaultLanguage = 'pt-BR';

const catalog = new Map();
for (const [file, entries] of catalogs)
  for (const [key, entry] of Object.entries(entries)) {
    // eslint-disable-next-line smartme/no-ui-text -- erro de programação na carga, antes de haver catálogo
    if (catalog.has(key)) throw new Error(`src/i18n: chave repetida (${file}): ${key}`);
    catalog.set(key, entry);
  }

const valid = value => (languages.includes(value) ? value : null);
let current = valid(process.env.SMARTME_LANG) ?? defaultLanguage;
// O servidor fixa a língua lida da configuração (src/config.mjs, languageFromEnv) na subida.
export function setServerLanguage(value) {
  // eslint-disable-next-line smartme/no-ui-text -- erro de programação na carga, antes de haver catálogo
  if (!valid(value)) throw new Error('src/i18n: língua desconhecida: ' + value);
  current = value;
}
export const serverLanguage = () => current;

// Tag de língua (en-US, pt_BR, pt) para uma das línguas do smartme.sh, ou null.
export function normalizeLanguage(tag) {
  const base = String(tag ?? '')
    .trim()
    .toLowerCase()
    .split(/[-_;]/)[0];
  return base === 'pt' ? 'pt-BR' : base === 'en' ? 'en' : null;
}
// Primeira língua de um Accept-Language que o smartme.sh fala, na ordem de preferência (q), ou null.
export function pickLanguage(header) {
  if (typeof header !== 'string' || header.length > 512) return null;
  const ranked = header
    .split(',')
    .map((part, index) => {
      const [tag, ...params] = part.trim().split(';');
      const q = params.map(param => /^\s*q=([01](?:\.\d{0,3})?)\s*$/.exec(param)?.[1]).find(Boolean);
      return { tag, q: q === undefined ? 1 : Number(q), index };
    })
    .filter(item => item.q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index);
  for (const item of ranked) {
    const language = normalizeLanguage(item.tag);
    if (language) return language;
  }
  return null;
}

export const isMessage = value => value !== null && typeof value === 'object' && typeof value.key === 'string';
export function translate(key, vars = {}, language = current) {
  const entry = catalog.get(key);
  let text = entry === undefined ? key : (entry[language] ?? entry.en ?? key);
  if (text !== null && typeof text === 'object') text = (vars.count === 1 ? text.one : text.other) ?? text.other;
  return String(text).replace(/\{(\w+)\}/g, (match, name) => {
    if (!Object.hasOwn(vars, name)) return match;
    const value = vars[name];
    return isMessage(value) ? translate(value.key, value.vars, language) : String(value);
  });
}

// Texto adiado: { key, vars } que vira string na língua do servidor.
export function msg(key, vars = {}) {
  return Object.freeze({
    key,
    vars: Object.freeze({ ...vars }),
    toString: () => translate(key, vars, current),
    toJSON: () => translate(key, vars, current),
  });
}
// Texto de um msg(), de um erro com msg() (AppError guarda em .i18n) ou de uma string, na língua pedida.
export function localize(value, language = current) {
  const message = isMessage(value?.i18n) ? value.i18n : isMessage(value) ? value : null;
  if (message) return translate(message.key, message.vars, language);
  return String(value?.message ?? value ?? '');
}

// Para os testes: o catálogo inteiro, com o arquivo de cada chave.
export const catalogEntries = () => [...catalog];
export const catalogFiles = () => catalogs.map(([file, entries]) => [file, Object.keys(entries)]);
