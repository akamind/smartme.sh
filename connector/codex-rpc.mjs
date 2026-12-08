import { randomBytes, createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { fail } from './core.mjs';
import { msg } from './i18n.mjs';

// App Server fora do ar: diretório ou socket inexistente, socket órfão (arquivo sem processo
// escutando), handshake recusado ou conexão encerrada. Mensagem segura com o socket tentado;
// `fatal` encerra a entrega em curso e quem chama decide esperar e reconectar.
function appServerUnavailable(socket, reason) {
  return Object.assign(new Error(msg('connector.codexRpc.unavailable', { socket, reason })), {
    clientSafe: true,
    fatal: true,
    code: 'app_server_unavailable',
    socket,
    reason,
  });
}
const safeErrorCode = error =>
  typeof error?.code === 'string' && /^E[A-Z0-9_]{1,30}$/.test(error.code) ? error.code : 'connection_error';
// Sem --socket: o único socket do usuário em /tmp/codex-daemon-<uid>.
function findAppServerSocket() {
  const directory = '/tmp/codex-daemon-' + process.getuid();
  let names;
  try {
    names = readdirSync(directory);
  } catch (error) {
    if (error.code === 'ENOENT') throw appServerUnavailable(directory, 'ENOENT');
    throw error;
  }
  const candidates = names
    .map(n => join(directory, n))
    .filter(p => {
      try {
        const s = lstatSync(p);
        return s.isSocket() && s.uid === process.getuid();
      } catch {
        return false;
      }
    });
  if (!candidates.length) throw appServerUnavailable(directory, 'no_socket');
  if (candidates.length > 1) fail(msg('connector.codexRpc.manySockets'));
  return candidates[0];
}
function checkAppServerSocket(socket) {
  let info;
  try {
    info = lstatSync(socket);
  } catch (error) {
    if (error.code === 'ENOENT') throw appServerUnavailable(socket, 'ENOENT');
    throw error;
  }
  if (!info.isSocket() || info.uid !== process.getuid()) fail(msg('connector.codexRpc.socketInvalid'));
}

// Estado de uma conexão: abertura, pedidos aguardando resposta, observadores e quadros em leitura.
function appServerLink(socket) {
  const link = {
    socket,
    stream: undefined,
    closed: false,
    closeReason: 'closed',
    lastId: 0,
    pending: new Map(),
    notifications: new Set(),
    closeListeners: new Set(),
    buffer: Buffer.alloc(0),
    fragments: [],
    fragmentSize: 0,
  };
  link.ready = new Promise((resolve, reject) => {
    link.readyResolve = resolve;
    link.readyReject = reject;
  });
  link.ready.catch(() => {}); // Sem request pendente, a falha de abertura não vira rejeição não tratada.
  return link;
}
function appServerFailure(link) {
  return appServerUnavailable(link.socket, link.closeReason);
}
function closeAppServerLink(link, reason = 'protocol_error') {
  if (link.closed) return;
  link.closed = true;
  link.closeReason = reason;
  link.readyReject(appServerFailure(link));
  for (const p of link.pending.values()) p.reject(appServerFailure(link));
  link.pending.clear();
  link.stream?.destroy();
  for (const listener of link.closeListeners)
    try {
      listener();
    } catch {
      // Um observador com falha não impede o encerramento dos demais.
    }
  link.closeListeners.clear();
  link.notifications.clear();
}
// Quadro do cliente (RFC 6455): FIN, opcode e carga mascarada, com tamanho de 7, 16 ou 64 bits.
function webSocketClientFrame(opcode, payload) {
  const mask = randomBytes(4),
    length = payload.length,
    header = Buffer.alloc(length < 126 ? 6 : length < 65536 ? 8 : 14);
  header[0] = 0x80 | opcode;
  let offset;
  if (length < 126) {
    header[1] = 0x80 | length;
    offset = 2;
  } else if (length < 65536) {
    header[1] = 0xfe;
    header.writeUInt16BE(length, 2);
    offset = 4;
  } else {
    header[1] = 0xff;
    header.writeBigUInt64BE(BigInt(length), 2);
    offset = 10;
  }
  mask.copy(header, offset);
  const encoded = Buffer.alloc(length);
  for (let i = 0; i < length; i++) encoded[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([header, encoded]);
}
function writeAppServerFrame(link, opcode, payload) {
  link.stream.write(webSocketClientFrame(opcode, payload));
}
// Cabeçalho do próximo quadro do servidor: null enquanto incompleto; `invalid` encerra a conexão
// (bits reservados, máscara, carga acima de 4 MiB, controle fragmentado ou acima de 125 bytes).
function webSocketFrameHeader(buffer) {
  const fin = !!(buffer[0] & 0x80),
    opcode = buffer[0] & 15;
  let size = buffer[1] & 127,
    offset = 2;
  if (buffer[0] & 0x70 || buffer[1] & 0x80) return { invalid: true };
  if (size === 126) {
    if (buffer.length < 4) return null;
    size = buffer.readUInt16BE(2);
    offset = 4;
  } else if (size === 127) {
    if (buffer.length < 10) return null;
    const big = buffer.readBigUInt64BE(2);
    if (big > 4194304n) return { invalid: true };
    size = Number(big);
    offset = 10;
  }
  if (size > 4194304 || (opcode >= 8 && (!fin || size > 125))) return { invalid: true };
  if (buffer.length < offset + size) return null;
  return { fin, opcode, size, offset };
}
// Resposta resolve o pedido pendente; pedido do servidor (aprovação) é recusado; notificação vai aos
// observadores. Resposta sem pedido pendente é ignorada.
function readAppServerMessage(link, payload) {
  let m;
  try {
    m = JSON.parse(payload.toString('utf8'));
  } catch {
    // JSON inválido deixa m indefinido e segue a recusa abaixo.
  }
  // JSON inválido ou que não é objeto (null, número, texto, lista) encerra a conexão como protocol_error.
  if (!m || typeof m !== 'object' || Array.isArray(m)) {
    closeAppServerLink(link);
    return;
  }
  if (!m.method && m.id !== undefined && link.pending.has(m.id)) {
    const waiter = link.pending.get(m.id);
    link.pending.delete(m.id);
    if (m.error)
      waiter.reject(
        Object.assign(new Error(msg('connector.codexRpc.rejected')), { fatal: true, code: 'app_server_rejected' }),
      );
    else waiter.resolve(m.result);
  } else if (m.method && m.id !== undefined) {
    writeAppServerFrame(
      link,
      1,
      Buffer.from(
        JSON.stringify({
          id: m.id,
          error: { code: -32601, message: String(msg('connector.codexRpc.noApprovals')) },
        }),
      ),
    );
  } else if (typeof m.method === 'string') {
    for (const listener of link.notifications)
      try {
        listener(m);
      } catch {
        // Um observador com falha não interrompe a leitura do socket.
      }
  }
}
// Acumula os bytes recebidos (até 8 MiB) e trata cada quadro completo: close, ping/pong e texto,
// inclusive fragmentado (até 4 MiB). Qualquer outro desvio do protocolo encerra a conexão.
function readAppServerChunk(link, chunk) {
  link.buffer = Buffer.concat([link.buffer, chunk]);
  if (link.buffer.length > 8388608) {
    closeAppServerLink(link);
    return;
  }
  while (link.buffer.length >= 2 && !link.closed) {
    const header = webSocketFrameHeader(link.buffer);
    if (!header) return;
    if (header.invalid) {
      closeAppServerLink(link);
      return;
    }
    const { fin, opcode, size, offset } = header,
      payload = link.buffer.subarray(offset, offset + size);
    link.buffer = link.buffer.subarray(offset + size);
    if (opcode === 8) {
      writeAppServerFrame(link, 8, Buffer.alloc(0));
      closeAppServerLink(link);
      return;
    }
    if (opcode === 9) {
      writeAppServerFrame(link, 10, payload);
      continue;
    }
    if (opcode === 10) continue;
    if (
      (opcode !== 0 && opcode !== 1) ||
      (opcode === 0 && !link.fragments.length) ||
      (opcode === 1 && link.fragments.length)
    ) {
      closeAppServerLink(link);
      return;
    }
    if (opcode === 1 && fin) {
      readAppServerMessage(link, payload);
      continue;
    }
    link.fragments.push(payload);
    link.fragmentSize += size;
    if (link.fragmentSize > 4194304) {
      closeAppServerLink(link);
      return;
    }
    if (fin) {
      readAppServerMessage(link, Buffer.concat(link.fragments));
      link.fragments = [];
      link.fragmentSize = 0;
    }
  }
}
async function appServerRequest(link, method, params) {
  await link.ready;
  if (link.closed) throw appServerFailure(link);
  return new Promise((resolve, reject) => {
    const requestId = ++link.lastId,
      timer = setTimeout(() => {
        link.pending.delete(requestId);
        reject(Object.assign(new Error(msg('connector.codexRpc.timeout')), { fatal: true }));
      }, 15000);
    link.pending.set(requestId, {
      resolve: r => {
        clearTimeout(timer);
        resolve(r);
      },
      reject: e => {
        clearTimeout(timer);
        reject(e);
      },
    });
    writeAppServerFrame(link, 1, Buffer.from(JSON.stringify({ id: requestId, method, params })));
  });
}

// O primeiro parâmetro (binário do CLI) é mantido por compatibilidade; o socket já identifica o App Server.
export function appServerRpc(_binary = 'codex', { socket } = {}) {
  // O socket de controle usa WebSocket sobre Unix, não JSONL.
  if (!socket) socket = findAppServerSocket();
  checkAppServerSocket(socket);
  const key = randomBytes(16).toString('base64'),
    link = appServerLink(socket);
  const req = httpRequest({
    socketPath: socket,
    path: '/',
    headers: {
      Host: 'localhost',
      // eslint-disable-next-line smartme/no-ui-text -- valor do cabeçalho HTTP Connection (handshake WebSocket)
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': key,
    },
  });
  const opening = setTimeout(() => {
    closeAppServerLink(link, 'timeout');
    req.destroy();
  }, 15000);
  req.on('upgrade', (res, s, head) => {
    clearTimeout(opening);
    link.stream = s;
    const expected = createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    if (res.statusCode !== 101 || res.headers['sec-websocket-accept'] !== expected) {
      closeAppServerLink(link, 'handshake_refused');
      return;
    }
    s.on('data', chunk => readAppServerChunk(link, chunk));
    s.on('error', () => closeAppServerLink(link, 'closed'));
    s.on('close', () => closeAppServerLink(link, 'closed'));
    link.readyResolve();
    if (head.length) readAppServerChunk(link, head);
  });
  req.on('response', res => {
    res.resume();
    clearTimeout(opening);
    closeAppServerLink(link, 'handshake_refused');
  });
  req.on('error', error => {
    clearTimeout(opening);
    closeAppServerLink(link, safeErrorCode(error));
  });
  req.end();
  return {
    request: (method, params) => appServerRequest(link, method, params),
    initialized: () => writeAppServerFrame(link, 1, Buffer.from(JSON.stringify({ method: 'initialized', params: {} }))),
    onNotification: listener => {
      if (typeof listener !== 'function') fail(msg('connector.codexRpc.notificationListener'));
      if (!link.closed) link.notifications.add(listener);
      return () => link.notifications.delete(listener);
    },
    onClose: listener => {
      if (typeof listener !== 'function') fail(msg('connector.codexRpc.connectionListener'));
      if (link.closed) queueMicrotask(listener);
      else link.closeListeners.add(listener);
      return () => link.closeListeners.delete(listener);
    },
    close: () => {
      clearTimeout(opening);
      closeAppServerLink(link, 'closed');
      req.destroy();
    },
  };
}
