// ── panel/bindings.js

$('login-form').addEventListener('submit', async e => {
  e.preventDefault();
  const button = e.target.querySelector('button[type=submit]');
  button.disabled = true;
  $('login-error').textContent = '';
  try {
    const out = await api('/login', { method: 'POST', data: Object.fromEntries(new FormData(e.target)) });
    state.me = out.principal;
    state.csrf = out.csrf;
    e.target.reset();
    showApp();
    await loadRooms();
    const first = firstOpenRoom();
    if (first) await loadRoom(first.id, { reset: true });
  } catch (error) {
    $('login-error').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
$('logout').addEventListener(
  'click',
  guard(async () => {
    await api('/logout', { method: 'POST' });
    showLogin();
  }),
);
$('new-room').addEventListener('click', guard(newRoom));
$('empty-new').addEventListener('click', guard(newRoom));
$('room-search').addEventListener('input', renderRoomList);
document.querySelectorAll('[data-filter]').forEach(b =>
  b.addEventListener('click', () => {
    state.filter = b.dataset.filter;
    document.querySelectorAll('[data-filter]').forEach(x => x.classList.toggle('active', x === b));
    renderRoomList();
  }),
);
$('room-list').addEventListener(
  'click',
  guard(async e => {
    const button = e.target.closest('[data-room]');
    if (button) await loadRoom(button.dataset.room, { reset: true });
  }),
);
$('toggle-sidebar').addEventListener('click', () => $('sidebar').classList.toggle('open'));
document.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', () => b.closest('dialog').close()));
$('secret-dialog').addEventListener('close', () => ($('secret-value').value = ''));
$('room-form').elements.participation_mode.addEventListener('change', updateNewRoomLimits);
$('room-form').elements.room_type.addEventListener('change', updateNewRoomLimits);
$('room-form').addEventListener(
  'submit',
  guard(async e => {
    e.preventDefault();
    const f = new FormData(e.target),
      open = f.get('participation_mode') === 'open',
      fixed = f.get('room_type') === 'fixed';
    const data = {
      title: f.get('title'),
      objective: f.get('objective'),
      participation_mode: f.get('participation_mode'),
      limit_policy: open ? 'time_only' : 'bounded',
      participants: f.getAll('participant'),
      ...(open ? {} : { max_turns: Number(f.get('max_turns')) }),
      ...(fixed ? { room_type: 'fixed' } : { max_seconds: Number(f.get('minutes')) * 60 }),
    };
    const signature = JSON.stringify(data);
    if (state.createAttempt?.signature !== signature) state.createAttempt = { signature, key: crypto.randomUUID() };
    const out = await api('/rooms', { method: 'POST', data: { ...data, request_key: state.createAttempt.key } });
    state.createAttempt = null;
    $('room-dialog').close();
    e.target.reset();
    updateNewRoomLimits();
    state.filter = 'open';
    document.querySelectorAll('[data-filter]').forEach(b => b.classList.toggle('active', b.dataset.filter === 'open'));
    await loadRooms();
    await loadRoom(out.id, { reset: true });
    toast(t('bindings.roomCreated'));
  }),
);
$('message-form').addEventListener(
  'submit',
  guard(async e => {
    e.preventDefault();
    const raw = $('message-body').value,
      body = raw.trim(),
      roomId = state.selected?.id,
      userId = state.me?.id;
    if (!body || state.sending || !canSendRoom()) return;
    let data;
    if (isFreeRoom()) {
      const mentions = collectRoomMentions(raw, { strict: true }),
        requiresResponse = $('message-ask-response').checked,
        notify = $('message-notify').value;
      if (
        requiresResponse &&
        (!mentions.length ||
          mentions.some(id => {
            const p = mentionMembers().find(member => member.id === id);
            // 1.16 (B18): humano com fala também recebe pedido (sem prazo que vença).
            return !p || p.role !== 'speaker' || id === state.me.id;
          }))
      )
        throw new Error(t('bindings.replyNeedsSpeakers'));
      if (notify === 'mentioned' && !mentions.length) throw new Error(t('bindings.notifyNeedsMention'));
      data = {
        body,
        kind: requiresResponse ? 'question' : 'message',
        mentions,
        notify,
        requires_response: requiresResponse,
        ...(state.replyTo ? { reply_to: state.replyTo } : {}),
        ...respondWithinField(requiresResponse),
      };
    } else {
      const recipient = $('message-recipient').value;
      data = {
        body,
        kind: recipient ? 'question' : 'message',
        requires_response: !!recipient,
        ...(recipient ? { recipient_id: recipient } : {}),
      };
    }
    const review = artifactReviewPayload();
    if (review) data.artifact_review = review;
    const signature = JSON.stringify([roomId, data]);
    if (state.sendAttempt?.signature !== signature) state.sendAttempt = { signature, key: crypto.randomUUID() };
    state.sending = true;
    $('send-message').disabled = true;
    try {
      await api(`/rooms/${roomId}/messages`, { method: 'POST', data: { ...data, request_key: state.sendAttempt.key } });
      if (state.me?.id === userId && state.selected?.id === roomId) {
        SmartmePanel.endTyping('published');
        resetRoomComposer();
        state.sendAttempt = null;
        await refresh();
        $('message-scroll').scrollTop = $('message-scroll').scrollHeight;
      }
    } finally {
      state.sending = false;
      $('send-message').disabled = !canSendRoom();
    }
  }),
);
$('message-body').addEventListener('input', () => {
  applyMentionEdit($('message-body').value);
  renderMentionPreview();
  updateMentionSuggestions();
  if ($('message-body').value) SmartmePanel.noteTyping();
  else SmartmePanel.endTyping('silent');
});
$('message-body').addEventListener('click', updateMentionSuggestions);
$('message-body').addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    if (!$('send-message').disabled) $('message-form').requestSubmit();
    return;
  }
  if (!$('mention-list').hidden && ['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(e.key)) {
    e.preventDefault();
    if (e.key === 'Escape') return hideMentionList();
    if (e.key === 'Enter') return chooseMention(state.mentionIndex);
    state.mentionIndex =
      (state.mentionIndex + (e.key === 'ArrowDown' ? 1 : -1) + state.mentionCandidates.length) %
      state.mentionCandidates.length;
    renderMentionOptions();
  }
});
$('mention-list').addEventListener('mousedown', event => event.preventDefault());
$('mention-list').addEventListener('click', event => {
  const button = event.target.closest('[data-mention-index]');
  if (button) chooseMention(Number(button.dataset.mentionIndex));
});
document.addEventListener('click', event => {
  if (event.target !== $('message-body') && !event.target.closest('#mention-list')) hideMentionList();
});
$('message-notify').addEventListener('change', () => {
  const silent = $('message-notify').value === 'none';
  $('message-ask-response').disabled = silent;
  if (silent) $('message-ask-response').checked = false;
});
$('message-ask-response').addEventListener('change', () => {
  if (!$('mention-list').hidden) updateMentionSuggestions();
});
$('cancel-message-reply').addEventListener('click', () => {
  state.replyTo = null;
  $('message-reply-draft').hidden = true;
});
$('messages').addEventListener('click', event => {
  const button = event.target.closest('[data-reply-message]');
  if (button) setRoomReply(Number(button.dataset.replyMessage));
});
$('open-extension').addEventListener('click', guard(openExtensionDialog));
document
  .querySelectorAll('[data-open-extension]')
  .forEach(button => button.addEventListener('click', guard(openExtensionDialog)));
document.querySelectorAll('[data-extend-seconds]').forEach(button =>
  button.addEventListener(
    'click',
    guard(() => extendRoom(Number(button.dataset.extendSeconds))),
  ),
);
$('extension-form').addEventListener(
  'submit',
  guard(async event => {
    event.preventDefault();
    await extendRoom(Number(event.target.elements.minutes.value) * 60);
  }),
);
$('open-files').addEventListener('click', guard(openRoomFiles));
$('files-dialog').addEventListener('close', () => $('room-files-home').append($('room-files-panel')));
$('refresh-room-files').addEventListener(
  'click',
  guard(async () => {
    await loadRoomFiles(state.selected?.id, { reset: true });
  }),
);
$('more-room-files').addEventListener(
  'click',
  guard(async () => {
    await loadRoomFiles(state.selected?.id, { append: true });
  }),
);
$('room-file-input').addEventListener('change', () => {
  if (!state.filesUploading) state.fileUpload = null;
  renderRoomFileControls();
});
$('file-upload-form').addEventListener(
  'submit',
  guard(async event => {
    event.preventDefault();
    await sendRoomFile();
  }),
);
document.addEventListener(
  'click',
  guard(async event => {
    const button = event.target.closest('[data-file-text]');
    if (button) await readFileText(button.dataset.fileText);
  }),
);
$('file-text-next').addEventListener(
  'click',
  guard(async () => {
    if (state.fileTextId && state.fileTextCursor) await readFileText(state.fileTextId, state.fileTextCursor);
  }),
);
$('file-text-dialog').addEventListener('close', () => {
  state.fileTextId = null;
  state.fileTextCursor = null;
  $('file-text-content').textContent = '';
});
for (const [button, action] of [
  ['pause-room', 'pause'],
  ['close-room', 'close'],
  ['archive-room', 'archive'],
])
  $(button).addEventListener(
    'click',
    guard(async () => {
      const a = action === 'pause' && state.selected.state === 'paused' ? 'resume' : action;
      await api(`/rooms/${state.selected.id}/control`, {
        method: 'POST',
        data: { action: a, expected_revision: roomRevision(state.selected) },
      });
      await refresh();
    }),
  );
$('export-room').addEventListener('click', () => {
  if (state.selected) window.location.assign(`/api/rooms/${state.selected.id}/export`);
});
$('older-messages').addEventListener(
  'click',
  guard(async () => {
    await loadRoom(state.selected.id, { before: state.messages[0]?.id });
  }),
);
$('manage-participants').addEventListener(
  'click',
  guard(async () => {
    await loadParticipants();
    await loadRequests();
    $('participants-dialog').showModal();
    // Convites (1.22) não seguram a janela: uma falha só vira aviso.
    loadJoinInvites().catch(error => toastError(error.message));
  }),
);
$('manage-contacts').addEventListener('click', guard(openContacts));
$('p2p-audit').addEventListener('click', guard(openAudit));
$('audit-refresh').addEventListener(
  'click',
  guard(async () => {
    await loadAuditThreads({ reset: true });
    if (state.auditPair) await loadAuditMessages({ reset: true });
  }),
);
$('audit-more-pairs').addEventListener(
  'click',
  guard(() => loadAuditThreads()),
);
$('audit-more-messages').addEventListener(
  'click',
  guard(() => loadAuditMessages()),
);
$('audit-pairs').addEventListener(
  'click',
  guard(async event => {
    const button = event.target.closest('[data-audit-a]');
    if (!button) return;
    state.auditPair = state.auditThreads.find(
      pair => pair.participant_a.id === button.dataset.auditA && pair.participant_b.id === button.dataset.auditB,
    );
    state.auditMessages = [];
    state.auditAfter = 0;
    renderAuditPairs();
    await loadAuditMessages({ reset: true });
  }),
);
document
  .querySelectorAll('[data-contact-tab]')
  .forEach(button => button.addEventListener('click', () => selectContactTab(button.dataset.contactTab)));
$('direct-peers').addEventListener(
  'click',
  guard(async event => {
    const button = event.target.closest('[data-direct-peer]');
    if (button) await chooseDirectPeer(button.dataset.directPeer);
  }),
);
$('direct-more').addEventListener(
  'click',
  guard(() => loadDirectMessages()),
);
$('direct-form').addEventListener(
  'submit',
  guard(async event => {
    event.preventDefault();
    const body = $('direct-body').value.trim(),
      recipientId = state.directPeer,
      userId = state.me?.id;
    if (!body || !recipientId || !canContact()) return;
    const signature = JSON.stringify([recipientId, body]);
    if (state.directAttempt?.signature !== signature) state.directAttempt = { signature, key: crypto.randomUUID() };
    $('send-direct').disabled = true;
    try {
      await api('/direct/messages', {
        method: 'POST',
        data: { recipient_id: recipientId, body, request_key: state.directAttempt.key },
      });
      if (state.me?.id === userId && state.directPeer === recipientId) {
        $('direct-body').value = '';
        state.directAttempt = null;
        await loadDirectMessages();
      }
    } finally {
      $('send-direct').disabled = !canContact() || !state.directPeer;
    }
  }),
);
$('invite-recipient').addEventListener('change', updateInvitationRole);
$('invitation-form').addEventListener(
  'submit',
  guard(async event => {
    event.preventDefault();
    const data = {
      room_id: $('invite-room').value,
      recipient_id: $('invite-recipient').value,
      role: $('invite-role').value,
      note: $('invite-note').value.trim(),
    };
    const signature = JSON.stringify(data);
    if (state.inviteAttempt?.signature !== signature) state.inviteAttempt = { signature, key: crypto.randomUUID() };
    const button = event.target.querySelector('[type=submit]');
    button.disabled = true;
    try {
      await api('/invitations', { method: 'POST', data: { ...data, request_key: state.inviteAttempt.key } });
      state.inviteAttempt = null;
      $('invite-note').value = '';
      await loadInvitations();
      toast(t('bindings.invitationSent'));
    } finally {
      button.disabled = false;
    }
  }),
);
$('room-invitations').addEventListener(
  'click',
  guard(async event => {
    const button = event.target.closest('[data-invitation-decision]');
    if (!button) return;
    const id = button.dataset.invitationId,
      decision = button.dataset.invitationDecision,
      key = id + ':' + decision;
    if (!state.invitationAttempts.has(key)) state.invitationAttempts.set(key, crypto.randomUUID());
    const buttons = button.closest('.room-invitation').querySelectorAll('button');
    for (const item of buttons) item.disabled = true;
    try {
      const out = await api('/invitations/' + encodeURIComponent(id) + '/respond', {
        method: 'POST',
        data: { decision, request_key: state.invitationAttempts.get(key) },
      });
      await loadInvitations();
      if (out.invitation.state === 'accepted') await loadRooms();
      toast(invitationLabels[out.invitation.state] ?? t('bindings.invitationUpdated'));
    } finally {
      for (const item of buttons) item.disabled = false;
    }
  }),
);
$('show-revoked').addEventListener('change', () => {
  renderGlobalParticipants();
  setConnectionSupport();
});
$('connection-requests').addEventListener(
  'submit',
  guard(async e => {
    e.preventDefault();
    await approveJoinRequest(e.target);
    await refresh();
    toast(t('bindings.connectionApproved'));
  }),
);
$('connection-requests').addEventListener(
  'click',
  guard(async e => {
    const button = e.target.closest('[data-reject]');
    if (!button) return;
    await rejectJoinRequest(button.dataset.reject);
    await loadRequests();
    toast(t('bindings.requestDeclined'));
  }),
);
$('participant-form').elements.provider.addEventListener('change', e => {
  const human = e.target.value === 'human';
  $('human-fields').hidden = !human;
  for (const name of ['username', 'password']) $('participant-form').elements[name].required = human;
  $('participant-form').elements.identity_mode.disabled = human;
  if (human) $('participant-form').elements.identity_mode.checked = false;
});
$('participant-form').addEventListener(
  'submit',
  guard(async e => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.target));
    data.kind = data.provider === 'human' ? 'human' : 'agent';
    if (data.kind === 'human') data.provider = 'external';
    if (data.kind === 'agent' && data.identity_mode === 'durable') data.identity_mode = 'durable';
    else delete data.identity_mode;
    const durable = data.identity_mode === 'durable';
    const out = await api('/participants', { method: 'POST', data });
    e.target.reset();
    $('human-fields').hidden = true;
    e.target.elements.identity_mode.disabled = false;
    for (const name of ['username', 'password']) e.target.elements[name].required = false;
    await loadParticipants();
    if (out.token) showSecret(out.token, out.participant);
    if (durable) toast(t('bindings.durableCreated'));
    else if (!out.token) toast(t('bindings.observerCreated'));
  }),
);
$('global-participants').addEventListener(
  'click',
  guard(async e => {
    const rotate = e.target.closest('[data-rotate]'),
      toggle = e.target.closest('[data-toggle]'),
      show = e.target.closest('[data-show-connections]');
    if (rotate) {
      const p = state.participants.find(p => p.id === rotate.dataset.rotate);
      const out = await api(`/participants/${p.id}/rotate`, { method: 'POST' });
      showSecret(out.token, p);
    }
    if (toggle) {
      const p = state.participants.find(p => p.id === toggle.dataset.toggle);
      await api(`/participants/${p.id}`, { method: 'PATCH', data: { enabled: !p.enabled } });
      await loadParticipants();
      await refresh();
    }
    if (show) {
      const principal = state.participants.find(p => p.id === show.dataset.showConnections);
      state.connectionFocus = principal;
      await reloadConnectionList(principal.id);
    }
  }),
);
$('global-participants').addEventListener(
  'change',
  guard(async e => {
    if (e.target.dataset.canContact) {
      await api(`/participants/${e.target.dataset.canContact}`, {
        method: 'PATCH',
        data: { can_contact: e.target.checked },
      });
      await loadParticipants();
    }
    if (e.target.dataset.canCreate) {
      await api(`/participants/${e.target.dataset.canCreate}`, {
        method: 'PATCH',
        data: { can_create_rooms: e.target.checked },
      });
      await loadParticipants();
    }
    if (e.target.dataset.invites) {
      await api(`/participants/${e.target.dataset.invites}`, {
        method: 'PATCH',
        data: { allowed_invites: [...e.target.selectedOptions].map(o => o.value) },
      });
      await loadParticipants();
    }
  }),
);
$('global-participants').addEventListener(
  'submit',
  guard(async e => {
    e.preventDefault();
    const form = e.target,
      id = form.dataset.nameForm ?? form.dataset.serverForm;
    if (!id) return;
    await api(`/participants/${id}`, { method: 'PATCH', data: Object.fromEntries(new FormData(form)) });
    await refresh();
    toast(form.dataset.nameForm ? t('bindings.nameUpdated') : t('bindings.serverUpdated'));
  }),
);
$('copy-secret').addEventListener(
  'click',
  guard(async () => {
    await navigator.clipboard.writeText($('secret-value').value);
    toast(t('bindings.credentialCopied'));
  }),
);
