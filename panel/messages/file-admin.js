// ── panel/messages/file-admin.js
// Textos de panel/file-admin.js, nas duas línguas (public/i18n.js).
SmartmeI18n.messages({
  'file-admin.notInCatalog': {
    en: 'This file is no longer in the catalog. Refresh and try again.',
    'pt-BR': 'Este arquivo não está mais no catálogo. Atualize e tente de novo.',
  },
  'file-admin.eyebrow': { en: 'ROOM FILE', 'pt-BR': 'ARQUIVO DA SALA' },
  'file-admin.withdrawTitle': { en: 'Withdraw {name}', 'pt-BR': 'Retirar {name}' },
  'file-admin.withdrawSummary': {
    en: "The file can no longer be downloaded or read and becomes a tombstone in the catalog. The text of the message that published it, including the file name, stays visible in the history. The bytes are removed and the room's space is freed after the removal. Copies in earlier backups remain until they rotate.",
    'pt-BR':
      'O arquivo deixa de poder ser baixado ou lido e vira uma lápide no catálogo. O texto da mensagem que o publicou, inclusive o nome do arquivo, continua visível no histórico. Os bytes são removidos e o espaço da sala volta depois da remoção. Cópias em backups anteriores ficam até a rotação deles.',
  },
  'file-admin.reasonHint': {
    en: 'Kept in the audit log and on the tombstone.',
    'pt-BR': 'Fica no registro de auditoria e na lápide.',
  },
  'file-admin.confirmLabel': {
    en: 'Withdraw this file: withdrawal cannot be undone',
    'pt-BR': 'Retirar este arquivo: a retirada não se desfaz',
  },
  'file-admin.submit': { en: 'Withdraw file', 'pt-BR': 'Retirar arquivo' },
  'file-admin.alreadyWithdrawn': {
    en: 'This file was already withdrawn.',
    'pt-BR': 'Este arquivo já estava retirado.',
  },
  'file-admin.withdrawn': {
    en: 'File withdrawn: it can no longer be downloaded or read.',
    'pt-BR': 'Arquivo retirado: não pode mais ser baixado nem lido.',
  },
  'file-admin.blobPending': {
    en: "Removing the bytes is pending; maintenance will finish it and only then free the room's space.",
    'pt-BR': 'A remoção dos bytes ficou pendente; a manutenção conclui e só então libera o espaço da sala.',
  },
  'file-admin.noFetch': { en: 'No fetch recorded', 'pt-BR': 'Nenhuma busca registrada' },
  'file-admin.fetchedAll': { en: 'Fetched the whole file', 'pt-BR': 'Buscou o arquivo inteiro' },
  'file-admin.fetchedAllAt': { en: 'Fetched the whole file on {time}', 'pt-BR': 'Buscou o arquivo inteiro em {time}' },
  'file-admin.fetchedPart': {
    en: 'Fetched {bytes} contiguous out of {size} ({percent}%)',
    'pt-BR': 'Buscou {bytes} contíguos de {size} ({percent}%)',
  },
  'file-admin.reviewer': { en: 'Reviewer', 'pt-BR': 'Revisor' },
  'file-admin.fetchTimes': {
    en: 'First fetch: {first} · last: {last}',
    'pt-BR': 'Primeira busca: {first} · última: {last}',
  },
  'file-admin.review': { en: 'Review: {verdict} · {reading}', 'pt-BR': 'Parecer {verdict} · {reading}' },
  'file-admin.verdictUnknown': { en: 'unrecognized', 'pt-BR': 'não reconhecido' },
  'file-admin.readDeclared': { en: 'full read declared', 'pt-BR': 'leitura completa declarada' },
  'file-admin.readUndeclared': { en: 'read not declared', 'pt-BR': 'leitura não declarada' },
  'file-admin.readWithoutFetch': {
    en: 'Declared a full read without a recorded fetch of the whole file.',
    'pt-BR': 'Declarou leitura completa sem busca registrada do arquivo inteiro.',
  },
  'file-admin.adminOnly': {
    en: 'Fetch coverage is available to the admin only.',
    'pt-BR': 'A cobertura de busca é exclusiva do Chefe (administrador).',
  },
  'file-admin.coverageTitle': { en: 'Fetch coverage · {name}', 'pt-BR': 'Cobertura de busca · {name}' },
  'file-admin.withdrawnName': { en: 'withdrawn file', 'pt-BR': 'arquivo retirado' },
  'file-admin.loading': { en: 'Loading coverage…', 'pt-BR': 'Carregando a cobertura…' },
  'file-admin.noFetchesField': {
    en: 'The server answered the coverage request without fetches.',
    'pt-BR': 'O servidor respondeu à cobertura sem fetches.',
  },
  'file-admin.withdrawnCoverage': {
    en: 'File withdrawn; the recorded coverage still holds.',
    'pt-BR': 'Arquivo retirado; a cobertura registrada continua valendo.',
  },
  'file-admin.reviewersNote': {
    en: 'Reviewers: reviews from the messages loaded in the room.',
    'pt-BR': 'Revisores: pareceres das mensagens carregadas na sala.',
  },
  'file-admin.noCoverage': {
    en: 'No fetch or review recorded for this file.',
    'pt-BR': 'Nenhuma busca nem parecer registrado para este arquivo.',
  },
  'file-admin.forbidden': {
    en: 'Only the human admin can view fetch coverage.',
    'pt-BR': 'Somente o administrador humano consulta a cobertura de busca.',
  },
  'file-admin.unsupported': {
    en: 'This server does not record fetch coverage yet.',
    'pt-BR': 'Este servidor ainda não registra a cobertura de busca.',
  },
  'file-admin.loadError': {
    en: 'Could not load the coverage: {error}',
    'pt-BR': 'Não foi possível carregar a cobertura: {error}',
  },
});
