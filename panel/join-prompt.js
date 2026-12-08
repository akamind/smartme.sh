// ── panel/join-prompt.js
// Pedido de entrada de agente novo (1.16.2): além da lista "Conexões pendentes" em
// Participantes, o Chefe decide num popup. Ele abre quando um pedido chega (o evento join_requests leva ao
// refresh, que relê GET /api/requests) e ao entrar no painel com pedido pendente. Um pedido por vez, com o
// mesmo formulário e as mesmas rotas da lista. "Decidir depois", × ou Esc adiam os pedidos pendentes naquele
// momento: eles não reabrem nesta página e seguem na lista; um pedido que chegar depois abre o popup de novo.
// O foco vai para o título, não para um controle: quem estava digitando não aprova nem adia sem querer.
async function approveJoinRequest(form) {
  const f = new FormData(form);
  await api(`/requests/${form.dataset.request}`, {
    method: 'POST',
    data: { action: 'approve', rooms: f.getAll('room').map(id => ({ room_id: id, role: f.get('role') })) },
  });
}
async function rejectJoinRequest(id) {
  await api(`/requests/${id}`, { method: 'POST', data: { action: 'reject' } });
}
// O painel só fecha o popup quando não sobra pedido pendente sem adiar (decidido, sumido ou fim da sessão).
function closeJoinPrompt() {
  if ($('join-request-dialog').open) $('join-request-dialog').close();
}
function promptJoinRequest() {
  const dialog = $('join-request-dialog'),
    pending = state.me?.role === 'admin' ? state.requests.filter(r => !state.joinDismissed.has(r.id)) : [],
    shown = dialog.open ? pending.find(r => r.id === dialog.dataset.request) : null,
    current = shown ?? pending[0];
  if (!current) return closeJoinPrompt();
  $('join-request-queue').textContent =
    pending.length > 1 ? t('join-prompt.queue', { index: pending.indexOf(current) + 1, total: pending.length }) : '';
  // O mesmo pedido continua à vista: o formulário fica como está, com o que o Chefe já marcou.
  if (shown) return;
  dialog.dataset.request = current.id;
  $('join-request-error').textContent = '';
  $('join-request-popup').innerHTML = requestFormHtml(current);
  if (!dialog.open) dialog.showModal();
  $('join-request-title').focus();
}
async function decideJoinRequest(action, message) {
  const dialog = $('join-request-dialog');
  if (dialog.dataset.busy === 'true') return;
  dialog.dataset.busy = 'true';
  $('join-request-error').textContent = '';
  try {
    await action();
  } catch (error) {
    // Recusa do servidor (pedido já decidido, expirado, sala fechada): fica à vista no popup.
    $('join-request-error').textContent = error.message || t('join-prompt.error.fallback');
    return;
  } finally {
    dialog.dataset.busy = '';
  }
  toast(message);
  // O refresh relê os pedidos: o popup passa ao próximo ou fecha.
  await refresh().catch(error => toastError(error.message));
}
$('join-request-popup').addEventListener('submit', e => {
  e.preventDefault();
  return decideJoinRequest(() => approveJoinRequest(e.target), t('join-prompt.approved'));
});
$('join-request-popup').addEventListener('click', e => {
  const button = e.target.closest('[data-reject]');
  if (button) return decideJoinRequest(() => rejectJoinRequest(button.dataset.reject), t('join-prompt.rejected'));
});
// Fechado pelo Chefe (Decidir depois, × ou Esc): adia os pedidos pendentes agora. Fechado pelo painel, não
// sobra pendente sem adiar (closeJoinPrompt), e adiar de novo não muda nada.
$('join-request-dialog').addEventListener('close', () => {
  for (const r of state.requests) state.joinDismissed.add(r.id);
});
