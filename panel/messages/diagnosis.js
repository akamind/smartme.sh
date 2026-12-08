// ── panel/messages/diagnosis.js
// Textos de panel/diagnosis.js, nas duas línguas (public/i18n.js).
SmartmeI18n.messages({
  'diagnosis.severity.fail': { en: 'Failure', 'pt-BR': 'Falha' },
  'diagnosis.severity.warn': { en: 'Warning', 'pt-BR': 'Atenção' },
  'diagnosis.severity.info': { en: 'Info', 'pt-BR': 'Informação' },
  'diagnosis.ok': { en: 'Diagnosis: nothing to fix.', 'pt-BR': 'Diagnóstico: nada a corrigir.' },
  'diagnosis.title': { en: 'Diagnosis', 'pt-BR': 'Diagnóstico' },
  // severity: rótulo acima; action: o texto do achado, que vem do servidor.
  'diagnosis.finding': { en: '{severity}: {action}', 'pt-BR': '{severity}: {action}' },
});
