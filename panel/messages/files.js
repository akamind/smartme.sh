// ── panel/messages/files.js
// Textos de panel/files.js, nas duas línguas (public/i18n.js).
SmartmeI18n.messages({
  // Arquivo citado (parecer, versões) que não tem nome para mostrar.
  'files.ref.withdrawn': { en: 'withdrawn file', 'pt-BR': 'arquivo retirado' },
  'files.ref.other': { en: 'another file in the room', 'pt-BR': 'outro arquivo da sala' },
  'files.facts.participant': { en: 'Participant', 'pt-BR': 'Participante' },
  'files.facts.agent': { en: 'agent', 'pt-BR': 'agente' },
  'files.facts.type': { en: 'type {type}', 'pt-BR': 'tipo {type}' },
  'files.facts.replaces': { en: 'New version of {name}', 'pt-BR': 'Nova versão de {name}' },
  'files.facts.supersededBy': { en: 'Replaced by {name}', 'pt-BR': 'Substituído por {name}' },
  'files.fetch.complete': {
    en: 'Your fetch: whole file (fetch, not read)',
    'pt-BR': 'Sua busca: arquivo inteiro (busca, não leitura)',
  },
  'files.fetch.partial': {
    en: 'Your fetch: {fetched} contiguous of {total} (fetch, not read)',
    'pt-BR': 'Sua busca: {fetched} contíguos de {total} (busca, não leitura)',
  },
  'files.withdrawn.published': { en: 'published on {date}', 'pt-BR': 'publicado em {date}' },
  'files.withdrawn.title': { en: 'File withdrawn', 'pt-BR': 'Arquivo retirado' },
  'files.withdrawn.byAdmin': { en: 'Withdrawn by the admin', 'pt-BR': 'Retirado pelo administrador' },
  'files.withdrawn.byAdminAt': {
    en: 'Withdrawn by the admin on {date}',
    'pt-BR': 'Retirado pelo administrador em {date}',
  },
  'files.withdrawn.reason': { en: 'Reason: “{reason}”', 'pt-BR': 'Motivo: “{reason}”' },
  'files.withdrawn.unavailable': {
    en: 'Download and reading unavailable.',
    'pt-BR': 'Download e leitura indisponíveis.',
  },
  // Nome do algoritmo, igual nas duas línguas (rótulo e title do hash do arquivo).
  'files.checksum': { en: 'SHA-256', 'pt-BR': 'SHA-256' },
  'files.action.download': { en: 'Download file', 'pt-BR': 'Baixar arquivo' },
  'files.action.read': { en: 'Read excerpt', 'pt-BR': 'Ler trecho' },
  'files.action.fetches': { en: 'Fetch coverage', 'pt-BR': 'Cobertura de busca' },
  'files.action.redact': { en: 'Remove excerpt', 'pt-BR': 'Remover trecho' },
  'files.action.withdraw': { en: 'Withdraw', 'pt-BR': 'Retirar' },
  'files.list.loading': { en: 'Loading files…', 'pt-BR': 'Carregando arquivos…' },
  'files.list.empty': { en: 'No files shared in this room.', 'pt-BR': 'Nenhum arquivo compartilhado nesta sala.' },
  'files.quota': {
    en: 'Room usage: {used} / {limit} · published: {published} · reserved for uploads: {reserved}',
    'pt-BR': 'Uso da sala: {used} / {limit} · publicados: {published} · reservado para envios: {reserved}',
  },
  'files.list.loaded': {
    en: { one: '{count} file loaded.', other: '{count} files loaded.' },
    'pt-BR': { one: '{count} arquivo carregado.', other: '{count} arquivos carregados.' },
  },
  'files.list.more': { en: 'More files to load.', 'pt-BR': 'Há mais entregas.' },
  'files.list.end': { en: 'End of the list.', 'pt-BR': 'Fim da lista.' },
  'files.list.live': {
    en: 'New files in the room appear automatically.',
    'pt-BR': 'Novas entregas da sala aparecem automaticamente.',
  },
  'files.list.refreshing': { en: 'Loading…', 'pt-BR': 'Carregando…' },
  'files.list.refresh': { en: 'Refresh', 'pt-BR': 'Atualizar' },
  'files.text.more': {
    en: '{size} in this excerpt. There is more to read.',
    'pt-BR': '{size} neste trecho. Há mais conteúdo para consultar.',
  },
  'files.text.end': { en: '{size} in this excerpt. End of file.', 'pt-BR': '{size} neste trecho. Fim do arquivo.' },
  'files.upload.notAllowed': {
    en: 'Your identity cannot publish files in this room.',
    'pt-BR': 'Sua identidade não pode publicar arquivos nesta sala.',
  },
  'files.upload.tooLarge': { en: 'Choose a file of up to 10 MiB.', 'pt-BR': 'Escolha um arquivo de até 10 MiB.' },
  'files.upload.sessionChanged': {
    en: 'The session changed. Send the file again.',
    'pt-BR': 'A sessão mudou. Envie o arquivo novamente.',
  },
  'files.upload.checking': { en: 'Checking the file…', 'pt-BR': 'Conferindo o arquivo…' },
  'files.upload.notResumable': {
    en: 'This upload could not be resumed. Try sending it again.',
    'pt-BR': 'Este envio não pôde ser retomado. Tente enviar novamente.',
  },
  'files.upload.sending': { en: 'Uploading {size}…', 'pt-BR': 'Enviando {size}…' },
  'files.upload.inProgress': {
    en: 'The upload is still in progress. Wait and try to resume.',
    'pt-BR': 'O envio ainda está em andamento. Aguarde e tente retomar.',
  },
  'files.upload.publishing': { en: 'Publishing the file to the room…', 'pt-BR': 'Publicando o arquivo na sala…' },
  'files.upload.published': { en: 'File published: {name}', 'pt-BR': 'Arquivo publicado: {name}' },
  'files.upload.shared': { en: 'File shared in the room.', 'pt-BR': 'Arquivo compartilhado na sala.' },
});
