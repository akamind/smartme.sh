import { connectorMessages } from './messages.mjs';

// Textos do conector em duas línguas (1.18), no formato de src/i18n.mjs: o catálogo fica em
// connector/messages.mjs, com en e pt-BR lado a lado, e tests/connector-i18n-1-18.test.mjs recusa chave sem
// uma das línguas, com campos diferentes ou sem uso. O conector não importa src/: o núcleo é este.
//
// msg(chave, campos) devolve o texto adiado: vira string na língua do conector quando é usado como texto
// (String(), template, concatenação, mensagem de Error, JSON.stringify). Campo que é outro msg() (um rótulo)
// sai na mesma língua. Plural: { one, other } no lugar do texto, escolhido por campos.count (só 1 é one).
// console.log e os registradores injetados (log) não convertem objeto em texto: recebem String(msg(...)).
//
// Língua, nesta ordem: SMARTME_LANG (en ou pt-BR) do ambiente do conector; a do servidor, que o manifesto
// (/.well-known/smartme.json, campo language, 1.18+) traz e o setup guarda no arquivo de identidade,
// adotada quando o conector lê um ou outro; pt-BR, a língua das versões anteriores. Outro valor de
// SMARTME_LANG (ou do servidor) é ignorado: o conector não deixa de rodar por causa da língua.
const connectorLanguages = Object.freeze(['en', 'pt-BR']);
const supportedLanguage = value => (connectorLanguages.includes(value) ? value : null);
const environmentLanguage = supportedLanguage(process.env.SMARTME_LANG);
let adoptedServerLanguage = null;
export const connectorLanguage = () => environmentLanguage ?? adoptedServerLanguage ?? 'pt-BR';
// Adota a língua do servidor (manifesto ou identidade salva), sem sobrepor SMARTME_LANG. Devolve a língua
// adotada, ou null quando o valor não é en nem pt-BR (servidor anterior à 1.18): a anterior continua.
export function adoptServerLanguage(language) {
  if (!supportedLanguage(language)) return null;
  adoptedServerLanguage = language;
  return language;
}
// Lê a identidade de outra sessão (varredura do modo sob demanda, 1.35) sem trocar a língua deste processo.
export function keepingLanguage(body) {
  const saved = adoptedServerLanguage;
  try {
    return body();
  } finally {
    adoptedServerLanguage = saved;
  }
}

const isConnectorMessage = value =>
  value !== null && typeof value === 'object' && typeof value.key === 'string' && typeof value.vars === 'object';
function connectorText(key, vars, language) {
  const entry = Object.hasOwn(connectorMessages, key) ? connectorMessages[key] : undefined;
  let text = entry === undefined ? key : (entry[language] ?? entry.en ?? key);
  if (text !== null && typeof text === 'object') text = (vars.count === 1 ? text.one : text.other) ?? text.other;
  return String(text).replace(/\{(\w+)\}/g, (match, name) => {
    if (!Object.hasOwn(vars, name)) return match;
    const value = vars[name];
    return isConnectorMessage(value) ? connectorText(value.key, value.vars, language) : String(value);
  });
}
// O mesmo texto em cada língua (en, pt-BR): para reconhecer o que o conector gravou em outra língua (as
// marcas da skill do Codex, por exemplo).
export function everyLanguage(message) {
  return connectorLanguages.map(language => connectorText(message.key, message.vars, language));
}
// Texto adiado: { key, vars } que vira string na língua do conector no momento do uso.
export function msg(key, vars = {}) {
  const frozen = Object.freeze({ ...vars });
  return Object.freeze({
    key,
    vars: frozen,
    toString: () => connectorText(key, frozen, connectorLanguage()),
    toJSON: () => connectorText(key, frozen, connectorLanguage()),
  });
}
