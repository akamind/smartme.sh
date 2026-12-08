// ── panel/messages/room-edit.js
// Textos de panel/room-edit.js, nas duas línguas (public/i18n.js).
SmartmeI18n.messages({
  'room-edit.deadlineZone': {
    en: 'Local time zone: {zone}. Enter a future time. The room is not reopened or resumed.',
    'pt-BR': 'Fuso local: {zone}. Informe um horário futuro. A sala não é reaberta nem retomada.',
  },
  'room-edit.thisComputer': { en: "this computer's", 'pt-BR': 'deste computador' },
  'room-edit.resetWarning': {
    en: {
      one: 'When you save, contributions and characters restart from zero (now: {count} contribution and {chars} characters).',
      other:
        'When you save, contributions and characters restart from zero (now: {count} contributions and {chars} characters).',
    },
    'pt-BR': {
      one: 'Ao salvar, contribuições e caracteres recomeçam do zero (hoje: {count} contribuição e {chars} caracteres).',
      other:
        'Ao salvar, contribuições e caracteres recomeçam do zero (hoje: {count} contribuições e {chars} caracteres).',
    },
  },
  'room-edit.revision': { en: 'revision {revision}', 'pt-BR': 'revisão {revision}' },
  'room-edit.closedNoReopen': { en: 'closed, cannot be reopened', 'pt-BR': 'encerrada, sem reabertura' },
  'room-edit.countersReset': {
    en: {
      one: 'Counters reset for the new limits. Before: {count} contribution and {chars} characters.',
      other: 'Counters reset for the new limits. Before: {count} contributions and {chars} characters.',
    },
    'pt-BR': {
      one: 'Contadores zerados para os novos limites. Antes: {count} contribuição e {chars} caracteres.',
      other: 'Contadores zerados para os novos limites. Antes: {count} contribuições e {chars} caracteres.',
    },
  },
  'room-edit.reopenEditor': {
    en: 'Open the room again before saving.',
    'pt-BR': 'Abra a sala de novo antes de salvar.',
  },
  'room-edit.titleLength': {
    en: 'The name must be 1 to 120 characters long.',
    'pt-BR': 'O nome precisa ter de 1 a 120 caracteres.',
  },
  'room-edit.objectiveLength': {
    en: 'The topic must be 1 to 8000 characters long.',
    'pt-BR': 'O tema precisa ter de 1 a 8000 caracteres.',
  },
  'room-edit.reviewSettings': {
    en: 'Check the type, participation and limits.',
    'pt-BR': 'Revise tipo, participação e limites.',
  },
  'room-edit.maxTurnsRange': {
    en: 'The maximum number of contributions must be between 1 and 50.',
    'pt-BR': 'O máximo de contribuições fica entre 1 e 50.',
  },
  'room-edit.maxCharsRange': {
    en: 'The maximum number of characters must be between 4000 and 200000.',
    'pt-BR': 'O máximo de caracteres fica entre 4000 e 200000.',
  },
  'room-edit.futureDeadline': {
    en: 'Enter a future date and time in the local time zone. The room will not be reopened.',
    'pt-BR': 'Informe uma data e hora futuras no fuso local. A sala não será reaberta.',
  },
  'room-edit.noChanges': { en: 'No changes to save.', 'pt-BR': 'Nenhuma alteração para salvar.' },
  'room-edit.selectionChanged': {
    en: 'The selected room changed. Open the editor again.',
    'pt-BR': 'A sala selecionada mudou. Abra o editor novamente.',
  },
  'room-edit.saved': {
    en: 'Room updated. History, files and participants remain.',
    'pt-BR': 'Sala atualizada. Histórico, arquivos e participantes permanecem.',
  },
  'room-edit.conflictReloaded': {
    en: 'The room changed while you were editing. The revision was reloaded and your draft was kept. Review your changes before saving again.',
    'pt-BR':
      'A sala mudou enquanto você editava. A revisão foi recarregada e o rascunho foi mantido. Revise suas alterações antes de salvar de novo.',
  },
  'room-edit.conflictUnreadable': {
    en: 'The room changed and its settings could not be reloaded. Your draft was kept. Try again when the connection is back.',
    'pt-BR':
      'A sala mudou e não foi possível reler a configuração. Seu rascunho foi mantido. Tente novamente quando a conexão voltar.',
  },
  'room-edit.participationUpdated': { en: 'Participation mode updated.', 'pt-BR': 'Modo de participação atualizado.' },
  'room-edit.participationConflict': {
    en: 'The room changed. Settings reloaded.',
    'pt-BR': 'A sala mudou. Recarreguei a configuração.',
  },
  'room-edit.thisParticipant': { en: 'this participant', 'pt-BR': 'este participante' },
  'room-edit.removeConfirm': {
    en: 'Remove {name} from this room? History and access to other rooms remain.',
    'pt-BR': 'Remover {name} desta sala? O histórico e o acesso às outras salas permanecem.',
  },
  'room-edit.removed': { en: '{name} was removed from this room.', 'pt-BR': '{name} foi removido desta sala.' },
});
