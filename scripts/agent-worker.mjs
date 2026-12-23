import http from 'node:http';
import https from 'node:https';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runWorkerStep, isWorkerAccessRefused, claimLicense } from '../src/runner.mjs';
import { requireOrigin } from '../src/config.mjs';

process.umask(0o077);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const provider = process.env.SMARTME_PROVIDER;
if (!['claude', 'codex'].includes(provider)) {
  console.error('Defina SMARTME_PROVIDER=claude ou codex.');
  process.exit(1);
}
const origin = requireOrigin();
// Ordem: credencial do systemd (LoadCredential=token:…), SMARTME_TOKEN_FILE e, por
// último, o arquivo em private/. O diretório de credenciais não é repassado aos
// CLIs: o ambiente dos subprocessos é copiado de process.env.
const credentialFile = process.env.CREDENTIALS_DIRECTORY ? join(process.env.CREDENTIALS_DIRECTORY, 'token') : null;
delete process.env.CREDENTIALS_DIRECTORY;
const tokenFile =
  credentialFile && existsSync(credentialFile)
    ? credentialFile
    : (process.env.SMARTME_TOKEN_FILE ?? join(root, `private/${provider}-01.token`));
const token = readFileSync(tokenFile, 'utf8').trim();
const socket = process.env.SMARTME_SOCKET;
const url = new URL('/mcp', origin);
// CLI do provedor: SMARTME_CLAUDE_BIN/SMARTME_CODEX_BIN ou, sem elas, `claude`/`codex` pelo PATH do serviço.
const binary =
  provider === 'codex' ? (process.env.SMARTME_CODEX_BIN ?? 'codex') : (process.env.SMARTME_CLAUDE_BIN ?? 'claude');
const workspace = join(root, 'worker-state', provider);
let rpcId = 0,
  stopping = false;
// Repetição limitada (1.13, B17) das chamadas que podem repetir sem efeito duplo: turn_status (leitura),
// send_message (mesma request_key = turn.id: o servidor devolve o duplicado), dismiss_response_request,
// skip_turn (concluído o turno, a repetição é recusada sem desfazer a conclusão) e fail_turn. Repetem
// em HTTP 429, 502 e 503 (inclusive o 503 draining do reinício), em falha de conexão (socket ausente
// durante o reinício) e na recusa MCP rate_limited/draining, esperando Retry-After ou retry_after_ms
// (1 a 30 s) ou 1, 2, 4 e 8 s. Nunca em 401/403 (recusa permanente), nunca em whoami nem em claim_turn,
// e nenhuma nova tentativa depois do SIGTERM. claim_turn não precisa: na licença por credencial o claim
// é idempotente, e o próximo laço (2 s depois) recebe o mesmo trabalho. send_message repete também no
// erro interno (HTTP 500), para não perder a resposta já gerada: a request_key impede a duplicata.
const retriable = new Set(['turn_status', 'send_message', 'dismiss_response_request', 'skip_turn', 'fail_turn']);
const transientStatus = new Set([429, 502, 503]);
const maxAttempts = 5;
const canRetry = (name, error) =>
  retriable.has(name) && (error.transient || (name === 'send_message' && error.status === 500));
const wakeups = new Set();
function retryDelay(error, attempt) {
  const hinted = error.retryAfterMs;
  if (Number.isSafeInteger(hinted) && hinted >= 0) return Math.min(30000, Math.max(1000, hinted));
  return Math.min(8000, 1000 * 2 ** (attempt - 1));
}
const sleep = ms =>
  new Promise(resolve => {
    const wake = () => {
      clearTimeout(timer);
      wakeups.delete(wake);
      resolve();
    };
    const timer = setTimeout(wake, ms);
    wakeups.add(wake);
  });
async function call(name, args = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await callOnce(name, args);
    } catch (error) {
      if (!canRetry(name, error) || attempt >= maxAttempts || stopping) throw error;
      const delayMs = retryDelay(error, attempt);
      // Só operação, status e espera: nunca argumentos, corpo remoto ou credencial.
      console.log(
        JSON.stringify({
          component: 'smartme-worker',
          event: 'retrying',
          provider,
          operation: name,
          ...(error.status ? { status: error.status } : {}),
          attempt,
          delayMs,
        }),
      );
      await sleep(delayMs);
      if (stopping) throw error;
    }
  }
}
// Segundos de Retry-After (a forma de data HTTP não é usada pelo smartme.sh e fica com a espera padrão).
const retryAfterHeader = value => (/^\d{1,6}$/.test(value ?? '') ? Number(value) * 1000 : undefined);
async function callOnce(name, args) {
  const result = await rpcOnce('tools/call', { name, arguments: args });
  if (result?.isError || !result?.structuredContent) {
    // Recusa MCP de limite ou de encerramento: transitória, com o prazo que o servidor indicou.
    const refusal = result?.isError ? result.structuredContent?.error : null;
    throw Object.assign(new Error('Operação recusada pelo serviço smartme.sh.'), {
      transient: ['rate_limited', 'draining'].includes(refusal?.code),
      retryAfterMs: refusal?.retry_after_ms,
    });
  }
  return result.structuredContent;
}
// Uma chamada JSON-RPC ao /mcp (tools/call ou tools/list); devolve result.
async function rpcOnce(method, params) {
  const payload = JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params });
  const client = socket ? http : url.protocol === 'https:' ? https : http;
  const options = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-06-18',
      Authorization: `Bearer ${token}`,
      'Content-Length': Buffer.byteLength(payload),
    },
    timeout: 10000,
  };
  return new Promise((resolve, reject) => {
    const req = socket
      ? client.request({ ...options, socketPath: socket, path: '/mcp', host: url.host }, consume)
      : client.request(url, options, consume);
    function consume(res) {
      // Só a recusa HTTP do canal é permanente; erros de domínio de uma sala
      // continuam isolados no job. Nunca copie o corpo remoto para o journal.
      if ([401, 403].includes(res.statusCode)) {
        reject(
          Object.assign(new Error('A credencial do worker foi recusada. Intervenção administrativa necessária.'), {
            code: 'smartme_access_refused',
            status: res.statusCode,
          }),
        );
        res.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        reject(
          Object.assign(new Error('O serviço smartme.sh está indisponível.'), {
            status: res.statusCode,
            transient: transientStatus.has(res.statusCode),
            retryAfterMs: retryAfterHeader(res.headers['retry-after']),
          }),
        );
        res.destroy();
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', b => {
        size += b.length;
        if (size > 1000000) {
          req.destroy();
          return;
        }
        chunks.push(b);
      });
      res.on('end', () => {
        try {
          // Um caractere UTF-8 pode vir em dois blocos do socket.
          const out = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (out.error) throw new Error();
          resolve(out.result);
        } catch {
          reject(new Error('O serviço recusou a solicitação.'));
        }
      });
      res.on('error', () => reject(Object.assign(new Error('Conexão interrompida.'), { transient: true })));
    }
    req.on('timeout', () => req.destroy());
    req.on('error', () =>
      reject(Object.assign(new Error('Não foi possível acessar o serviço smartme.sh.'), { transient: true })),
    );
    req.end(payload);
  });
}
try {
  const identity = await call('whoami');
  if (identity.provider !== provider || identity.kind !== 'agent' || !identity.enabled) {
    console.error(JSON.stringify({ component: 'smartme-worker', event: 'identity_mismatch', provider }));
    process.exitCode = 78;
  } else {
    // Licença por credencial quando o schema de claim_turn oferece o campo license (1.13.1), como a ponte
    // do conector: nenhum token, e a repetição do claim devolve o trabalho já assumido. Sem o campo
    // (servidor anterior à 1.13), token. Falha aqui encerra como a do whoami (saída 1).
    const tools = (await rpcOnce('tools/list', {}))?.tools;
    const license = claimLicense(tools);
    const dispatchGuard =
      Array.isArray(tools) &&
      tools.find(tool => tool?.name === 'send_message')?.inputSchema?.properties?.expected_dispatch_seq?.type ===
        'integer';
    console.log(`${identity.name}: worker pronto.`);
    console.log(JSON.stringify({ component: 'smartme-worker', event: 'license', provider, mode: license }));
    // O sinal também acorda uma espera de repetição: nenhuma nova tentativa depois dele.
    const stop = () => {
      stopping = true;
      for (const wake of [...wakeups]) wake();
    };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    while (!stopping) {
      const result = await runWorkerStep({
        call,
        provider,
        binary,
        identity,
        workspace,
        license,
        dispatchGuard,
        isStopping: () => stopping,
        log: line => console.log(line),
      });
      // Sem fila ou após falha, espere antes de consultar de novo. Depois de um
      // sucesso, o próximo pedido pode estar esperando e não paga a pausa de 2 s.
      if (!stopping && (!result.worked || result.failed)) await sleep(2000);
    }
  }
} catch (error) {
  const refused = isWorkerAccessRefused(error);
  console.error(
    JSON.stringify({
      component: 'smartme-worker',
      event: refused ? 'access_refused' : 'backend_unavailable',
      provider,
      ...([401, 403, 408, 429, 500, 502, 503, 504].includes(error.status) ? { status: error.status } : {}),
    }),
  );
  process.exitCode = refused ? 78 : 1;
}
