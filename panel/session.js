// ── panel/session.js
function showLogin() {
  SmartmePanel.stop();
  state.events?.close();
  state.events = null;
  state.me = null;
  state.csrf = null;
  state.rooms = [];
  state.participants = [];
  state.requests = [];
  closeJoinPrompt();
  state.joinDismissed.clear();
  state.selected = null;
  state.messages = [];
  state.hasOlder = null;
  state.roomsSeq++;
  state.roomLoadSeq++;
  state.roomTarget = null;
  state.roomApplied = null;
  state.statusRevision++;
  state.contacts = [];
  state.invitations = [];
  state.inviteAttempt = null;
  state.invitationAttempts.clear();
  state.auditThreads = [];
  state.auditBefore = null;
  state.auditPair = null;
  state.auditMessages = [];
  state.auditAfter = 0;
  for (const log of Object.values(state.auditLogs)) Object.assign(log, auditLogState(), { revision: log.revision + 1 });
  state.connectionFocus = null;
  state.connectionItems = [];
  state.connectionRequests = [];
  resetRoomInvite();
  state.roomFiles = [];
  state.roomFilesCursor = null;
  state.roomFilesQuota = null;
  state.filesRevision++;
  state.filesLoading = false;
  state.filesAvailable = null;
  state.filesStaleRoom = null;
  state.fileUpload = null;
  state.fileTextId = null;
  state.fileTextCursor = null;
  participantListHtml = null;
  statusText = null;
  $('file-upload-form').reset();
  $('room-files-list').innerHTML = '';
  $('room-files-quota').textContent = '';
  $('room-files-status').textContent = '';
  $('file-text-content').textContent = '';
  $('file-upload-status').textContent = '';
  resetRoomComposer();
  clearDirectConversation();
  for (const id of [
    'audit-pairs',
    'audit-messages',
    'direct-peers',
    'room-invitations',
    'global-participants',
    'connection-requests',
    'connection-request-list',
    'connection-list',
    'admin-audit-actions-list',
    'admin-audit-access-list',
    'messages',
    'participant-list',
    'status-details',
    'route-details',
  ])
    $(id).innerHTML = '';
  $('invite-note').value = '';
  document.querySelectorAll('dialog[open]').forEach(d => d.close());
  $('secret-value').value = '';
  $('app-view').hidden = true;
  $('login-view').hidden = false;
}
function showApp() {
  presenceStale = true;
  $('show-revoked').checked = false;
  $('login-view').hidden = true;
  $('app-view').hidden = false;
  const admin = state.me.role === 'admin';
  document.querySelectorAll('.admin-only').forEach(e => (e.hidden = !admin));
  document.querySelectorAll('.observer-only').forEach(e => (e.hidden = admin));
  $('user-name').textContent = state.me.name;
  $('user-avatar').textContent = state.me.name.slice(0, 1).toUpperCase();
  $('user-role').textContent = admin ? t('session.role.admin') : t('session.role.observer');
  SmartmePanel.install({ csrf: () => state.csrf, me: () => state.me });
  connectEvents();
  primeDeliveryBadge();
}
// 1.19: presença dos agentes a reler no próximo refresh (aviso participants do servidor ou canal reaberto).
let presenceStale = true;
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => refresh().catch(e => toastError(e.message)), 300);
}
// Eventos de arquivo ou mensagem da sala aberta pedem um catálogo novo no próximo refresh.
function noteRoomEvent(event) {
  let data;
  try {
    data = JSON.parse(event.data);
  } catch {
    return;
  }
  if (data?.type === 'participants') presenceStale = true;
  if (data?.room_id && data.room_id === state.selected?.id && ['files', 'message'].includes(data.type))
    state.filesStaleRoom = data.room_id;
  // Remoção de trecho (1.16): uma mensagem já carregada mudou; o refresh relê a página mais recente.
  if (data?.room_id && data.room_id === state.selected?.id && data.type === 'message_redacted') dropLoadedMessages();
}
function connectEvents() {
  state.events?.close();
  const stream = new EventSource('/api/events');
  let lost = false;
  state.events = stream;
  stream.onopen = () => {
    if (state.events !== stream) return;
    $('connection').classList.remove('offline');
    $('connection').lastElementChild.textContent = t('session.events.connected');
    if (!lost) return;
    // Após uma queda, releia salas e arquivos: nem tudo que mudou chega como evento (ex.: servidor reiniciado).
    lost = false;
    presenceStale = true;
    if (state.selected) state.filesStaleRoom = state.selected.id;
    scheduleRefresh();
  };
  stream.onerror = () => {
    if (state.events !== stream) return;
    lost = true;
    $('connection').classList.add('offline');
    $('connection').lastElementChild.textContent = t('session.events.reconnecting');
  };
  stream.addEventListener('update', event => {
    if (state.events !== stream) return;
    SmartmePanel.onUpdate(event);
    noteRoomEvent(event);
    scheduleRefresh();
  });
  stream.addEventListener('activity', event => {
    if (state.events === stream) SmartmePanel.onActivity(event);
  });
}
async function refresh() {
  // 1.19: o Chefe relê a presença dos agentes antes da sala quando o servidor avisou (participants: o canal
  // de um agente abriu ou fechou), depois de uma queda do canal do painel e no primeiro refresh da sessão.
  if (presenceStale && state.me?.role === 'admin' && state.selected) {
    presenceStale = false;
    await loadParticipants().catch(() => {});
  }
  await loadRooms();
  if (state.selected) {
    const roomId = state.selected.id;
    await loadRoom(roomId);
    if (state.filesStaleRoom === roomId && state.selected?.id === roomId) {
      state.filesStaleRoom = null;
      if (state.filesAvailable !== false) await loadRoomFiles(roomId, { reset: true });
    }
  }
  if ($('participants-dialog').open) await loadParticipants();
}
async function loadRooms() {
  const seq = ++state.roomsSeq,
    userId = state.me?.id,
    out = await api('/rooms');
  // Uma resposta antiga não sobrescreve uma lista pedida depois.
  if (seq !== state.roomsSeq || state.me?.id !== userId) return;
  state.rooms = out.rooms;
  renderRoomList();
  if (state.me?.role === 'admin') await loadRequests();
}
async function loadRequests() {
  try {
    state.requests = (await api('/requests')).requests;
    state.joinAvailable = true;
  } catch (error) {
    if (error.status !== 404) throw error;
    state.requests = [];
    state.joinAvailable = false;
  }
  setConnectionSupport();
  $('pending-count').textContent = String(state.requests.length);
  $('pending-count').hidden = !state.requests.length;
  renderRequests();
  promptJoinRequest();
}
function setConnectionSupport() {
  document.querySelectorAll('.connection-feature,.server-editor').forEach(e => {
    e.hidden = !state.joinAvailable;
    for (const input of e.querySelectorAll('input,button')) input.disabled = !state.joinAvailable;
  });
}
// Formulário de um pedido de entrada: a lista "Conexões pendentes" e o popup do pedido novo (1.16.2) usam o mesmo.
function requestFormHtml(r) {
  return `<form class="connection-request" data-request="${esc(r.id)}"><div class="request-heading"><div><strong>${esc(r.name)}</strong><small>${esc(declaredProvider(r.provider))} · ${esc(declaredValue(r.client_kind))}</small></div><span class="request-code">${esc(r.verification_code)}</span></div><p class="muted small">${esc(t('session.request.server', { name: r.server_name || t('session.request.notInformed') }))}<br>${esc(t('session.request.declaredIp', { ip: r.server_ip || t('session.request.notInformed') }))}<br>${esc(t('session.request.connectionIp', { ip: r.connected_ip || t('session.request.unavailable') }))}</p>${sessionHtml(r)}<label class="confirm-code"><input name="confirmed" type="checkbox" required> ${esc(t('session.request.confirmCode'))}</label><label>${esc(t('session.request.rooms'))}</label><div class="checkbox-list">${
    state.rooms
      .filter(room => !['closed', 'archived'].includes(room.state))
      .map(room => `<label><input type="checkbox" name="room" value="${esc(room.id)}">${esc(room.title)}</label>`)
      .join('') || '<p class="muted small">' + esc(t('session.request.noRooms')) + '</p>'
  }</div><label>${esc(t('session.request.role'))}<select name="role"><option value="observer">${esc(t('session.request.roleObserver'))}</option><option value="speaker">${esc(t('session.request.roleSpeaker'))}</option></select></label><p class="muted small">${esc(t('session.request.identityOnly'))}</p><div class="request-actions"><button class="button primary" type="submit">${esc(t('session.request.approve'))}</button><button class="button subtle" type="button" data-reject="${esc(r.id)}">${esc(t('session.request.reject'))}</button></div></form>`;
}
function renderRequests() {
  const drafts = new Map(
    [...$('connection-requests').querySelectorAll('form')].map(f => [f.dataset.request, new FormData(f)]),
  );
  $('connection-requests').innerHTML =
    state.requests.map(requestFormHtml).join('') || '<p class="muted small">' + esc(t('session.request.none')) + '</p>';
  for (const form of $('connection-requests').querySelectorAll('form')) {
    const draft = drafts.get(form.dataset.request);
    if (!draft) continue;
    form.elements.confirmed.checked = draft.has('confirmed');
    form.elements.role.value = draft.get('role');
    for (const box of form.querySelectorAll('[name=room]')) box.checked = draft.getAll('room').includes(box.value);
  }
}
// 1.19: cliente só MCP fica offline 10 min depois do último acesso, sem evento: o Chefe relê a presença a
// cada minuto com uma sala aberta e redesenha a lista se algo mudou.
setInterval(async () => {
  if (state.me?.role !== 'admin' || !state.selected || document.visibilityState === 'hidden') return;
  const before = state.participants.map(p => p.id + ':' + agentOnline(p.runtime)).join();
  try {
    await loadParticipants();
  } catch {
    return;
  }
  if (state.participants.map(p => p.id + ':' + agentOnline(p.runtime)).join() !== before) renderParticipantList();
}, 60000);
