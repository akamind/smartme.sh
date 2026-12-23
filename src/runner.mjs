import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { msg } from './i18n.mjs';

// Teto do texto bruto e, abaixo dele, o saldo da sala limitada, que o Store desconta do texto aparado em
// unidades UTF-16. O maxLength do schema conta pontos de código: é só a indicação ao modelo.
const maxResponse = 12000;
const responseLimit = chars => Math.min(maxResponse, chars ?? maxResponse);
const responseOptions = context => ({
  allowSilence: context.room?.free_sending === true,
  charsRemaining: context.room?.chars_remaining,
});
export function responseSchema(otherAgents, { allowSilence = false, charsRemaining } = {}) {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      body: { type: 'string', minLength: allowSilence ? 0 : 1, maxLength: responseLimit(charsRemaining) },
      kind: { type: 'string', enum: ['message', 'question', 'conclusion'] },
      requires_response: { type: 'boolean' },
      recipient_id: { type: ['string', 'null'], enum: [null, ...otherAgents.map(a => a.id)] },
      ...(allowSilence ? { respond: { type: 'boolean' } } : {}),
    },
    required: ['body', 'kind', 'requires_response', 'recipient_id', ...(allowSilence ? ['respond'] : [])],
  };
}
export function buildPrompt(context, identity) {
  const free = context.room?.free_sending === true;
  const publicContext = JSON.stringify({
    room: context.room,
    other_agents: context.other_agents,
    messages: context.messages,
  })
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e');
  // Instruções na língua da instalação (SMARTME_LANG do worker); o contexto da sala entra como campo.
  return String(
    msg('services.worker.prompt', {
      name: identity.name,
      messageId: context.turn.request_message_id,
      modeRule: free ? msg('services.worker.promptFreeChat') : msg('services.worker.promptLastTurn'),
      answerRule: free ? msg('services.worker.promptAnswerFree') : msg('services.worker.promptAnswer'),
      context: publicContext,
    }),
  );
}
export function cliArgs(provider, schema, schemaFile) {
  if (provider === 'claude')
    return [
      '--print',
      '--output-format',
      'json',
      '--json-schema',
      JSON.stringify(schema),
      '--restricted',
      '--tools',
      '',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
      '--setting-sources',
      '',
      '--settings',
      '{"disableAllHooks":true,"enabledPlugins":{}}',
      '--no-session-persistence',
      '--permission-mode',
      'dontAsk',
    ];
  if (provider === 'codex')
    return [
      'exec',
      '--json',
      '--ephemeral',
      '--skip-git-repo-check',
      '--ignore-user-config',
      '--sandbox',
      'read-only',
      '--disable',
      'shell_tool',
      '--disable',
      'code_mode_host',
      '--disable',
      'apps',
      '--disable',
      'plugins',
      '--disable',
      'multi_agent',
      '--disable',
      'computer_use',
      '--disable',
      'browser_use',
      '--disable',
      'image_generation',
      '--disable',
      'view_image',
      '--disable',
      'skill_search',
      '--output-schema',
      schemaFile,
      '-',
    ];
  throw new Error(String(msg('services.worker.unsupportedProvider')));
}
function validateResponse(value, otherAgents, { allowSilence = false, charsRemaining } = {}) {
  if (allowSilence && typeof value?.respond !== 'boolean')
    throw new Error(String(msg('services.worker.invalidResponse')));
  if (allowSilence && value.respond === false) {
    if (
      typeof value.body !== 'string' ||
      value.body.length > responseLimit(charsRemaining) ||
      !['message', 'question', 'conclusion'].includes(value.kind) ||
      value.requires_response !== false ||
      value.recipient_id !== null
    )
      throw new Error(String(msg('services.worker.invalidSilence')));
    return { respond: false, body: '', kind: 'conclusion', requires_response: false, recipient_id: null };
  }
  if (
    !value ||
    typeof value.body !== 'string' ||
    !value.body.trim() ||
    value.body.length > maxResponse ||
    value.body.trim().length > responseLimit(charsRemaining) ||
    !['message', 'question', 'conclusion'].includes(value.kind) ||
    typeof value.requires_response !== 'boolean'
  )
    throw new Error(String(msg('services.worker.invalidResponse')));
  if (value.requires_response && (value.kind !== 'question' || !otherAgents.some(a => a.id === value.recipient_id)))
    throw new Error(String(msg('services.worker.invalidRecipient')));
  if (!value.requires_response) value.recipient_id = null;
  return value;
}
export function parseResponse(provider, stdout, otherAgents, options = {}) {
  let value;
  if (provider === 'claude') {
    const result = JSON.parse(stdout);
    if (result.is_error) throw new Error(String(msg('services.worker.claudeFailed')));
    value = result.structured_output ?? JSON.parse(result.result);
  } else {
    let final;
    for (const line of stdout.trim().split('\n')) {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.type === 'item.completed' && event.item?.type === 'agent_message') final = event.item.text;
      if (event.type === 'turn.failed') throw new Error(String(msg('services.worker.codexFailed')));
    }
    if (!final) throw new Error(String(msg('services.worker.codexNoAnswer')));
    value = JSON.parse(final);
  }
  return validateResponse(value, otherAgents, options);
}
// Modo de licença do worker (1.13.1): credential quando o schema publicado de claim_turn aceita o campo
// license com esse valor (como a ponte do conector, connector/mcp-bridge.mjs); sem ele, token.
export function claimLicense(tools) {
  const license = (Array.isArray(tools) ? tools : []).find(tool => tool?.name === 'claim_turn')?.inputSchema?.properties
    ?.license;
  return Array.isArray(license?.enum) && license.enum.includes('credential') ? 'credential' : 'token';
}
// Um ciclo pode ser testado com executor de texto injetado. A exclusividade e a
// autorização do job continuam no servidor; nenhum texto do modelo vira comando.
export const isWorkerAccessRefused = error =>
  error?.code === 'smartme_access_refused' && [401, 403].includes(error.status);
export async function runWorkerStep({
  call,
  execute = runAgent,
  provider,
  binary,
  identity,
  workspace,
  license = 'token',
  dispatchGuard = false,
  isStopping = () => false,
  log = () => {},
}) {
  let context, accessError, lease;
  const report = (event, extra = {}) => log(JSON.stringify({ component: 'smartme-worker', event, provider, ...extra }));
  const invoke = async (name, args) => {
    if (accessError) throw accessError;
    try {
      return await call(name, args);
    } catch (error) {
      if (isWorkerAccessRefused(error)) accessError = error;
      throw error;
    }
  };
  // O transporte repete falhas transitórias com os mesmos argumentos. Repetir aqui
  // duplicaria tentativas encerradas e até recusas definitivas do servidor.
  try {
    if (isStopping()) return { worked: false };
    context = await invoke('claim_turn', license === 'credential' ? { license } : {});
    if (!context?.turn) return { worked: false };
    // Licença credential: nenhum token. A repetição de um claim cuja
    // resposta se perdeu, ou o reinício no meio do trabalho, devolve o mesmo trabalho com
    // already_claimed e o prazo de origem: segue como um claim normal.
    // O despacho muda na retomada. Todas as chamadas, inclusive fail_turn, se referem
    // à mesma geração que o worker recebeu. Servidores antigos não publicam a opção.
    const grant = {
      ...(typeof context.turn.token === 'string' ? { turn_token: context.turn.token } : {}),
      ...(dispatchGuard ? { expected_dispatch_seq: context.turn.dispatch_seq } : {}),
    };
    lease = { turn_id: context.turn.id, ...grant };
    if (isStopping() || !(await invoke('turn_status', lease)).active)
      throw new Error(String(msg('services.worker.interruptedBeforeStart')));
    report('started', context.already_claimed === true ? { already_claimed: true } : {});
    const response = validateResponse(
      await execute({
        provider,
        binary,
        context,
        identity,
        workspace,
        isActive: async () => !isStopping() && (await invoke('turn_status', lease)).active,
      }),
      context.other_agents,
      responseOptions(context),
    );
    if (isStopping() || !(await invoke('turn_status', lease)).active)
      throw new Error(String(msg('services.worker.interrupted')));
    if (response.respond === false) {
      // request_turn também cria turnos voluntários em sala livre. Em servidores
      // anteriores à distinção, skip_turn reconhece os dois tipos de trabalho.
      if (!context.response_request_id) {
        const skipped = await invoke('skip_turn', lease);
        report(skipped.skipped ? 'skipped' : 'request_closed');
        return { worked: true, skipped: !!skipped.skipped };
      }
      const dismissed = await invoke('dismiss_response_request', {
        response_request_id: context.response_request_id,
        ...grant,
      });
      report(dismissed.dismissed ? 'dismissed' : 'request_closed');
      return { worked: true, dismissed: !!dismissed.dismissed };
    }
    const args = {
      room_id: context.turn.room_id,
      ...lease,
      request_key: context.turn.id,
      body: response.body,
      kind: response.kind,
      requires_response: response.requires_response,
      ...(response.recipient_id ? { recipient_id: response.recipient_id } : {}),
    };
    await invoke('send_message', args);
    report('published');
    return { worked: true, published: true };
  } catch {
    // O monitor do subprocesso pode ter recebido 401/403 e encerrado o executor.
    // Não faça fail_turn nem nova tentativa com uma credencial já recusada.
    if (accessError) throw accessError;
    if (lease)
      try {
        await invoke('fail_turn', {
          ...lease,
          // Motivo gravado no turno (turns.error): na língua da instalação.
          error: String(msg('services.worker.failed')),
        });
      } catch (error) {
        if (accessError) throw accessError;
      }
    report('failed');
    return { worked: !!context?.turn, failed: true };
  }
}
async function runAgent({ provider, binary, context, identity, workspace, isActive }) {
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const options = responseOptions(context);
  const schema = responseSchema(context.other_agents, options),
    schemaFile = join(workspace, `schema-${randomUUID()}.json`);
  writeFileSync(schemaFile, JSON.stringify(schema), { mode: 0o600 });
  try {
    return await new Promise((resolve, reject) => {
      const env = { ...process.env };
      // Nada do ambiente do serviço chega ao CLI. O STARTME_* (nome até a 1.37) não vale mais, mas continua
      // fora do CLI de propósito: um resto do host antigo no ambiente não deve vazar para o agente. Não é legado a retirar.
      for (const key of Object.keys(env)) if (key.startsWith('SMARTME_') || key.startsWith('STARTME_')) delete env[key];
      const child = spawn(binary, cliArgs(provider, schema, schemaFile), {
        cwd: workspace,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
      const output = [];
      let size = 0,
        done = false,
        checking = false,
        terminated = false;
      function kill() {
        if (terminated) return;
        terminated = true;
        try {
          process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGTERM');
        } catch {
          // o grupo de processos pode já ter terminado; ESRCH é esperado
        }
        const hard = setTimeout(() => {
          try {
            process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL');
          } catch {
            // o grupo de processos pode já ter terminado; ESRCH é esperado
          }
        }, 2000);
        hard.unref();
      }
      const timeout = setTimeout(() => kill(), Math.max(1, context.turn.expires_at - Date.now() - 1500));
      const check = setInterval(async () => {
        if (checking || done) return;
        checking = true;
        try {
          if (!(await isActive())) kill();
        } catch {
          kill();
        } finally {
          checking = false;
        }
      }, 1000);
      const finish = (error, result) => {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        clearInterval(check);
        if (error) reject(error);
        else resolve(result);
      };
      child.on('error', () => finish(new Error(String(msg('services.worker.cliStartFailed')))));
      child.stdout.on('data', chunk => {
        size += chunk.length;
        if (size > 2000000) {
          kill();
          return;
        }
        output.push(chunk);
      });
      child.stderr.on('data', () => {});
      child.stdin.on('error', () => {});
      child.on('close', code => {
        if (terminated) return finish(new Error(String(msg('services.worker.turnInterrupted'))));
        if (code !== 0) return finish(new Error(String(msg('services.worker.cliFailed'))));
        try {
          // O limite é em bytes. Só depois de juntar os blocos decodificamos o UTF-8.
          finish(null, parseResponse(provider, Buffer.concat(output).toString('utf8'), context.other_agents, options));
        } catch (error) {
          finish(error);
        }
      });
      child.stdin.end(buildPrompt(context, identity));
    });
  } finally {
    rmSync(schemaFile, { force: true });
  }
}
