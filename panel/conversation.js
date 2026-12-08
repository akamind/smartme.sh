// ── panel/conversation.js
async function loadRoom(id, { reset = false, before = null } = {}) {
  const seq = ++state.roomLoadSeq,
    userId = state.me?.id;
  if (reset) state.roomTarget = { id, seq };
  const detail = await api(`/rooms/${id}${before ? `?before=${before}` : ''}`);
  if (state.me?.id !== userId) return;
  // A sala escolhida depois deste pedido vence a resposta atrasada.
  if (state.roomTarget && state.roomTarget.seq > seq && state.roomTarget.id !== id) return;
  if (state.selected && state.selected.id !== id && !reset) return;
  // Resposta mais velha que a última aplicada nesta sala: só a página anterior pedida ainda serve.
  const stale = state.roomApplied?.id === id && state.roomApplied.seq > seq && state.selected?.id === id;
  if (stale && !before) return;
  const switched = !stale && (reset || state.selected?.id !== id);
  if (switched) {
    SmartmePanel.leaveRoom();
    state.messages = [];
    state.sendAttempt = null;
    state.roomFiles = [];
    state.roomFilesCursor = null;
    state.roomFilesQuota = null;
    state.filesRevision++;
    state.filesLoading = false;
    state.filesAvailable = null;
    resetRoomComposer();
    if (!state.filesUploading) {
      state.fileUpload = null;
      $('file-upload-form').reset();
      $('file-upload-status').textContent = '';
    }
  }
  if (!stale) {
    state.selected = detail;
    state.roomApplied = { id, seq };
    if (switched) SmartmePanel.enterRoom(detail);
  }
  const merged = stale
    ? new Map([...detail.messages, ...state.messages].map(m => [m.id, m]))
    : new Map([...state.messages, ...detail.messages].map(m => [m.id, m]));
  state.messages = [...merged.values()].sort((a, b) => a.id - b.id);
  if (before || reset) state.hasOlder = detail.has_older;
  state.selected.has_older = state.hasOlder ?? detail.has_older;
  $('empty-view').hidden = true;
  $('conversation-view').hidden = false;
  renderRoomList();
  if (switched || before) renderMessagesQuietly(() => renderConversation(reset));
  else renderConversation(reset);
  $('sidebar').classList.remove('open');
  await loadRoomFiles(id);
}
// Troca de sala e páginas anteriores trazem histórico, não novidade: a região viva fica muda
// durante essa renderização e volta dois quadros depois (após a árvore de acessibilidade processar).
let liveQuietToken = 0;
function renderMessagesQuietly(render) {
  const list = $('messages'),
    token = ++liveQuietToken;
  list.setAttribute('aria-live', 'off');
  render();
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (token === liveQuietToken) list.setAttribute('aria-live', 'polite');
    }),
  );
}
function element(tag, className = '', text = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== null) node.textContent = text;
  return node;
}
function avatarNode(person) {
  const node = element('span', 'avatar', person.name?.slice(0, 2).toUpperCase() ?? '?');
  node.dataset.provider = person.provider ?? '';
  node.setAttribute('aria-hidden', 'true');
  return node;
}
const reviewVerdicts = {
  approved: t('conversation.verdict.approved'),
  changes_requested: t('conversation.verdict.changesRequested'),
  comment: t('conversation.verdict.comment'),
};
// Parecer de arquivo: o arquivo aparece pelo nome e pela versão, como no catálogo (fileRef); o
// identificador e o SHA-256 da versão revisada ficam em "Detalhes técnicos".
const reviewFileName = review => (review && typeof review === 'object' ? fileRefName(review.file_id) : null);
// No parecer, o nome sai com os espaços colapsados (U+00A0 ou U+3000 repetidos empurrariam o resto da
// frase para outra linha) e cortado em 80 caracteres; o nome inteiro fica no catálogo.
const reviewNameMax = 80;
function reviewShownName(name) {
  const chars = [...name.replace(/\s+/gu, ' ').trim()];
  return chars.length > reviewNameMax ? chars.slice(0, reviewNameMax - 1).join('') + '…' : chars.join('');
}
// O veredito e a leitura declarada vêm primeiro, em posição fixa, e a leitura tem estilo próprio; o nome
// e a versão, escritos pelo autor do arquivo, vêm depois, entre aspas num <bdi> (direção isolada) e sem
// os controles de direção do texto (fileRef tira; o <bdi> sozinho não basta contra um U+2069 no nome).
// Um nome que imite "” · leitura declarada pelo revisor" aparece depois da leitura verdadeira, sem o
// estilo dela (SEG-2 e SEG-1132B-01 da 1.13.2).
function artifactReviewText(review) {
  const ref = fileRef(review.file_id),
    name = ref.name ? reviewShownName(ref.name) : '',
    text = element('p', 'artifact-review-text'),
    read = element(
      'span',
      'artifact-review-read',
      review.read_complete ? t('conversation.review.readDeclared') : t('conversation.review.readNotDeclared'),
    );
  read.dataset.read = review.read_complete ? 'true' : 'false';
  text.append(
    element(
      'span',
      'artifact-review-verdict',
      t('conversation.review.verdict', { verdict: knownLabel(reviewVerdicts, review.verdict) }),
    ),
    ' · ',
    read,
    ': ',
  );
  if (name) text.append('“', element('bdi', 'artifact-review-file', name), '”');
  else text.append(ref.label ?? t('conversation.review.otherFile'));
  return text;
}
function artifactReviewNode(review) {
  if (!review || typeof review !== 'object') return null;
  const box = element('div', 'artifact-review'),
    technical = [
      review.file_id ? t('conversation.review.fileId', { id: review.file_id }) : '',
      review.sha256 ? 'SHA-256 ' + review.sha256 : '',
    ];
  box.append(artifactReviewText(review));
  if (technical.some(Boolean)) {
    const details = element('details', 'artifact-review-tech');
    details.append(
      element('summary', '', t('conversation.review.technical')),
      ...technical.filter(Boolean).map(line => element('small', '', line)),
    );
    box.append(details);
  }
  return box;
}
function messageNode(message, { participants, showReply }) {
  const article = element('article', 'message'),
    content = element('div'),
    header = element('div', 'message-header'),
    when = validDate(message.created_at),
    time = element(
      'time',
      '',
      when
        ? when.toLocaleString(uiLang, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
        : t('conversation.message.timeUnavailable'),
    );
  article.dataset.messageId = String(message.id);
  header.append(element('strong', '', message.author_name ?? t('conversation.participant')));
  // author_kind vem do servidor (1.9.1+) e cobre agentes de qualquer provedor (external incluído);
  // sem ele (servidor 1.9.0), só o provedor indica agente.
  const byAgent = message.author_kind
    ? message.author_kind === 'agent'
    : message.provider === 'claude' || message.provider === 'codex';
  if (byAgent) header.append(element('span', 'message-tag', t('conversation.tag.agent')));
  if (message.kind === 'conclusion') header.append(element('span', 'message-tag', t('conversation.tag.conclusion')));
  if (message.requires_response) header.append(element('span', 'message-tag', t('conversation.tag.replyRequested')));
  if (when) time.setAttribute('datetime', when.toISOString());
  header.append(time);
  content.append(header);
  if (message.reply_to)
    content.append(element('div', 'message-reply', t('conversation.message.replyTo', { id: message.reply_to })));
  const body = element('p', 'message-body');
  renderMessageText(body, message.body);
  content.append(body);
  const redacted = redactionNote(message);
  if (redacted) content.append(redacted);
  if (message.mentions?.length)
    content.append(
      element(
        'div',
        'message-reply',
        t('conversation.message.mentioned', {
          names: message.mentions
            .map(id => participants.find(p => p.id === id)?.name ?? t('conversation.participant'))
            .join(', '),
        }),
      ),
    );
  // 1.21: a quem a própria mensagem foi entregue (o servidor só manda delivered_to ao autor).
  if (Array.isArray(message.delivered_to) && message.delivered_to.length)
    content.append(
      element(
        'div',
        'message-reply',
        t('conversation.message.deliveredTo', {
          names: message.delivered_to
            .map(id => participants.find(p => p.id === id)?.name ?? t('conversation.participant'))
            .join(', '),
        }),
      ),
    );
  // O botão existe sempre; poder ou não responder só alterna hidden (sem recriar o nó anunciado).
  const reply = element('button', 'message-reply-button', t('conversation.message.reply'));
  reply.type = 'button';
  reply.dataset.replyMessage = String(message.id);
  reply.hidden = !showReply;
  content.append(reply);
  // Remoção de trecho (1.16): só o Chefe; o papel não muda durante a sessão.
  if (humanAdmin()) {
    const redact = element('button', 'message-redact-button', t('conversation.message.redact'));
    redact.type = 'button';
    redact.dataset.redactMessage = String(message.id);
    content.append(redact);
  }
  const review = artifactReviewNode(message.artifact_review);
  if (review) content.append(review);
  if (message.files?.length) {
    const files = element('div', 'message-files');
    files.innerHTML = message.files.map(file => roomFileCard(file)).join('');
    content.append(files);
  }
  article.append(avatarNode({ name: message.author_name, provider: message.provider }), content);
  return article;
}
// Assinatura do que cada nó mostra: nós iguais ficam intactos (seleção de texto e aria-live preservados).
// O nome do arquivo do parecer entra nela porque pode chegar depois, com o catálogo da sala; o mesmo vale
// (1.19.1) para os nomes de "Nova versão de" e "Substituído por" nos cartões de arquivo da mensagem.
const messageSignatures = new WeakMap();
const fileRefIds = message =>
  (Array.isArray(message.files) ? message.files : []).flatMap(file =>
    [file?.replaces_file_id, file?.superseded_by].filter(Boolean),
  );
const messageSignature = (message, participants) =>
  JSON.stringify([
    message,
    (message.mentions ?? []).map(id => participants.find(p => p.id === id)?.name ?? null),
    reviewFileName(message.artifact_review),
    fileRefIds(message).map(fileRefName),
  ]);
// Depois do catálogo de arquivos: refaz em silêncio só as mensagens cujo parecer ou cartão de arquivo
// ganhou outro nome.
const namesFromCatalog = message => message?.artifact_review || fileRefIds(message).length > 0;
function refreshReviewNames() {
  const r = state.selected,
    list = $('messages');
  if (!r || !state.messages.some(namesFromCatalog)) return;
  const byId = new Map(state.messages.map(message => [String(message.id), message])),
    stale = [...list.children].some(node => {
      const message = byId.get(node.dataset.messageId);
      return namesFromCatalog(message) && messageSignatures.get(node) !== messageSignature(message, r.participants);
    });
  if (!stale) return;
  const free = isFreeRoom(r);
  renderMessagesQuietly(() =>
    renderMessageList(list, state.messages, { participants: r.participants, free, showReply: free && canSendRoom(r) }),
  );
}
function renderMessageList(container, messages, { participants, free, showReply }) {
  const existing = new Map();
  for (const node of [...container.children]) {
    const id = node.dataset.messageId;
    if (id !== undefined && !existing.has(id)) existing.set(id, node);
    else if (!messages.length && node.dataset.placeholder === (free ? 'free' : 'directed')) continue;
    else node.remove();
  }
  if (!messages.length) {
    for (const node of existing.values()) node.remove();
    if (!container.firstElementChild) {
      const empty = element('div', 'no-messages');
      empty.dataset.placeholder = free ? 'free' : 'directed';
      empty.append(
        element('strong', '', t('conversation.empty.title')),
        element('p', '', free ? t('conversation.empty.free') : t('conversation.empty.directed')),
      );
      container.append(empty);
    }
    return;
  }
  let previous = null;
  for (const message of messages) {
    const key = String(message.id),
      signature = messageSignature(message, participants);
    let node = existing.get(key);
    existing.delete(key);
    if (node && messageSignatures.get(node) !== signature) {
      const fresh = messageNode(message, { participants, showReply });
      node.replaceWith(fresh);
      node = fresh;
    } else if (!node) node = messageNode(message, { participants, showReply });
    else {
      const reply = node.querySelector('.message-reply-button');
      if (reply.hidden !== !showReply) reply.hidden = !showReply;
    }
    messageSignatures.set(node, signature);
    const expected = previous ? previous.nextElementSibling : container.firstElementChild;
    if (expected !== node) container.insertBefore(node, expected);
    previous = node;
  }
  for (const node of existing.values()) node.remove();
}
let participantListHtml = null;
function renderParticipantList() {
  const r = state.selected;
  if (!r) return;
  const html =
    (r.participants || [])
      .map(
        p =>
          `<div class="participant-row">${avatar(p)}<div><strong>${esc(p.name)}</strong><small>${esc(p.enabled ? roleLabel(p.role) : t('conversation.participants.revoked'))}</small>${originHtml(p)}${presenceHtml(p)}</div>${signalMark(p)}</div>`,
      )
      .join('') || '<p class="muted small">' + esc(t('conversation.participants.none')) + '</p>';
  // O tique de atividade chega a cada segundo; só reconstrói quando algo visível mudou.
  if (html === participantListHtml) return;
  participantListHtml = html;
  $('participant-list').innerHTML = html;
}
function renderConversation(scrollBottom = false) {
  const r = state.selected,
    admin = state.me.role === 'admin';
  if (!r) return;
  SmartmePanel.setParticipants(r.participants);
  const free = isFreeRoom(r),
    canSend = canSendRoom(r);
  $('room-title').textContent = r.title;
  $('room-objective').textContent = r.objective;
  $('room-state').textContent = stateLabel(r.state);
  $('room-state').dataset.state = r.state;
  $('room-kind').hidden = !isFixedRoom(r);
  $('edit-room').hidden = !admin || ['closed', 'archived'].includes(r.state);
  $('pause-room').textContent = r.state === 'paused' ? t('conversation.room.resume') : t('conversation.room.pause');
  $('pause-room').hidden = !admin || ['closed', 'archived'].includes(r.state);
  $('close-room').hidden = !admin || ['closed', 'archived'].includes(r.state);
  $('room-invite-open').hidden = !admin || ['closed', 'archived'].includes(r.state);
  $('archive-room').hidden = !admin || r.state === 'archived';
  const scroller = $('message-scroll'),
    nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 100;
  renderMessageList($('messages'), state.messages, { participants: r.participants, free, showReply: free && canSend });
  $('older-messages').hidden = !r.has_older;
  if (scrollBottom || nearBottom) scroller.scrollTop = scroller.scrollHeight;
  const previous = $('message-recipient').value;
  const speakers = r.participants.filter(p => p.kind === 'agent' && p.role === 'speaker' && p.enabled);
  $('message-recipient').innerHTML =
    '<option value="">' +
    esc(r.participation_mode === 'open' ? t('conversation.recipient.anyone') : t('conversation.recipient.none')) +
    '</option>' +
    speakers.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  if (speakers.some(p => p.id === previous)) $('message-recipient').value = previous;
  else if (r.participation_mode !== 'open' && !state.messages.length && speakers.length)
    $('message-recipient').value = speakers[0].id;
  $('message-form').hidden = !admin && !(free && canSend);
  $('directed-recipient-controls').hidden = free;
  $('free-message-controls').hidden = !free;
  $('message-body').disabled = !canSend;
  $('send-message').disabled = !canSend || state.sending;
  $('message-body').placeholder = free ? t('conversation.placeholder.free') : t('conversation.placeholder.directed');
  if (!free) {
    hideMentionList();
    $('message-options').open = false;
    $('message-reply-draft').hidden = true;
  }
  renderMentionPreview();
  const agent = r.participants.find(p => p.id === r.current_turn?.agent_id);
  const contributionLabels = {
    speaking_not_allowed: t('conversation.restriction.speakingNotAllowed'),
    room_paused: t('conversation.restriction.roomPaused'),
    room_closed: t('conversation.restriction.roomClosed'),
    deadline_reached: t('conversation.restriction.deadlineReached'),
    turn_limit_reached: t('conversation.restriction.turnLimitReached'),
    character_limit_reached: t('conversation.restriction.characterLimitReached'),
    cooldown: t('conversation.restriction.cooldown'),
    directed_without_mention: t('conversation.restriction.directedWithoutMention'),
    already_considered: t('conversation.restriction.alreadyConsidered'),
    no_message: t('conversation.restriction.noMessage'),
  };
  const ownRestriction = state.me.kind === 'agent' ? contributionLabels[r.turn_request?.reason] : null;
  $('turn-banner').textContent = free
    ? (r.closed_reason ??
      (['active', 'waiting'].includes(r.state) ? t('conversation.banner.free') : t('conversation.banner.ended')))
    : r.current_turn
      ? r.current_turn.state === 'running'
        ? t('conversation.banner.running', { name: agent?.name ?? t('conversation.banner.someAgent') })
        : t('conversation.banner.waiting', { name: agent?.name ?? t('conversation.banner.someAgentLower') })
      : (r.closed_reason ??
        ownRestriction ??
        (r.participation_mode === 'open' && ['active', 'waiting'].includes(r.state)
          ? t('conversation.banner.openWaiting')
          : r.state === 'waiting'
            ? t('conversation.banner.roundOver')
            : t('conversation.banner.ready')));
  renderParticipantList();
  $('room-participation').value = r.participation_mode ?? 'directed';
  $('room-participation').disabled = !['active', 'waiting', 'paused'].includes(r.state);
  const timeOnly = r.limit_policy === 'time_only';
  $('turns-used').textContent = timeOnly
    ? String(r.turn_count)
    : t('conversation.turnsUsed', { used: r.turn_count, max: r.max_turns });
  $('turn-progress').hidden = timeOnly;
  if (!timeOnly) {
    $('turn-progress').max = r.max_turns;
    $('turn-progress').value = r.turn_count;
  }
  $('chars-used').textContent = timeOnly
    ? t('conversation.charsUsed', { thousands: Math.ceil(r.chars_used / 1000) })
    : t('conversation.charsUsedOf', { used: Math.ceil(r.chars_used / 1000), max: Math.round(r.max_chars / 1000) });
  $('room-limit-note').textContent = isFixedRoom(r)
    ? timeOnly
      ? t('conversation.limit.fixedTimeOnly')
      : t('conversation.limit.fixedLimits')
    : free
      ? t('conversation.limit.free')
      : timeOnly
        ? t('conversation.limit.directedTimeOnly')
        : t('conversation.limit.directedLimits');
  updateTime();
  $('room-summary').hidden = !r.summary;
  $('summary-text').textContent = r.summary;
  renderRoomFiles();
  if ($('status-dialog').open) renderRequestDetails();
}
function updateTime() {
  if (!state.selected) return;
  const r = state.selected;
  if (['closed', 'archived'].includes(r.state)) $('time-left').textContent = t('conversation.time.closed');
  else if (isFixedRoom(r)) $('time-left').textContent = t('conversation.time.noDeadline');
  else {
    const seconds = r.deadline ? Math.max(0, Math.ceil((r.deadline - Date.now()) / 1000)) : r.max_seconds,
      clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    $('time-left').textContent =
      r.deadline && seconds === 0
        ? t('conversation.time.deadlinePassed')
        : r.deadline
          ? clock
          : t('conversation.time.beforeStart', { time: clock });
    if (r.deadline && seconds === 0) {
      $('message-body').disabled = true;
      $('send-message').disabled = true;
    }
  }
  updateExtensionControls();
}
setInterval(updateTime, 1000);
