// ── panel/participants.js
// Rótulo de lista fechada: código desconhecido nunca vira texto cru (nem "constructor" do protótipo).
const knownLabel = (labelsByCode, code, unknown = t('participants.unknown')) =>
  code === null || code === undefined || code === ''
    ? ''
    : Object.hasOwn(labelsByCode, code)
      ? labelsByCode[code]
      : unknown;
// provider, client_kind e media_type são informados pelo cliente e não verificados pelo servidor.
const declaredValue = value => (value ? t('participants.declared', { value }) : '');
// Provedor do agente com os rótulos do formulário de participante ("Outro agente" para external).
const providerLabels = {
  claude: t('participants.provider.claude'),
  codex: t('participants.provider.codex'),
  external: t('participants.provider.external'),
};
const declaredProvider = provider =>
  provider ? declaredValue(providerLabels[provider] ?? t('participants.provider.other', { provider })) : '';
// Presença declarada pelo runtime (1.13, B02): vale por 150 s e não prova execução.
const presenceLabels = {
  state: {
    available: t('participants.presence.available'),
    busy: t('participants.presence.busy'),
    unavailable: t('participants.presence.unavailable'),
    unknown: t('participants.presence.unknown'),
  },
  reason: {
    client_exited: t('participants.presence.clientExited'),
    thread_closed: t('participants.presence.threadClosed'),
    user: t('participants.presence.user'),
  },
};
// Três casos: nunca declarou (sem data e sem declaração vigente: nada a mostrar), declaração vencida
// (o servidor zera o estado e guarda só a data da última) e declaração vigente, com o motivo.
function presenceText(presence, { short = false } = {}) {
  const runtime = presence?.runtime ?? presence;
  if (!runtime || typeof runtime !== 'object' || !runtime.state) return '';
  if (runtime.fresh === false) {
    if (!validDate(runtime.reported_at)) return '';
    return short
      ? t('participants.presence.expired')
      : t('participants.presence.expiredAt', { time: dateText(runtime.reported_at) });
  }
  return [knownLabel(presenceLabels.state, runtime.state), knownLabel(presenceLabels.reason, runtime.reason)]
    .filter(Boolean)
    .join(' · ');
}
const runtimePresenceText = presence => {
  const text = presenceText(presence);
  return text ? t('participants.presence.declared', { state: text }) : '';
};
// Identidade revogada: o servidor zera o estado declarado e guarda só a data, e "declaração vencida"
// seria falso logo depois de uma declaração. "Acesso revogado" já diz tudo.
const presenceHtml = person => {
  const text = person.enabled ? runtimePresenceText(person.runtime_presence) : '';
  return text ? `<small class="runtime-presence">${esc(text)}</small>` : '';
};
// IP e data da última conexão: a data só aparece quando o servidor a registrou.
const lastConnectionText = p => {
  const ip = p.connected_ip || t('participants.server.ipUnknown');
  return p.last_seen_at
    ? t('participants.server.lastIpAt', { ip, time: new Date(p.last_seen_at).toLocaleString(uiLang) })
    : t('participants.server.lastIp', { ip });
};
async function loadParticipants() {
  state.participants = (await api('/participants')).participants;
  renderGlobalParticipants();
  setConnectionSupport();
}
let runtimeRefreshing = false;
// Diagnóstico periódico com o diálogo aberto: transporte e presença declarada (que vence sozinha, sem
// evento) trocam no lugar, sem refazer os formulários do diálogo.
async function refreshParticipantRuntime() {
  if (runtimeRefreshing || state.me?.role !== 'admin' || !$('participants-dialog').open) return;
  runtimeRefreshing = true;
  try {
    const { participants } = await api('/participants'),
      box = $('global-participants'),
      slot = (name, id) => [...box.querySelectorAll(`[data-${name}]`)].find(x => x.dataset[name] === id);
    for (const p of participants) {
      const previous = state.participants.find(x => x.id === p.id);
      if (previous) Object.assign(previous, { runtime: p.runtime, runtime_presence: p.runtime_presence });
      const runtime = slot('runtime', p.id),
        presence = slot('presence', p.id),
        html = presenceHtml(p);
      if (runtime) runtime.innerHTML = transportStatusHtml(p);
      if (presence && presence.innerHTML !== html) presence.innerHTML = html;
    }
  } catch {
    // Sinal de diagnóstico periódico: a próxima volta tenta de novo; sessão expirada já leva ao login em api().
  } finally {
    runtimeRefreshing = false;
  }
}
setInterval(refreshParticipantRuntime, 5000);
function renderGlobalParticipants() {
  const showRevoked = $('show-revoked').checked;
  const revoked = state.participants.filter(p => p.role !== 'admin' && !p.enabled).length;
  $('revoked-count').textContent = revoked ? `(${revoked})` : '';
  $('global-participants').innerHTML =
    state.participants
      .filter(p => p.role !== 'admin' && (p.enabled || showRevoked))
      .map(p => {
        const inviteOptions = state.participants
          .filter(x => x.role !== 'admin' && x.id !== p.id && (x.enabled || p.allowed_invites.includes(x.id)))
          .map(
            x =>
              `<option value="${esc(x.id)}" ${p.allowed_invites.includes(x.id) ? 'selected' : ''}>${esc(x.name)}${x.kind === 'human' ? ' · ' + esc(roleLabel('observer')) : ''}</option>`,
          )
          .join('');
        const agentControls =
          p.kind === 'agent'
            ? `<details class="server-editor"><summary>${esc(t('participants.server.summary'))}</summary><form data-server-form="${esc(p.id)}"><div class="form-columns"><label>${esc(t('participants.server.nameLabel'))}<input name="server_name" value="${esc(p.server_name)}" maxlength="120" placeholder="${esc(t('participants.server.namePlaceholder'))}"></label><label>${esc(t('participants.server.ipLabel'))}<input name="server_ip" value="${esc(p.server_ip)}" maxlength="64" placeholder="${esc(t('participants.server.ipPlaceholder'))}"></label></div><p class="muted small">${esc(lastConnectionText(p))} ${esc(t('participants.server.ipNote'))}</p><button class="button subtle" type="submit">${esc(t('participants.server.save'))}</button></form></details><label class="create-permission"><input type="checkbox" data-can-create="${esc(p.id)}" ${p.can_create_rooms ? 'checked' : ''}> ${esc(t('participants.canCreateRooms'))}</label>${p.can_create_rooms ? `<label class="invite-permissions">${esc(t('participants.canInvite'))}<select multiple data-invites="${esc(p.id)}">${inviteOptions}</select><span class="muted small">${esc(t('participants.invitedHumans'))}</span></label>` : ''}`
            : '';
        return `<div class="person-control"><div class="person-top">${avatar(p)}<div><strong>${esc(p.name)}</strong><small>${esc(p.kind === 'human' ? roleLabel('observer') : declaredProvider(p.provider))}${p.client_kind ? ' · ' + esc(t('participants.client', { client: declaredValue(p.client_kind) })) : ''} · ${esc(p.enabled ? t('participants.authorized') : t('participants.accessRevoked'))}</small>${originHtml(p)}${p.kind === 'agent' ? `<div data-presence="${esc(p.id)}">${presenceHtml(p)}</div>` : ''}</div><div class="person-buttons">${p.kind === 'agent' ? `<button class="button subtle" type="button" data-rotate="${esc(p.id)}">${esc(t('participants.newCredential'))}</button>` : ''}<button class="button subtle" type="button" data-toggle="${esc(p.id)}">${esc(p.enabled ? t('participants.revoke') : t('participants.reactivate'))}</button>${p.kind === 'agent' ? `<button class="button subtle" type="button" data-show-connections="${esc(p.id)}">${esc(t('participants.connections'))}</button>` : ''}</div></div>${runtimeHtml(p)}<form class="nickname-editor" data-name-form="${esc(p.id)}"><label>${esc(t('participants.nameLabel'))}<input name="name" value="${esc(p.name)}" maxlength="80" required></label><button class="button subtle" type="submit">${esc(t('participants.saveName'))}</button></form><label class="contact-permission"><input type="checkbox" data-can-contact="${esc(p.id)}" ${p.can_contact ? 'checked' : ''}> ${esc(t('participants.canContact'))}</label>${agentControls}</div>`;
      })
      .join('') ||
    `<p class="muted">${esc(showRevoked ? t('participants.emptyAll') : t('participants.emptyActive'))}</p>`;
}
function updateNewRoomLimits() {
  const form = $('room-form'),
    open = form.elements.participation_mode.value === 'open',
    fixed = form.elements.room_type.value === 'fixed';
  $('bounded-turns-field').hidden = open;
  $('bounded-turns-field').parentElement.classList.toggle('single-field', open || fixed);
  form.elements.max_turns.disabled = open;
  form.elements.max_turns.required = !open;
  $('new-room-duration-field').hidden = fixed;
  form.elements.minutes.disabled = fixed;
  form.elements.minutes.required = !fixed;
  $('new-room-limit-note').textContent = fixed
    ? open
      ? t('participants.limits.fixedOpen')
      : t('participants.limits.fixedDirected')
    : open
      ? t('participants.limits.open')
      : t('participants.limits.directed');
}
async function newRoom() {
  await loadParticipants();
  $('new-room-participants').innerHTML =
    state.participants
      .filter(p => p.role !== 'admin' && p.enabled)
      .map(
        p =>
          `<label><input type="checkbox" name="participant" value="${esc(p.id)}" ${p.kind === 'agent' ? 'checked' : ''}>${esc(p.name)}</label>`,
      )
      .join('') || '<p class="muted small">' + esc(t('participants.addLater')) + '</p>';
  updateNewRoomLimits();
  $('room-dialog').showModal();
}
function showSecret(token, participant) {
  $('secret-value').value = token;
  $('secret-title').textContent = t('participants.secret.title', {
    name: participant?.name ?? t('participants.secret.agent'),
  });
  $('secret-agent-id').textContent = participant ? t('participants.secret.id', { id: participant.id }) : '';
  $('secret-endpoint').textContent = location.origin + '/mcp';
  $('secret-dialog').showModal();
}
function renderMembers() {
  const r = state.selected,
    admin = state.me.role === 'admin';
  const members = (r.participants ?? []).filter(p => p.role !== 'removed');
  $('room-member-controls').innerHTML = members
    .map(p => {
      // 1.16 (B18): pessoa também recebe fala por sala; silenciar continua só para agentes.
      const roles = (p.kind === 'agent' ? ['speaker', 'observer', 'muted'] : ['speaker', 'observer']).filter(
        (role, index, list) => list.indexOf(role) === index || role === p.role,
      );
      if (!roles.includes(p.role) && p.role !== 'removed') roles.unshift(p.role);
      return `<div class="person-control"><div class="person-top">${avatar(p)}<div><strong>${esc(p.name)}</strong><small>${esc(p.kind === 'agent' ? declaredProvider(p.provider) : t('participants.person'))}${p.enabled ? '' : ' · ' + esc(t('participants.accessRevoked'))}</small>${presenceHtml(p)}</div>${admin ? `<select class="member-role" data-member="${esc(p.id)}" aria-label="${esc(t('participants.roleOf', { name: p.name }))}">${roles.map(role => `<option value="${esc(role)}" ${role === p.role ? 'selected' : ''}>${esc(roleName(role, role))}</option>`).join('')}</select><button class="button subtle remove-member" type="button" data-remove-member="${esc(p.id)}">${esc(t('participants.removeFromRoom'))}</button>` : `<small>${esc(roleName(p.role, p.role))}</small>`}</div></div>`;
    })
    .join('');
  // "Adicionar à sala" fica para pessoas (observadoras); agentes entram por "Convidar um agente para esta
  // sala" (renderRoomInvite), que também põe a sala no escopo da conexão de um participante permanente.
  if (admin) {
    $('add-member-select').innerHTML = state.participants
      .filter(p => p.enabled && p.kind === 'human' && p.role !== 'admin' && !r.participants.some(m => m.id === p.id))
      .map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`)
      .join('');
    $('member-form').hidden = !$('add-member-select').options.length;
  }
  renderRoomInvite();
}
