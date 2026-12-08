// ── panel/files.js
const textFileExtensions = new Set([
  'txt',
  'md',
  'patch',
  'diff',
  'json',
  'jsonl',
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'jsx',
  'py',
  'sh',
  'sql',
  'csv',
  'log',
  'yaml',
  'yml',
  'toml',
  'ini',
  'xml',
  'html',
  'css',
  'svg',
]);
const fileSize = bytes =>
  bytes < 1024
    ? bytes + ' B'
    : bytes < 1024 * 1024
      ? (bytes / 1024).toFixed(1) + ' KiB'
      : (bytes / (1024 * 1024)).toFixed(1) + ' MiB';
// Catálogo: lápides de arquivos retirados só com a opção marcada (include_withdrawn, 1.13).
const fileCatalogView = { withdrawn: false };
// Nome e versão de arquivo para exibir, sem os controles de direção do texto (U+202A a U+202E e U+2066 a
// U+2069) nem os controles C0, DEL e C1 (U+0080 a U+009F); \t a \r viram espaço. O servidor os recusa
// desde a 1.13.2, mas um arquivo gravado antes pode trazê-los, e o <bdi> não basta: um U+2069 no nome
// fecha o isolamento, e um U+202E depois dele inverte o resto da frase (resíduo do SEG-2; C1 no
// SEG-1132B-02). Vale para todo lugar do painel que mostra o nome ou a versão.
// eslint-disable-next-line no-control-regex
const fileTextControls = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu;
const shownFileText = value =>
  typeof value === 'string' ? value.replace(fileTextControls, char => (char >= '\t' && char <= '\r' ? ' ' : '')) : '';
// Versão citada: procura no catálogo e nos arquivos das mensagens carregadas. { name } traz o nome (e a
// versão) escritos pelo autor do arquivo; { label } é texto do painel, porque a lápide não tem nome e o
// arquivo pode não estar em nenhum dos dois.
function fileRef(id) {
  const file =
    state.roomFiles.find(item => item.id === id) ??
    state.messages.flatMap(message => message.files ?? []).find(item => item?.id === id);
  const name = shownFileText(file?.name),
    version = shownFileText(file?.version);
  if (name) return { name: name + (version ? ' ' + version : '') };
  return { label: file?.withdrawn ? t('files.ref.withdrawn') : t('files.ref.other') };
}
function fileRefName(id) {
  const ref = fileRef(id);
  return ref.name ?? ref.label;
}
// Proveniência e versões (1.13, B09): tipo e provedor são declarados; a relação entre versões vem do
// servidor (replaces_file_id e superseded_by), sempre na mesma sala. Campos ausentes (a lápide não
// tem tamanho nem versão) simplesmente não aparecem.
function roomFileFacts(file) {
  const author = [
    file.author_name ?? t('files.facts.participant'),
    file.author_kind === 'agent' ? declaredProvider(file.provider) || t('files.facts.agent') : '',
    shownFileText(file.version),
    Number.isSafeInteger(file.size_bytes) ? fileSize(file.size_bytes) : '',
    file.media_type ? t('files.facts.type', { type: declaredValue(file.media_type) }) : '',
  ];
  const versions = [
    file.replaces_file_id ? t('files.facts.replaces', { name: fileRefName(file.replaces_file_id) }) : '',
    file.superseded_by ? t('files.facts.supersededBy', { name: fileRefName(file.superseded_by) }) : '',
  ];
  return { author: author.filter(Boolean).join(' · '), versions: versions.filter(Boolean).join(' · ') };
}
// Cobertura de busca própria: maior prefixo contíguo buscado; é evidência de busca, não de leitura.
function myFetchText(file) {
  const fetch = file.my_fetch;
  if (!fetch || typeof fetch !== 'object') return '';
  if (fetch.complete === true) return t('files.fetch.complete');
  const bytes = Number.isSafeInteger(fetch.contiguous_bytes) ? fetch.contiguous_bytes : 0;
  // Nada buscado ainda: a linha só faria ruído em todo arquivo.
  if (!bytes) return '';
  return t('files.fetch.partial', { fetched: fileSize(bytes), total: fileSize(file.size_bytes) });
}
const fileVersionsHtml = facts => (facts.versions ? `<small class="file-version">${esc(facts.versions)}</small>` : '');
const manageFiles = manage => manage && state.me?.role === 'admin' && state.me.kind === 'human';
// Lápide (withdrawn presente): o servidor não manda nome, tamanho, SHA-256, descrição, versão,
// download_url nem my_fetch, e leitura e download respondem 410. A cobertura de busca continua
// disponível ao Chefe.
function withdrawnFileCard(file, manage) {
  const withdrawn = typeof file.withdrawn === 'object' ? file.withdrawn : {},
    facts = roomFileFacts(file),
    when = validDate(file.created_at)
      ? ' · ' + t('files.withdrawn.published', { date: dateText(file.created_at) })
      : '',
    reason = withdrawn.reason ? String(withdrawn.reason) : '',
    // Motivo que já termina a frase não ganha outro ponto depois das aspas.
    stop = /[.!?…]$/.test(reason.trim()) ? '' : '.';
  return `<article class="room-file-card withdrawn" data-file-id="${esc(file.id)}" data-withdrawn="true"><strong>${esc(t('files.withdrawn.title'))}</strong><small>${esc(facts.author + when)}</small>${fileVersionsHtml(facts)}<p class="file-tombstone">${esc(validDate(withdrawn.at) ? t('files.withdrawn.byAdminAt', { date: dateText(withdrawn.at) }) : t('files.withdrawn.byAdmin'))}${reason ? '. ' + esc(t('files.withdrawn.reason', { reason })) : ''}${stop} ${esc(t('files.withdrawn.unavailable'))}</p>${manageFiles(manage) ? `<div class="file-actions"><button class="button subtle" type="button" data-file-fetches="${esc(file.id)}">${esc(t('files.action.fetches'))}</button></div>` : ''}</article>`;
}
function roomFileCard(file, { manage = false } = {}) {
  if (file.withdrawn) return withdrawnFileCard(file, manage);
  const url = '/api/files/' + encodeURIComponent(file.id) + '/content',
    text = textFileExtensions.has(String(file.name).split('.').at(-1).toLowerCase()),
    facts = roomFileFacts(file),
    fetched = myFetchText(file);
  return `<article class="room-file-card" data-file-id="${esc(file.id)}"><strong dir="auto">${esc(shownFileText(file.name))}</strong><small>${esc(facts.author)}</small>${fileVersionsHtml(facts)}${file.description ? '<p>' + esc(file.description) + '</p>' : ''}<code class="file-checksum" title="${esc(t('files.checksum'))}">${esc(t('files.checksum'))} ${esc(file.sha256)}</code>${fetched ? `<small class="file-fetch">${esc(fetched)}</small>` : ''}<div class="file-actions"><a class="button subtle" href="${esc(url)}" download>${esc(t('files.action.download'))}</a>${text ? `<button class="button subtle" type="button" data-file-text="${esc(file.id)}">${esc(t('files.action.read'))}</button>` : ''}${manageFiles(manage) ? `<button class="button subtle" type="button" data-file-fetches="${esc(file.id)}">${esc(t('files.action.fetches'))}</button><button class="button subtle" type="button" data-redact-file="${esc(file.id)}">${esc(t('files.action.redact'))}</button><button class="button subtle" type="button" data-withdraw-file="${esc(file.id)}">${esc(t('files.action.withdraw'))}</button>` : ''}</div></article>`;
}
function canUploadRoomFile() {
  return state.filesAvailable === true && canSendRoom() && (state.me?.role === 'admin' || isFreeRoom());
}
function renderRoomFileControls() {
  const allowed = canUploadRoomFile();
  $('file-upload-controls').hidden = !allowed;
  for (const input of $('file-upload-form').querySelectorAll('input,textarea'))
    input.disabled = state.filesUploading || !allowed;
  $('send-room-file').disabled = state.filesUploading || !allowed || !$('room-file-input').files.length;
}
function renderRoomFiles() {
  $('room-files-list').innerHTML =
    state.roomFiles.map(file => roomFileCard(file, { manage: true })).join('') ||
    (state.filesAvailable === false
      ? ''
      : '<p class="muted small">' +
        esc(state.filesAvailable === null ? t('files.list.loading') : t('files.list.empty')) +
        '</p>');
  const quota = state.roomFilesQuota;
  $('room-files-quota').hidden = !quota;
  $('room-files-quota').textContent = quota
    ? t('files.quota', {
        used: fileSize(quota.total_reserved_bytes),
        limit: fileSize(quota.limit_bytes),
        published: fileSize(quota.published_bytes),
        reserved: fileSize(quota.reserved_bytes),
      })
    : '';
  $('room-files-status').textContent =
    state.filesAvailable === true
      ? t('files.list.loaded', { count: state.roomFiles.length }) +
        ' ' +
        (state.roomFilesCursor ? t('files.list.more') : t('files.list.end')) +
        ' ' +
        t('files.list.live')
      : '';
  $('more-room-files').hidden = !state.roomFilesCursor;
  $('more-room-files').disabled = state.filesLoading;
  $('refresh-room-files').disabled = state.filesLoading;
  $('refresh-room-files').textContent = state.filesLoading ? t('files.list.refreshing') : t('files.list.refresh');
  $('files-unavailable').hidden = state.filesAvailable !== false;
  renderRoomFileControls();
  fillReviewFiles();
}
async function loadRoomFiles(roomId = state.selected?.id, { append = false, reset = false } = {}) {
  if (
    !roomId ||
    (append && (!state.roomFilesCursor || state.filesLoading)) ||
    (!append && !reset && state.filesAvailable === true)
  )
    return;
  const userId = state.me?.id,
    revision = ++state.filesRevision,
    query = new URLSearchParams({ limit: '200' });
  if (append) query.set('cursor', state.roomFilesCursor);
  if (fileCatalogView.withdrawn) query.set('include_withdrawn', 'true');
  state.filesLoading = true;
  renderRoomFiles();
  const current = () => state.me?.id === userId && state.selected?.id === roomId && state.filesRevision === revision;
  try {
    const out = await api('/rooms/' + encodeURIComponent(roomId) + '/files?' + query);
    if (!current()) return;
    state.roomFiles = append
      ? [...new Map([...state.roomFiles, ...out.files].map(file => [file.id, file])).values()]
      : out.files;
    state.roomFilesCursor = out.next_cursor ?? null;
    state.roomFilesQuota = out.quota ?? null;
    state.filesAvailable = true;
  } catch (error) {
    if (![404, 503].includes(error.status)) throw error;
    if (!current()) return;
    if (!append) {
      state.roomFiles = [];
      state.roomFilesCursor = null;
      state.roomFilesQuota = null;
      state.filesAvailable = false;
    }
  } finally {
    if (current()) {
      state.filesLoading = false;
      renderRoomFiles();
      refreshReviewNames();
    }
  }
}
async function openRoomFiles() {
  if (!state.selected) return;
  $('files-room-title').textContent = state.selected.title;
  $('files-dialog-content').append($('room-files-panel'));
  $('files-dialog').showModal();
  await loadRoomFiles();
}
async function readFileText(id, cursor) {
  if (state.fileTextLoading) return;
  const userId = state.me?.id;
  state.fileTextLoading = true;
  $('file-text-next').disabled = true;
  try {
    const query = new URLSearchParams({ max_bytes: '16384' });
    if (cursor) query.set('cursor', cursor);
    const out = await api('/files/' + encodeURIComponent(id) + '/text?' + query);
    if (state.me?.id !== userId) return;
    state.fileTextId = id;
    state.fileTextCursor = out.next_cursor;
    $('file-text-title').textContent = shownFileText(out.file.name);
    $('file-text-content').textContent = out.text;
    $('file-text-status').textContent = out.truncated
      ? t('files.text.more', { size: fileSize(out.bytes_read) })
      : t('files.text.end', { size: fileSize(out.bytes_read) });
    $('file-text-next').hidden = !out.next_cursor;
    if (!$('file-text-dialog').open) $('file-text-dialog').showModal();
  } finally {
    state.fileTextLoading = false;
    $('file-text-next').disabled = false;
  }
}
async function sendRoomFile() {
  if (state.filesUploading) return;
  if (!canUploadRoomFile()) throw new Error(t('files.upload.notAllowed'));
  const file = $('room-file-input').files[0];
  if (!file) return;
  if (file.size > 10 * 1024 * 1024) throw new Error(t('files.upload.tooLarge'));
  const roomId = state.selected.id,
    userId = state.me.id,
    description = $('room-file-description').value.trim(),
    version = $('room-file-version').value.trim();
  const sameUser = () => {
    if (state.me?.id !== userId) throw new Error(t('files.upload.sessionChanged'));
  };
  state.filesUploading = true;
  renderRoomFileControls();
  try {
    $('file-upload-status').textContent = t('files.upload.checking');
    const bytes = await file.arrayBuffer(),
      sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), value =>
        value.toString(16).padStart(2, '0'),
      ).join('');
    sameUser();
    const signature = JSON.stringify([roomId, file.name, file.size, sha256, description, version]);
    if (state.fileUpload?.signature !== signature)
      state.fileUpload = { signature, beginKey: crypto.randomUUID(), publishKey: crypto.randomUUID(), uploadId: null };
    const attempt = state.fileUpload;
    let upload;
    if (attempt.uploadId) upload = (await api('/files/uploads/' + encodeURIComponent(attempt.uploadId))).upload;
    else {
      upload = (
        await api('/files/uploads', {
          method: 'POST',
          data: {
            room_id: roomId,
            name: file.name,
            size_bytes: file.size,
            sha256,
            description,
            version,
            request_key: attempt.beginKey,
          },
        })
      ).upload;
      attempt.uploadId = upload.id;
    }
    sameUser();
    if (['failed', 'expired'].includes(upload.state)) {
      state.fileUpload = null;
      throw new Error(t('files.upload.notResumable'));
    }
    if (upload.state === 'pending') {
      $('file-upload-status').textContent = t('files.upload.sending', { size: fileSize(file.size) });
      const response = await fetch('/api/files/uploads/' + encodeURIComponent(upload.id) + '/content', {
        method: 'PUT',
        redirect: 'error',
        headers: { 'Content-Type': 'application/octet-stream', 'X-CSRF-Token': state.csrf },
        body: bytes,
      });
      const out = await readJsonBody(response);
      if (!response.ok || !out.parsed) {
        if (response.status === 401) showLogin();
        throw responseError(response, out.value);
      }
      upload = out.value.upload;
    }
    sameUser();
    if (!['ready', 'published'].includes(upload.state)) throw new Error(t('files.upload.inProgress'));
    $('file-upload-status').textContent = t('files.upload.publishing');
    await api('/files/uploads/' + encodeURIComponent(upload.id) + '/publish', {
      method: 'POST',
      data: { request_key: attempt.publishKey, notify: 'room', requires_response: false },
    });
    sameUser();
    state.fileUpload = null;
    $('file-upload-form').reset();
    $('file-upload-status').textContent = t('files.upload.published', { name: shownFileText(file.name) });
    if (state.selected?.id === roomId) {
      await refresh();
      await loadRoomFiles(roomId, { reset: true });
    } else await loadRooms();
    toast(t('files.upload.shared'));
  } catch (error) {
    if (state.me?.id === userId) $('file-upload-status').textContent = error.message;
    throw error;
  } finally {
    state.filesUploading = false;
    renderRoomFileControls();
  }
}
