// ── panel/contacts.js

const canContact = () => state.me?.role === 'admin' || state.me?.can_contact === true;
const participantName = id =>
  id === state.me?.id
    ? state.me.name
    : (state.contacts.find(p => p.id === id)?.name ??
      state.participants.find(p => p.id === id)?.name ??
      t('contacts.participantFallback', { id: String(id).slice(0, 8) }));
function clearDirectConversation() {
  state.directPeer = null;
  state.directMessages = [];
  state.directAfter = 0;
  state.directAttempt = null;
  state.directRevision++;
  $('direct-messages').innerHTML = '';
  $('direct-peer-title').textContent = t('contacts.choosePeer');
  $('direct-body').value = '';
  $('direct-body').disabled = true;
  $('send-direct').disabled = true;
  $('direct-more').hidden = true;
}
function setContactPermission() {
  $('direct-enabled').hidden = !canContact();
  $('direct-unavailable').hidden = canContact();
  if (!canContact()) {
    state.contacts = [];
    clearDirectConversation();
    $('direct-peers').innerHTML = '';
  }
}
function selectContactTab(tab) {
  state.contactTab = tab;
  for (const button of document.querySelectorAll('[data-contact-tab]')) {
    const selected = button.dataset.contactTab === tab;
    button.classList.toggle('active', selected);
    button.setAttribute('aria-selected', String(selected));
  }
  $('direct-section').hidden = tab !== 'direct';
  $('invitations-section').hidden = tab !== 'invitations';
}
function renderContacts() {
  $('direct-peers').innerHTML =
    state.contacts
      .map(
        p =>
          `<button class="direct-peer ${p.id === state.directPeer ? 'active' : ''}" type="button" data-direct-peer="${esc(p.id)}">${avatar(p)}<span>${esc(p.name)}<small>${esc(p.kind === 'human' ? t('contacts.person') : p.provider)}</small></span></button>`,
      )
      .join('') || '<p class="muted small">' + esc(t('contacts.noContacts')) + '</p>';
}
async function loadContactDirectory() {
  if (!canContact()) {
    setContactPermission();
    return;
  }
  const userId = state.me.id;
  try {
    const out = await api('/direct/contacts');
    if (state.me?.id !== userId) return;
    state.contacts = out.contacts;
    if (state.directPeer && !state.contacts.some(p => p.id === state.directPeer)) clearDirectConversation();
    renderContacts();
  } catch (error) {
    if (error.status !== 403) throw error;
    if (state.me?.id !== userId) return;
    state.me.can_contact = false;
    setContactPermission();
  }
}
function renderDirectMessages() {
  const peer = state.contacts.find(p => p.id === state.directPeer);
  $('direct-peer-title').textContent = peer?.name ?? t('contacts.choosePeer');
  $('direct-messages').innerHTML =
    state.directMessages
      .map(
        m =>
          `<article class="direct-message ${m.author_id === state.me.id ? 'mine' : ''}" data-direct-message-id="${m.id}"><small>${esc(m.author_id === state.me.id ? t('contacts.you') : (peer?.name ?? participantName(m.author_id)))} · ${esc(new Date(m.created_at).toLocaleString(uiLang))}</small><p></p>${redactionNoteHtml(m)}</article>`,
      )
      .join('') || '<p class="muted small">' + esc(t('contacts.noDirectMessages')) + '</p>';
  for (const message of state.directMessages)
    renderMessageText($('direct-messages').querySelector(`[data-direct-message-id="${message.id}"]>p`), message.body);
}
async function loadDirectMessages({ reset = false } = {}) {
  if (!canContact() || !state.directPeer) return;
  const peerId = state.directPeer,
    userId = state.me.id,
    revision = state.directRevision;
  const after = reset ? 0 : state.directAfter;
  try {
    const out = await api(
      '/direct/messages?' + new URLSearchParams({ peer_id: peerId, after_id: String(after), limit: '50' }),
    );
    if (state.me?.id !== userId || state.directPeer !== peerId || state.directRevision !== revision) return;
    const merged = new Map([...(reset ? [] : state.directMessages), ...out.messages].map(m => [m.id, m]));
    state.directMessages = [...merged.values()].sort((a, b) => a.id - b.id);
    state.directAfter = Math.max(reset ? 0 : state.directAfter, out.after_id);
    const scroller = $('direct-messages'),
      nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
    renderDirectMessages();
    $('direct-more').hidden = out.messages.length < 50;
    if (reset || nearBottom) scroller.scrollTop = scroller.scrollHeight;
  } catch (error) {
    if (![403, 404].includes(error.status)) throw error;
    clearDirectConversation();
    await loadContactDirectory();
    toast(t('contacts.noLongerAuthorized'));
  }
}
async function chooseDirectPeer(id) {
  if (!state.contacts.some(p => p.id === id)) return;
  clearDirectConversation();
  state.directPeer = id;
  renderContacts();
  $('direct-body').disabled = false;
  $('send-direct').disabled = false;
  await loadDirectMessages({ reset: true });
}
const invitationLabels = {
  pending: t('contacts.invitation.pending'),
  accepted: t('contacts.invitation.accepted'),
  declined: t('contacts.invitation.declined'),
  cancelled: t('contacts.invitation.cancelled'),
  expired: t('contacts.invitation.expired'),
};
function renderInvitations() {
  $('room-invitations').innerHTML =
    state.invitations
      .map(invitation => {
        const incoming = invitation.recipient_id === state.me.id,
          pending = invitation.state === 'pending';
        const role = invitation.state === 'accepted' ? (invitation.granted_role ?? invitation.role) : invitation.role;
        const partyName = incoming
          ? (invitation.inviter_name ?? participantName(invitation.inviter_id))
          : (invitation.recipient_name ?? participantName(invitation.recipient_id));
        return `<article class="room-invitation" data-invitation="${esc(invitation.id)}"><div class="invitation-heading"><h3>${esc(invitation.room_title || t('contacts.invitation.untitled'))}</h3><span class="invitation-state" data-state="${esc(invitation.state)}">${esc(invitationLabels[invitation.state] ?? invitation.state)}</span></div><p>${esc(incoming ? t('contacts.invitation.from', { name: partyName }) : t('contacts.invitation.to', { name: partyName }))}<br>${esc(invitation.state === 'accepted' ? t('contacts.invitation.grantedRole', { role: roleName(role, role) }) : t('contacts.invitation.plannedRole', { role: roleName(role, role) }))}${pending ? '<br>' + esc(t('contacts.invitation.validUntil', { time: new Date(invitation.expires_at).toLocaleString(uiLang) })) : ''}</p>${invitation.state === 'accepted' && invitation.membership_changed === false ? '<p>' + esc(t('contacts.invitation.membershipKept')) + '</p>' : ''}${invitation.note ? '<p>' + esc(invitation.note) + '</p>' : ''}${pending ? `<div class="invitation-actions">${incoming ? `<button class="button primary" type="button" data-invitation-decision="accept" data-invitation-id="${esc(invitation.id)}">${esc(t('contacts.invitation.accept'))}</button><button class="button subtle" type="button" data-invitation-decision="decline" data-invitation-id="${esc(invitation.id)}">${esc(t('contacts.invitation.decline'))}</button>` : invitation.inviter_id === state.me.id ? `<button class="button subtle" type="button" data-invitation-decision="cancel" data-invitation-id="${esc(invitation.id)}">${esc(t('contacts.invitation.cancel'))}</button>` : ''}</div>` : ''}</article>`;
      })
      .join('') || '<p class="muted small">' + esc(t('contacts.invitation.none')) + '</p>';
}
async function loadInvitations() {
  const userId = state.me?.id,
    out = await api('/invitations');
  if (state.me?.id !== userId) return;
  state.invitations = out.invitations;
  $('invitations-more').hidden = !out.has_more;
  renderInvitations();
}
function updateInvitationRole() {
  const recipient = state.participants.find(p => p.id === $('invite-recipient').value);
  $('invite-role').disabled = recipient?.kind === 'human';
  if (recipient?.kind === 'human') $('invite-role').value = 'observer';
}
function prepareInvitationForm() {
  const allowed = state.me?.role === 'admin';
  $('invite-compose').hidden = !allowed;
  if (!allowed) return;
  $('invite-room').innerHTML = state.rooms
    .filter(r => ['active', 'waiting'].includes(r.state))
    .map(r => `<option value="${esc(r.id)}">${esc(r.title)}</option>`)
    .join('');
  $('invite-recipient').innerHTML = state.participants
    .filter(p => p.enabled && p.id !== state.me.id)
    .map(
      p =>
        `<option value="${esc(p.id)}">${esc(p.name)}${p.kind === 'human' ? ' · ' + esc(roleLabel('observer')) : ''}</option>`,
    )
    .join('');
  $('invitation-form').querySelector('[type=submit]').disabled =
    !$('invite-room').options.length || !$('invite-recipient').options.length;
  updateInvitationRole();
}
async function openContacts() {
  const userId = state.me?.id,
    me = await api('/me');
  if (state.me?.id !== userId) return;
  state.me = me.principal;
  state.csrf = me.csrf;
  setContactPermission();
  if (state.me.role === 'admin') await loadParticipants();
  await loadContactDirectory();
  await loadInvitations();
  prepareInvitationForm();
  selectContactTab(canContact() ? state.contactTab : 'invitations');
  $('contacts-dialog').showModal();
  if (canContact() && state.directPeer) await loadDirectMessages({ reset: true });
}
let contactsRefreshing = false;
setInterval(async () => {
  if (contactsRefreshing || !state.me || !$('contacts-dialog').open) return;
  contactsRefreshing = true;
  try {
    const userId = state.me.id,
      me = await api('/me');
    if (state.me?.id !== userId) return;
    state.me = me.principal;
    state.csrf = me.csrf;
    setContactPermission();
    await loadContactDirectory();
    await loadInvitations();
    if (state.contactTab === 'direct') await loadDirectMessages();
  } catch {
    // Atualização periódica do diálogo aberto: falhas transitórias são retomadas na próxima volta.
  } finally {
    contactsRefreshing = false;
  }
}, 5000);

const auditPairKey = pair => JSON.stringify([pair.participant_a.id, pair.participant_b.id]);
function renderAuditPairs() {
  $('audit-pairs').innerHTML =
    state.auditThreads
      .map(
        pair =>
          `<button class="direct-peer ${state.auditPair && auditPairKey(state.auditPair) === auditPairKey(pair) ? 'active' : ''}" type="button" data-audit-a="${esc(pair.participant_a.id)}" data-audit-b="${esc(pair.participant_b.id)}"><span>${esc(pair.participant_a.name)} ↔ ${esc(pair.participant_b.name)}<small>${esc(t('contacts.audit.messageCount', { count: pair.message_count }))} · ${esc(new Date(pair.last_message_at).toLocaleString(uiLang))}${!pair.participant_a.enabled || !pair.participant_b.enabled ? ' · ' + esc(t('contacts.audit.revoked')) : ''}</small></span></button>`,
      )
      .join('') || '<p class="muted small">' + esc(t('contacts.audit.noThreads')) + '</p>';
}
async function loadAuditThreads({ reset = false } = {}) {
  if (state.me?.role !== 'admin') return;
  const userId = state.me.id,
    query = new URLSearchParams({ limit: '50' });
  if (!reset && state.auditBefore !== null) query.set('before_id', String(state.auditBefore));
  const out = await api('/audit/direct/threads?' + query);
  if (state.me?.id !== userId) return;
  const merged = new Map(
    [...(reset ? [] : state.auditThreads), ...out.threads].map(pair => [auditPairKey(pair), pair]),
  );
  state.auditThreads = [...merged.values()].sort((a, b) => b.last_message_id - a.last_message_id);
  state.auditBefore = out.next_before_id ?? null;
  $('audit-more-pairs').hidden = !out.has_more;
  renderAuditPairs();
}
async function loadAuditMessages({ reset = false } = {}) {
  if (state.me?.role !== 'admin' || !state.auditPair) return;
  const pair = state.auditPair,
    key = auditPairKey(pair),
    userId = state.me.id;
  const out = await api(
    '/audit/direct/messages?' +
      new URLSearchParams({
        participant_a: pair.participant_a.id,
        participant_b: pair.participant_b.id,
        after_id: String(reset ? 0 : state.auditAfter),
        limit: '50',
      }),
  );
  if (state.me?.id !== userId || !state.auditPair || auditPairKey(state.auditPair) !== key) return;
  const merged = new Map(
    [...(reset ? [] : state.auditMessages), ...out.messages].map(message => [message.id, message]),
  );
  state.auditMessages = [...merged.values()].sort((a, b) => a.id - b.id);
  state.auditAfter = Math.max(reset ? 0 : state.auditAfter, out.after_id);
  $('audit-thread-title').textContent = out.participant_a.name + ' ↔ ' + out.participant_b.name;
  $('audit-messages').innerHTML =
    state.auditMessages
      .map(
        message =>
          `<article class="direct-message" data-audit-message-id="${message.id}"><small>${esc(message.author_id === out.participant_a.id ? out.participant_a.name : out.participant_b.name)} · ${esc(new Date(message.created_at).toLocaleString(uiLang))}</small><p></p>${redactionNoteHtml(message)}<button type="button" class="message-redact-button" data-redact-direct="${Number(message.id)}">${esc(t('contacts.audit.redact'))}</button></article>`,
      )
      .join('') || '<p class="muted small">' + esc(t('contacts.audit.noMessages')) + '</p>';
  for (const message of state.auditMessages)
    renderMessageText($('audit-messages').querySelector(`[data-audit-message-id="${message.id}"]>p`), message.body);
  $('audit-more-messages').hidden = out.messages.length < 50;
}
async function openAudit() {
  const userId = state.me?.id,
    me = await api('/me');
  if (state.me?.id !== userId) return;
  state.me = me.principal;
  state.csrf = me.csrf;
  if (state.me.role !== 'admin' || state.me.kind !== 'human') throw new Error(t('contacts.audit.adminOnly'));
  await loadAuditThreads({ reset: true });
  if (state.auditPair) await loadAuditMessages({ reset: true });
  $('audit-dialog').showModal();
}
