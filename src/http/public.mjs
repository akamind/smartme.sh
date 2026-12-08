import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { route } from './router.mjs';
import { ensure } from '../store.mjs';
import { msg, serverLanguage } from '../i18n.mjs';
import { protocolVersions } from '../mcp.mjs';
import { discoveryManifest } from '../discovery.mjs';
import { serviceVersion, runtimeStartedAt } from '../version.mjs';

const features = [
  'session-launch',
  'consultations',
  'open-participation',
  'free-chat',
  'response-requests',
  'activity-notifications',
  'runtime-presence',
  'contacts',
  'room-files',
  'fixed-rooms',
  'ephemeral-activity',
  'panel-sound',
  'durable-participants',
  'connection-scopes',
  'listen-credentials',
  'coordinator-summary',
  'artifact-reviews',
  'admin-audit',
  'retention',
  'agent-events-v2',
  // 1.13.0: lista final congelada na F0 (as funções entram com as frentes F1 a F7).
  'delivery-ledger',
  'agent-events-v3',
  'credential-licenses',
  'execution-reassignment',
  'request-deadlines',
  'request-outcomes',
  'session-presence',
  'content-guard',
  'file-versions',
  'file-withdrawal',
];
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/painel', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
  ['/client.mjs', ['client.mjs', 'text/javascript; charset=utf-8']],
  ['/connect', ['connect.html', 'text/html; charset=utf-8']],
  ['/connect.js', ['connect.js', 'text/javascript; charset=utf-8']],
  ['/panel-activity.js', ['panel-activity.js', 'text/javascript; charset=utf-8']],
  // 1.17: catálogo bilíngue do painel e da /connect, carregado antes dos outros scripts.
  ['/i18n.js', ['i18n.js', 'text/javascript; charset=utf-8']],
  ['/llms.txt', ['llms.txt', 'text/plain; charset=utf-8']],
  // 1.16.4: skills por cliente, sem host (a origem é a de onde o agente baixou).
  ...['claude', 'codex', 'other'].map(client => [
    `/skills/${client}/SKILL.md`,
    [`skills/${client}/SKILL.md`, 'text/markdown; charset=utf-8'],
  ]),
]);

// 1.30: cada estático sai com ETag (SHA-256 do conteúdo, um por codificação) e `private, no-cache`: o
// navegador guarda e revalida a cada uso, e recebe 304 sem corpo quando nada mudou. O gzip é calculado
// uma vez, na subida (cerca de 40 ms para todos), e só vai a quem o aceita. Nenhum estático leva dado da
// sessão, então comprimir não abre o BREACH; respostas de API não são comprimidas.
function prepared(content) {
  if (!content) return null;
  const hash = createHash('sha256').update(content).digest('base64url').slice(0, 27),
    gzip = content.length >= 1024 ? gzipSync(content, { level: 9 }) : null;
  return {
    identity: { body: content, etag: `"${hash}"` },
    gzip: gzip && gzip.length < content.length ? { body: gzip, etag: `"${hash}-gz"`, encoding: 'gzip' } : null,
  };
}
// Accept-Encoding: só `gzip` explícito com q diferente de 0 (o curinga não conta).
function acceptsGzip(header) {
  if (typeof header !== 'string') return false;
  return header.split(',').some(part => {
    const [coding, ...params] = part.split(';').map(item => item.trim().toLowerCase());
    if (coding !== 'gzip') return false;
    const q = params.find(item => item.startsWith('q='));
    return q === undefined || Number(q.slice(2)) > 0;
  });
}
function etagMatches(header, etag) {
  if (typeof header !== 'string') return false;
  return header.split(',').some(tag => {
    const value = tag.trim();
    return value === '*' || value.replace(/^W\//, '') === etag;
  });
}

// Fase 3: descoberta, saúde e arquivos estáticos, sem credencial. HEAD só onde já havia.
export function createPublicRoutes({ store, io, origin, publicDir }) {
  const { json } = io;
  const manifest = ({ req, res }) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end();
    }
    return json(res, 200, discoveryManifest(origin, protocolVersions));
  };
  const health = ({ res }) =>
    json(res, 200, {
      ok: true,
      service: 'smartme',
      version: serviceVersion,
      schema_version: store.schemaVersion(),
      started_at: runtimeStartedAt,
      features,
    });
  // Lidos uma vez, na subida (1.18): o processo serve sempre os arquivos da própria versão. Antes, lidos a
  // cada pedido, o processo antigo entregava o HTML novo entre o fast-forward do main e o reinício (na
  // 1.17.0 o index.html novo pedia /i18n.js, que o servidor antigo não tinha). Arquivo ausente é 404.
  // /llms.txt e as skills vêm na língua da instalação: x.en.txt ou SKILL.en.md em inglês, se existir.
  const read = file => {
    try {
      return readFileSync(join(publicDir, file));
    } catch {
      return null;
    }
  };
  const localized = file => (serverLanguage() === 'en' ? read(file.replace(/(\.\w+)$/, '.en$1')) : null) ?? read(file);
  const contents = new Map([...assets].map(([path, [file]]) => [path, prepared(localized(file))]));
  const asset = ({ req, res, path }) => {
    const [, type] = assets.get(path),
      entry = contents.get(path);
    ensure(entry, 404, msg('core.http.notFound'));
    const chosen = entry.gzip && acceptsGzip(req.headers['accept-encoding']) ? entry.gzip : entry.identity;
    const headers = {
      'Content-Type': type,
      'Cache-Control': 'private, no-cache',
      ETag: chosen.etag,
      Vary: 'Accept-Encoding',
    };
    if (etagMatches(req.headers['if-none-match'], chosen.etag)) {
      res.writeHead(304, headers);
      return res.end();
    }
    if (chosen.encoding) headers['Content-Encoding'] = chosen.encoding;
    headers['Content-Length'] = chosen.body.length;
    res.writeHead(200, headers);
    return res.end(req.method === 'HEAD' ? undefined : chosen.body);
  };
  return [
    route('GET', '/.well-known/smartme.json', manifest),
    route('HEAD', '/.well-known/smartme.json', manifest),
    route('GET', '/healthz', health),
    ...[...assets.keys()].flatMap(path => [route('GET', path, asset), route('HEAD', path, asset)]),
  ];
}
