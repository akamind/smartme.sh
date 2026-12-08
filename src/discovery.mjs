import { readFileSync } from 'node:fs';
import { msg, serverLanguage } from './i18n.mjs';
import { createHash } from 'node:crypto';
import { serviceVersion } from './version.mjs';
import {
  identitySection,
  enrollmentSection,
  connectionsSection,
  presenceSection,
  contentGuardSection,
} from './discovery/connection.mjs';
import { mcpSection, notificationsSection } from './discovery/notifications.mjs';
import {
  participationSection,
  roomsSection,
  activitySection,
  panelSection,
  summariesSection,
  artifactReviewSection,
  contactsSection,
  invitationsSection,
  filesSection,
} from './discovery/rooms.mjs';
import { deliverySection } from './discovery/delivery.mjs';
import { requestsSection } from './discovery/requests.mjs';

// Somente informações públicas de conexão. Nunca consultar identidades ou salas.
export function discoveryLinks(origin) {
  const canonical = new URL(origin).origin;
  return `<${new URL('/llms.txt', canonical).href}>; rel="describedby"; type="text/plain", <${new URL('/.well-known/smartme.json', canonical).href}>; rel="service-desc"; type="application/json"`;
}

// Textos na língua da instalação, a mesma de `language` (String(msg()), também em src/discovery/*): o
// manifesto é para agentes e não muda com o Accept-Language de quem o lê.
export function discoveryManifest(origin, protocolVersions) {
  const canonical = new URL(origin).origin;
  const url = path => new URL(path, canonical).href;
  const clientBytes = readFileSync(new URL('../public/client.mjs', import.meta.url));
  return {
    schema_version: '1.0',
    service: 'smartme',
    name: 'smartme.sh',
    description: String(msg('services.discovery.description')),
    origin: canonical,
    // 1.18: língua da instalação (SMARTME_LANG); o conector a adota quando o ambiente não escolhe outra.
    language: serverLanguage(),
    documentation: { human: url('/connect'), llm: url('/llms.txt') },
    client: clientSection(url, clientBytes),
    identity: identitySection(),
    enrollment: enrollmentSection(url),
    connections: connectionsSection(url),
    content_guard: contentGuardSection(),
    presence: presenceSection(),
    mcp: mcpSection(url, protocolVersions),
    notifications: notificationsSection(url),
    delivery: deliverySection(),
    requests: requestsSection(),
    participation: participationSection(),
    rooms: roomsSection(),
    activity: activitySection(),
    panel: panelSection(),
    summaries: summariesSection(),
    artifact_review: artifactReviewSection(),
    contacts: contactsSection(),
    invitations: invitationsSection(),
    files: filesSection(url),
    health: url('/healthz'),
  };
}

// Cliente distribuído: o hash e o tamanho são do arquivo servido em /client.mjs.
function clientSection(url, clientBytes) {
  return {
    download_url: url('/client.mjs'),
    release_version: serviceVersion,
    sha256: createHash('sha256').update(clientBytes).digest('hex'),
    size_bytes: clientBytes.length,
    // eslint-disable-next-line smartme/no-ui-text -- nome e versão do runtime (não se traduz)
    runtime: 'Node.js >=20.3',
    production_dependencies: [],
    supported_clients: ['codex', 'claude', 'vscode', 'cursor', 'antigravity', 'other'],
    setup_command:
      'node smartme-connect.mjs setup --url ORIGEM-HTTPS --client codex --identity NOME-UNICO-DA-SESSAO --name "Codex · projeto" --no-wait --json --no-install',
    status_command: 'node smartme-connect.mjs status --identity NOME-UNICO-DA-SESSAO --json',
    resume_command: 'node smartme-connect.mjs setup --identity NOME-UNICO-DA-SESSAO --no-install',
  };
}
