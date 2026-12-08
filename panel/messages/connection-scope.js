// ── panel/messages/connection-scope.js
// Textos de panel/connection-scope.js, nas duas línguas (public/i18n.js).
SmartmeI18n.messages({
  'connection-scope.role': { en: "This connection's role", 'pt-BR': 'Papel desta conexão' },
  'connection-scope.roleIn': { en: "This connection's role in {room}", 'pt-BR': 'Papel desta conexão em {room}' },
  'connection-scope.changeRole': { en: 'Change role', 'pt-BR': 'Mudar papel' },
  'connection-scope.remove': { en: 'Remove from scope', 'pt-BR': 'Retirar do escopo' },
  'connection-scope.noRooms': {
    en: 'The participant is not a member of any open room to widen the scope.',
    'pt-BR': 'O participante não é membro de nenhuma sala aberta para ampliar o escopo.',
  },
  'connection-scope.allInScope': {
    en: "All of the participant's rooms are already in this connection's scope.",
    'pt-BR': 'Todas as salas do participante já estão no escopo desta conexão.',
  },
  'connection-scope.roomOutside': { en: 'Room outside the scope', 'pt-BR': 'Sala fora do escopo' },
  'connection-scope.roleHere': { en: 'Role on this connection', 'pt-BR': 'Papel nesta conexão' },
  'connection-scope.chooseRoom': { en: 'Choose the room', 'pt-BR': 'Escolha a sala' },
  'connection-scope.widen': { en: 'Widen scope', 'pt-BR': 'Ampliar escopo' },
  'connection-scope.hint': {
    en: 'Applies to the next requests. The role never exceeds what the participant has in the room.',
    'pt-BR': 'Vale para os próximos pedidos. O papel não passa do que o participante tem na sala.',
  },
  'connection-scope.hintMember': { en: 'Participant in {room}: {role}.', 'pt-BR': 'Participante em {room}: {role}.' },
  'connection-scope.summary': { en: 'Room scope ({count})', 'pt-BR': 'Escopo de salas ({count})' },
  'connection-scope.empty': {
    en: "No rooms in this connection's scope.",
    'pt-BR': 'Nenhuma sala no escopo desta conexão.',
  },
  'connection-scope.result.alreadyOut': {
    en: '{room} was already outside the scope of {connection}.',
    'pt-BR': '{room} já estava fora do escopo da {connection}.',
  },
  'connection-scope.result.removed': {
    en: '{room} left the scope of {connection}.',
    'pt-BR': '{room} saiu do escopo da {connection}.',
  },
  'connection-scope.result.unchanged': {
    en: 'The scope of {connection} was already set: {room} · {role}.',
    'pt-BR': 'O escopo da {connection} já estava assim: {room} · {role}.',
  },
  'connection-scope.result.updated': {
    en: 'Scope of {connection} updated: {room} · {role}.',
    'pt-BR': 'Escopo da {connection} atualizado: {room} · {role}.',
  },
  'connection-scope.loss.demote': {
    en: 'The {connection} will only observe {room}: it stops executing requests and turns in this room.',
    'pt-BR': 'A {connection} passa a só observar {room}: deixa de executar pedidos e turnos nesta sala.',
  },
  'connection-scope.loss.remove': {
    en: 'The {connection} stops acting in {room}. {agent} stays in the room.',
    'pt-BR': 'A {connection} deixa de agir em {room}. {agent} continua na sala.',
  },
  'connection-scope.loss.route': {
    en: 'It is the route for {agent} in this room: new requests to {agent} are left without an executor until you assign another connection in the room Status.',
    'pt-BR':
      'Ela é a rota de {agent} nesta sala: pedidos novos a {agent} ficam sem executor até você atribuir outra conexão no Status da sala.',
  },
  'connection-scope.loss.routeUnknown': {
    en: 'Could not check the room route: if this connection is the route for {agent}, new requests are left without an executor.',
    'pt-BR':
      'Não foi possível conferir a rota da sala: se esta conexão for a rota de {agent}, pedidos novos ficam sem executor.',
  },
  'connection-scope.loss.stalled': {
    en: 'Requests already assigned to it stay stalled until you reassign them in the room Status or restore the role.',
    'pt-BR': 'Pedidos já atribuídos a ela ficam parados até você reassociá-los no Status da sala ou devolver o papel.',
  },
  'connection-scope.agentFallback': { en: 'the participant', 'pt-BR': 'o participante' },
  'connection-scope.gone': {
    en: 'This connection is no longer in the list. Refresh and try again.',
    'pt-BR': 'Esta conexão não está mais na lista. Atualize e tente de novo.',
  },
  'connection-scope.eyebrow': { en: 'CONNECTION SCOPE', 'pt-BR': 'ESCOPO DA CONEXÃO' },
  'connection-scope.demoteTitle': { en: 'Demote to observer in {room}', 'pt-BR': 'Rebaixar a observador em {room}' },
  'connection-scope.removeTitle': { en: 'Remove {room} from the scope', 'pt-BR': 'Retirar {room} do escopo' },
  'connection-scope.demoteConfirm': {
    en: 'Demote this connection to observer in this room',
    'pt-BR': 'Rebaixar esta conexão a observador nesta sala',
  },
  'connection-scope.removeConfirm': {
    en: "Remove this room from the connection's scope",
    'pt-BR': 'Retirar esta sala do escopo da conexão',
  },
  'connection-scope.demote': { en: 'Demote to observer', 'pt-BR': 'Rebaixar a observador' },
  'connection-scope.chooseRoomError': {
    en: 'Choose the room to widen the scope.',
    'pt-BR': 'Escolha a sala para ampliar o escopo.',
  },
  'connection-scope.sameRole': {
    en: "This connection's role in {room} is already {role}. Choose another role to change it.",
    'pt-BR': 'O papel desta conexão em {room} já é {role}. Escolha outro papel para mudar.',
  },
});
