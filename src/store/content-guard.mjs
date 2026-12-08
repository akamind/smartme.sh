import { hash } from 'node:crypto';
import { codedError } from '../contracts.mjs';
import { weakCredential } from '../credentials.mjs';
import { msg } from '../i18n.mjs';

// Guarda de conteúdo (1.13, B07; dona: F3): recusa credencial smartme.sh válida ou de pedido de conexão
// pendente (por hash) e
// segredo de formato conhecido em texto que vai a salas, DMs, títulos, objetivos, descrições, nomes e
// versões de arquivo, notas de convite, motivos e recibos, sem ecoar o trecho (400
// credential_in_content ou secret_in_content). entries: { campo: texto }; valor ausente ou que não é
// texto não é conferido. Os pontos de chamada ficam depois da autorização de quem escreve.
//
// Alcance (docs/ARQUITETURA.md §15): a guarda pega o vazamento acidental, não quem quer esconder.
// Cada texto é conferido como veio e em formas derivadas: NFKC (largura total e compatibilidade),
// sem caracteres invisíveis (formatação \p{Cf} e ignoráveis \p{Default_Ignorable_Code_Point}, como
// U+034F, os seletores de variação e os preenchedores Hangul) e com as quebras de linha removidas
// (credencial partida no fim da linha, também quando a quebra vem escrita como "\n" de JSON ou como
// %0A), um nível de codificação percentual e um nível de base64 (blocos com 28 caracteres ou mais, o
// que codifica o menor segredo conferido, decodificados nos quatro alinhamentos: o base64 colado a
// outros caracteres do alfabeto também é lido). Fica de fora: espaço ou outro caractere visível no
// meio, letras confundíveis de outros alfabetos, ordem invertida, outras codificações e o segredo
// dividido entre envios. Todo o trabalho é linear no tamanho do texto, e o custo da consulta não
// cresce com o número de credenciais guardadas.

// Credencial smartme.sh: base64url de 43 a 100 caracteres (o servidor emite 43). Para a credencial vigente,
// toda janela de 43 de uma sequência mais longa também é candidata (credencial colada a outro texto,
// como em "smartme_<token>"). O segredo de pedido de conexão pendente foi escolhido pelo cliente: só a
// sequência inteira conta, e só se não tiver cara de texto comum (weakCredential), para que o pedido
// não reserve separadores, hashes em hexadecimal ou trechos de sequências mais longas. O pedido de
// adesão pendente, anônimo, não reserva sequência alguma (1.13.1), mas o texto aceito com o segredo
// dele (sequência inteira ou janela de 43, sem as fracas) faz o pedido vencer na hora
// (exposeJoinRequests).
// SHORTEST: o menor segredo conferido (AKIA e 16 caracteres); texto menor nem é examinado.
// ENCODED_MIN: o base64 desse menor segredo; blocos menores não são decodificados.
const CREDENTIAL_MIN = 43,
  SHORTEST = 20,
  CREDENTIAL_MAX = 100,
  ENCODED_MIN = 28;
const base64urlRuns = new RegExp(`[A-Za-z0-9_-]{${CREDENTIAL_MIN},}`, 'g'),
  base64Blocks = new RegExp(`[A-Za-z0-9+/_-]{${ENCODED_MIN},}={0,2}`, 'g'),
  percentByte = /%([0-9A-Fa-f]{2})/g,
  hasPercentByte = /%[0-9A-Fa-f]{2}/,
  lineBreak = /\r\n|[\n\r\u0085\u2028\u2029]/,
  invisible = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

// Prefixos de alta confiança: só com o corpo mínimo depois do prefixo (a menção ao prefixo passa).
// Cada padrão começa por texto fixo e tem repetição limitada, sem aninhamento: custo linear.
const secretPatterns = [
  /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/,
  /(?<![A-Za-z0-9_])ghp_[A-Za-z0-9]{36}/,
  /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{40}/,
  /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{32}/,
  /(?<![A-Za-z0-9_-])sk-proj-[A-Za-z0-9_-]{32}/,
  /(?<![A-Za-z0-9_-])xox[baprs]-[0-9]{1,20}-[A-Za-z0-9-]{20}/,
];
// Cabeçalho PEM de chave privada (RSA, EC, OPENSSH, ENCRYPTED…); o corpo é conferido à parte.
const pemHeader = /-----BEGIN (?:[A-Z0-9]{1,16} ){0,3}PRIVATE KEY-----/g,
  PEM_BODY_MIN = 64,
  PEM_SCAN = 8192;

// Forma achatada: NFKC, sem invisíveis e sem as quebras de linha, inclusive as escritas como "\n" ou
// "\r\n" (texto copiado de JSON). Sem regex sobre o texto inteiro para juntar as linhas: split e
// trim são lineares.
const flatten = text =>
  text
    .normalize('NFKC')
    .replace(invisible, '')
    .replaceAll('\\r\\n', '\n')
    .replaceAll('\\n', '\n')
    .split(lineBreak)
    .map(line => line.trim())
    .join('');
// Formas conferidas de um texto (sem repetição). A forma decodificada do percentual também é achatada:
// %0A no meio da credencial é uma quebra de linha.
function contentForms(text) {
  const forms = new Set([text, flatten(text)]);
  for (const form of [...forms])
    if (hasPercentByte.test(form)) {
      const decoded = form.replace(percentByte, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      forms.add(decoded).add(flatten(decoded));
    }
  // Base64 colado a outros caracteres do alfabeto ("abc" + base64) fica desalinhado: cada bloco é lido
  // a partir dos quatro primeiros caracteres.
  for (const form of [...forms])
    for (const block of form.match(base64Blocks) ?? [])
      for (let shift = 0; shift < 4 && block.length - shift >= ENCODED_MIN; shift++)
        forms.add(Buffer.from(block.slice(shift), 'base64').toString('latin1'));
  return [...forms];
}
// Candidatas a credencial smartme.sh numa forma: a sequência inteira (até 100 caracteres) e as janelas de 43.
function credentialCandidates(form, whole, windows) {
  for (const run of form.match(base64urlRuns) ?? []) {
    if (run.length <= CREDENTIAL_MAX) whole.add(run);
    for (let i = 0; i + CREDENTIAL_MIN <= run.length; i++) windows.add(run.slice(i, i + CREDENTIAL_MIN));
  }
}
// Corpo de chave privada depois do cabeçalho: linhas só de base64 (aceita "\n" escrito, como em JSON)
// somando pelo menos PEM_BODY_MIN caracteres. Linha de outro texto encerra a contagem.
function pemBody(text, start) {
  let count = 0;
  for (const raw of text
    .slice(start, start + PEM_SCAN)
    .replaceAll('\\r\\n', '\n')
    .replaceAll('\\n', '\n')
    .split(lineBreak)) {
    const line = raw.trim();
    if (!line || /^(?:Proc-Type|DEK-Info):/.test(line)) continue;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(line)) return false;
    count += line.length;
    if (count >= PEM_BODY_MIN) return true;
  }
  return false;
}
function hasSecret(form) {
  if (secretPatterns.some(pattern => pattern.test(form))) return true;
  for (const header of form.matchAll(pemHeader)) if (pemBody(form, header.index + header[0].length)) return true;
  return false;
}

// Credenciais vigentes, que autenticam ou podem voltar a autenticar: identidade de sessão (também
// desativada, que volta a valer se reativada) e conexão ativa (control e listen no prazo). Credencial
// trocada, revogada ou vencida fica de fora. As duas consultas têm as mesmas condições.
// Caminho: por padrão, cada candidata vai pelo índice único de cada coluna, sem ler as tabelas. Só
// quando há mais candidatas que credenciais guardadas (estimativa pelo maior rowid, O(log n) e nunca
// menor que a contagem real) uma leitura única monta o conjunto, que então custa menos. Assim o custo
// fica limitado pelo número de candidatas e não cresce com o de credenciais guardadas.
const liveByHash = `SELECT 1 FROM principals WHERE token_hash=?
    UNION ALL SELECT 1 FROM principal_connections WHERE control_hash=? AND state='active'
    UNION ALL SELECT 1 FROM principal_connections WHERE listen_hash=? AND state='active' AND listen_expires_at>?
    LIMIT 1`,
  liveAll = `SELECT token_hash AS h FROM principals WHERE token_hash IS NOT NULL
    UNION ALL SELECT control_hash FROM principal_connections WHERE state='active' AND control_hash IS NOT NULL
    UNION ALL SELECT listen_hash FROM principal_connections WHERE state='active' AND listen_hash IS NOT NULL AND listen_expires_at>?`,
  storedBound = `SELECT ifnull((SELECT max(rowid) FROM principals), 0)
    + 2 * ifnull((SELECT max(rowid) FROM principal_connections), 0) AS n`;
// Pedidos pendentes (adesão desde a 1.13.1; conexão desde a 1.23) não
// reservam o segredo: reservariam por até 24 h uma sequência escolhida pelo cliente. A credencial
// aprovada continua recusada como vigente (liveByHash), e o pedido cujo segredo aparece vence na hora.
const sha256 = text => hash('sha256', text, 'hex');
function liveCredential(store, candidates) {
  if (!candidates.size) return false;
  const now = store.clock();
  if (candidates.size > store.get(storedBound).n) {
    const live = new Set(store.all(liveAll, now).map(row => row.h));
    for (const candidate of candidates) if (live.has(sha256(candidate))) return true;
    return false;
  }
  for (const candidate of candidates) {
    const digest = sha256(candidate);
    if (store.get(liveByHash, digest, digest, digest, now)) return true;
  }
  return false;
}
// Pedido de adesão pendente cujo segredo aparece num texto aceito (1.13.1, SEG-1131-02): a publicação
// passa (a adesão não reserva o segredo), mas o pedido vence na hora (expired, com
// expires_at no instante). Aprovado, o segredo viraria credencial válida e já estaria no histórico; a
// aprovação passa a recusar ("já foi decidida ou expirou"), e o cliente faz um pedido novo. Candidatas
// da credencial vigente: a sequência inteira e as janelas de 43 (segredo colado a outro texto, como em
// "smartme_<segredo>"), sem as fracas. A regra da sequência inteira do pedido de conexão existe para não
// reservar sequências na recusa; aqui nada é recusado. Custo: sem adesão pendente no prazo, uma
// consulta vazia pelo índice (state, expires_at); com elas (no máximo 500, requestJoin), uma leitura
// dos hashes e a comparação em memória, e só os pedidos que batem são atualizados.
// 1.23: o mesmo para o pedido de conexão pendente (connection_requests), com o evento dele.
const pendingTables = [
  ['join_requests', 'join_requests'],
  ['connection_requests', 'connection_requests'],
];
function exposePendingRequests(store, candidates) {
  const now = store.clock();
  for (const [table, event] of pendingTables) {
    const pending = new Set(
      store.all(`SELECT token_hash AS h FROM ${table} WHERE state='pending' AND expires_at>?`, now).map(row => row.h),
    );
    if (!pending.size) continue;
    let exposed = 0;
    for (const candidate of candidates) {
      const digest = sha256(candidate);
      if (pending.has(digest) && !weakCredential(candidate))
        exposed += store.run(
          `UPDATE ${table} SET state='expired',expires_at=? WHERE token_hash=? AND state='pending' AND expires_at>?`,
          now,
          digest,
          now,
        ).changes;
    }
    if (exposed) store.event(null, event);
  }
}

export class ContentGuardMethods {
  guardContent(_p, entries) {
    const texts = Object.values(entries ?? {}).filter(value => typeof value === 'string' && value.length >= SHORTEST);
    if (!texts.length) return;
    const forms = texts.flatMap(contentForms),
      whole = new Set(),
      windows = new Set();
    for (const form of forms) credentialCandidates(form, whole, windows);
    const candidates = new Set([...whole, ...windows]);
    if (liveCredential(this, candidates))
      throw codedError('credential_in_content', msg('store.contentGuard.liveCredential'));
    if (forms.some(hasSecret)) throw codedError('secret_in_content', msg('store.contentGuard.secret'));
    exposePendingRequests(this, candidates);
  }
}
