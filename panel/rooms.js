// ── panel/rooms.js
function renderRoomList() {
  const query = $('room-search').value.toLocaleLowerCase('pt-BR');
  const filtered = state.rooms.filter(
    r =>
      (state.filter === 'closed'
        ? ['closed', 'archived'].includes(r.state)
        : !['closed', 'archived'].includes(r.state)) &&
      (r.title + ' ' + r.objective).toLocaleLowerCase('pt-BR').includes(query),
  );
  $('room-count').textContent = String(state.rooms.length);
  $('room-list').innerHTML =
    filtered
      .map(
        r =>
          `<button type="button" class="room-item ${state.selected?.id === r.id ? 'selected' : ''}" data-room="${esc(r.id)}"><span class="room-item-title">${esc(r.title)}</span><span class="room-item-meta"><span>${esc(stateLabel(r.state))}</span>${isFixedRoom(r) ? '<span>' + esc(t('rooms.fixed')) + '</span>' : ''}<span>${esc(r.limit_policy === 'time_only' ? t('rooms.contributions', { count: r.turn_count }) : t('rooms.contributionsOf', { turns: r.turn_count, max: r.max_turns }))}</span></span></button>`,
      )
      .join('') || '<p class="room-empty">' + esc(t('rooms.empty')) + '<br>' + esc(t('rooms.emptyHint')) + '</p>';
}
// Sala que abre ao entrar no painel: a primeira da lista "Abertas". O servidor ordena pela última
// atividade, e arquivar também conta como atividade: sem o filtro, a sala recém-arquivada abria sozinha.
function firstOpenRoom() {
  return state.rooms.find(r => !['closed', 'archived'].includes(r.state)) ?? null;
}
function isFixedRoom(room = state.selected) {
  return (room?.room_type ?? 'temporary') === 'fixed';
}
function roomRevision(room = state.selected) {
  return Number.isSafeInteger(room?.config_revision) ? room.config_revision : 0;
}
const isFreeRoom = (room = state.selected) =>
  room?.permissions?.free_sending ?? (room?.participation_mode === 'open' && room?.limit_policy === 'time_only');
const canSendRoom = (room = state.selected) =>
  !!room &&
  ['active', 'waiting'].includes(room.state) &&
  (!room.deadline || room.deadline > Date.now()) &&
  (room.permissions?.can_send_message ?? state.me?.role === 'admin');
const mentionMembers = () => state.selected?.participants.filter(p => p.enabled) ?? [];
const mentionKey = name => String(name).normalize('NFKC').toLocaleLowerCase('pt-BR').replace(/\s+/g, ' ').trim();
const regexEscape = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hasAtMention = (body, value) =>
  new RegExp('(?:^|\\s|\\()@' + regexEscape(value) + '(?=$|[\\s,.:;!?\\)])', 'iu').test(body);
function hideMentionList() {
  state.mentionCandidates = [];
  state.mentionTrigger = null;
  $('mention-list').hidden = true;
  $('message-body').setAttribute('aria-expanded', 'false');
  $('message-body').removeAttribute('aria-activedescendant');
}
function resetRoomComposer() {
  SmartmePanel.endTyping('silent');
  $('message-body').value = '';
  state.mentionText = '';
  state.mentionPins = [];
  state.replyTo = null;
  hideMentionList();
  $('mentioned-participants').hidden = true;
  $('mentioned-participants').textContent = '';
  $('message-reply-draft').hidden = true;
  $('message-ask-response').checked = false;
  $('message-ask-response').disabled = false;
  $('message-notify').value = 'room';
  syncRespondWithin();
  $('message-options').open = false;
  resetReviewControls();
}
// O parecer vale para uma única mensagem: depois de enviado (ou ao trocar de sala) volta ao padrão.
function resetReviewControls() {
  $('review-file').value = '';
  $('review-verdict').value = 'comment';
  $('review-read').checked = false;
  $('review-controls').open = false;
}
function applyMentionEdit(next) {
  const previous = state.mentionText;
  let prefix = 0,
    suffix = 0;
  while (prefix < previous.length && prefix < next.length && previous[prefix] === next[prefix]) prefix++;
  while (
    suffix < previous.length - prefix &&
    suffix < next.length - prefix &&
    previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]
  )
    suffix++;
  const oldEnd = previous.length - suffix,
    shift = next.length - previous.length;
  state.mentionPins = state.mentionPins
    .flatMap(pin => {
      if (pin.end <= prefix) return [pin];
      if (pin.start >= oldEnd) return [{ ...pin, start: pin.start + shift, end: pin.end + shift }];
      return [];
    })
    .filter(
      pin => next.slice(pin.start, pin.end) === pin.token && (!next[pin.end] || /[\s,.:;!?)]/u.test(next[pin.end])),
    );
  state.mentionText = next;
}
function collectRoomMentions(body, { strict = false } = {}) {
  const members = mentionMembers(),
    ids = new Set(
      state.mentionPins
        .filter(pin => body.slice(pin.start, pin.end) === pin.token && members.some(p => p.id === pin.id))
        .map(pin => pin.id),
    );
  for (const member of members) {
    if (hasAtMention(body, member.id)) {
      ids.add(member.id);
      continue;
    }
    if (!hasAtMention(body, member.name)) continue;
    const same = members.filter(p => mentionKey(p.name) === mentionKey(member.name));
    if (same.length > 1) {
      if (strict && !same.some(p => ids.has(p.id))) throw new Error(t('rooms.mention.ambiguous'));
      continue;
    }
    ids.add(member.id);
  }
  if (strict && ids.size > 20) throw new Error(t('rooms.mention.tooMany'));
  return [...ids];
}
function renderMentionPreview() {
  const ids = isFreeRoom() ? collectRoomMentions($('message-body').value) : [];
  $('mentioned-participants').hidden = !ids.length;
  $('mentioned-participants').textContent = ids.length
    ? t('rooms.mentioned', { names: ids.map(id => mentionMembers().find(p => p.id === id)?.name ?? id).join(', ') })
    : '';
}
function updateMentionSuggestions() {
  if (!isFreeRoom() || !canSendRoom()) return hideMentionList();
  const input = $('message-body'),
    caret = input.selectionStart,
    head = input.value.slice(0, caret),
    match = head.match(/(?:^|\s|\()@([^@\n]*)$/u);
  if (!match || match[1].length > 80) return hideMentionList();
  const start = caret - match[1].length - 1;
  if (state.mentionPins.some(pin => pin.start === start && caret > pin.end)) return hideMentionList();
  const query = mentionKey(match[1]),
    asking = $('message-ask-response').checked;
  const candidates = mentionMembers()
    .filter(
      p =>
        p.id !== state.me.id &&
        (!asking || (p.kind === 'agent' && p.role === 'speaker')) &&
        mentionKey(p.name).includes(query),
    )
    .slice(0, 20);
  if (!candidates.length) return hideMentionList();
  state.mentionTrigger = { start, end: caret };
  state.mentionCandidates = candidates;
  state.mentionIndex = 0;
  renderMentionOptions();
}
function renderMentionOptions() {
  $('mention-list').innerHTML = state.mentionCandidates
    .map((p, index) => {
      const duplicate = mentionMembers().filter(other => mentionKey(other.name) === mentionKey(p.name)).length > 1;
      return `<button class="mention-option" id="mention-option-${index}" type="button" role="option" aria-selected="${index === state.mentionIndex}" data-mention-index="${index}">${avatar(p)}<span>@${esc(p.name)}<small>${esc(roleName(p.role, p.kind))}${duplicate ? ' · ' + esc(p.id.slice(0, 8)) : ''}</small></span></button>`;
    })
    .join('');
  $('mention-list').hidden = false;
  $('message-body').setAttribute('aria-expanded', 'true');
  $('message-body').setAttribute('aria-activedescendant', 'mention-option-' + state.mentionIndex);
}
function chooseMention(index) {
  const member = state.mentionCandidates[index],
    trigger = state.mentionTrigger;
  if (!member || !trigger) return;
  const input = $('message-body'),
    token = '@' + member.name,
    next = input.value.slice(0, trigger.start) + token + ' ' + input.value.slice(trigger.end);
  applyMentionEdit(next);
  state.mentionPins.push({ id: member.id, token, start: trigger.start, end: trigger.start + token.length });
  input.value = next;
  input.focus();
  input.setSelectionRange(trigger.start + token.length + 1, trigger.start + token.length + 1);
  hideMentionList();
  renderMentionPreview();
}
function setRoomReply(messageId) {
  const message = state.messages.find(m => m.id === messageId);
  if (!message || !isFreeRoom() || !canSendRoom()) return;
  state.replyTo = messageId;
  $('message-reply-target').textContent = t('rooms.replyingTo', { id: messageId, author: message.author_name });
  $('message-reply-draft').hidden = false;
  $('message-body').focus();
}
function extensionAllowed() {
  const r = state.selected;
  return (
    state.me?.role === 'admin' &&
    r &&
    !isFixedRoom(r) &&
    ['active', 'waiting', 'paused'].includes(r.state) &&
    (!r.deadline || r.deadline > Date.now())
  );
}
function updateExtensionControls() {
  const allowed = extensionAllowed(),
    hidden =
      state.me?.role !== 'admin' ||
      !state.selected ||
      isFixedRoom() ||
      ['closed', 'archived'].includes(state.selected.state);
  $('open-extension').hidden = hidden;
  $('deadline-controls').hidden = hidden;
  $('open-extension').disabled = !allowed || state.extensionPending;
  for (const button of document.querySelectorAll('[data-extend-seconds],[data-open-extension]'))
    button.disabled = !allowed || state.extensionPending;
  $('confirm-extension').disabled = !allowed || state.extensionPending;
  $('extension-form').elements.minutes.disabled = !allowed || state.extensionPending;
}
function openExtensionDialog() {
  if (!extensionAllowed()) throw new Error(t('rooms.extension.unavailable'));
  const r = state.selected;
  $('extension-room-title').textContent = r.deadline
    ? t('rooms.extension.current', { title: r.title, deadline: new Date(r.deadline).toLocaleString(uiLang) })
    : t('rooms.extension.notStarted', { title: r.title });
  updateExtensionControls();
  $('extension-dialog').showModal();
}
async function extendRoom(seconds) {
  if (state.extensionPending) return;
  if (!extensionAllowed()) throw new Error(t('rooms.extension.unavailable'));
  if (!Number.isSafeInteger(seconds) || seconds < 60 || seconds > 86400) throw new Error(t('rooms.extension.range'));
  const roomId = state.selected.id;
  state.extensionPending = true;
  updateExtensionControls();
  try {
    await api('/rooms/' + roomId, {
      method: 'PATCH',
      data: { extend_seconds: seconds, expected_revision: roomRevision(state.selected) },
    });
    if (state.selected?.id === roomId) await refresh();
    $('extension-dialog').close();
    toast(t('rooms.extension.done', { count: seconds / 60 }));
  } catch (error) {
    if (state.selected?.id === roomId) await loadRoom(roomId).catch(() => {});
    throw error;
  } finally {
    state.extensionPending = false;
    updateExtensionControls();
  }
}
