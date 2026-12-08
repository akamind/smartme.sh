// ── panel/audit-log.js

const auditLogSpecs = {
  admin: { path: '/audit/admin', prefix: 'admin-audit-actions', html: adminAuditHtml },
  access: { path: '/audit/direct/access', prefix: 'admin-audit-access', html: directAccessAuditHtml },
};
const directAccessActions = {
  threads: t('audit-log.access.threads'),
  messages: t('audit-log.access.messages'),
};
const roomTitle = id =>
  state.rooms.find(room => room.id === id)?.title ?? t('audit-log.roomFallback', { id: String(id).slice(0, 8) });
// Detalhes vazios somem; objetos aparecem indentados (o CSS preserva as quebras).
function auditDetailText(details) {
  if (details === null || details === undefined) return '';
  if (typeof details === 'object' && !Object.keys(details).length) return '';
  const text = typeof details === 'string' ? details.trim() : JSON.stringify(details, null, 2);
  return text.length > 2000 ? text.slice(0, 2000) + '…' : text;
}
const adminAuditActions = {
  create_principal: t('audit-log.action.createPrincipal'),
  update_principal: t('audit-log.action.updatePrincipal'),
  rotate_token: t('audit-log.action.rotateToken'),
  approve_join: t('audit-log.action.approveJoin'),
  reject_join: t('audit-log.action.rejectJoin'),
  set_member: t('audit-log.action.setMember'),
  pause_room: t('audit-log.action.pauseRoom'),
  resume_room: t('audit-log.action.resumeRoom'),
  close_room: t('audit-log.action.closeRoom'),
  archive_room: t('audit-log.action.archiveRoom'),
  configure_room: t('audit-log.action.configureRoom'),
  create_room: t('audit-log.action.createRoom'),
  close_session: t('audit-log.action.closeSession'),
};
const auditTargets = {
  principal: { label: t('audit-log.target.principal'), name: participantName },
  room: { label: t('audit-log.target.room'), name: roomTitle },
  join_request: { label: t('audit-log.target.joinRequest'), name: id => String(id).slice(0, 8) },
};
function auditTarget(entry) {
  if (!entry.target_type && !entry.target_id) return '';
  // A sala já aparece em "sala:"; repetir como alvo só polui o registro.
  if (entry.target_type === 'room' && entry.target_id && entry.target_id === entry.room_id) return '';
  const known = auditTargets[entry.target_type],
    label = known?.label ?? entry.target_type ?? t('audit-log.target.unknown');
  if (!entry.target_id) return label;
  return label + ': ' + (known ? known.name(entry.target_id) : entry.target_id);
}
const auditEntryHtml = (id, title, meta, detail) =>
  `<article class="audit-entry" data-audit-entry="${esc(id)}"><strong>${esc(title)}</strong><small>${esc(meta)}</small>${detail ? `<p>${esc(detail)}</p>` : ''}</article>`;
function adminAuditHtml(entry) {
  const meta = [
    entry.actor_name || participantName(entry.actor_id),
    dateText(entry.created_at),
    auditTarget(entry),
    entry.room_id ? t('audit-log.meta.room', { room: roomTitle(entry.room_id) }) : '',
  ];
  return auditEntryHtml(
    entry.id,
    adminAuditActions[entry.action] ?? (entry.action || t('audit-log.action.unknown')),
    meta.filter(Boolean).join(' · '),
    auditDetailText(entry.details),
  );
}
// Cursor 0 é o início e MAX_SAFE_INTEGER é o sentinela de "mais recente": nenhum dos dois informa nada.
function directAccessRange(entry) {
  const cursor = Number(entry.cursor),
    limit = Number(entry.limit_count);
  return [
    Number.isSafeInteger(cursor) && cursor > 0 && cursor < Number.MAX_SAFE_INTEGER
      ? t('audit-log.range.from', { cursor })
      : '',
    Number.isSafeInteger(limit) && limit > 0
      ? entry.action === 'threads'
        ? t('audit-log.range.pairs', { count: limit })
        : t('audit-log.range.messages', { count: limit })
      : '',
  ];
}
function directAccessAuditHtml(entry) {
  const pair =
      entry.participant_a && entry.participant_b
        ? participantName(entry.participant_a) + ' ↔ ' + participantName(entry.participant_b)
        : '',
    meta = [
      entry.actor_name || participantName(entry.actor_id),
      dateText(entry.created_at),
      pair,
      ...directAccessRange(entry),
    ];
  return auditEntryHtml(
    entry.id,
    directAccessActions[entry.action] ?? entry.action ?? t('audit-log.access.unknown'),
    meta.filter(Boolean).join(' · '),
    '',
  );
}
function paintAuditLog(kind) {
  const log = state.auditLogs[kind],
    { prefix, html } = auditLogSpecs[kind],
    status = $(prefix + '-status');
  $(prefix).hidden = log.available === false;
  $(prefix + '-list').innerHTML =
    log.entries.map(html).join('') ||
    (log.loading || log.available !== true ? '' : '<p class="muted small">' + esc(t('audit-log.empty')) + '</p>');
  status.textContent = log.loading
    ? t('audit-log.loading')
    : log.error
      ? log.entries.length
        ? t('audit-log.errorKept', { error: log.error })
        : t('audit-log.error', { error: log.error })
      : log.available === true
        ? log.entries.length
          ? t('audit-log.loaded', { count: log.entries.length }) + (log.before === null ? ' ' + t('audit-log.end') : '')
          : ''
        : '';
  status.classList.toggle('error', !!log.error && !log.loading);
  syncAuditScroll($(prefix + '-list'));
  $(prefix + '-more').hidden = log.available !== true || log.before === null;
  $(prefix + '-more').disabled = log.loading;
  $('admin-audit-unavailable').hidden = Object.values(state.auditLogs).some(item => item.available !== false);
}
// A lista só entra na ordem de tabulação quando rola de fato (no celular ela não tem rolagem própria).
function syncAuditScroll(list) {
  if (list.scrollHeight > list.clientHeight + 1) list.setAttribute('tabindex', '0');
  else list.removeAttribute('tabindex');
}
// Erros ficam no próprio diálogo (estado da seção); 404 é backend antigo e esconde a seção.
async function loadAuditLog(kind, { reset = false } = {}) {
  const log = state.auditLogs[kind];
  if (state.me?.role !== 'admin' || (log.loading && !reset)) return;
  const userId = state.me.id,
    revision = ++log.revision,
    query = new URLSearchParams({ limit: '50' });
  if (!reset && log.before !== null) query.set('before_id', String(log.before));
  const current = () => state.me?.id === userId && log.revision === revision;
  log.loading = true;
  log.error = null;
  paintAuditLog(kind);
  try {
    const out = await api(auditLogSpecs[kind].path + '?' + query);
    if (!current()) return;
    const merged = new Map([...(reset ? [] : log.entries), ...(out.entries || [])].map(entry => [entry.id, entry]));
    log.entries = [...merged.values()].sort((a, b) => b.id - a.id);
    log.before = out.next_before_id ?? null;
    log.available = true;
  } catch (error) {
    if (!current()) return;
    if (error.status === 404) Object.assign(log, { entries: [], before: null, available: false });
    else log.error = error.message;
  } finally {
    if (current()) {
      log.loading = false;
      paintAuditLog(kind);
    }
  }
}
async function openAdminAudit() {
  if (state.me?.role !== 'admin' || state.me.kind !== 'human') throw new Error(t('audit-log.adminOnly'));
  // Abre já com "Carregando…"; os nomes chegam depois e repintam os registros.
  const loads = Object.keys(auditLogSpecs).map(kind => loadAuditLog(kind, { reset: true }));
  $('admin-audit-dialog').showModal();
  // Medir a rolagem só faz sentido com o diálogo aberto (antes disso, nada tem altura).
  for (const { prefix } of Object.values(auditLogSpecs)) syncAuditScroll($(prefix + '-list'));
  const participants = loadParticipants().then(
    () => Object.keys(auditLogSpecs).forEach(paintAuditLog),
    error => toastError(t('audit-log.namesUnavailable', { error: error.message })),
  );
  await Promise.all([...loads, participants]);
  if (Object.values(state.auditLogs).every(log => log.available === false)) {
    $('admin-audit-dialog').close();
    $('admin-audit').hidden = true;
    toast(t('audit-log.unsupported'));
  }
}
