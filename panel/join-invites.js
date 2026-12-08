// ── panel/join-invites.js
// Convite pré-aprovado (1.22), na janela de Participantes (só o Chefe): sala, papel e validade geram um
// código de uso único que aparece uma vez; a lista mostra os ativos, com Revogar.
function inviteRoomLabel(item) {
  const room = state.rooms.find(r => r.id === item.room_id);
  return t('join-invites.room', {
    title: room ? room.title : t('join-invites.unknownRoom', { id: String(item.room_id).slice(0, 8) }),
    role: roleName(item.role, item.role),
  });
}
async function loadJoinInvites() {
  const select = $('join-invite-room');
  const open = state.rooms.filter(r => !['closed', 'archived'].includes(r.state));
  select.innerHTML = open.map(r => `<option value="${esc(r.id)}">${esc(r.title)}</option>`).join('');
  $('join-invite-submit').disabled = !open.length;
  $('join-invite-note').textContent = open.length ? '' : t('join-invites.noRoom');
  const { invites } = await api('/join-invites');
  const active = invites.filter(invite => invite.state === 'active');
  $('join-invite-list').innerHTML = active.length
    ? active
        .map(
          invite =>
            `<li><span>${esc(
              t('join-invites.item', {
                rooms: invite.rooms.map(inviteRoomLabel).join(', '),
                time: new Date(invite.expires_at).toLocaleString(uiLang),
              }),
            )}</span> <button type="button" class="secondary" data-revoke-invite="${esc(invite.id)}">${esc(
              t('join-invites.revoke'),
            )}</button></li>`,
        )
        .join('')
    : `<li>${esc(t('join-invites.empty'))}</li>`;
}
$('join-invite-form').addEventListener(
  'submit',
  guard(async event => {
    event.preventDefault();
    const form = event.target,
      data = new FormData(form);
    const out = await api('/join-invites', {
      method: 'POST',
      data: {
        rooms: [{ room_id: data.get('room'), role: data.get('role') }],
        expires_in_seconds: Number(data.get('expires')),
      },
    });
    $('join-invite-result').hidden = false;
    $('join-invite-code').value = out.code;
    $('join-invite-help').textContent =
      t('join-invites.created') + ' ' + t('join-invites.command', { origin: location.origin, code: out.code });
    await loadJoinInvites();
  }),
);
$('join-invite-list').addEventListener(
  'click',
  guard(async event => {
    const button = event.target.closest?.('[data-revoke-invite]');
    if (!button) return;
    await api(`/join-invites/${button.dataset.revokeInvite}/revoke`, { method: 'POST', data: {} });
    await loadJoinInvites();
  }),
);
