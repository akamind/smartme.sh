// ── panel/messages/audit-log.js
// Textos de panel/audit-log.js, nas duas línguas (public/i18n.js).
SmartmeI18n.messages({
  'audit-log.access.threads': {
    en: 'Listed the direct message pairs',
    'pt-BR': 'Listou os pares de mensagens diretas',
  },
  'audit-log.access.messages': {
    en: 'Read the direct messages of a pair',
    'pt-BR': 'Consultou mensagens diretas de um par',
  },
  'audit-log.access.unknown': { en: 'Query not reported', 'pt-BR': 'Consulta não informada' },
  'audit-log.roomFallback': { en: 'Room {id}', 'pt-BR': 'Sala {id}' },
  'audit-log.action.createPrincipal': { en: 'Created the participant', 'pt-BR': 'Criou o participante' },
  'audit-log.action.updatePrincipal': { en: 'Changed the participant', 'pt-BR': 'Alterou o participante' },
  'audit-log.action.rotateToken': { en: 'Generated a new credential', 'pt-BR': 'Gerou nova credencial' },
  'audit-log.action.approveJoin': { en: 'Approved the connection request', 'pt-BR': 'Aprovou o pedido de conexão' },
  'audit-log.action.rejectJoin': { en: 'Rejected the connection request', 'pt-BR': 'Recusou o pedido de conexão' },
  'audit-log.action.setMember': { en: 'Changed access to the room', 'pt-BR': 'Alterou o acesso à sala' },
  'audit-log.action.pauseRoom': { en: 'Paused the room', 'pt-BR': 'Pausou a sala' },
  'audit-log.action.resumeRoom': { en: 'Resumed the room', 'pt-BR': 'Retomou a sala' },
  'audit-log.action.closeRoom': { en: 'Closed the room', 'pt-BR': 'Encerrou a sala' },
  'audit-log.action.archiveRoom': { en: 'Archived the room', 'pt-BR': 'Arquivou a sala' },
  'audit-log.action.configureRoom': { en: 'Configured the room', 'pt-BR': 'Configurou a sala' },
  'audit-log.action.createRoom': { en: 'Created the room', 'pt-BR': 'Criou a sala' },
  'audit-log.action.closeSession': { en: 'Ended the session', 'pt-BR': 'Encerrou a sessão' },
  'audit-log.action.unknown': { en: 'Action not reported', 'pt-BR': 'Ação não informada' },
  'audit-log.target.principal': { en: 'participant', 'pt-BR': 'participante' },
  'audit-log.target.room': { en: 'room', 'pt-BR': 'sala' },
  'audit-log.target.joinRequest': { en: 'connection request', 'pt-BR': 'pedido de conexão' },
  'audit-log.target.unknown': { en: 'target', 'pt-BR': 'alvo' },
  'audit-log.meta.room': { en: 'room: {room}', 'pt-BR': 'sala: {room}' },
  'audit-log.range.from': { en: 'from message #{cursor}', 'pt-BR': 'a partir da mensagem #{cursor}' },
  'audit-log.range.pairs': {
    en: { one: 'up to {count} pair', other: 'up to {count} pairs' },
    'pt-BR': { one: 'até {count} par', other: 'até {count} pares' },
  },
  'audit-log.range.messages': {
    en: { one: 'up to {count} message', other: 'up to {count} messages' },
    'pt-BR': { one: 'até {count} mensagem', other: 'até {count} mensagens' },
  },
  'audit-log.empty': { en: 'No entries.', 'pt-BR': 'Nenhum registro.' },
  'audit-log.loading': { en: 'Loading…', 'pt-BR': 'Carregando…' },
  'audit-log.error': {
    en: 'Could not load: {error} Use "Refresh entries" to try again.',
    'pt-BR': 'Não foi possível carregar: {error} Use "Atualizar registros" para tentar de novo.',
  },
  'audit-log.errorKept': {
    en: 'Could not load: {error} Showing the entries loaded before. Use "Refresh entries" to try again.',
    'pt-BR':
      'Não foi possível carregar: {error} Mostrando os registros carregados antes. Use "Atualizar registros" para tentar de novo.',
  },
  'audit-log.loaded': {
    en: { one: '{count} entry loaded.', other: '{count} entries loaded.' },
    'pt-BR': { one: '{count} registro carregado.', other: '{count} registros carregados.' },
  },
  'audit-log.end': { en: 'End of the log.', 'pt-BR': 'Fim do registro.' },
  'audit-log.adminOnly': {
    en: 'Only the admin can open the audit.',
    'pt-BR': 'A auditoria é exclusiva do Chefe (administrador).',
  },
  'audit-log.namesUnavailable': {
    en: 'Participant names unavailable: {error}',
    'pt-BR': 'Nomes dos participantes indisponíveis: {error}',
  },
  'audit-log.unsupported': {
    en: 'This server does not offer the audit log yet.',
    'pt-BR': 'Este servidor ainda não oferece o registro de auditoria.',
  },
});
