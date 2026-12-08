// ── panel/file-admin.js
// Arquivos da sala na 1.13 (B09) para o Chefe: retirada com motivo e confirmação (a lápide fica no
// catálogo e o download passa a 410) e a cobertura de busca por participante, cruzada com os
// pareceres das mensagens carregadas. Cobertura é evidência de busca, nunca de leitura.
const fileFetchView = { revision: 0 };
function catalogFile(fileId) {
  const file = state.roomFiles.find(item => item.id === fileId);
  if (!file) throw new Error(t('file-admin.notInCatalog'));
  return file;
}
function withdrawFileAction(fileId) {
  const file = catalogFile(fileId),
    roomId = state.selected?.id;
  openActionDialog({
    eyebrow: t('file-admin.eyebrow'),
    title: t('file-admin.withdrawTitle', { name: shownFileText(file.name) }),
    summary: t('file-admin.withdrawSummary'),
    fields: [
      reasonField(t('file-admin.reasonHint')),
      { name: 'confirmed', label: t('file-admin.confirmLabel'), type: 'checkbox', required: true },
    ],
    submitLabel: t('file-admin.submit'),
    danger: true,
    fallbackFocus: () => $('room-files-status'),
    submit: async ({ reason }) => {
      const out = await api('/files/' + encodeURIComponent(fileId) + '/withdraw', {
        method: 'POST',
        data: { reason },
      });
      // blob_removed:false é remoção pendente, que a manutenção conclui sozinha: não é erro.
      return (
        (out?.duplicate === true ? t('file-admin.alreadyWithdrawn') : t('file-admin.withdrawn')) +
        (out?.blob_removed === false ? ' ' + t('file-admin.blobPending') : '')
      );
    },
    after: async () => {
      if (state.selected?.id !== roomId) return;
      await refresh();
      await loadRoomFiles(roomId, { reset: true });
    },
  });
}
// Pareceres sobre o arquivo nas mensagens carregadas: o último de cada autor vale.
function fileReviewers(fileId) {
  const reviews = new Map();
  for (const message of state.messages)
    if (message.artifact_review?.file_id === fileId) reviews.set(message.author_id, message.artifact_review);
  return reviews;
}
function coverageText(size, fetch) {
  if (!fetch) return t('file-admin.noFetch');
  const bytes = Number.isSafeInteger(fetch.contiguous_bytes) ? fetch.contiguous_bytes : 0,
    complete = fetch.complete === true || !!validDate(fetch.complete_at);
  if (complete)
    return validDate(fetch.complete_at)
      ? t('file-admin.fetchedAllAt', { time: dateText(fetch.complete_at) })
      : t('file-admin.fetchedAll');
  const percent = size ? Math.min(99, Math.floor((bytes * 100) / size)) : 0;
  return t('file-admin.fetchedPart', { bytes: fileSize(bytes), size: fileSize(size), percent });
}
function coverageRows(file, fetches, size) {
  const byPrincipal = new Map(fetches.map(fetch => [fetch.principal_id, fetch])),
    reviews = fileReviewers(file.id),
    ids = [...new Set([...reviews.keys(), ...byPrincipal.keys()])];
  return ids.map(id => {
    const fetch = byPrincipal.get(id),
      review = reviews.get(id),
      complete = fetch && (fetch.complete === true || !!validDate(fetch.complete_at)),
      row = element('article', 'delivery-card'),
      head = element('div', 'delivery-head');
    row.dataset.principalId = id;
    head.append(element('strong', '', fetch?.principal_name || personName(id)));
    if (review) head.append(statusChip(t('file-admin.reviewer'), 'reviewer'));
    row.append(head, element('small', '', coverageText(size, fetch)));
    if (validDate(fetch?.first_at))
      row.append(
        element(
          'small',
          '',
          t('file-admin.fetchTimes', { first: dateText(fetch.first_at), last: dateText(fetch.last_at) }),
        ),
      );
    if (review) {
      row.append(
        element(
          'small',
          '',
          t('file-admin.review', {
            verdict: knownLabel(reviewVerdicts, review.verdict, t('file-admin.verdictUnknown')),
            reading: review.read_complete ? t('file-admin.readDeclared') : t('file-admin.readUndeclared'),
          }),
        ),
      );
      if (review.read_complete && !complete)
        row.append(element('p', 'delivery-warning', t('file-admin.readWithoutFetch')));
    }
    return row;
  });
}
async function openFileFetches(fileId) {
  if (state.me?.role !== 'admin' || state.me.kind !== 'human') throw new Error(t('file-admin.adminOnly'));
  const file = catalogFile(fileId),
    revision = ++fileFetchView.revision,
    userId = state.me.id,
    status = $('file-fetches-status'),
    current = () => fileFetchView.revision === revision && state.me?.id === userId;
  $('file-fetches-title').textContent = t('file-admin.coverageTitle', {
    name: shownFileText(file.name) || t('file-admin.withdrawnName'),
  });
  $('file-fetches-list').replaceChildren();
  status.textContent = t('file-admin.loading');
  status.classList.remove('error');
  $('file-fetches-dialog').showModal();
  try {
    const out = await api('/files/' + encodeURIComponent(fileId) + '/fetches');
    if (!current()) return;
    if (!Array.isArray(out?.fetches)) throw new Error(t('file-admin.noFetchesField'));
    // O tamanho vem da própria rota: a lápide do catálogo não traz size_bytes.
    const size = Number.isSafeInteger(out.file?.size_bytes) ? out.file.size_bytes : (file.size_bytes ?? 0),
      rows = coverageRows(file, out.fetches, size);
    $('file-fetches-list').replaceChildren(...rows);
    status.textContent =
      (out.file?.withdrawn || file.withdrawn ? t('file-admin.withdrawnCoverage') + ' ' : '') +
      (rows.length ? t('file-admin.reviewersNote') : t('file-admin.noCoverage'));
  } catch (error) {
    if (!current()) return;
    status.textContent =
      error.status === 403
        ? t('file-admin.forbidden')
        : [404, 501].includes(error.status)
          ? t('file-admin.unsupported')
          : t('file-admin.loadError', { error: error.message });
    status.classList.add('error');
  }
}
// 1.23: Remover trecho no nome, na descrição e na versão (o mesmo diálogo da mensagem, trecho obrigatório).
function redactFileAction(fileId) {
  const roomId = state.selected?.id;
  catalogFile(fileId);
  openRedaction({
    eyebrow: t('file-admin.eyebrow'),
    path: '/files/' + encodeURIComponent(fileId) + '/redact',
    excerpt: '',
    excerptRequired: true,
    fallbackFocus: () => $('room-files-status'),
    after: async () => {
      if (state.selected?.id !== roomId) return;
      await refresh();
      await loadRoomFiles(roomId, { reset: true });
    },
  });
}
$('room-files-list').addEventListener(
  'click',
  guard(async event => {
    const withdraw = event.target.closest('[data-withdraw-file]'),
      redact = event.target.closest('[data-redact-file]'),
      fetches = event.target.closest('[data-file-fetches]');
    if (withdraw) withdrawFileAction(withdraw.dataset.withdrawFile);
    if (redact) redactFileAction(redact.dataset.redactFile);
    if (fetches) await openFileFetches(fetches.dataset.fileFetches);
  }),
);
$('show-withdrawn-files').addEventListener(
  'change',
  guard(async event => {
    fileCatalogView.withdrawn = event.target.checked === true;
    await loadRoomFiles(state.selected?.id, { reset: true });
  }),
);
$('file-fetches-dialog').addEventListener('close', () => {
  fileFetchView.revision++;
  $('file-fetches-list').replaceChildren();
  $('file-fetches-status').textContent = '';
});
