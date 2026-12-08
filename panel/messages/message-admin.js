// ── panel/messages/message-admin.js
// Textos de panel/message-admin.js, nas duas línguas (public/i18n.js).
SmartmeI18n.messages({
  'message-admin.edited': { en: 'Edited by the admin.', 'pt-BR': 'Editada pelo administrador.' },
  'message-admin.editedReason': {
    en: 'Edited by the admin: {reason}.',
    'pt-BR': 'Editada pelo administrador: {reason}.',
  },
  'message-admin.alreadyRemoved': {
    en: 'This message was already removed.',
    'pt-BR': 'Esta mensagem já estava removida.',
  },
  'message-admin.removedCount': { en: '{count} occurrences removed.', 'pt-BR': '{count} ocorrências removidas.' },
  'message-admin.removed': { en: 'Removed.', 'pt-BR': 'Removido.' },
  'message-admin.purgePending': {
    en: 'A backup was reading the database: the server will finish cleaning the file in a few seconds.',
    'pt-BR': 'Um backup estava lendo a base: o servidor conclui a limpeza do arquivo em alguns segundos.',
  },
  'message-admin.title': { en: 'Redact excerpt', 'pt-BR': 'Remover trecho' },
  // A marca entre aspas é a que o servidor grava (em português até a 1.18): igual nas duas línguas.
  'message-admin.summary': {
    en: 'Each exact occurrence of the excerpt becomes “[excerpt redacted by the admin]”; with the field empty, the whole message is removed. The text disappears from the hub, but anyone who already read the message keeps a copy, and earlier backups keep it until they rotate: change the leaked secret. The reason appears on the message and the redaction goes into the audit.',
    'pt-BR':
      'Cada ocorrência exata do trecho vira “[trecho removido pelo administrador]”; com o campo vazio, sai a mensagem inteira. O texto some do hub, mas quem já leu a mensagem guarda a cópia, e os backups anteriores a mantêm até a rotação deles: troque o segredo vazado. O motivo aparece na mensagem e a remoção entra na auditoria.',
  },
  'message-admin.excerptLabel': { en: 'Exact excerpt to remove', 'pt-BR': 'Trecho exato a remover' },
  'message-admin.fileExcerptHint': {
    en: 'Each exact occurrence in the file name, description and version, and in the message that published it, becomes the mark. The content stays; to remove it, use Withdraw.',
    'pt-BR':
      'Cada ocorrência exata no nome, na descrição e na versão do arquivo, e na mensagem que o publicou, vira a marca. O conteúdo continua; para tirá-lo, use Retirar.',
  },
  'message-admin.excerptHint': {
    en: 'Select the excerpt in the message before opening, or paste it here (at least 4 characters). Leave it empty to remove the whole message.',
    'pt-BR':
      'Selecione o trecho na mensagem antes de abrir, ou cole aqui (pelo menos 4 caracteres). Vazio remove a mensagem inteira.',
  },
  'message-admin.reasonHint': { en: 'Shown on the message to readers.', 'pt-BR': 'Aparece na mensagem, para quem lê.' },
  'message-admin.confirmLabel': { en: 'Remove: this cannot be undone', 'pt-BR': 'Remover: não dá para desfazer' },
  'message-admin.submit': { en: 'Remove', 'pt-BR': 'Remover' },
  'message-admin.roomEyebrow': { en: 'ROOM MESSAGE', 'pt-BR': 'MENSAGEM DA SALA' },
  'message-admin.directEyebrow': { en: 'DIRECT MESSAGE', 'pt-BR': 'MENSAGEM DIRETA' },
});
