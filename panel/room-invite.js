// ── panel/room-invite.js
// Convidar um agente para a sala aberta, no diálogo Participantes da sala (só o Chefe). Dois caminhos:
// 1. Agente já cadastrado: entra na sala como no "Adicionar à sala" (PUT /api/rooms/:id/members). Para
//    um participante permanente, entrar na sala não põe a sala no escopo das conexões dele (o acesso é a
//    interseção dos dois): as caixas marcadas usam a rota de Escopo de salas (requestScope, POST
//    /api/connections/:id/rooms). O servidor confere tudo; o painel só junta os dois passos.
// 2. Agente novo: convite para pedir acesso; o Chefe marca a sala e "Pode responder" ao aprovar a conexão.
// As frases copiadas levam só a origem do painel, o nome da sala como dado e IDs públicos (sala e
// participante): nunca credencial, código de conferência, sessão, perfil ou caminho do cliente.
// Invisíveis e de formatação (categoria Cf e os ignoráveis por padrão: tags U+E0000 a U+E007F, U+200B a
// U+200F, U+2060 a U+2064, U+FEFF, seletores de variação, preenchedores Hangul): escondem do Chefe um texto
// que o agente lê. O U+200D fica só entre pictogramas, onde junta um emoji composto.
const inviteHidden = /(?!\u200d)[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const inviteLooseJoiner =
  /(?<![\p{Extended_Pictographic}\p{Emoji_Modifier}])\u200d|\u200d(?!\p{Extended_Pictographic})/gu;
const inviteQuotes = /["\u201c\u201d\u201e\u201f\u2033\u2036]/gu;
const inviteClientLabels = {
  codex: 'Codex',
  claude: 'Claude Code',
  antigravity: 'Antigravity',
  vscode: 'VS Code',
  cursor: 'Cursor',
  other: t('room-invite.client.other'),
};
// Texto livre numa frase copiada ou num rótulo: a limpeza dos nomes de arquivo (shownFileText: controles
// C0, DEL, C1 e de direção), mais os invisíveis acima. Quebras de linha (também U+2028 e U+2029) e espaços
// largos viram um espaço, e o texto fica em `max` caracteres. Aspas duplas viram simples: o nome vai entre
// aspas duplas e não fecha o dado antes da hora.
function inviteText(value, max = 120) {
  const text = shownFileText(value)
      .replace(inviteHidden, '')
      .replace(inviteLooseJoiner, '')
      .replace(inviteQuotes, "'")
      .replace(/\s+/gu, ' ')
      .trim(),
    chars = [...text];
  return chars.length > max
    ? chars
        .slice(0, max - 1)
        .join('')
        .replace(/\u200d+$/u, '')
        .trimEnd() + '…'
    : text;
}
const inviteId = value =>
  String(value ?? '')
    .replace(/[^A-Za-z0-9-]/g, '')
    .slice(0, 80);
const inviteClosed = room => ['closed', 'archived'].includes(room?.state);
const inviteMember = (room, id) =>
  (room?.participants ?? []).find(person => person.id === id && person.role !== 'removed') ?? null;
// O seletor mostra só agentes conectados agora (1.16.1). Conectado: o canal de eventos (SSE) está aberto;
// o conector o mantém enquanto a sessão está conectada e o fecha no disconnect ou quando a sessão acaba.
// Um cliente que não abriu o canal nesta execução do servidor (MCP puro) conta como conectado até
// 10 min depois do último acesso MCP. Os dados são o runtime de GET /api/participants, relido ao abrir
// o diálogo.
// A regra é a de agentOnline (ui.js), a mesma do ponto de presença na lista da sala (1.19).
const inviteConnected = (agent, now = Date.now()) => agentOnline(agent.runtime, now) === true;
const inviteAgents = () =>
  state.participants.filter(p => p.kind === 'agent' && p.role !== 'admin' && p.enabled && inviteConnected(p));
// Papel do escopo: o da participação na sala (um agente novo entra como speaker); o servidor não deixa
// o escopo passar dele.
const inviteRole = member => (member && member.role !== 'speaker' ? 'observer' : 'speaker');
function inviteRoomLines(room) {
  return [
    t('room-invite.roomName', { title: inviteText(room.title) || t('room-invite.roomUnnamed') }),
    'room_id: ' + inviteId(room.id),
  ];
}
// Acesso do agente escolhido: 'session' (identidade de sessão ativa), 'scoped' (uma conexão ativa já tem a
// sala), 'unscoped' (conexões ativas sem a sala), 'offline' (sem conexão ativa nem sessão ativa),
// 'unknown' (as conexões não puderam ser lidas) ou 'loading'.
function inviteAccess(agent, entry, roomId) {
  if (agent.identity_mode !== 'durable') return agent.enabled ? 'session' : 'offline';
  if (!entry || entry.loading) return 'loading';
  if (entry.error !== null) return 'unknown';
  const active = entry.items.filter(item => item.state === 'active');
  if (!active.length) return 'offline';
  return active.some(item => (item.rooms ?? []).some(scope => scope.room_id === roomId)) ? 'scoped' : 'unscoped';
}
// Aviso para o agente que já é membro. Sem conexão ativa, diz que ele precisa se conectar antes.
function inviteNotice(room, agent, access) {
  const origin = location.origin,
    offline = access === 'offline',
    lines = [
      offline ? t('room-invite.notice.addedOffline', { origin }) : t('room-invite.notice.added', { origin }),
      ...inviteRoomLines(room),
    ];
  if (offline)
    lines.push(
      agent.identity_mode === 'durable'
        ? t('room-invite.notice.connectPermanent', { origin, id: inviteId(agent.id) })
        : t('room-invite.notice.connectSession', { origin }),
    );
  lines.push(offline ? t('room-invite.notice.readAfterApproval') : t('room-invite.notice.read'));
  // Recuperação sempre presente: o aviso pode ser colado numa conversa sem o smartme.sh ou com outra conexão.
  lines.push(
    access === 'unscoped' || access === 'unknown'
      ? t('room-invite.notice.recoveryScope')
      : t('room-invite.notice.recovery'),
  );
  lines.push(t('room-invite.notice.safety'));
  return lines.join('\n');
}
// Convite para um agente ainda sem acesso: o procedimento fica em /llms.txt (a mesma fonte de "Copiar
// instruções para meu agente" em /connect); a frase só junta o endereço e a sala.
function inviteNewAgent(room) {
  const origin = location.origin;
  return [
    t('room-invite.new.connect', { origin }),
    t('room-invite.new.guide', { origin }),
    t('room-invite.new.request'),
    t('room-invite.new.purpose'),
    t('room-invite.new.afterApproval'),
    t('room-invite.new.readOnly'),
    ...inviteRoomLines(room),
    t('room-invite.new.credentials'),
  ].join('\n');
}
// Em que conversa colar o aviso: cada conversa de um permanente tem a própria conexão, e só as que têm a
// sala no escopo a leem. O rótulo fica no painel; a frase copiada não leva perfil nem cliente.
function inviteNoticeWhere(access, entry, roomId) {
  if (access !== 'scoped') return '';
  const labels = entry.items
    .filter(item => item.state === 'active' && (item.rooms ?? []).some(scope => scope.room_id === roomId))
    .map(inviteConnectionLabel);
  return labels.length === 1
    ? t('room-invite.where.one', { connection: labels[0] })
    : t('room-invite.where.many', { connections: labels.join('; ') });
}
function inviteStateText({ agent, member, access, entry, room, candidates }) {
  if (!agent && !inviteAgents().length) return t('room-invite.state.noAgents');
  if (!agent) return t('room-invite.state.choose');
  const name = agent.name,
    where = member ? t('room-invite.state.member', { name, role: roleLabel(member.role) }) + ' ' : '';
  if (!member && inviteClosed(room)) return t('room-invite.closed');
  if (access === 'session')
    return where + (member ? t('room-invite.state.sessionMember', { name }) : t('room-invite.state.session', { name }));
  if (access === 'loading') return where + t('room-invite.state.loading', { name });
  if (access === 'unknown') return where + t('room-invite.state.unknown', { name, error: entry.error });
  if (access === 'offline') return where + t('room-invite.state.offline', { name });
  if (access === 'scoped')
    return where + (candidates ? t('room-invite.state.scopedOther') : t('room-invite.state.scoped'));
  return where + t('room-invite.state.unscoped', { name });
}
function inviteConnectionLabel(connection) {
  const profile = inviteText(connection.profile_label, 40);
  return [
    knownLabel(inviteClientLabels, connection.client_kind, t('room-invite.client.unknown')) ||
      t('room-invite.client.undeclared'),
    profile ? t('room-invite.connection.profile', { profile }) : t('room-invite.connection.noProfile'),
    connectionShort(connection.id),
  ].join(' · ');
}
// Uma caixa por conexão ativa sem a sala (ou só observando onde o agente responde), marcada quando há uma
// só. Devolve o número de caixas.
function paintInviteScope(agent, member, entry, room) {
  const box = $('invite-scope'),
    role = inviteRole(member),
    ready = agent?.identity_mode === 'durable' && entry && !entry.loading && entry.error === null,
    active = ready && !inviteClosed(room) ? entry.items.filter(item => item.state === 'active') : [];
  box.replaceChildren();
  box.hidden = !active.length;
  if (box.hidden) return 0;
  const boxes = [],
    legend = element('legend', '');
  box.append(legend);
  for (const connection of active) {
    const current = (connection.rooms ?? []).find(scope => scope.room_id === room.id);
    if (current && (current.role === role || role === 'observer')) {
      box.append(
        element(
          'p',
          'muted small',
          t('room-invite.scope.already', {
            connection: inviteConnectionLabel(connection),
            role: roleLabel(current.role),
          }),
        ),
      );
      continue;
    }
    const label = element('label', ''),
      input = document.createElement('input');
    input.type = 'checkbox';
    input.dataset.inviteConnection = connection.id;
    label.append(
      input,
      document.createTextNode(
        ' ' +
          inviteConnectionLabel(connection) +
          (current ? ' · ' + t('room-invite.scope.current', { role: roleLabel(current.role) }) : ''),
      ),
    );
    boxes.push(input);
    box.append(label);
  }
  if (boxes.length === 1) boxes[0].checked = true;
  legend.textContent = boxes.length
    ? t('room-invite.scope.legend', { role: roleLabel(role) })
    : t('room-invite.scope.legendNone');
  box.append(element('small', 'muted', t('room-invite.scope.note')));
  return boxes.length;
}
const freshRoomInvite = roomId => ({ roomId, agentId: '', connections: new Map(), result: null });
// Envios em curso, por sala e agente. Ficam fora de state.roomInvite, que reabrir o diálogo refaz: com o
// PUT ainda no ar, o diálogo reaberto não manda o mesmo agente de novo para a mesma sala.
const inviteSending = new Set();
const inviteSendKey = (roomId, agentId) => roomId + ' ' + agentId;
function resetRoomInvite() {
  state.roomInvite = null;
  for (const id of ['invite-notice', 'invite-new']) $(id).value = '';
  for (const id of [
    'invite-agent-state',
    'invite-agent-result',
    'invite-agent-error',
    'invite-notice-copy-error',
    'invite-new-copy-error',
  ])
    $(id).textContent = '';
  $('invite-scope').replaceChildren();
}
async function loadInviteConnections(principalId) {
  const invite = state.roomInvite,
    entry = { loading: true, items: [], error: null };
  invite.connections.set(principalId, entry);
  try {
    const out = await api('/connections?' + new URLSearchParams({ principal_id: principalId }));
    entry.items = Array.isArray(out?.connections) ? out.connections : [];
  } catch (error) {
    entry.error = error.message || t('room-invite.error.unknown');
  } finally {
    entry.loading = false;
  }
  // Outro agente escolhido, outra sala ou o diálogo reaberto no meio do caminho: a resposta não vale mais.
  if (state.roomInvite === invite && invite.agentId === principalId && invite.connections.get(principalId) === entry)
    paintInviteAgent();
}
// Redesenha o caminho 1 para o agente escolhido, sem refazer o seletor (o foco fica onde está).
function paintInviteAgent() {
  const room = state.selected,
    invite = state.roomInvite;
  if (!room || !invite) return;
  const agent = inviteAgents().find(p => p.id === invite.agentId) ?? null,
    member = agent ? inviteMember(room, agent.id) : null;
  if (agent?.identity_mode === 'durable' && !invite.connections.has(agent.id)) void loadInviteConnections(agent.id);
  const entry = agent ? (invite.connections.get(agent.id) ?? null) : null,
    access = agent ? inviteAccess(agent, entry, room.id) : null,
    candidates = paintInviteScope(agent, member, entry, room),
    submit = $('invite-agent-submit'),
    // Sem agente escolhido, o resultado ainda é o do agente que saiu do seletor depois do envio (UX-09).
    result = invite.result && (invite.result.agentId === invite.agentId || !invite.agentId) ? invite.result : null;
  $('invite-agent-state').textContent = inviteStateText({ agent, member, access, entry, room, candidates });
  submit.hidden = !agent || inviteClosed(room) || (!!member && !candidates);
  // Enquanto as conexões carregam, o passo ainda não sabe que escopo oferecer.
  submit.disabled = (!!agent && inviteSending.has(inviteSendKey(room.id, agent.id))) || access === 'loading';
  submit.textContent = member ? t('room-invite.submit.scope') : t('room-invite.submit.add');
  $('invite-notice-box').hidden = !member;
  $('invite-notice').value = member ? inviteNotice(room, agent, access) : '';
  $('invite-notice-where').textContent = member ? inviteNoticeWhere(access, entry, room.id) : '';
  $('copy-invite-notice').disabled = !member || access === 'loading';
  $('invite-agent-result').textContent = result ? result.lines.join(' ') : '';
  $('invite-agent-error').textContent = result ? result.errors.join(' ') : '';
}
function inviteOptionText(agent, member) {
  return [
    agent.name,
    agent.identity_mode === 'durable' ? t('room-invite.option.permanent') : t('room-invite.option.session'),
    member ? t('room-invite.option.inRoom') : '',
  ]
    .filter(Boolean)
    .join(' · ');
}
// Chamado por renderMembers: refaz o seletor (mantendo o agente escolhido) e as duas frases.
function renderRoomInvite() {
  const room = state.selected,
    section = $('room-invite');
  section.hidden = state.me?.role !== 'admin' || !room;
  if (section.hidden) return;
  if (state.roomInvite?.roomId !== room.id) state.roomInvite = freshRoomInvite(room.id);
  const invite = state.roomInvite,
    agents = inviteAgents(),
    select = $('invite-agent');
  select.replaceChildren(
    new Option(agents.length ? t('room-invite.select.choose') : t('room-invite.select.none'), ''),
    ...agents.map(agent => new Option(inviteOptionText(agent, inviteMember(room, agent.id)), agent.id)),
  );
  if (!agents.some(agent => agent.id === invite.agentId)) invite.agentId = '';
  select.value = invite.agentId;
  // Sala encerrada: o agente novo não teria a sala para marcar na aprovação (Conexões pendentes só lista
  // salas abertas), e o servidor recusa a adesão a ela.
  const closed = inviteClosed(room);
  $('invite-new').value = closed ? '' : inviteNewAgent(room);
  $('invite-new-box').hidden = closed;
  $('copy-invite-new').disabled = closed;
  $('invite-new-note').hidden = closed;
  $('invite-new-closed').hidden = !closed;
  $('invite-new-closed').textContent = closed ? t('room-invite.closed') : '';
  paintInviteAgent();
}
// Adiciona à sala (se ainda não é membro) e põe a sala no escopo das conexões marcadas. Um passo que
// falha não desfaz o anterior: o resultado diz o que valeu e o que falta, e o foco vai para ele.
async function submitRoomInvite() {
  const room = state.selected,
    invite = state.roomInvite,
    agent = inviteAgents().find(p => p.id === invite?.agentId);
  if (!room || !agent) {
    $('invite-agent').focus();
    throw new Error(t('room-invite.error.chooseAgent'));
  }
  const roomId = room.id,
    sending = inviteSendKey(roomId, agent.id);
  if (inviteSending.has(sending)) return;
  const member = inviteMember(room, agent.id),
    role = inviteRole(member),
    offered = [...$('invite-scope').querySelectorAll('input[data-invite-connection]')],
    chosen = offered.filter(box => box.checked).map(box => box.dataset.inviteConnection),
    result = { agentId: agent.id, lines: [], errors: [] };
  if (member && !chosen.length) {
    $('invite-scope').querySelector('input[data-invite-connection]')?.focus();
    throw new Error(t('room-invite.error.chooseConnection'));
  }
  inviteSending.add(sending);
  invite.result = null;
  $('invite-agent-submit').disabled = true;
  $('invite-agent-result').textContent = '';
  $('invite-agent-error').textContent = '';
  try {
    await runRoomInvite({ roomId, agent, member, role, chosen, result });
    // Fora da sala, com conexões oferecidas e nenhuma marcada, entrar na sala não basta: ele ainda não
    // enxerga a sala. O resultado diz o que falta, sem aviso de sucesso.
    if (!member && offered.length && !chosen.length && result.lines.length)
      result.errors.push(t('room-invite.result.noConnection', { name: agent.name }));
    await refresh().catch(error => result.errors.push(t('room-invite.result.roomReload', { error: error.message })));
    // Numa falha, o agente pode ter sido revogado entre a tela e o clique: relê os participantes, e ele sai
    // do seletor em vez de receber orientação de quem ainda pode se conectar.
    if (result.errors.length) await rereadInviteParticipants(agent, result);
    await rereadInviteConnections(roomId, agent);
  } finally {
    inviteSending.delete(sending);
  }
  // O convite em tela pode ser outro (diálogo reaberto no meio do envio): vale o desta sala.
  const current = state.roomInvite;
  if (current?.roomId !== roomId || state.selected?.id !== roomId) return;
  if (result.scopeFailed)
    result.errors.push(inviteScopeAdvice(result, agent, current.connections.get(agent.id), roomId));
  current.result = result;
  renderMembers();
  if (result.errors.length) toastError(t('room-invite.result.unfinished'));
  else toast(result.lines.join(' '));
  if ($('members-dialog').open) $(result.errors.length ? 'invite-agent-error' : 'invite-agent-result').focus();
}
// Relê as conexões do agente no convite desta sala antes de mostrar o resultado: o que falta depende delas,
// e o diálogo não muda de altura depois do foco (no celular, o resultado ficaria fora da vista).
async function rereadInviteConnections(roomId, agent) {
  const current = state.roomInvite;
  if (current?.roomId !== roomId) return;
  current.connections.delete(agent.id);
  if (agent.identity_mode === 'durable') await loadInviteConnections(agent.id);
}
async function rereadInviteParticipants(agent, result) {
  try {
    await loadParticipants();
  } catch (error) {
    result.errors.push(t('room-invite.result.participantsReload', { error: error.message }));
    return;
  }
  if (!inviteAgents().some(p => p.id === agent.id))
    result.errors.push(t('room-invite.result.notEnabled', { name: agent.name }));
}
// Depois de um escopo recusado, pelas conexões relidas: sem conexão ativa, tentar de novo aqui não adianta.
function inviteScopeAdvice(result, agent, entry, roomId) {
  const kept = result.lines.length ? t('room-invite.advice.kept') + ' ' : '';
  return inviteAccess(agent, entry, roomId) === 'offline'
    ? kept + t('room-invite.advice.newConnection')
    : kept + t('room-invite.advice.retry');
}
async function runRoomInvite({ roomId, agent, member, role, chosen, result }) {
  if (!member)
    try {
      await api(`/rooms/${encodeURIComponent(roomId)}/members`, {
        method: 'PUT',
        data: { participant_id: agent.id, role: 'speaker' },
      });
      result.lines.push(t('room-invite.result.joined', { name: agent.name, role: roleLabel('speaker') }));
    } catch (error) {
      result.errors.push(t('room-invite.result.joinFailed', { name: agent.name, error: error.message }));
      return;
    }
  // O texto do resultado diz "esta sala", sem o título: o nome só sai limpo, nas frases copiadas.
  for (const connectionId of chosen)
    try {
      const out = await requestScope(connectionId, roomId, role),
        short = connectionShort(connectionId);
      result.lines.push(
        out?.duplicate === true
          ? t('room-invite.result.scopeDuplicate', { connection: short, role: roleLabel(role) })
          : t('room-invite.result.scopeAdded', { connection: short, role: roleLabel(role) }),
      );
    } catch (error) {
      result.errors.push(
        t('room-invite.result.scopeFailed', { connection: connectionShort(connectionId), error: error.message }),
      );
      result.scopeFailed = true;
    }
}
// Cópia pela área de transferência; sem ela (página sem HTTPS, permissão negada), o texto fica
// selecionado no campo para copiar à mão. A falha aparece junto do campo (role=alert), e não num aviso
// flutuante, que no celular cobre o campo e o botão.
async function copyInviteText(id, done) {
  const field = $(id),
    failure = $(id + '-copy-error');
  if (!field.value) return;
  try {
    await navigator.clipboard.writeText(field.value);
    failure.textContent = '';
    toast(done);
  } catch {
    field.focus();
    field.select();
    failure.textContent = t('room-invite.copy.failed');
    // A margem de rolagem (styles.css) deixa a falha acima de um aviso flutuante no pé da tela.
    failure.scrollIntoView({ block: 'nearest' });
  }
}
// Entrada com texto no cabeçalho da sala: o mesmo diálogo do ♧, já na seção do convite e no seletor.
$('room-invite-open').addEventListener(
  'click',
  guard(async () => {
    await openRoomMembers();
    $('room-invite').scrollIntoView({ block: 'start' });
    $('invite-agent').focus();
  }),
);
$('invite-agent').addEventListener('change', () => {
  const invite = state.roomInvite;
  if (!invite) return;
  // Cada escolha relê as conexões: uma revogada ou aprovada desde a última leitura aparece como está.
  invite.agentId = $('invite-agent').value;
  invite.connections.delete(invite.agentId);
  invite.result = null;
  $('invite-notice-copy-error').textContent = '';
  paintInviteAgent();
});
$('invite-agent-form').addEventListener(
  'submit',
  guard(async event => {
    event.preventDefault();
    await submitRoomInvite();
  }),
);
$('copy-invite-notice').addEventListener(
  'click',
  guard(() => copyInviteText('invite-notice', t('room-invite.copy.notice'))),
);
$('copy-invite-new').addEventListener(
  'click',
  guard(() => copyInviteText('invite-new', t('room-invite.copy.new'))),
);
