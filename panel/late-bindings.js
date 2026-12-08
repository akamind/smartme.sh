// ── panel/late-bindings.js

addEventListener('smartme:activity', () => {
  if (!state.selected) return;
  renderParticipantList();
  if ($('status-dialog').open) paintStatus();
});
$('room-status').addEventListener('click', guard(openStatus));
$('review-file').addEventListener('change', () => {
  $('review-read').checked = false;
});
$('participants-dialog').addEventListener('toggle', () => {
  if ($('participants-dialog').open) loadConnectionDesk().catch(error => toastError(error.message));
});
$('connection-list').addEventListener(
  'click',
  guard(async event => {
    const revoke = event.target.closest('[data-revoke-connection]'),
      make = event.target.closest('[data-convert-durable]');
    if (revoke) {
      if (!confirm(t('late-bindings.revokeConfirm'))) return;
      await api(`/connections/${revoke.dataset.revokeConnection}/revoke`, { method: 'POST', data: {} });
      toast(t('late-bindings.revoked'));
      await reloadConnectionList();
    }
    if (make) {
      const principal = state.participants.find(p => p.id === make.dataset.convertDurable);
      if (!confirm(t('late-bindings.durableConfirm', { name: principal.name }))) return;
      await api(`/participants/${principal.id}`, { method: 'PATCH', data: { identity_mode: 'durable' } });
      toast(t('late-bindings.durableDone'));
      await loadParticipants();
      await reloadConnectionList(principal.id);
    }
  }),
);
$('route-details').addEventListener(
  'click',
  guard(async event => {
    const button = event.target.closest('[data-assign-response]');
    if (!button) return;
    const select = button.parentElement.querySelector('select'),
      roomId = state.selected?.id;
    if (!select?.value) throw new Error(t('late-bindings.assignMissing'));
    button.disabled = true;
    try {
      await api('/execution-connections', {
        method: 'POST',
        data: { response_request_id: button.dataset.assignResponse, connection_id: select.value },
      });
    } finally {
      button.disabled = false;
    }
    toast(t('late-bindings.assigned'));
    if (state.selected?.id !== roomId) return;
    await loadRoom(roomId);
    await renderStatusActions();
  }),
);
$('connection-request-list').addEventListener(
  'click',
  guard(async event => {
    const approve = event.target.closest('[data-approve-connection]');
    const reject = event.target.closest('[data-reject-connection]');
    if (approve) await approveConnection(approve.dataset.approveConnection, approve);
    if (reject) {
      await api(`/connection-requests/${reject.dataset.rejectConnection}`, {
        method: 'POST',
        data: { action: 'reject', rooms: [] },
      });
      await loadConnectionDesk();
    }
  }),
);
$('route-details').addEventListener(
  'change',
  guard(async event => {
    if (event.target.dataset.route) await saveRoute(event.target);
  }),
);
$('admin-audit').addEventListener('click', guard(openAdminAudit));
addEventListener('resize', () => {
  if ($('admin-audit-dialog').open)
    for (const { prefix } of Object.values(auditLogSpecs)) syncAuditScroll($(prefix + '-list'));
});
$('admin-audit-refresh').addEventListener(
  'click',
  guard(async () => {
    await Promise.all(
      Object.keys(auditLogSpecs)
        .filter(kind => state.auditLogs[kind].available !== false)
        .map(kind => loadAuditLog(kind, { reset: true })),
    );
  }),
);
for (const kind of Object.keys(auditLogSpecs)) {
  const { prefix } = auditLogSpecs[kind];
  $(prefix + '-more').addEventListener(
    'click',
    guard(async () => {
      await loadAuditLog(kind);
      // O botão some no fim do registro: o foco vai para o status da seção, não para o body.
      if ($(prefix + '-more').hidden) $(prefix + '-status').focus();
    }),
  );
}
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('toggle', placeToasts);
  dialog.addEventListener('close', paintToasts);
}
