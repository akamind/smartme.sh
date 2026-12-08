// ── panel/room-edit.js
function updateEditRoomFields() {
  const form = $('edit-room-form'),
    fixed = form.elements.room_type.value === 'fixed',
    bounded = form.elements.limit_policy.value === 'bounded',
    converting = state.editBase?.room_type === 'fixed' && !fixed;
  $('edit-turns-field').hidden = !bounded;
  $('edit-chars-field').hidden = !bounded;
  form.elements.max_turns.disabled = !bounded;
  form.elements.max_turns.required = bounded;
  form.elements.max_chars.disabled = !bounded;
  form.elements.max_chars.required = bounded;
  $('edit-deadline-field').hidden = !converting;
  form.elements.deadline.required = converting;
  form.elements.deadline.disabled = !converting;
  $('edit-deadline-zone').textContent = t('room-edit.deadlineZone', {
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone || t('room-edit.thisComputer'),
  });
  // Sair de time_only para limites zera os contadores no servidor: avise antes de salvar.
  const resetting = state.editBase?.limit_policy === 'time_only' && bounded,
    turns = state.editBase?.turn_count ?? 0,
    chars = state.editBase?.chars_used ?? 0;
  $('edit-reset-note').hidden = !resetting;
  $('edit-reset-note').textContent = resetting
    ? t('room-edit.resetWarning', { count: turns, chars: chars.toLocaleString(uiLang) })
    : '';
}
function openEditRoom() {
  const r = state.selected;
  if (state.me?.role !== 'admin' || !r) return;
  state.editBase = {
    id: r.id,
    title: r.title,
    objective: r.objective,
    room_type: isFixedRoom(r) ? 'fixed' : 'temporary',
    participation_mode: r.participation_mode ?? 'directed',
    limit_policy: r.limit_policy ?? 'bounded',
    max_turns: r.max_turns,
    max_chars: r.max_chars,
    turn_count: Number.isSafeInteger(r.turn_count) ? r.turn_count : 0,
    chars_used: Number.isSafeInteger(r.chars_used) ? r.chars_used : 0,
    revision: roomRevision(r),
  };
  const form = $('edit-room-form');
  form.elements.title.value = state.editBase.title;
  form.elements.objective.value = state.editBase.objective;
  form.elements.room_type.value = state.editBase.room_type;
  form.elements.participation_mode.value = state.editBase.participation_mode;
  form.elements.limit_policy.value = state.editBase.limit_policy;
  form.elements.max_turns.value = state.editBase.max_turns ?? Math.min(50, Math.max(6, r.turn_count));
  form.elements.max_chars.value = state.editBase.max_chars ?? Math.min(200000, Math.max(60000, r.chars_used));
  form.elements.deadline.value = '';
  state.editBase.coordinator_id = r.coordinator_id ?? '';
  fillCoordinator(r);
  $('edit-room-error').textContent = '';
  $('edit-room-status').textContent =
    r.title +
    ' · ' +
    t('room-edit.revision', { revision: state.editBase.revision }) +
    (['closed', 'archived'].includes(r.state) ? ' · ' + t('room-edit.closedNoReopen') : '');
  updateEditRoomFields();
  $('edit-room-dialog').showModal();
}
// Converter time_only → bounded zera os contadores; o servidor devolve os valores anteriores.
function countersResetNote(reset) {
  if (!reset || typeof reset !== 'object') return null;
  const turns = Number.isSafeInteger(reset.turn_count) ? reset.turn_count : 0,
    chars = Number.isSafeInteger(reset.chars_used) ? reset.chars_used : 0;
  return t('room-edit.countersReset', { count: turns, chars: chars.toLocaleString(uiLang) });
}
function editRoomPayload() {
  const form = $('edit-room-form'),
    base = state.editBase;
  if (!base) throw new Error(t('room-edit.reopenEditor'));
  const next = {
    title: form.elements.title.value.trim(),
    objective: form.elements.objective.value.trim(),
    room_type: form.elements.room_type.value,
    participation_mode: form.elements.participation_mode.value,
    limit_policy: form.elements.limit_policy.value,
    max_turns: Number(form.elements.max_turns.value),
    max_chars: Number(form.elements.max_chars.value),
  };
  if (next.title.length < 1 || next.title.length > 120) throw new Error(t('room-edit.titleLength'));
  if (next.objective.length < 1 || next.objective.length > 8000) throw new Error(t('room-edit.objectiveLength'));
  if (
    !['temporary', 'fixed'].includes(next.room_type) ||
    !['open', 'directed'].includes(next.participation_mode) ||
    !['time_only', 'bounded'].includes(next.limit_policy)
  )
    throw new Error(t('room-edit.reviewSettings'));
  if (
    next.limit_policy === 'bounded' &&
    (!Number.isSafeInteger(next.max_turns) || next.max_turns < 1 || next.max_turns > 50)
  )
    throw new Error(t('room-edit.maxTurnsRange'));
  if (
    next.limit_policy === 'bounded' &&
    (!Number.isSafeInteger(next.max_chars) || next.max_chars < 4000 || next.max_chars > 200000)
  )
    throw new Error(t('room-edit.maxCharsRange'));
  const data = {};
  if (next.title !== base.title) data.title = next.title;
  if (next.objective !== base.objective) data.objective = next.objective;
  if (next.room_type !== base.room_type) data.room_type = next.room_type;
  if (next.participation_mode !== base.participation_mode) data.participation_mode = next.participation_mode;
  if (next.limit_policy !== base.limit_policy) data.limit_policy = next.limit_policy;
  if (next.limit_policy === 'bounded' && next.max_turns !== base.max_turns) data.max_turns = next.max_turns;
  if (next.limit_policy === 'bounded' && next.max_chars !== base.max_chars) data.max_chars = next.max_chars;
  if (base.room_type === 'fixed' && next.room_type === 'temporary') {
    const deadline = new Date(form.elements.deadline.value).getTime();
    if (!Number.isSafeInteger(deadline) || deadline <= Date.now()) throw new Error(t('room-edit.futureDeadline'));
    data.deadline = deadline;
    data.room_type = 'temporary';
  }
  const coordinator = form.elements.coordinator_id.value,
    baseCoordinator = base.coordinator_id ?? '';
  if (coordinator !== baseCoordinator) data.coordinator_id = coordinator || null;
  if (!Object.keys(data).length) return null;
  data.expected_revision = base.revision;
  return data;
}
$('edit-room').addEventListener('click', guard(openEditRoom));
$('edit-room-form').elements.room_type.addEventListener('change', updateEditRoomFields);
$('edit-room-form').elements.limit_policy.addEventListener('change', updateEditRoomFields);
$('edit-room-form').addEventListener(
  'submit',
  guard(async event => {
    event.preventDefault();
    const data = editRoomPayload();
    if (!data) {
      toast(t('room-edit.noChanges'));
      return;
    }
    const roomId = state.editBase?.id;
    if (!roomId || state.selected?.id !== roomId) throw new Error(t('room-edit.selectionChanged'));
    try {
      const out = await api('/rooms/' + roomId, { method: 'PATCH', data });
      $('edit-room-dialog').close();
      toast(t('room-edit.saved'));
      const reset = countersResetNote(out?.counters_reset);
      if (reset) toast(reset);
      await refresh();
    } catch (error) {
      if (error.status === 409) {
        const draft = new FormData($('edit-room-form'));
        const reloaded = await loadRoom(roomId).then(
          () => state.selected?.id === roomId,
          () => false,
        );
        if (reloaded && state.editBase) {
          state.editBase.revision = roomRevision(state.selected);
          for (const [key, value] of draft.entries()) {
            const field = $('edit-room-form').elements[key];
            if (field && field.type !== 'submit') field.value = value;
          }
          updateEditRoomFields();
        }
        $('edit-room-error').textContent = reloaded
          ? t('room-edit.conflictReloaded')
          : t('room-edit.conflictUnreadable');
        return;
      }
      $('edit-room-error').textContent = error.message;
    }
  }),
);
$('room-participation').addEventListener(
  'change',
  guard(async e => {
    const r = state.selected;
    const data = { expected_revision: roomRevision(r) };
    if (e.target.value !== (r.participation_mode ?? 'directed')) data.participation_mode = e.target.value;
    if (e.target.value === 'open' && r.limit_policy !== 'time_only') data.limit_policy = 'time_only';
    if (!data.participation_mode && !data.limit_policy) return;
    try {
      await api(`/rooms/${r.id}`, { method: 'PATCH', data });
      await refresh();
      toast(t('room-edit.participationUpdated'));
    } catch (error) {
      await loadRoom(r.id).catch(() => {});
      if (error.status === 409) throw new Error(t('room-edit.participationConflict'), { cause: error });
      throw error;
    }
  }),
);
// Participantes da sala: pelo ♧ ou por "Convidar agente" (room-invite.js), que depois leva à seção do convite.
async function openRoomMembers() {
  if (state.me.role === 'admin') await loadParticipants();
  resetRoomInvite();
  renderMembers();
  $('members-dialog').showModal();
}
$('room-members').addEventListener('click', guard(openRoomMembers));
$('room-member-controls').addEventListener(
  'change',
  guard(async e => {
    if (!e.target.dataset.member) return;
    await api(`/rooms/${state.selected.id}/members`, {
      method: 'PUT',
      data: { participant_id: e.target.dataset.member, role: e.target.value },
    });
    await refresh();
    renderMembers();
  }),
);
$('room-member-controls').addEventListener(
  'click',
  guard(async e => {
    const button = e.target.closest('[data-remove-member]');
    if (!button) return;
    const id = button.dataset.removeMember;
    const member = state.selected.participants.find(p => p.id === id);
    const name = member?.name ?? t('room-edit.thisParticipant');
    if (!confirm(t('room-edit.removeConfirm', { name }))) return;
    await api(`/rooms/${state.selected.id}/members`, { method: 'PUT', data: { participant_id: id, role: 'removed' } });
    await refresh();
    renderMembers();
    toast(t('room-edit.removed', { name }));
  }),
);
$('member-form').addEventListener(
  'submit',
  guard(async e => {
    e.preventDefault();
    const id = $('add-member-select').value;
    if (!id) return;
    const p = state.participants.find(p => p.id === id);
    await api(`/rooms/${state.selected.id}/members`, {
      method: 'PUT',
      data: { participant_id: id, role: p.kind === 'human' ? 'observer' : 'speaker' },
    });
    await refresh();
    renderMembers();
  }),
);
