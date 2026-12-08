// Adaptador opcional para clientes locais. stdout contém somente JSON-RPC.
import http from 'node:http';
import https from 'node:https';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { requireOrigin } from '../src/config.mjs';
const args = process.argv.slice(2),
  option = name => args[args.indexOf(name) + 1];
const tokenFile = args.includes('--token-file') ? option('--token-file') : process.env.SMARTME_TOKEN_FILE;
if (!tokenFile) {
  console.error('Informe --token-file com o caminho da credencial desta instância.');
  process.exit(1);
}
const url = new URL('/mcp', requireOrigin());
const token = readFileSync(tokenFile, 'utf8').trim();
const socket = args.includes('--socket') ? option('--socket') : process.env.SMARTME_SOCKET;
const client = socket ? http : url.protocol === 'https:' ? https : http;
async function forward(message) {
  const body = JSON.stringify(message),
    options = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-06-18',
        Authorization: `Bearer ${token}`,
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: 10000,
    };
  return new Promise((resolve, reject) => {
    const receive = res => {
      let text = '',
        size = 0;
      res.on('data', b => {
        size += b.length;
        if (size > 1000000) {
          req.destroy();
          return;
        }
        text += b;
      });
      res.on('end', () => {
        if (res.statusCode === 202) return resolve(null);
        try {
          const value = JSON.parse(text);
          if (res.statusCode !== 200) throw new Error();
          resolve(value);
        } catch {
          reject(new Error('MCP indisponível ou credencial recusada.'));
        }
      });
      res.on('error', reject);
    };
    const req = socket
      ? client.request({ ...options, socketPath: socket, path: '/mcp' }, receive)
      : client.request(url, options, receive);
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Tempo de conexão excedido.')));
    req.end(body);
  });
}
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (!line.trim()) continue;
  let message;
  try {
    if (line.length > 65536) throw new Error();
    message = JSON.parse(line);
  } catch {
    process.stdout.write(
      JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n',
    );
    continue;
  }
  // JSON válido que não é mensagem (null, número, texto) não é encaminhado nem encerra o laço.
  if (!message || typeof message !== 'object') {
    process.stdout.write(
      JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }) + '\n',
    );
    continue;
  }
  try {
    const result = await forward(message);
    if (result) process.stdout.write(JSON.stringify(result) + '\n');
  } catch {
    if (message.id !== undefined)
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32000, message: 'Não foi possível acessar o smartme.sh. Verifique serviço e credencial.' },
        }) + '\n',
      );
  }
}
