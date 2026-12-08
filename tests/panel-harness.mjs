// Harness compartilhado pelos testes do painel (panel-review e qa-panel-messages): executa o
// app.js inteiro (ou o connect.js) sobre um DOM falso mínimo e um servidor em memória.
import { readFileSync } from 'node:fs';
import { randomUUID, webcrypto } from 'node:crypto';
import vm from 'node:vm';

// O DOM só implementa o que o painel usa; HTML atribuído por innerHTML fica como texto-fonte.
const appSource = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const connectSource = readFileSync(new URL('../public/connect.js', import.meta.url), 'utf8');
// Catálogo bilíngue (1.17): carregado antes, como no navegador. Os testes rodam em pt-BR por padrão
// (os textos esperados são os do português); { lang: 'en' } liga o inglês.
const i18nSource = readFileSync(new URL('../public/i18n.js', import.meta.url), 'utf8');
const indexHtml = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
// Diálogos reais da página: o painel registra ouvintes neles ao carregar.
const dialogIds = [...indexHtml.matchAll(/<dialog id="([^"]+)"/g)].map(match => match[1]);
// Tag e tabindex de cada id da página: decidem se o nó criado por id recebe foco (como no navegador).
const focusableTags = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'A', 'SUMMARY']);
const pageIds = new Map(
  [...indexHtml.matchAll(/<(\w+)\s[^>]*?\bid="([^"]+)"[^>]*>/g)].map(match => [
    match[2],
    { tag: match[1].toUpperCase(), tabindex: /\btabindex="(-?\d+)"/.exec(match[0])?.[1] ?? null },
  ]),
);
export const settle = async () => {
  for (let i = 0; i < 40; i++) await new Promise(resolve => setImmediate(resolve));
};

// HTML estático como o leitor em português o vê (1.17). A página traz o inglês e marca cada texto com
// data-i18n; aqui, como faz SmartmeI18n.translatePage no navegador, o conteúdo de cada data-i18n e o
// atributo de cada data-i18n-* recebem o pt-BR do catálogo da página, e os marcadores saem. Os testes
// que conferem o português da página leem esta versão (tests/i18n-1-17.test.mjs confere o inglês).
const htmlCatalogs = { 'index.html': 'panel/messages/page.js', 'connect.html': 'public/connect.js' },
  i18nAttributes = { placeholder: 'placeholder', label: 'aria-label', title: 'title', content: 'content', alt: 'alt' },
  escapeHtmlText = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
  escapeHtmlAttribute = text => escapeHtmlText(text).replace(/"/g, '&quot;');
export function portugueseHtml(name) {
  const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8'),
    sandbox = vm.createContext({ navigator: { languages: ['pt-BR'] } });
  vm.runInContext(i18nSource, sandbox);
  for (const block of read(htmlCatalogs[name]).match(/^SmartmeI18n\.messages\(\{\n[\s\S]*?^\}\);$/gm) ?? [])
    vm.runInContext(block, sandbox);
  const catalog = new Map(sandbox.SmartmeI18n.entries()),
    pt = key => {
      if (!catalog.has(key)) throw new Error(name + ': chave sem registro no catálogo: ' + key);
      return sandbox.SmartmeI18n.t(key);
    };
  return read('public/' + name)
    .replace('<html lang="en">', '<html lang="pt-BR">')
    .replace(
      /(<(\w+)[^>]*?)\sdata-i18n="([^"]+)"([^>]*>)[\s\S]*?(<\/\2>)/g,
      (match, open, tag, key, rest, close) => open + rest + escapeHtmlText(pt(key)).replace(/\n/g, '<br>') + close,
    )
    .replace(/<\w+[^>]*>/g, tag => {
      for (const [marker, data, key] of [...tag.matchAll(/\sdata-i18n-(\w+)="([^"]+)"/g)]) {
        const target = new RegExp('(\\s' + i18nAttributes[data] + '=")[^"]*"');
        if (!target.test(tag)) throw new Error(name + ': ' + marker.trim() + ' sem o atributo ' + i18nAttributes[data]);
        tag = tag.replace(target, (_, head) => head + escapeHtmlAttribute(pt(key)) + '"').replace(marker, '');
      }
      return tag;
    });
}
const camel = name => name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const decode = html =>
  html
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');

// parentNode, childNodes e documentRoot ficam fora das propriedades
// enumeráveis. Quando um assert compara dois elementos e falha, o Node
// inspeciona os objetos com profundidade 1000 e faz o diff das duas saídas;
// com a árvore visível, cada elemento levava o documento simulado inteiro, e o
// diff passava de gigabytes em segundos.
const hiddenTree = (node, field, value) =>
  Object.defineProperty(node, field, { value, writable: true, enumerable: false, configurable: true });
const hiddenParent = node => hiddenTree(node, 'parentNode', null);

class FakeText {
  constructor(data) {
    this.nodeType = 3;
    this.data = String(data);
    hiddenParent(this);
  }
  get textContent() {
    return this.data;
  }
}
export class FakeElement {
  static lastFocused = null;
  static lastScrolled = null;
  constructor(tag = 'div') {
    this.nodeType = tag === '#fragment' ? 11 : 1;
    this.tagName = tag.toUpperCase();
    hiddenTree(this, 'childNodes', []);
    hiddenParent(this);
    this.listeners = new Map();
    this.attributes = new Map();
    this.dataset = {};
    this.className = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.selected = false;
    this.open = false;
    this.modal = false;
    this.htmlSource = '';
    this.htmlWrites = 0;
    this.rawValue = '';
    this.noneSelected = false;
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 0;
    this.placeholder = '';
    this.files = [];
    const owner = this;
    this.classList = {
      add: (...names) => names.forEach(n => owner.classList.toggle(n, true)),
      remove: (...names) => names.forEach(n => owner.classList.toggle(n, false)),
      contains: name => owner.className.split(/\s+/).includes(name),
      toggle(name, force) {
        const set = new Set(owner.className.split(/\s+/).filter(Boolean)),
          on = force ?? !set.has(name);
        if (on) set.add(name);
        else set.delete(name);
        owner.className = [...set].join(' ');
        return on;
      },
    };
    this.elements = new Proxy(
      {},
      {
        get: (cache, name) => {
          if (typeof name !== 'string') return undefined;
          cache[name] ??= new FakeElement('input');
          return cache[name];
        },
      },
    );
  }
  get parentElement() {
    return this.parentNode?.nodeType === 1 ? this.parentNode : null;
  }
  // Ligado ao documento: a raiz da árvore é o body ou um nó criado por id (documentRoot).
  get rootNode() {
    let node = this;
    while (node.parentNode) node = node.parentNode;
    return node;
  }
  get isConnected() {
    return !!this.rootNode.documentRoot;
  }
  get children() {
    return this.childNodes.filter(node => node.nodeType === 1);
  }
  get childElementCount() {
    return this.children.length;
  }
  get firstElementChild() {
    return this.children[0] ?? null;
  }
  get lastElementChild() {
    if (!this.children.length) this.append(new FakeElement('span'));
    return this.children.at(-1);
  }
  get nextElementSibling() {
    const siblings = this.parentNode?.children ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get textContent() {
    return decode(this.htmlSource) + this.childNodes.map(node => node.textContent).join('');
  }
  set textContent(value) {
    this.textWrites = (this.textWrites ?? 0) + 1;
    this.detachAll();
    this.htmlSource = '';
    if (String(value)) this.append(new FakeText(value));
  }
  get innerHTML() {
    return this.htmlSource;
  }
  set innerHTML(value) {
    this.detachAll();
    this.htmlWrites++;
    this.htmlSource = String(value);
  }
  get options() {
    return this.descendants().filter(node => node.tagName === 'OPTION');
  }
  get selectedOptions() {
    const options = this.options,
      chosen = options.filter(option => option.selected);
    return chosen.length ? chosen : !this.noneSelected && options.length ? [options[0]] : [];
  }
  get value() {
    if (this.tagName !== 'SELECT' || !this.options.length) return this.rawValue;
    return this.selectedOptions[0]?.rawValue ?? '';
  }
  set value(value) {
    const text = String(value);
    this.rawValue = text;
    if (this.tagName !== 'SELECT') return;
    let found = false;
    for (const option of this.options) {
      option.selected = !found && option.rawValue === text;
      found ||= option.selected;
    }
    this.noneSelected = !found;
  }
  descendants() {
    return this.children.flatMap(child => [child, ...child.descendants()]);
  }
  detachAll() {
    for (const node of this.childNodes) node.parentNode = null;
    this.childNodes = [];
    this.noneSelected = false;
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node === null || node === undefined) continue;
      if (typeof node === 'string') this.append(new FakeText(node));
      else if (node.nodeType === 11) this.append(...node.childNodes.splice(0));
      else {
        node.parentNode?.removeChild(node);
        node.parentNode = this;
        this.childNodes.push(node);
      }
    }
  }
  prepend(...nodes) {
    const first = this.childNodes[0] ?? null;
    for (const node of nodes) this.insertBefore(typeof node === 'string' ? new FakeText(node) : node, first);
  }
  replaceChildren(...nodes) {
    this.detachAll();
    this.htmlSource = '';
    this.append(...nodes);
  }
  removeChild(node) {
    const index = this.childNodes.indexOf(node);
    if (index >= 0) this.childNodes.splice(index, 1);
    node.parentNode = null;
    return node;
  }
  insertBefore(node, reference) {
    node.parentNode?.removeChild(node);
    const index = reference ? this.childNodes.indexOf(reference) : -1;
    node.parentNode = this;
    if (index < 0) this.childNodes.push(node);
    else this.childNodes.splice(index, 0, node);
    return node;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  replaceWith(node) {
    const parent = this.parentNode;
    if (!parent) return;
    parent.insertBefore(node, this);
    parent.removeChild(this);
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name) {
    this.attributes.delete(name);
  }
  matches(selector) {
    return selector.split(',').some(part => matchCompound(this, part.trim()));
  }
  querySelectorAll(selector) {
    return this.descendants().filter(node => node.matches(selector));
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  closest(selector) {
    for (let node = this; node && node.nodeType === 1; node = node.parentNode) if (node.matches(selector)) return node;
    return null;
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  async dispatch(type, event = {}) {
    const full = { type, target: this, preventDefault() {}, ...event };
    for (const listener of this.listeners.get(type) ?? []) await listener(full);
  }
  // Como no navegador: fechar o diálogo devolve o foco a quem o tinha antes de abrir, se ainda ligado.
  showModal() {
    this.open = true;
    this.modal = true;
    this.previousFocus = FakeElement.lastFocused;
    void this.dispatch('toggle');
  }
  close() {
    if (!this.open) return;
    this.open = false;
    this.modal = false;
    const previous = this.previousFocus;
    this.previousFocus = null;
    if (previous?.isConnected) previous.focus();
    void this.dispatch('toggle');
    void this.dispatch('close');
  }
  reset() {}
  // Como no navegador: nó solto, desabilitado ou sem foco próprio (controle, link, summary ou
  // tabindex) ignora focus(); um alvo de foco que não recebe foco deixa o teclado no body.
  focus() {
    if (!this.isConnected || this.disabled) return;
    if (!focusableTags.has(this.tagName) && !this.nativeFocusable && this.getAttribute('tabindex') === null) return;
    FakeElement.lastFocused = this;
  }
  scrollIntoView(options) {
    this.scrolledIntoView = options ?? true;
    FakeElement.lastScrolled = this;
  }
  select() {}
  setSelectionRange() {}
  requestSubmit() {
    return this.dispatch('submit');
  }
}
// Seletores usados pelo painel: tag, .classe, [atributo] e [atributo="valor"], :checked, :modal.
const booleanAttributes = new Set(['open', 'checked', 'disabled', 'hidden']);
function matchCompound(node, selector) {
  const pattern = /^([a-z][a-z0-9]*)?((?:\.[\w-]+|\[[^\]]+\]|:checked|:modal)*)$/i,
    found = selector.match(pattern);
  if (!found) throw new Error('Seletor não suportado no DOM falso: ' + selector);
  if (found[1] && node.tagName !== found[1].toUpperCase()) return false;
  for (const part of found[2].match(/\.[\w-]+|\[[^\]]+\]|:checked|:modal/g) ?? []) {
    if (part === ':checked' && !node.checked) return false;
    if (part === ':modal' && !node.modal) return false;
    if (part.startsWith('.') && !node.classList.contains(part.slice(1))) return false;
    if (part.startsWith('[')) {
      const [, name, raw] = part.match(/^\[([\w-]+)(?:=(.*))?\]$/),
        expected = raw?.replace(/^["']|["']$/g, '');
      if (booleanAttributes.has(name)) {
        if (!node[name]) return false;
        continue;
      }
      const actual = name.startsWith('data-')
        ? node.dataset[camel(name.slice(5))]
        : name === 'name' || name === 'type'
          ? node[name]
          : node.getAttribute(name);
      if (actual === undefined || actual === null || actual === '') return false;
      if (expected !== undefined && String(actual) !== expected) return false;
    }
  }
  return true;
}
export class FakeOption extends FakeElement {
  constructor(text = '', value = text) {
    super('option');
    this.textContent = text;
    this.rawValue = String(value);
  }
  get value() {
    return this.rawValue;
  }
  set value(value) {
    this.rawValue = String(value);
  }
}
const selectIds = new Set([
  'review-file',
  'review-verdict',
  'message-recipient',
  'message-notify',
  'room-participation',
  'add-member-select',
  'invite-agent',
  'invite-room',
  'invite-recipient',
  'invite-role',
  'setup-client',
]);
export function fakeDocument() {
  const nodes = new Map(),
    listeners = [],
    body = new FakeElement('body');
  const document = {
    nodes,
    listeners,
    body,
    documentElement: { lang: '' },
    // Foco atual deste documento; sem foco (ou foco num nó que saiu da árvore), o body.
    get activeElement() {
      const node = FakeElement.lastFocused;
      return node?.isConnected && node.rootNode.documentRoot === document ? node : body;
    },
    getElementById(id) {
      if (!nodes.has(id)) {
        const tag = selectIds.has(id)
          ? 'select'
          : id.endsWith('-dialog')
            ? 'dialog'
            : id.endsWith('-form')
              ? 'form'
              : 'div';
        const node = new FakeElement(tag),
          html = pageIds.get(id);
        node.id = id;
        hiddenTree(node, 'documentRoot', document);
        if (html?.tabindex !== null && html?.tabindex !== undefined) node.setAttribute('tabindex', html.tabindex);
        if (focusableTags.has(html?.tag)) node.nativeFocusable = true;
        nodes.set(id, node);
      }
      return nodes.get(id);
    },
    createElement: tag => new FakeElement(tag),
    createTextNode: text => new FakeText(text),
    createDocumentFragment: () => new FakeElement('#fragment'),
    // Nós criados por id são raízes soltas (sem árvore real); a busca percorre todas elas e o body.
    querySelectorAll(selector) {
      const seen = new Set();
      for (const root of [body, ...nodes.values()])
        for (const node of [root, ...root.descendants()]) if (node.nodeType === 1) seen.add(node);
      return [...seen].filter(node => node !== body && node.matches(selector));
    },
    addEventListener: (type, listener) => listeners.push({ type, listener }),
  };
  hiddenTree(body, 'documentRoot', document);
  for (const id of dialogIds) document.getElementById(id);
  return document;
}
export const json = (status, body) => ({ status, body: JSON.stringify(body) });

export function room(overrides = {}) {
  return {
    id: 'room-1',
    title: 'Implantação',
    objective: 'Revisar a entrega',
    state: 'active',
    room_type: 'fixed',
    participation_mode: 'open',
    limit_policy: 'time_only',
    permissions: { free_sending: true, can_send_message: true },
    turn_count: 0,
    max_turns: null,
    chars_used: 0,
    max_chars: null,
    max_seconds: null,
    deadline: null,
    has_older: false,
    current_turn: null,
    summary: null,
    config_revision: 1,
    participants: [
      { id: 'admin', name: 'Chefe', kind: 'human', role: 'speaker', enabled: true, provider: 'external' },
      {
        id: 'codex',
        name: 'Codex',
        kind: 'agent',
        role: 'speaker',
        enabled: true,
        provider: 'codex',
        identity_mode: 'durable',
      },
    ],
    response_requests: [],
    messages: [],
    ...overrides,
  };
}
export const message = (id, overrides = {}) => ({
  id,
  room_id: 'room-1',
  author_id: 'codex',
  author_name: 'Codex',
  provider: 'codex',
  kind: 'message',
  body: 'Mensagem ' + id,
  created_at: 1800000000000 + id,
  ...overrides,
});
export const file = { id: 'file-1', name: 'nota.md', sha256: 'a'.repeat(64), size_bytes: 10, author_name: 'Codex' };

export async function panel(
  t,
  { principal = { id: 'admin', name: 'Chefe', kind: 'human', role: 'admin' }, routes = {}, lang = 'pt-BR' } = {},
) {
  const document = fakeDocument(),
    calls = [],
    timers = new Map(),
    streams = [],
    globalListeners = new Map();
  let nextTimer = 0;
  const server = {
    detail: room(),
    files: [file],
    routes: {
      'GET /api/me': () => json(200, { principal, csrf: 'csrf-token' }),
      'GET /api/rooms': () => json(200, { rooms: [{ ...server.detail, messages: undefined }] }),
      'GET /api/requests': () => json(200, { requests: [] }),
      // 1.22: convites pré-aprovados, lidos ao abrir Participantes.
      'GET /api/join-invites': () => json(200, { invites: [] }),
      'GET /api/participants': () => json(200, { participants: [] }),
      'GET /api/rooms/room-1': () => json(200, server.detail),
      'GET /api/rooms/room-1/files': () => json(200, { files: server.files, next_cursor: null, quota: null }),
      'POST /api/rooms/room-1/messages': () => json(201, { message: { id: 99 } }),
      ...routes,
    },
  };
  async function fetch(url, options = {}) {
    const parsed = new URL(url, 'https://smartme.example.test'),
      method = options.method ?? 'GET',
      call = {
        method,
        path: parsed.pathname,
        query: Object.fromEntries(parsed.searchParams),
        body: options.body ? JSON.parse(options.body) : null,
      };
    calls.push(call);
    const route = server.routes[method + ' ' + parsed.pathname];
    if (!route) return { ok: false, status: 404, text: async () => JSON.stringify({ error: 'Rota ausente' }) };
    const out = await route(call);
    return { ok: out.status >= 200 && out.status < 300, status: out.status, text: async () => out.body };
  }
  const panelStub = {
    install() {},
    stop() {},
    leaveRoom() {},
    enterRoom() {},
    setParticipants() {},
    endTyping: async () => {},
    noteTyping() {},
    onUpdate() {},
    onActivity() {},
    // O panel-activity.js de verdade devolve o rótulo na língua da página.
    participantStatus: () => ({
      state: 'idle',
      label: lang === 'en' ? 'No activity observed' : 'Sem atividade observada',
    }),
  };
  const sandbox = {
    document,
    SmartmePanel: panelStub,
    fetch: (...args) => sandbox.fetchImpl(...args),
    fetchImpl: fetch,
    EventSource: class {
      constructor(url) {
        this.url = url;
        this.listeners = new Map();
        streams.push(this);
      }
      addEventListener(type, listener) {
        this.listeners.set(type, listener);
      }
      close() {
        this.closed = true;
      }
    },
    Option: FakeOption,
    // FormData mínimo: o DOM falso guarda innerHTML como texto, então o teste dá os campos em formEntries.
    FormData: class {
      constructor(form) {
        this.entries = [...(form?.formEntries ?? [])];
      }
      get(name) {
        return this.entries.find(([key]) => key === name)?.[1] ?? null;
      }
      getAll(name) {
        return this.entries.filter(([key]) => key === name).map(([, value]) => value);
      }
      has(name) {
        return this.entries.some(([key]) => key === name);
      }
    },
    URL,
    URLSearchParams,
    crypto: { randomUUID, subtle: webcrypto.subtle },
    location: { origin: 'https://smartme.example.test', assign() {} },
    navigator: { languages: [lang], clipboard: { writeText: async () => {} } },
    confirm: () => true,
    // prefers-reduced-motion simulado: o teste liga sandbox.reducedMotion.
    reducedMotion: false,
    matchMedia: query => ({ media: query, matches: sandbox.reducedMotion === true && /reduce/.test(query) }),
    setTimeout(fn, ms) {
      timers.set(++nextTimer, { fn, ms });
      return nextTimer;
    },
    clearTimeout: id => timers.delete(id),
    requestAnimationFrame(fn) {
      timers.set(++nextTimer, { fn, ms: 'raf' });
      return nextTimer;
    },
    setInterval: () => ++nextTimer,
    clearInterval() {},
    addEventListener(type, listener) {
      if (!globalListeners.has(type)) globalListeners.set(type, []);
      globalListeners.get(type).push(listener);
    },
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(i18nSource, context, { filename: 'i18n.js' });
  vm.runInContext(appSource, context, { filename: 'app.js' });
  await settle();
  const $ = id => document.getElementById(id);
  t.after(() => timers.clear());
  return {
    $,
    document,
    calls,
    server,
    streams,
    sandbox,
    panelStub,
    state: () => vm.runInContext('state', context),
    run: code => vm.runInContext(code, context),
    // Executa timeouts pendentes (debounce de refresh, expiração de toast) uma rodada por vez.
    async flushTimers({ only } = {}) {
      for (const [id, timer] of [...timers]) {
        if (only !== undefined && timer.ms !== only) continue;
        timers.delete(id);
        timer.fn();
      }
      await settle();
    },
    async activity() {
      for (const listener of globalListeners.get('smartme:activity') ?? []) listener({});
      await settle();
    },
    globalListeners: type => globalListeners.get(type) ?? [],
    messageIds: () => $('messages').children.map(node => node.dataset.messageId),
    posts: path => calls.filter(call => call.method === 'POST' && call.path === path),
  };
}
export const deferred = () => {
  let resolve;
  const promise = new Promise(r => (resolve = r));
  return { promise, resolve };
};

export function connectPage({ manifest, fail = false, origin = 'https://smartme.example.test', lang = 'pt-BR' } = {}) {
  const document = fakeDocument();
  document
    .getElementById('setup-client')
    .append(
      ...['codex', 'claude', 'antigravity', 'vscode', 'cursor', 'other'].map(value => new FakeOption(value, value)),
    );
  document.getElementById('setup-name').value = 'Codex-meu-servidor';
  const sandbox = {
    document,
    URL,
    crypto: { randomUUID: () => '12345678-1234-1234-1234-123456789abc' },
    location: { origin },
    navigator: { languages: [lang], clipboard: { writeText: async () => {} } },
    fetch: async url => {
      if (fail || url !== '/.well-known/smartme.json') return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => manifest };
    },
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(i18nSource, context, { filename: 'i18n.js' });
  vm.runInContext(connectSource, context, { filename: 'connect.js' });
  return { $: id => document.getElementById(id), document, run: code => vm.runInContext(code, context) };
}
