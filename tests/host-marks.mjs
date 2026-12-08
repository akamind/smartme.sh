// Marcas de uma instalação real, para os testes que conferem textos gerados ou versionados: URL com
// host fora dos exemplos, IP privado (RFC 1918, fora da forma CIDR das negações de rede) ou a home
// do root (a do uid 0 no passwd e a forma convencional, calculadas por deploy/passwd.mjs).
// Sockets Unix (http://unix:) não contam.
import { readFileSync } from 'node:fs';
import { rootHomes } from '../deploy/passwd.mjs';

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const rootHomePattern = new RegExp(
  rootHomes()
    .map(home => `(?<![A-Za-z0-9_~.-])${escape(home)}(?![A-Za-z0-9_-])`)
    .join('|'),
);

export const realHost = new RegExp(
  [
    /https?:\/\/(?!(?:smartme\.example(?:\.test)?|smartme\.exemplo\.com|seu-smartme|localhost|127\.0\.0\.1|unix)(?::\d+)?(?:[^\w.-]|$))[\w.-]+/,
    /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b(?!\/\d)/,
    /\b192\.168\.\d{1,3}\.\d{1,3}\b(?!\/\d)/,
    /\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b(?!\/\d)/,
    rootHomePattern,
  ]
    .map(pattern => pattern.source)
    .join('|'),
  'i',
);

// Domínio e endereço desta instalação, da linha 3 do AGENTS.md interno (o valor nunca é impresso). Na árvore
// exportada essa linha é a do AGENTS.md público, sem host, e o padrão não casa nada: lá quem barra é a
// varredura da exportação (--smartme-env e a lista privada de --patterns).
const agentsLine = readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8').split('\n')[2] ?? '';
const installValues = [...agentsLine.matchAll(/https?:\/\/([a-z0-9.-]+)|\b(\d{1,3}(?:\.\d{1,3}){3})\b/giu)].map(
  match => match[1] ?? match[2],
);
export const installHost = new RegExp(installValues.map(escape).join('|') || '(?!)', 'i');
