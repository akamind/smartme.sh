// ── panel/ui.js
const avatar = p =>
  `<span class="avatar" data-provider="${esc(p.provider ?? '')}" aria-hidden="true">${esc(p.name?.slice(0, 2).toUpperCase() ?? '?')}</span>`;
const originLabel = p => [p.server_name, p.server_ip].filter(Boolean).join(' · ');
const sessionHtml = p =>
  p.session_id
    ? `<small class="server-origin">${esc(t('ui.origin.project', { path: p.project_path || t('ui.notInformed') }))}<br>${esc(t('ui.origin.session', { id: p.session_id }))}${p.profile_label ? '<br>' + esc(t('ui.origin.profile', { profile: p.profile_label })) : ''}</small>`
    : '';
const originHtml = p =>
  (originLabel(p) ? `<small class="server-origin">${esc(originLabel(p))}</small>` : '') + sessionHtml(p);
const signalTime = value =>
  Number.isSafeInteger(value) ? new Date(value).toLocaleString(uiLang) : t('ui.signal.none');
function transportStatusHtml(p) {
  const runtime = p.runtime;
  if (!runtime) return '<small>' + esc(t('ui.runtime.unknown')) + '</small>';
  const connected = runtime.sse?.connected === true,
    count = runtime.sse?.connections ?? 0;
  return `<span class="runtime-state" data-connected="${connected}"><span class="dot ${connected ? 'green' : ''}" aria-hidden="true"></span>${esc(connected ? t('ui.runtime.sseConnected') : t('ui.runtime.sseDisconnected'))}${connected && count > 1 ? ' · ' + esc(t('ui.runtime.connections', { count })) : ''}</span><small>${esc(t('ui.runtime.lastSignal', { time: signalTime(runtime.sse?.last_signal_at) }))}<br>${esc(t('ui.runtime.lastMcp', { time: signalTime(runtime.mcp_last_seen_at) }))}</small>`;
}
const runtimeHtml = p =>
  p.kind === 'agent'
    ? `<div class="transport-diagnostics" data-runtime="${esc(p.id)}">${transportStatusHtml(p)}</div>`
    : '';
// Datas vindas do servidor podem faltar ou chegar inválidas; toISOString lançaria RangeError.
function validDate(value) {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}
function dateText(value, options) {
  return validDate(value)?.toLocaleString(uiLang, options) ?? t('ui.date.unavailable');
}
let refreshTimer;
// Avisos simultâneos ficam empilhados; repetir o mesmo texto só renova o prazo. Erros ficam mais tempo.
const toasts = [];
function toast(message, { tone = 'info' } = {}) {
  const text = String(message ?? '').trim() || t('ui.toast.fallback'),
    repeated = toasts.findIndex(item => item.text === text);
  if (repeated >= 0) clearTimeout(toasts.splice(repeated, 1)[0].timer);
  const item = { text, tone };
  item.timer = setTimeout(
    () => {
      const index = toasts.indexOf(item);
      if (index >= 0) toasts.splice(index, 1);
      paintToasts();
    },
    tone === 'error' ? 12000 : 6000,
  );
  toasts.push(item);
  while (toasts.length > 4) clearTimeout(toasts.shift().timer);
  paintToasts();
}
const toastError = message => toast(message, { tone: 'error' });
function isModal(dialog) {
  try {
    return dialog.matches(':modal');
  } catch {
    // Navegador sem :modal: o painel só abre diálogos com showModal().
    return true;
  }
}
// Com um diálogo modal aberto, o resto da página fica inerte e atrás do ::backdrop:
// a região de avisos precisa morar no diálogo do topo para ser vista e anunciada.
function placeToasts() {
  const box = $('toast'),
    host = [...document.querySelectorAll('dialog[open]')].findLast(isModal) ?? document.body;
  if (box.parentNode !== host) host.append(box);
}
// Mantém os nós já exibidos: a região role=status (aria-relevant=additions) só anuncia o aviso novo.
// A região nunca é escondida; o CSS só oculta o visual quando está vazia.
function paintToasts() {
  placeToasts();
  const box = $('toast');
  for (const node of [...box.children]) if (!toasts.some(item => item.node === node)) node.remove();
  for (const item of toasts)
    if (!item.node) {
      item.node = element('p', '', item.text);
      if (item.tone === 'error') item.node.dataset.tone = 'error';
      box.append(item.node);
    }
}
// Um 502/504 do nginx chega em HTML: nunca deixe o JSON.parse virar a mensagem para o usuário.
async function readJsonBody(response) {
  const text = await response.text();
  if (!text.trim()) return { parsed: true, value: {} };
  try {
    return { parsed: true, value: JSON.parse(text) };
  } catch {
    return { parsed: false, value: null };
  }
}
function responseError(response, body) {
  const detail = typeof body?.error === 'string' && body.error.trim() ? body.error : null,
    status = response.status;
  const error = new Error(
    detail ??
      (response.ok
        ? t('ui.error.unexpectedFormat', { status })
        : status >= 500
          ? t('ui.error.unavailable', { status })
          : t('ui.error.refused', { status })),
  );
  error.status = status;
  // Código do catálogo (1.13): as ações do Chefe decidem pelo código, não pelo texto da recusa.
  error.code = typeof body?.code === 'string' ? body.code : null;
  return error;
}
async function api(path, { method = 'GET', data } = {}) {
  let res, body;
  try {
    res = await fetch('/api' + path, {
      method,
      headers: {
        ...(data ? { 'Content-Type': 'application/json' } : {}),
        ...(method !== 'GET' ? { 'X-CSRF-Token': state.csrf ?? '' } : {}),
        // 1.18: recusas e avisos do servidor na língua do painel.
        'Accept-Language': uiLang,
      },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    body = await readJsonBody(res);
  } catch (error) {
    throw new Error(t('ui.error.offline'), { cause: error });
  }
  if (res.ok && body.parsed) return body.value;
  if (res.status === 401 && path !== '/login') showLogin();
  throw responseError(res, body.value);
}
function guard(fn) {
  return async event => {
    try {
      await fn(event);
    } catch (error) {
      toastError(error.message);
    }
  };
}
// 1.19: agente online: canal de eventos (SSE) aberto nesta execução do servidor; sem canal nesta execução
// (cliente só MCP), acesso MCP há menos de 10 min. O canal que fechou (sessão do agente encerrada) é
// offline na hora. Os dados são o runtime de GET /api/participants, que só o Chefe recebe: sem eles, null.
const agentRecentMs = 10 * 60 * 1000;
function agentOnline(runtime, now = Date.now()) {
  if (!runtime) return null;
  const sse = runtime.sse,
    seen = runtime.mcp_last_seen_at;
  if (sse?.connected === true) return true;
  return (sse?.last_signal_at ?? null) === null && Number.isSafeInteger(seen) && now - seen < agentRecentMs;
}
function agentLastActivity(runtime) {
  const times = [runtime?.mcp_last_seen_at, runtime?.sse?.last_signal_at].filter(Number.isSafeInteger);
  return times.length ? Math.max(...times) : null;
}
const runtimeOf = id => state.participants.find(p => p.id === id)?.runtime ?? null;
