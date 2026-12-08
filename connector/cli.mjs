import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { codexSandboxHint, fail, isFileId, readState } from './core.mjs';
import { configureChannel, installLauncher, installOnDemand } from './install.mjs';
import { downloadFile, uploadFile } from './files.mjs';
import { callTool, requestJson } from './http.mjs';
import { serve } from './mcp-bridge.mjs';
import { serveOnDemand } from './on-demand.mjs';
import { closeConnection, enrollmentTarget, launch, manifestLanguage, setup, status } from './enrollment.mjs';
import { refreshListen, watchExternalInbox } from './inbox.mjs';
import { watchEvents } from './watch-events.mjs';
import { watchCodex } from './codex.mjs';
import { trackWork } from './track-work.mjs';
import { doctor } from './doctor.mjs';
import { installCodexOnDemand } from './codex-on-demand.mjs';
import { msg } from './i18n.mjs';

// Ajuda: comando help, nenhum comando, --help ou -h no lugar do comando, ou --help depois dele.
function printHelp() {
  for (const text of [
    msg('connector.cli.helpAntigravity'),
    msg('connector.cli.helpInbox'),
    msg('connector.cli.helpTrackWork'),
    msg('connector.cli.helpWatchEvents'),
    msg('connector.cli.helpDeliveries'),
    msg('connector.cli.helpFiles'),
    msg('connector.cli.helpDoctor'),
    msg('connector.cli.helpMain'),
  ])
    console.log(String(text));
}
// Saída JSON no terminal (upload-file, download-file, deliveries e resolve-delivery): JSON.stringify não
// escapa DEL nem os controles C1 (U+0080 a U+009F), e textos vindos do servidor (nome, versão e
// descrição de arquivo gravado antes, motivo de uma decisão) podem trazê-los. Escapados, o JSON
// continua o mesmo para quem o lê, e o terminal não os interpreta (SEG-1132B-02).
const terminalJson = value =>
  JSON.stringify(value).replace(/[\u007f-\u009f]/gu, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
// Entrada do upload-file a partir das opções, conferida antes da rede.
function uploadInput(values) {
  const input = {
    room_id: values['room-id'],
    path: values.file,
    request_key: values['request-key'],
    publish: !values['stage-only'],
  };
  for (const key of ['filename', 'description', 'version', 'body', 'notify'])
    if (values[key] !== undefined) input[key === 'filename' ? 'name' : key] = values[key];
  if (values['requires-response'] !== undefined) input.requires_response = values['requires-response'];
  if (values.mentions !== undefined) {
    input.mentions = values.mentions.split(',').map(id => id.trim());
    if (!input.mentions.length || !input.mentions.every(isFileId)) fail(msg('connector.cli.mentionsInvalid'));
  }
  if (values['reply-to'] !== undefined) {
    input.reply_to = Number(values['reply-to']);
    if (!Number.isSafeInteger(input.reply_to) || input.reply_to < 1) fail(msg('connector.cli.replyToInvalid'));
  }
  return input;
}
// Diário de entregas pela linha de comando (1.13, B03): `deliveries` consulta (list_deliveries) e
// `resolve-delivery` reconcilia uma entrega uncertain (resolve_delivery). Saída JSON no stdout; a
// credencial vem só do --state-file, e nenhuma opção aceita token.
export async function deliveryCommand(command, values, { request = requestJson, log = console.log } = {}) {
  if (typeof values['state-file'] !== 'string' || !values['state-file'] || values.identity !== undefined)
    fail(msg('connector.cli.stateFileRequired'), { exitCode: 64 });
  const state = readState(resolve(values['state-file']));
  let args;
  if (command === 'deliveries') {
    args = {};
    for (const [option, field] of [
      ['consumer-id', 'consumer_id'],
      ['state', 'state'],
      ['cursor', 'cursor'],
    ])
      if (values[option] !== undefined) args[field] = values[option];
    if (values.limit !== undefined) {
      args.limit = Number(values.limit);
      if (!Number.isSafeInteger(args.limit)) fail(msg('connector.cli.limitInvalid'), { exitCode: 64 });
    }
  } else {
    if (!values['delivery-id'] || !values.decision || !values.reason)
      fail(msg('connector.cli.resolveOptions'), { exitCode: 64 });
    args = { delivery_id: values['delivery-id'], decision: values.decision, reason: values.reason };
    if (values.receipt !== undefined) args.receipt = values.receipt;
  }
  const result = await callTool(state, command === 'deliveries' ? 'list_deliveries' : 'resolve_delivery', args, {
    request,
  });
  log(terminalJson(result));
  return result;
}
export async function main(argv = process.argv.slice(2)) {
  const command = argv[0],
    separator = command === 'launch' ? argv.indexOf('--', 1) : -1,
    nativeArgs = separator < 0 ? [] : argv.slice(separator + 1);
  const fileOptions = Object.fromEntries(
    [
      'room-id',
      'file-id',
      'file',
      'output',
      'request-key',
      'filename',
      'description',
      'version',
      'body',
      'notify',
      'mentions',
      'reply-to',
      'turn-id',
      'trigger-message-id',
      'consumer-id',
      'state',
      'cursor',
      'limit',
      'delivery-id',
      'decision',
      'reason',
      'receipt',
    ].map(key => [key, { type: 'string' }]),
  );
  const { values } = parseArgs({
    args: argv.slice(1, separator < 0 ? undefined : separator),
    options: {
      ...fileOptions,
      'stage-only': { type: 'boolean' },
      'requires-response': { type: 'boolean' },
      name: { type: 'string' },
      client: { type: 'string' },
      provider: { type: 'string' },
      'thread-id': { type: 'string' },
      'cursor-file': { type: 'string' },
      'inbox-dir': { type: 'string' },
      'participant-id': { type: 'string' },
      invite: { type: 'string' },
      once: { type: 'boolean' },
      install: { type: 'boolean' },
      socket: { type: 'string' },
      identity: { type: 'string' },
      url: { type: 'string' },
      ip: { type: 'string' },
      cli: { type: 'string' },
      project: { type: 'string' },
      'wrapper-name': { type: 'string' },
      'bin-dir': { type: 'string' },
      'server-name': { type: 'string' },
      'state-dir': { type: 'string' },
      'codex-home': { type: 'string' },
      'state-file': { type: 'string' },
      'mcp-name': { type: 'string' },
      'no-install': { type: 'boolean' },
      'no-wait': { type: 'boolean' },
      'enroll-only': { type: 'boolean' },
      json: { type: 'boolean' },
      'on-demand': { type: 'boolean' },
      'visible-license': { type: 'boolean' },
      channel: { type: 'boolean' },
      'poll-ms': { type: 'string' },
      'config-file': { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help || !command || ['help', '--help', '-h'].includes(command)) {
    printHelp();
    return;
  }
  if (command === 'watch-events') {
    process.exitCode = await watchEvents(values);
    return;
  }
  if (command === 'track-work') {
    process.exitCode = await trackWork(values);
    return;
  }
  if (command === 'watch-inbox') {
    process.exitCode = await watchExternalInbox(values);
    return;
  }
  if (command === 'refresh-listen') return refreshListen(values);
  if (command === 'deliveries' || command === 'resolve-delivery') return deliveryCommand(command, values);
  if (command === 'watch-codex') {
    process.exitCode = await watchCodex(values);
    return;
  }
  if (['upload-file', 'download-file'].includes(command)) {
    const state = readState(enrollmentTarget(values, { required: true }).file);
    if (command === 'download-file') {
      const result = await downloadFile(state, { file_id: values['file-id'], path: values.output });
      console.log(terminalJson(result));
      return result;
    }
    const result = await uploadFile(state, uploadInput(values));
    console.log(terminalJson(result));
    return result;
  }
  if (command === 'doctor') {
    const result = await doctor(values);
    process.exitCode = result.status === 'fail' ? 1 : 0;
    return result;
  }
  // A CLI lê a língua do servidor no manifesto para gravá-la na identidade nova (enrollment.mjs).
  if (command === 'setup') return setup(values, { discover: manifestLanguage });
  if (command === 'status') return status(values);
  if (command === 'close-connection') return closeConnection(values);
  if (command === 'launch') {
    process.exitCode = await launch(values, nativeArgs, { discover: manifestLanguage });
    return;
  }
  if (command === 'install-launcher') return installLauncher(values);
  if (command === 'install-on-demand')
    return values.client === 'codex' ? installCodexOnDemand(values) : installOnDemand(values);
  if (command === 'serve' && values['on-demand']) return serveOnDemand(values);
  if (command === 'serve' && values['state-file'])
    return serve(values['state-file'], {
      channel: !!values.channel,
      visibleLicense: !!values['visible-license'],
      interval: values['poll-ms'] === undefined ? 5000 : Number(values['poll-ms']),
    });
  if (['enable-channel', 'disable-channel'].includes(command))
    return configureChannel(values, { enabled: command === 'enable-channel' });
  fail(msg('connector.cli.commands'));
}
// Diagnóstico de erro inesperado para o journal: nome e mensagem curta, sem caminhos (podem
// apontar a credencial) nem sequências longas com formato de token.
function unexpectedErrorSummary(error) {
  const name =
    typeof error?.name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(error.name) ? error.name : Error.name;
  const message = [...String(error?.message ?? '')]
    .map(char => (char <= '\u001f' || char === '\u007f' ? ' ' : char))
    .join('')
    .replace(/(?:[A-Za-z]:)?[\\/][^\s'"`,;()]*/g, () => String(msg('connector.cli.pathOmitted')))
    .replace(/[A-Za-z0-9_+=-]{32,}/g, () => String(msg('connector.cli.valueOmitted')))
    .slice(0, 200)
    .trim();
  return name + (message ? ': ' + message : '');
}
// Erro de uso do parseArgs sem ecoar valores: só o nome da opção, quando tem formato de opção.
function usageError(error) {
  const option = /^(?:Unknown option|Option) '(--?[a-zA-Z0-9][a-zA-Z0-9-]{0,40})\b/.exec(error.message)?.[1];
  const problem =
    error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION'
      ? option
        ? msg('connector.cli.unknownOptionNamed', { option })
        : msg('connector.cli.unknownOption')
      : error.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE'
        ? option
          ? msg('connector.cli.invalidValueNamed', { option })
          : msg('connector.cli.invalidValue')
        : error.code === 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL'
          ? msg('connector.cli.positional')
          : msg('connector.cli.invalidOptions');
  return String(msg('connector.cli.usage', { problem }));
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.umask(0o077);
  main().catch(error => {
    if (['watch-events', 'watch-inbox', 'track-work'].includes(process.argv[2])) {
      const invalid = typeof error.code === 'string' && error.code.startsWith('ERR_PARSE_ARGS_');
      console.error(
        JSON.stringify({
          component:
            process.argv[2] === 'watch-events'
              ? 'smartme-watch-events'
              : process.argv[2] === 'track-work'
                ? 'smartme-track-work'
                : 'smartme-inbox',
          event: 'stopped',
          reason: invalid ? 'invalid_options' : 'internal_error',
          // Só o nome do erro: estes diagnósticos JSON não levam texto livre.
          ...(invalid ? {} : { error_name: unexpectedErrorSummary({ name: error?.name }) }),
        }),
      );
      process.exitCode = invalid ? 78 : 1;
      return;
    }
    const message =
      error.clientSafe === true
        ? error.message
        : typeof error.code === 'string' && error.code.startsWith('ERR_PARSE_ARGS_')
          ? usageError(error)
          : error.code
            ? String(
                msg('connector.cli.localFailure', {
                  code: error.code,
                  hint: ['EPERM', 'EACCES'].includes(error.code) ? codexSandboxHint() : '',
                }),
              )
            : String(msg('connector.cli.unexpectedFailure', { summary: unexpectedErrorSummary(error) }));
    // deliveries e resolve-delivery respondem sempre em JSON; os demais, com --json.
    console.error(
      ['deliveries', 'resolve-delivery'].includes(process.argv[2]) ||
        (process.argv.includes('--json') &&
          ['setup', 'status', 'doctor', 'close-connection', 'refresh-listen', 'upload-file', 'download-file'].includes(
            process.argv[2],
          ))
        ? JSON.stringify({
            error: message,
            ...(typeof error.request_key === 'string' ? { request_key: error.request_key } : {}),
            ...(isFileId(error.upload_id) ? { upload_id: error.upload_id } : {}),
            ...(['deliveries', 'resolve-delivery'].includes(process.argv[2]) &&
            typeof error.code === 'string' &&
            /^[a-z_]{1,40}$/.test(error.code)
              ? { code: error.code }
              : {}),
          })
        : message,
    );
    // Erro de uso declarado pelo conector (ex.: --url ausente) sai com o código que ele indicou (64).
    process.exitCode = error.clientSafe === true && Number.isSafeInteger(error.exitCode) ? error.exitCode : 1;
  });
}
