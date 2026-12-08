// ── panel/message-admin.js
// Remoção de trecho pelo Chefe (1.16): numa mensagem da sala ou, pela auditoria, numa DM. O trecho
// selecionado dentro da mensagem já vem no campo; com o campo vazio, sai a mensagem inteira. O trecho
// só vai no POST: o painel não o guarda no estado nem o repete em avisos.
const humanAdmin = () => state.me?.role === 'admin' && state.me?.kind === 'human';
const redactionText = message =>
  message.redaction_reason
    ? t('message-admin.editedReason', { reason: message.redaction_reason })
    : t('message-admin.edited');
// Nota sob o texto de uma mensagem editada; null sem remoção. Texto do servidor só por textContent.
function redactionNote(message) {
  if (!message?.redacted_at) return null;
  return element('small', 'redaction-note', redactionText(message));
}
function redactionNoteHtml(message) {
  return message?.redacted_at ? `<small class="redaction-note">${esc(redactionText(message))}</small>` : '';
}
// Texto selecionado só quando a seleção inteira está dentro da mensagem.
function selectedExcerpt(root) {
  const selection = typeof getSelection === 'function' ? getSelection() : null;
  if (!root || !selection || selection.isCollapsed || !selection.rangeCount) return '';
  const range = selection.getRangeAt(0);
  if (!within(range.startContainer, root) || !within(range.endContainer, root)) return '';
  return selection.toString().trim();
}
function redactSummary(out) {
  if (out?.duplicate === true) return t('message-admin.alreadyRemoved');
  const count = Number.isSafeInteger(out?.occurrences) ? out.occurrences : 1;
  return (
    (count > 1 ? t('message-admin.removedCount', { count }) : t('message-admin.removed')) +
    (out?.storage_purged === false ? ' ' + t('message-admin.purgePending') : '')
  );
}
// excerptRequired (1.23, arquivo): o trecho é obrigatório e a dica diz onde ele sai.
function openRedaction({ eyebrow, path, excerpt, after, fallbackFocus, excerptRequired = false }) {
  openActionDialog({
    eyebrow,
    title: t('message-admin.title'),
    summary: t('message-admin.summary'),
    fields: [
      {
        name: 'excerpt',
        label: t('message-admin.excerptLabel'),
        type: 'textarea',
        maxLength: 16000,
        value: excerpt,
        required: excerptRequired,
        hint: excerptRequired ? t('message-admin.fileExcerptHint') : t('message-admin.excerptHint'),
      },
      reasonField(t('message-admin.reasonHint')),
      { name: 'confirmed', label: t('message-admin.confirmLabel'), type: 'checkbox', required: true },
    ],
    submitLabel: t('message-admin.submit'),
    danger: true,
    fallbackFocus,
    submit: async ({ excerpt: text, reason }) =>
      redactSummary(await api(path, { method: 'POST', data: { reason, ...(text ? { excerpt: text } : {}) } })),
    after,
  });
}
function redactRoomMessage(button) {
  const roomId = state.selected?.id,
    messageId = Number(button.dataset.redactMessage);
  if (!roomId || !Number.isSafeInteger(messageId)) return;
  openRedaction({
    eyebrow: t('message-admin.roomEyebrow'),
    path: `/rooms/${encodeURIComponent(roomId)}/messages/${messageId}/redact`,
    excerpt: selectedExcerpt(button.closest('[data-message-id]')?.querySelector('.message-body')),
    fallbackFocus: () => $('messages'),
    after: async () => {
      if (state.selected?.id !== roomId) return;
      dropLoadedMessages();
      await refresh();
    },
  });
}
function redactDirectMessage(button) {
  const messageId = Number(button.dataset.redactDirect);
  if (!Number.isSafeInteger(messageId)) return;
  openRedaction({
    eyebrow: t('message-admin.directEyebrow'),
    path: `/audit/direct/messages/${messageId}/redact`,
    excerpt: selectedExcerpt(button.closest('[data-audit-message-id]')?.querySelector('p')),
    fallbackFocus: () => $('audit-messages'),
    after: () => loadAuditMessages({ reset: true }),
  });
}
// Uma mensagem já carregada pode ter mudado (remoção): a sala volta à página mais recente, e as
// anteriores vêm de novo pelo "carregar mais".
function dropLoadedMessages() {
  state.messages = [];
  state.hasOlder = undefined;
}
$('messages').addEventListener('click', event => {
  const button = event.target.closest('[data-redact-message]');
  if (button && humanAdmin()) redactRoomMessage(button);
});
$('audit-messages').addEventListener('click', event => {
  const button = event.target.closest('[data-redact-direct]');
  if (button && humanAdmin()) redactDirectMessage(button);
});
