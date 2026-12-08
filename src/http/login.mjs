import { AppError, ensure, str, publicPrincipal } from '../store.mjs';
import { verifyPassword } from '../auth.mjs';
import { msg } from '../i18n.mjs';

// Login, três contadores na mesma janela de 15 min (a partir da última falha):
// - usuário+IP: 5 falhas → 429 para o par. Colegas no mesmo NAT e o mesmo usuário
//   em outro IP não são afetados.
// - IP somando todos os nomes: 30 falhas → 429 para aquele IP, antes de ocupar vaga
//   de scrypt; recusas por servidor ocupado também contam. Contém o spray de nomes
//   aleatórios de um único IP.
// - usuário somando IPs: nunca dá 429; a partir de 20 falhas cada tentativa espera
//   antes do scrypt, 1 s dobrando até 10 s, sem ocupar vaga de loginBusy.
// Par usuário+IP com login bem-sucedido nos últimos 30 dias (memória deste processo)
// é confiável: não espera, não sofre o bloqueio do IP e tem a última das 4 vagas de
// scrypt reservada, para o administrador entrar durante um spray. O bloqueio do
// próprio par continua valendo. Tudo conta pelo nome enviado, exista ou não: nem os
// 429 nem a espera revelam se o usuário existe.
// 1.23: no máximo 10 logins certos por minuto para cada usuário+IP, e uma
// verificação de senha por vez para cada usuário, em fila de até 4 (cheia, 429 de servidor ocupado, contado
// no IP): tentativas de muitos IPs contra o mesmo nome não rodam em paralelo. O par confiável não entra na
// fila, então ninguém de fora segura o login do administrador.
const loginSuccessWindowMs = 60000,
  loginSuccessLimit = 10,
  loginUserQueueMax = 4;
const loginWindowMs = 900000,
  loginPairLimit = 5,
  loginIpLimit = 30,
  loginDelayFrom = 20,
  loginTrustedMs = 30 * 86400000,
  loginScryptSlots = 4;

// POST /api/login. O limitador (falhas, pares confiáveis, vagas de scrypt) é estado
// da instância: cada createHandler cria o seu.
export function createLogin({ store, io, loginDelayBaseMs, loginTrackedMax, verify = verifyPassword }) {
  const { body, clientIp, setCookie, json } = io;
  const failures = new Map(),
    trustedPairs = new Map(),
    successes = new Map(),
    userLocks = new Map();
  // Fila por usuário (1.23): devolve a função que libera a vez, já pronta quando ninguém espera (sem ceder
  // o laço, para a seção síncrona abaixo seguir na mesma ordem), ou a promessa dela. Cheia, 429 ocupado.
  function takeUserTurn(userKey, ipKey) {
    const lock = userLocks.get(userKey) ?? { holders: 0, tail: Promise.resolve() };
    if (lock.holders >= loginUserQueueMax) {
      countLoginFailure(ipKey, Date.now(), loginIpLimit);
      throw new AppError(429, msg('http.login.busy'));
    }
    const contended = lock.holders > 0;
    lock.holders++;
    userLocks.set(userKey, lock);
    const previous = lock.tail;
    let done;
    lock.tail = new Promise(resolve => (done = resolve));
    const release = () => {
      lock.holders--;
      if (!lock.holders) userLocks.delete(userKey);
      done();
    };
    return contended ? previous.then(() => release) : release;
  }
  const tooManySuccesses = (pairKey, now) => {
    const entry = successes.get(pairKey);
    if (entry && entry.until <= now) successes.delete(pairKey);
    return !!entry && entry.until > now && entry.count >= loginSuccessLimit;
  };
  function countSuccess(pairKey, now) {
    const entry = successes.get(pairKey);
    if (entry && entry.until > now) entry.count++;
    else successes.set(pairKey, { count: 1, until: now + loginSuccessWindowMs });
  }
  let loginBusy = 0;
  // Entrada que restringe, ainda na janela: par bloqueado (≥5), IP bloqueado (≥30) ou
  // usuário em atraso (≥20).
  const restricting = (entry, now) => !!entry && entry.until > now && entry.count >= entry.limit;
  function countLoginFailure(key, now, limit) {
    const entry = failures.get(key),
      count = entry && entry.until > now ? entry.count + 1 : 1;
    // Reinserir no fim mantém o Map em ordem de expiração (janela a partir da última falha).
    failures.delete(key);
    failures.set(key, { count, until: now + loginWindowMs, limit });
  }
  function forgiveLoginAttempt(key) {
    const entry = failures.get(key);
    if (!entry) return;
    entry.count -= 1;
    if (entry.count <= 0) failures.delete(key);
  }
  function pruneLoginFailures(now) {
    for (const [key, entry] of failures) {
      if (entry.until > now) break;
      failures.delete(key);
    }
  }
  // Teto de memória: expirados saem primeiro (frente do Map); depois, até 90% do teto,
  // as entradas mais antigas que não restringem nada. Par ou IP bloqueado e usuário em
  // atraso só saem ao expirar, mesmo acima do teto: cada um custou várias tentativas
  // (scrypt ou recusa contada), então esse excedente é limitado.
  function trimLoginFailures(now) {
    pruneLoginFailures(now);
    if (failures.size <= loginTrackedMax) return;
    const target = Math.floor(loginTrackedMax * 0.9);
    for (const [key, entry] of failures) {
      if (failures.size <= target) break;
      if (!restricting(entry, now)) failures.delete(key);
    }
  }
  function loginDelay(userKey, now) {
    const entry = failures.get(userKey);
    if (!restricting(entry, now)) return 0;
    return Math.min(10 * loginDelayBaseMs, loginDelayBaseMs * 2 ** (entry.count - loginDelayFrom));
  }
  function trustPair(pairKey, now) {
    for (const [key, until] of trustedPairs) {
      if (until > now) break;
      trustedPairs.delete(key);
    }
    trustedPairs.delete(pairKey);
    trustedPairs.set(pairKey, now + loginTrustedMs);
  }
  return async ({ req, res }) => {
    const a = await body(req),
      username = str(a.username, msg('http.fields.username'), 80).toLowerCase(),
      password = str(a.password, msg('http.fields.password'), 300);
    // Política no topo do arquivo: todo nome enviado conta, exista ou não.
    const ip = clientIp(req) || 'local',
      pairKey = JSON.stringify(['pair', ip, username]),
      userKey = JSON.stringify(['user', username]),
      ipKey = JSON.stringify(['ip', ip]),
      trusted = (trustedPairs.get(pairKey) ?? 0) > Date.now();
    const gate = now => {
      pruneLoginFailures(now);
      ensure(
        !restricting(failures.get(pairKey), now) &&
          (trusted || !restricting(failures.get(ipKey), now)) &&
          !tooManySuccesses(pairKey, now),
        429,
        msg('http.login.tooManyAttempts'),
      );
    };
    gate(Date.now());
    const wait = trusted ? 0 : loginDelay(userKey, Date.now());
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    const turn = trusted ? () => {} : takeUserTurn(userKey, ipKey),
      release = typeof turn === 'function' ? turn : await turn;
    try {
      return await attempt();
    } finally {
      release();
    }
    async function attempt() {
      // Relido depois da espera, e daqui ao incremento tudo é síncrono: pedidos
      // concorrentes não furam os limites nem as vagas de scrypt.
      const now = Date.now();
      gate(now);
      if (loginBusy >= (trusted ? loginScryptSlots : loginScryptSlots - 1)) {
        countLoginFailure(ipKey, now, loginIpLimit);
        trimLoginFailures(now);
        throw new AppError(429, msg('http.login.busy'));
      }
      // A tentativa conta antes da verificação.
      countLoginFailure(pairKey, now, loginPairLimit);
      countLoginFailure(userKey, now, loginDelayFrom);
      countLoginFailure(ipKey, now, loginIpLimit);
      trimLoginFailures(now);
      const p = store.humanByUsername(username);
      loginBusy++;
      let valid;
      try {
        valid = await verify(password, p?.password_hash);
      } finally {
        loginBusy--;
      }
      if (!p?.enabled || !valid) throw new AppError(401, msg('http.login.invalid'));
      // Sucesso limpa as falhas deste usuário+IP, devolve a tentativa aos totais do
      // usuário e do IP e torna o par confiável por 30 dias.
      failures.delete(pairKey);
      forgiveLoginAttempt(userKey);
      forgiveLoginAttempt(ipKey);
      trustPair(pairKey, Date.now());
      countSuccess(pairKey, Date.now());
      const s = store.addSession(p);
      setCookie(res, s.token);
      return json(res, 200, { principal: publicPrincipal(p), csrf: s.csrf });
    }
  };
}
