// ── panel/boot.js
// Página estática na língua escolhida (public/i18n.js), depois de todo o catálogo do painel registrado.
SmartmeI18n.translatePage();
(async () => {
  try {
    const out = await api('/me');
    state.me = out.principal;
    state.csrf = out.csrf;
    showApp();
    await loadRooms();
    const first = firstOpenRoom();
    if (first) await loadRoom(first.id, { reset: true });
  } catch {
    showLogin();
  }
})();
