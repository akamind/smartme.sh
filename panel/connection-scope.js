// ── panel/connection-scope.js
// Escopo de salas de uma conexão (POST /api/connections/:id/rooms): só salas em que o participante já
// é membro; o servidor confere o papel. Vale para pedidos futuros, sem redirecionar os antigos.
// "Ampliar" só oferece salas fora do escopo e começa sem sala escolhida; "Mudar papel" parte do papel
// atual de cada sala. Rebaixar a observador ou retirar uma sala em que a conexão fala pede confirmação:
// a conexão deixa de executar ali e, se for a rota da sala, os pedidos novos ficam sem executor.
const scopeOf = (connectionId, roomId) =>
  state.connectionItems.find(item => item.id === connectionId)?.rooms?.find(room => room.room_id === roomId) ?? null;
function scopeRow(connection, scope, member) {
  const row = element('div', 'status-row scope-row'),
    title = roomTitle(scope.room_id),
    label = element('label', 'scope-role', t('connection-scope.role')),
    role = document.createElement('select');
  Object.assign(role.dataset, { scopeRoleFor: connection.id, scopeRoom: scope.room_id });
  role.setAttribute('aria-label', t('connection-scope.roleIn', { room: title }));
  role.append(new Option(roleLabel('observer'), 'observer'));
  // O papel da conexão não passa do papel do participante na sala (o servidor confere).
  if (member?.role === 'speaker' || scope.role === 'speaker') role.append(new Option(roleLabel('speaker'), 'speaker'));
  role.value = scope.role;
  label.append(role);
  row.append(
    element('strong', '', title),
    label,
    actionButton(t('connection-scope.changeRole'), { scopeChange: connection.id, scopeRoom: scope.room_id }),
    actionButton(t('connection-scope.remove'), { scopeRemove: connection.id, scopeRoom: scope.room_id }),
  );
  return row;
}
function scopeEditor(connection, scopes, members) {
  const inScope = new Set(scopes.map(scope => scope.room_id)),
    candidates = members.filter(room => !inScope.has(room.room_id));
  if (!members.length) return element('p', 'muted small', t('connection-scope.noRooms'));
  if (!candidates.length) return element('p', 'muted small', t('connection-scope.allInScope'));
  const box = element('div', ''),
    form = element('div', 'scope-editor'),
    room = document.createElement('select'),
    role = document.createElement('select'),
    roomLabel = element('label', '', t('connection-scope.roomOutside')),
    roleLabelNode = element('label', '', t('connection-scope.roleHere'));
  room.dataset.scopeRoomSelect = connection.id;
  role.dataset.scopeRoleSelect = connection.id;
  room.append(new Option(t('connection-scope.chooseRoom'), ''));
  // Só o título na opção (o select nativo corta texto longo); o papel do participante na sala
  // escolhida aparece por extenso na dica abaixo (scopeRoomHint).
  for (const item of candidates) room.append(new Option(item.title, item.room_id));
  role.append(new Option(roleLabel('observer'), 'observer'), new Option(roleLabel('speaker'), 'speaker'));
  room.value = '';
  role.value = 'observer';
  roomLabel.append(room);
  roleLabelNode.append(role);
  form.append(roomLabel, roleLabelNode, actionButton(t('connection-scope.widen'), { scopeApply: connection.id }));
  // A dica descreve o select (o leitor de tela ouve o papel ao escolher a sala) e avisa a troca.
  const hint = element('small', 'muted', scopeRoomHint(null));
  hint.dataset.scopeRoomHint = connection.id;
  hint.id = 'scope-room-hint-' + connection.id;
  hint.setAttribute('aria-live', 'polite');
  room.setAttribute('aria-describedby', hint.id);
  box.append(form, hint);
  return box;
}
function scopeRoomHint(member) {
  const rule = t('connection-scope.hint');
  return member
    ? t('connection-scope.hintMember', { room: member.title, role: roleLabel(member.role) }) + ' ' + rule
    : rule;
}
function connectionScopeNode(connection, principal) {
  const box = element('details', 'connection-scope'),
    scopes = connection.rooms ?? [],
    members = memberRooms(principal.id),
    summary = element('summary', '', t('connection-scope.summary', { count: scopes.length }));
  box.dataset.scopeConnection = connection.id;
  summary.dataset.scopeSummary = connection.id;
  box.append(summary);
  for (const scope of scopes)
    box.append(
      scopeRow(
        connection,
        scope,
        members.find(room => room.room_id === scope.room_id),
      ),
    );
  if (!scopes.length) box.append(element('p', 'muted small', t('connection-scope.empty')));
  box.append(scopeEditor(connection, scopes, members));
  return box;
}
// Aviso de sucesso com o que mudou: a sala e o papel aplicado (ou a retirada).
function scopeResultText(out, connectionId, roomId, role) {
  const where = roomTitle(roomId),
    short = connectionShort(connectionId);
  if (!role)
    return out?.duplicate === true
      ? t('connection-scope.result.alreadyOut', { room: where, connection: short })
      : t('connection-scope.result.removed', { room: where, connection: short });
  return out?.duplicate === true
    ? t('connection-scope.result.unchanged', { connection: short, room: where, role: roleLabel(role) })
    : t('connection-scope.result.updated', { connection: short, room: where, role: roleLabel(role) });
}
// POST /api/connections/:id/rooms; o convite da sala (room-invite.js) usa a mesma chamada.
function requestScope(connectionId, roomId, role) {
  return api('/connections/' + encodeURIComponent(connectionId) + '/rooms', {
    method: 'POST',
    data: { room_id: roomId, role },
  });
}
async function postScope(connectionId, roomId, role) {
  return scopeResultText(await requestScope(connectionId, roomId, role), connectionId, roomId, role);
}
async function applyScope(connectionId, roomId, role) {
  toast(await postScope(connectionId, roomId, role));
  await reloadConnectionList();
}
// A conexão é a rota da sala? true, false ou null (não deu para conferir).
async function scopeIsRoute(connection, roomId) {
  try {
    const out = await api('/connection-routes?' + new URLSearchParams({ room_id: roomId }));
    return (out?.routes ?? []).some(
      route => route.principal_id === connection.principal_id && route.connection_id === connection.id,
    );
  } catch (error) {
    return error.status === 404 ? false : null;
  }
}
function scopeLossSummary({ role, title, short, agent, speaking, routed }) {
  return [
    role
      ? t('connection-scope.loss.demote', { connection: short, room: title })
      : t('connection-scope.loss.remove', { connection: short, room: title, agent }),
    speaking && routed === true ? t('connection-scope.loss.route', { agent }) : '',
    speaking && routed === null ? t('connection-scope.loss.routeUnknown', { agent }) : '',
    speaking ? t('connection-scope.loss.stalled') : '',
  ]
    .filter(Boolean)
    .join(' ');
}
// Rebaixar (role 'observer') ou retirar (role null): confirmação no diálogo de ação, nunca confirm().
async function confirmScopeLoss(connectionId, roomId, role) {
  const connection = state.connectionItems.find(item => item.id === connectionId);
  if (!connection) throw new Error(t('connection-scope.gone'));
  const principalId = state.connectionFocus?.id,
    speaking = scopeOf(connectionId, roomId)?.role === 'speaker',
    routed = speaking ? await scopeIsRoute(connection, roomId) : false,
    title = roomTitle(roomId),
    short = connectionShort(connectionId),
    agent = state.connectionFocus?.name ?? t('connection-scope.agentFallback');
  openActionDialog({
    eyebrow: t('connection-scope.eyebrow'),
    title: role
      ? t('connection-scope.demoteTitle', { room: title })
      : t('connection-scope.removeTitle', { room: title }),
    summary: scopeLossSummary({ role, title, short, agent, speaking, routed }),
    fields: [
      {
        name: 'confirmed',
        label: role ? t('connection-scope.demoteConfirm') : t('connection-scope.removeConfirm'),
        type: 'checkbox',
        required: true,
      },
    ],
    submitLabel: role ? t('connection-scope.demote') : t('connection-scope.remove'),
    danger: speaking,
    fallbackFocus: () => findByData($('connection-list'), { scopeSummary: connectionId }),
    submit: () => postScope(connectionId, roomId, role),
    after: () => reloadConnectionList(principalId),
  });
}
async function widenScope(button) {
  const box = button.closest('.connection-scope'),
    room = box.querySelector('[data-scope-room-select]'),
    role = box.querySelector('[data-scope-role-select]')?.value === 'speaker' ? 'speaker' : 'observer';
  if (!room?.value) {
    room?.focus();
    throw new Error(t('connection-scope.chooseRoomError'));
  }
  await applyScope(button.dataset.scopeApply, room.value, role);
}
async function changeScopeRole(button) {
  const { scopeChange: connectionId, scopeRoom: roomId } = button.dataset,
    select = findByData(button.closest('.connection-scope'), { scopeRoleFor: connectionId, scopeRoom: roomId }),
    role = select?.value === 'speaker' ? 'speaker' : 'observer',
    current = scopeOf(connectionId, roomId)?.role;
  if (role === current) {
    toast(t('connection-scope.sameRole', { room: roomTitle(roomId), role: roleLabel(role) }));
    return;
  }
  // O rebaixamento só vale depois da confirmação: o seletor volta já ao papel vigente, e cancelar (Esc
  // ou Voltar) deixa a linha mostrando o que vale no servidor.
  if (current === 'speaker') {
    if (select) select.value = current;
    return confirmScopeLoss(connectionId, roomId, 'observer');
  }
  await applyScope(connectionId, roomId, role);
}
// Sala escolhida para ampliar: a dica mostra o papel do participante nela.
$('connection-list').addEventListener('change', event => {
  const select = event.target?.closest?.('[data-scope-room-select]'),
    hint = select?.closest('.connection-scope')?.querySelector('[data-scope-room-hint]');
  if (!hint) return;
  const principalId =
      state.connectionItems.find(item => item.id === select.dataset.scopeRoomSelect)?.principal_id ??
      state.connectionFocus?.id,
    member = memberRooms(principalId).find(room => room.room_id === select.value);
  hint.textContent = scopeRoomHint(member ?? null);
});
$('connection-list').addEventListener(
  'click',
  guard(async event => {
    const apply = event.target.closest('[data-scope-apply]'),
      change = event.target.closest('[data-scope-change]'),
      remove = event.target.closest('[data-scope-remove]');
    if (apply) await widenScope(apply);
    if (change) await changeScopeRole(change);
    if (remove) await confirmScopeLoss(remove.dataset.scopeRemove, remove.dataset.scopeRoom, null);
  }),
);
