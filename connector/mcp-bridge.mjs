import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fail, jsonLogger, readState } from './core.mjs';
import { msg } from './i18n.mjs';
import { requestJson } from './http.mjs';
import { channelModelInstructions } from './install.mjs';
import { forgetRoomNotices, waitForPoll, watchTurns } from './turns.mjs';
import { watchAgentEvents } from './sse.mjs';
import { superviseChannel } from './channel.mjs';

// Mensagens que o JSON-RPC 2.0 fixa para os códigos -32700, -32600 e -32601: não se traduzem (também em
// on-demand.mjs).
// eslint-disable-next-line smartme/no-ui-text -- textos fixados pela especificação JSON-RPC 2.0
export const RPC_TEXT = { parse: 'Parse error', invalid: 'Invalid Request', unknown: 'Method not found' };

// Licença fora da saída visível (1.13, B07): quando o servidor publica `license` com `credential`
// no schema de claim_turn, a ponte pede essa licença em todo claim_turn, e nenhum token chega ao
// modelo. --visible-license (visibleLicense) desliga a troca.
export function credentialLicenseOffered(tools) {
  const license = (Array.isArray(tools) ? tools : []).find(tool => tool?.name === 'claim_turn')?.inputSchema?.properties
    ?.license;
  return Array.isArray(license?.enum) && license.enum.includes('credential');
}
export function withCredentialLicense(message) {
  const args = message.params?.arguments ?? {};
  if (!args || typeof args !== 'object' || Array.isArray(args)) return message;
  return { ...message, params: { ...message.params, arguments: { ...args, license: 'credential' } } };
}
// Presença declarada pela ponte (1.13, B02): available ao abrir a sessão MCP e unavailable com
// client_exited quando o cliente fecha o STDIO. É declaração, não prova. A resposta não vai ao
// cliente; servidor sem set_presence, recusa ou falha de rede resultam em false, sem registro.
export async function declarePresence(request, state, args, signal) {
  const id = 'smartme-presence-' + randomBytes(8).toString('hex');
  try {
    const out = await request(state, '/mcp', {
      method: 'POST',
      signal,
      data: { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'set_presence', arguments: args } },
    });
    return out?.id === id && !!out.result && !out.result.isError;
  } catch {
    return false;
  }
}
export const PRESENCE_OPEN_MS = 3000;
export const PRESENCE_EXIT_MS = 1500;

// Transporte MCP STDIO. O canal (avisos do smartme.sh) é supervisionado (superviseChannel): falhas ou
// recusas dele são registradas e reiniciadas com espera crescente, sem derrubar as ferramentas da
// sessão; a recusa da credencial e a volta são avisadas ao modelo.
export async function serve(
  file,
  {
    channel = false,
    visibleLicense = false,
    interval = 5000,
    input = process.stdin,
    output = process.stdout,
    request = requestJson,
    fetchFn,
    log = console.error,
    wait = waitForPoll,
    now = Date.now,
  } = {},
) {
  if (!Number.isSafeInteger(interval) || interval < 2000 || interval > 60000)
    fail(msg('connector.bridge.intervalRange'));
  const state = readState(file),
    lines = createInterface({ input, crlfDelay: Infinity }),
    controller = new AbortController(),
    seen = new Map(),
    report = jsonLogger('smartme-channel', log);
  // O canal é do Claude Code; outro provedor continua com as ferramentas, sem avisos.
  const channelEnabled = channel && (state.provider === undefined || state.provider === 'claude');
  if (channel && !channelEnabled) report('channel_disabled', { reason: 'provider_mismatch' });
  // Sem fetchFn próprio, um `request` injetado (testes) usa a consulta periódica em vez do SSE.
  const sse = Boolean(fetchFn) || request === requestJson,
    watch = sse ? watchAgentEvents : watchTurns;
  let handshaken = false,
    channelTask,
    credentialLicense = false,
    presence = null;
  const write = out =>
    new Promise((resolve, reject) =>
      output.write(JSON.stringify(out) + '\n', error => (error ? reject(error) : resolve())),
    );
  const onOutputError = () => {
    controller.abort();
    lines.close();
  };
  output.on('error', onOutputError);
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let message;
      try {
        if (line.length > 65536) throw new Error();
        message = JSON.parse(line);
      } catch {
        await write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: RPC_TEXT.parse } });
        continue;
      }
      try {
        if (
          credentialLicense &&
          !visibleLicense &&
          message?.method === 'tools/call' &&
          message.params?.name === 'claim_turn'
        )
          message = withCredentialLicense(message);
        const out = await request(state, '/mcp', { method: 'POST', data: message, signal: controller.signal });
        if (message?.method === 'tools/list' && Array.isArray(out?.result?.tools))
          credentialLicense = credentialLicenseOffered(out.result.tools);
        if (channelEnabled && message?.method === 'initialize' && out?.result?.protocolVersion) {
          out.result.capabilities = {
            ...out.result.capabilities,
            experimental: { ...out.result.capabilities?.experimental, 'claude/channel': {} },
          };
          out.result.instructions = (out.result.instructions ?? '') + '\n' + channelModelInstructions;
          handshaken = true;
        }
        if (
          channelEnabled &&
          message?.method === 'tools/call' &&
          message.params?.name === 'claim_turn' &&
          out?.result?.structuredContent?.turn === null
        )
          // O aviso chegou durante uma pausa: uma retomada poderá avisar de novo.
          forgetRoomNotices(seen, message.params.arguments?.room_id);
        if (out) await write(out);
        // Sem esperar: a resposta do initialize não atrasa. Prazo próprio (não o do STDIO): o EOF
        // espera esta declaração terminar antes de declarar a saída.
        if (!presence && message?.method === 'initialize' && out?.result?.protocolVersion)
          presence = declarePresence(request, state, { runtime: 'available' }, AbortSignal.timeout(PRESENCE_OPEN_MS));
      } catch (error) {
        if (message?.id !== undefined && !controller.signal.aborted)
          await write({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: error.message } });
      }
      // initialized é notificação: o canal liga mesmo se o encaminhamento ao smartme.sh falhar.
      if (channelEnabled && handshaken && message?.method === 'notifications/initialized' && !channelTask) {
        channelTask = superviseChannel({
          state,
          file,
          watch,
          sse,
          write,
          signal: controller.signal,
          seen,
          report,
          request,
          fetchFn,
          interval,
          log,
          wait,
          now,
        });
        channelTask.catch(() => {}); // Tratado no finally; nunca uma rejeição não tratada.
      }
    }
  } finally {
    controller.abort();
    lines.close();
    await channelTask;
    output.removeListener('error', onOutputError);
    // O cliente fechou o STDIO (ou a saída): a ponte declara o runtime indisponível, com prazo curto.
    if (presence && (await presence))
      await declarePresence(
        request,
        state,
        { runtime: 'unavailable', reason: 'client_exited' },
        AbortSignal.timeout(PRESENCE_EXIT_MS),
      );
  }
}
