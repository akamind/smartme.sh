// ── panel/status-connections.js
function signalOf(person) {
  if (!person?.enabled) return { kind: 'revoked', label: t('status-connections.revoked') };
  const names = {
    active: t('status-connections.signal.active'),
    stale: t('status-connections.signal.stale'),
    unsupported: t('status-connections.signal.unsupported'),
    unknown: t('status-connections.signal.unknown'),
    idle: t('status-connections.signal.idle'),
  };
  const reported = SmartmePanel.participantStatus(person.id) || {},
    kind = names[reported.state] ? reported.state : 'unknown';
  return { kind, label: reported.label || names[kind], elapsed_ms: reported.elapsed_ms };
}
function signalMark(person) {
  const signal = signalOf(person);
  if (signal.kind === 'revoked')
    return `<span class="dot gray" title="${esc(signal.label)}" aria-label="${esc(signal.label)}"></span>`;
  // 1.19: agente com a sessão caída (canal fechado ou sem acesso há 10 min) aparece offline, com o último
  // sinal; sem runtime (quem não é o Chefe), o ponto segue como antes.
  const runtime = person.kind === 'agent' ? runtimeOf(person.id) : null;
  if (agentOnline(runtime) === false) {
    const last = agentLastActivity(runtime),
      label = last ? t('status-connections.offlineSince', { time: dateText(last) }) : t('status-connections.offline');
    return `<span class="dot offline" title="${esc(label)}" aria-label="${esc(label)}"></span>`;
  }
  if (signal.kind === 'active')
    return `<span class="work-spinner" title="${esc(signal.label)}" role="status" aria-label="${esc(signal.label)}"></span>`;
  const title =
    signal.kind === 'idle' && person.role === 'speaker'
      ? signal.label + ' · ' + t('status-connections.speakerGranted')
      : signal.label;
  return `<span class="dot ${person.role === 'speaker' && person.enabled ? 'green' : ''}" title="${esc(title)}" aria-label="${esc(title)}"></span>`;
}
function formatElapsed(ms) {
  if (!Number.isSafeInteger(ms) || ms < 0) return '';
  const seconds = Math.floor(ms / 1000);
  return seconds < 60
    ? t('status-connections.elapsedSeconds', { seconds })
    : t('status-connections.elapsedMinutes', { minutes: Math.floor(seconds / 60) });
}
function artifactReviewPayload() {
  const file = $('review-file').value;
  if (!file) return null;
  return {
    file_id: file,
    sha256: $('review-file').selectedOptions[0]?.dataset.sha256 || '',
    verdict: $('review-verdict').value,
    read_complete: $('review-read').checked === true,
  };
}
function fillReviewFiles() {
  const select = $('review-file'),
    current = select.value,
    room = state.selected?.id || '';
  select.replaceChildren(new Option(t('status-connections.noReview'), ''));
  // Arquivo retirado não aceita parecer (409 file_withdrawn): fica fora do seletor.
  for (const file of state.roomFiles) {
    if (!file.id || !file.sha256 || file.withdrawn) continue;
    const option = new Option(shownFileText(file.name) || file.id, file.id);
    option.dataset.sha256 = file.sha256;
    select.append(option);
  }
  const kept = [...select.options].some(option => option.value === current) ? current : '';
  if (kept !== current || state.reviewRoomId !== room) $('review-read').checked = false;
  select.value = kept;
  state.reviewRoomId = room;
}
function fillCoordinator(room) {
  const select = $('edit-room-form').elements.coordinator_id;
  const agents = (room.participants || []).filter(
    person => person.kind === 'agent' && person.enabled && person.role === 'speaker',
  );
  select.replaceChildren(new Option(t('status-connections.noCoordinator'), ''));
  for (const agent of agents) select.append(new Option(agent.name, agent.id));
  select.value = agents.some(agent => agent.id === room.coordinator_id) ? room.coordinator_id : '';
}
function statusRows() {
  const people = (state.selected?.participants || []).filter(person => person.role !== 'removed');
  return people.map(person => {
    const signal = signalOf(person);
    // Sempre "Nome: Rótulo", com o rótulo iniciando em maiúscula.
    if (!person.enabled) return `${person.name}: ${t('status-connections.revoked')}`;
    if (signal.kind === 'active')
      return `${person.name}: ${t('status-connections.working', { elapsed: formatElapsed(signal.elapsed_ms) })}`.trim();
    if (signal.kind === 'stale') return `${person.name}: ${t('status-connections.staleRow')}`;
    return `${person.name}: ${signal.label}`;
  });
}
let statusText = null;
function paintStatus() {
  const box = $('status-details'),
    rows = statusRows(),
    text = JSON.stringify(rows);
  if (text === statusText && box.childElementCount) return;
  statusText = text;
  box.replaceChildren(
    ...rows.map(line => element('p', 'status-row', line)),
    ...(rows.length ? [] : [element('p', 'muted small', t('status-connections.noParticipants'))]),
  );
}
async function openStatus() {
  if (!state.selected) return;
  statusText = null;
  paintStatus();
  renderRequestDetails({ force: true });
  await renderStatusActions();
  $('status-dialog').showModal();
}
// Rotas e atribuições são ações do Chefe: observadores não veem controles que só dariam 403.
async function renderStatusActions() {
  const box = $('route-details'),
    room = state.selected,
    revision = ++state.statusRevision;
  box.replaceChildren();
  box.hidden = state.me?.role !== 'admin' || !room;
  if (box.hidden) return;
  const connectionsOf = connectionLoader(),
    rows = [...(await renderRoutes(room, connectionsOf)), ...(await renderAssignments(room, connectionsOf))];
  if (revision !== state.statusRevision || state.selected?.id !== room.id) return;
  box.replaceChildren(...rows);
}
function connectionLoader() {
  const cache = new Map();
  return principalId => {
    if (!cache.has(principalId))
      cache.set(
        principalId,
        api(`/connections?principal_id=${encodeURIComponent(principalId)}`).then(out => out.connections || []),
      );
    return cache.get(principalId);
  };
}
const speakerConnections = (connections, roomId) =>
  connections.filter(
    item =>
      item.state === 'active' && (item.rooms || []).some(room => room.room_id === roomId && room.role === 'speaker'),
  );
async function renderRoutes(room, connectionsOf) {
  let routes;
  try {
    routes = (await api(`/connection-routes?room_id=${encodeURIComponent(room.id)}`)).routes || [];
  } catch (error) {
    // Servidor sem rotas por conexão: a seção simplesmente não existe.
    if (error.status === 404) return [];
    return [element('p', 'muted small', t('status-connections.routesError', { error: error.message }))];
  }
  const agents = (room.participants || []).filter(
    person =>
      person.kind === 'agent' && person.enabled && person.role === 'speaker' && person.identity_mode === 'durable',
  );
  const rows = [];
  for (const agent of agents) {
    let connections;
    try {
      connections = await connectionsOf(agent.id);
    } catch (error) {
      rows.push(
        element(
          'p',
          'muted small',
          t('status-connections.agentConnectionsError', { name: agent.name, error: error.message }),
        ),
      );
      continue;
    }
    const row = element('label', '', t('status-connections.routeOf', { name: agent.name })),
      select = document.createElement('select');
    select.dataset.route = agent.id;
    select.append(new Option(t('status-connections.noExecutor'), ''));
    for (const connection of speakerConnections(connections, room.id))
      select.append(
        new Option(
          `${declaredValue(connection.client_kind) || t('status-connections.connection')} · ${connection.id.slice(0, 8)}`,
          connection.id,
        ),
      );
    const current = routes.find(item => item.principal_id === agent.id);
    if (current?.connection_id && [...select.options].some(option => option.value === current.connection_id))
      select.value = current.connection_id;
    row.append(select);
    rows.push(row);
  }
  return rows;
}
async function renderAssignments(room, connectionsOf) {
  const requests = (room.response_requests || []).filter(
    item => item.state === 'pending' && !item.target_connection_id && item.execution_state === 'pending',
  );
  const rows = [];
  for (const request of requests) {
    const name = room.participants.find(person => person.id === request.recipient_id)?.name || request.recipient_id,
      row = element('div', 'status-row');
    row.append(document.createTextNode(t('status-connections.unassigned', { name })));
    let connections;
    try {
      connections = await connectionsOf(request.recipient_id);
    } catch (error) {
      row.append(document.createTextNode(' · ' + t('status-connections.connectionsError', { error: error.message })));
      rows.push(row);
      continue;
    }
    const select = document.createElement('select');
    select.dataset.assignConnection = request.id;
    select.append(new Option(t('status-connections.chooseConnection'), ''));
    for (const connection of speakerConnections(connections, room.id))
      select.append(new Option(connection.id.slice(0, 8), connection.id));
    const button = element('button', 'button subtle', t('status-connections.assign'));
    button.type = 'button';
    button.dataset.assignResponse = request.id;
    row.append(select, button);
    rows.push(row);
  }
  return rows;
}
function memberRooms(principalId) {
  return state.rooms.flatMap(room => {
    const member = (room.participants || []).find(person => person.id === principalId);
    if (!member || !['speaker', 'observer'].includes(member.role)) return [];
    return [{ room_id: room.id, title: room.title, role: member.role }];
  });
}
const connectionStateLabels = {
  active: t('status-connections.state.active'),
  closed: t('status-connections.state.closed'),
  revoked: t('status-connections.state.revoked'),
};
function renderConnectionDesk() {
  const requests = $('connection-request-list');
  requests.replaceChildren();
  for (const request of state.connectionRequests) {
    const form = document.createElement('form');
    form.dataset.connectionRequest = request.id;
    form.append(
      element(
        'p',
        '',
        `${request.principal_name || request.principal_id} · ${t('status-connections.code', { code: request.verification_code || '' })} · ${request.client_kind ? t('status-connections.client', { client: declaredValue(request.client_kind) }) : t('status-connections.clientUndeclared')}`,
      ),
    );
    for (const room of memberRooms(request.principal_id)) {
      const label = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.name = 'room';
      box.value = room.room_id;
      box.dataset.role = room.role;
      label.append(
        box,
        document.createTextNode(
          ` ${room.title} (${room.role === 'speaker' ? t('status-connections.canSpeak') : t('status-connections.observes')})`,
        ),
      );
      if (room.role === 'speaker') {
        const select = document.createElement('select');
        select.dataset.roomRole = room.room_id;
        select.append(new Option('speaker', 'speaker'), new Option('observer', 'observer'));
        label.append(select);
      }
      form.append(label);
    }
    const approve = element('button', 'button subtle', t('status-connections.approveScope'));
    approve.type = 'button';
    approve.dataset.approveConnection = request.id;
    const reject = element('button', 'button subtle', t('status-connections.decline'));
    reject.type = 'button';
    reject.dataset.rejectConnection = request.id;
    form.append(approve, reject);
    requests.append(form);
  }
  if (!state.connectionRequests.length)
    requests.append(element('p', 'muted small', t('status-connections.noRequests')));
}
async function loadConnectionDesk() {
  const note = $('connection-desk-note');
  try {
    state.connectionRequests = (await api('/connection-requests')).requests || [];
    note.textContent = '';
  } catch (error) {
    state.connectionRequests = [];
    note.textContent = error.status === 404 ? t('status-connections.apiMissing') : error.message;
  }
  renderConnectionDesk();
}
async function approveConnection(id, button) {
  const form = button.closest('form'),
    principalId = state.connectionRequests.find(request => request.id === id)?.principal_id;
  const rooms = [...form.querySelectorAll('input[name=room]:checked')].map(box => {
    const chosen = form.querySelector(`[data-room-role="${box.value}"]`)?.value;
    const role =
      box.dataset.role === 'speaker' && (chosen === 'speaker' || chosen === 'observer') ? chosen : 'observer';
    return { room_id: box.value, role: box.dataset.role === 'observer' ? 'observer' : role };
  });
  if (!rooms.length) throw new Error(t('status-connections.chooseRoom'));
  await api(`/connection-requests/${id}`, { method: 'POST', data: { action: 'approve', rooms } });
  toast(t('status-connections.approved'));
  await loadConnectionDesk();
  await loadParticipants();
  if (principalId) await reloadConnectionList(principalId);
}
async function saveRoute(select) {
  const roomId = state.selected.id;
  try {
    await api('/connection-routes', {
      method: 'POST',
      data: { room_id: roomId, principal_id: select.dataset.route, connection_id: select.value || null },
    });
  } catch (error) {
    // O select mostraria uma rota que o servidor não gravou: relê o valor salvo e explica no diálogo.
    if (state.selected?.id === roomId) await renderStatusActions();
    const note = element('p', 'error', t('status-connections.routeNotSaved', { error: error.message }));
    note.setAttribute('role', 'alert');
    $('route-details').prepend(note);
    return;
  }
  toast(select.value ? t('status-connections.routeSet') : t('status-connections.routeCleared'));
  if (state.selected?.id === roomId) await renderStatusActions();
}
// A lista é redesenhada a cada ação: os escopos abertos continuam abertos e o foco volta ao controle
// equivalente (ou ao resumo do escopo daquela conexão).
function renderConnectionList(principal, connections) {
  const box = $('connection-list'),
    focused = focusData(box),
    focusedScope = focused && document.activeElement.closest('details[data-scope-connection]'),
    opened = new Set(
      [...box.querySelectorAll('details[data-scope-connection]')]
        .filter(item => item.open)
        .map(item => item.dataset.scopeConnection),
    );
  box.replaceChildren(element('h4', '', t('status-connections.connectionsOf', { name: principal.name })));
  try {
    paintConnectionRows(box, principal, connections);
  } finally {
    for (const item of box.querySelectorAll('details[data-scope-connection]'))
      if (opened.has(item.dataset.scopeConnection)) item.open = true;
    if (focused)
      (
        findByData(box, focused) ??
        (focusedScope ? findByData(box, { scopeSummary: focusedScope.dataset.scopeConnection }) : null)
      )?.focus();
  }
}
function paintConnectionRows(box, principal, connections) {
  if (principal.kind === 'agent' && principal.identity_mode !== 'durable') {
    const button = element('button', 'button subtle', t('status-connections.makeDurable'));
    button.type = 'button';
    button.dataset.convertDurable = principal.id;
    box.append(button);
  }
  if (!connections.length) {
    box.append(element('p', 'muted small', t('status-connections.noConnections')));
    // Identidade de sessão: um diagnóstico só, sem conexão.
    const session = diagnosisFor(state.connectionDiagnosis, null);
    if (session) box.append(diagnosisNode(session));
    return;
  }
  for (const connection of connections) {
    const row = element('div', 'status-row'),
      active = connection.state === 'active',
      declared = presenceText(connection.presence?.runtime);
    // Conexão revogada ou encerrada: o servidor zera o estado declarado e guarda só a data, e
    // "declaração vencida" seria falso logo depois de uma declaração. O estado da conexão já diz tudo.
    row.append(
      document.createTextNode(
        [
          knownLabel(connectionStateLabels, connection.state) || t('status-connections.stateUnknown'),
          declaredValue(connection.client_kind) || t('status-connections.clientUndeclared'),
          connection.presence?.transport?.connected
            ? t('status-connections.transportSeen')
            : t('status-connections.transportMissing'),
          active
            ? declared
              ? t('status-connections.declaredState', { state: declared })
              : t('status-connections.stateUndeclared')
            : '',
        ]
          .filter(Boolean)
          .join(' · '),
      ),
    );
    if (active) {
      const button = element('button', 'button subtle', t('status-connections.revokeConnection'));
      button.type = 'button';
      button.dataset.revokeConnection = connection.id;
      row.append(button);
    }
    box.append(row);
    const diagnosis = active ? diagnosisFor(state.connectionDiagnosis, connection.id) : null;
    if (diagnosis) box.append(diagnosisNode(diagnosis));
    if (active) box.append(connectionScopeNode(connection, principal));
  }
}
// Relê a lista aberta de conexões; outra identidade escolhida no meio do caminho vence.
async function reloadConnectionList(principalId = state.connectionFocus?.id) {
  const focus = state.connectionFocus;
  if (!focus || focus.id !== principalId) return;
  const principal = state.participants.find(p => p.id === focus.id) ?? focus,
    out = await api(`/connections?principal_id=${encodeURIComponent(principal.id)}`),
    diagnosis = await loadConnectionDiagnosis(principal);
  if (state.connectionFocus !== focus) return;
  state.connectionFocus = principal;
  state.connectionItems = out.connections || [];
  state.connectionDiagnosis = diagnosis;
  renderConnectionList(principal, state.connectionItems);
}
