'use strict';
// Textos do painel e da página /connect em duas línguas (1.17). Carregado antes dos outros scripts
// (defer mantém a ordem). Cada script registra as próprias chaves com
//   SmartmeI18n.messages({ 'area.chave': { en: '…', 'pt-BR': '…' } })
// as duas traduções lado a lado: mudar um texto é mudar as duas, e tests/i18n-1-17.test.mjs recusa
// chave sem uma delas, com campos {nome} diferentes, sem uso no código ou usada sem registro.
// Plural: { one: '…', other: '…' } no lugar do texto, escolhido por vars.count (1 é one).
// Texto que vai para HTML passa por esc(t(…)): o catálogo não leva marcação e os campos podem trazer
// dado de terceiros (smartme/no-ui-text acusa t() sem esc() em modelo HTML).
globalThis.SmartmeI18n = (() => {
  const languages = Object.freeze(['en', 'pt-BR']),
    names = Object.freeze({ en: 'English', 'pt-BR': 'Português (Brasil)' }),
    storageKey = 'smartme.lang',
    catalog = new Map();

  function saved() {
    try {
      return globalThis.localStorage?.getItem(storageKey) ?? null;
    } catch {
      // Armazenamento bloqueado (janela privada, política do navegador): vale a língua do navegador.
      return null;
    }
  }
  // Escolha salva pelo seletor; senão a primeira língua do navegador que o smartme.sh fala
  // (pt-PT também cai no português do Brasil); sem nenhuma, inglês.
  function pick() {
    const choice = saved();
    if (languages.includes(choice)) return choice;
    const nav = globalThis.navigator ?? {},
      wanted = nav.languages?.length ? [...nav.languages] : [nav.language];
    for (const tag of wanted) {
      const base = String(tag ?? '')
        .toLowerCase()
        .split('-')[0];
      if (base === 'pt') return 'pt-BR';
      if (base === 'en') return 'en';
    }
    return 'en';
  }
  const lang = pick();

  // Chave repetida é erro de quem escreveu o catálogo: falha na carga, que todo teste do painel faz.
  function messages(entries) {
    for (const [key, entry] of Object.entries(entries)) {
      if (catalog.has(key)) throw new Error('SmartmeI18n: chave repetida: ' + key);
      catalog.set(key, entry);
    }
  }
  function t(key, vars = {}) {
    const entry = catalog.get(key);
    let text = entry === undefined ? key : (entry[lang] ?? entry.en ?? key);
    if (text !== null && typeof text === 'object') text = (vars.count === 1 ? text.one : text.other) ?? text.other;
    return String(text).replace(/\{(\w+)\}/g, (match, name) =>
      Object.hasOwn(vars, name) ? String(vars[name]) : match,
    );
  }

  // Página estática, traduzida por quem registrou as chaves dela (painel em boot.js, /connect no próprio
  // script), uma vez por página: data-i18n troca o texto (\n vira <br>); data-i18n-placeholder, -label (aria-label),
  // -title e -content trocam o atributo. O HTML traz o texto em inglês, a língua padrão.
  const attributes = [
    ['data-i18n-placeholder', 'placeholder'],
    ['data-i18n-label', 'aria-label'],
    ['data-i18n-title', 'title'],
    ['data-i18n-content', 'content'],
  ];
  function setText(node, text) {
    const [first, ...rest] = text.split('\n');
    node.textContent = first;
    for (const line of rest) node.append(document.createElement('br'), line);
  }
  function translatePage(root = document) {
    if (root.documentElement) root.documentElement.lang = lang;
    for (const node of root.querySelectorAll('[data-i18n]')) setText(node, t(node.getAttribute('data-i18n')));
    for (const [data, attribute] of attributes)
      for (const node of root.querySelectorAll('[' + data + ']'))
        node.setAttribute(attribute, t(node.getAttribute(data)));
    for (const select of root.querySelectorAll('[data-language-select]')) bindSelect(select);
  }
  function setLanguage(value) {
    if (!languages.includes(value)) return false;
    try {
      // Sem armazenamento a escolha não sobreviveria à recarga: nem recarrega.
      if (!globalThis.localStorage) return false;
      globalThis.localStorage.setItem(storageKey, value);
    } catch {
      // Armazenamento bloqueado: a página segue na língua do navegador.
      return false;
    }
    globalThis.location?.reload();
    return true;
  }
  // Recarregar é o jeito simples de trocar tudo de uma vez: o painel não guarda texto já traduzido.
  function bindSelect(select) {
    select.replaceChildren(
      ...languages.map(code => {
        const option = document.createElement('option');
        option.value = code;
        option.textContent = names[code];
        option.selected = code === lang;
        return option;
      }),
    );
    select.value = lang;
    select.addEventListener('change', () => {
      if (!setLanguage(select.value)) select.value = lang;
    });
  }

  messages({
    'language.label': { en: 'Language', 'pt-BR': 'Idioma' },
  });
  return Object.freeze({
    lang,
    languages,
    messages,
    t,
    translatePage,
    setLanguage,
    // Para os testes: o catálogo inteiro, na ordem de registro.
    entries: () => [...catalog],
  });
})();
