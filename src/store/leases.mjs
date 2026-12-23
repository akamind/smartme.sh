import { timingSafeEqual } from 'node:crypto';
import { AppError, digest, secret } from '../errors.mjs';
import { codedError, inputs, readInput } from '../contracts.mjs';
import { msg } from '../i18n.mjs';

// Hash da licença comparado em tempo constante (1.31): o tempo da comparação não indica quantos caracteres batem.
const sameDigest = (stored, given) =>
  typeof stored === 'string' &&
  stored.length === given.length &&
  timingSafeEqual(Buffer.from(stored), Buffer.from(given));

// Licença de execução de turnos e pedidos de resposta: ponto único de emissão e conferência (1.13;
// dona: F3). Dois modos, gravados em lease_mode:
// - token: o servidor guarda só o hash do token emitido, e quem executa o apresenta em cada operação
//   do trabalho (inclusive os workers).
// - credential: nenhum token é emitido. lease_holder guarda holderKey(p), o hash da credencial que
//   assumiu (sessão ou conexão), e os envios do trabalho omitem turn_token. lease_hash recebe o hash
//   de um segredo descartado: marca a licença como viva para os UPDATEs que a anulam gravando
//   lease_hash=NULL (pausa, conexão encerrada, rotação, revogação, prazo, conclusão) e nunca confere
//   com token algum. Esses UPDATEs não limpam lease_holder; por isso a conferência exige também
//   lease_hash e o trabalho em execução. Rotação ou revogação da credencial mudam o portador.
// Prazo e o resto do estado do trabalho continuam com quem chama; aqui só a posse da licença.
const leaseTables = new Set(['turns', 'response_requests']);

// Trabalho em execução: turno 'running' ou pedido de resposta pendente com execução 'running'.
const running = job =>
  job.execution_state === undefined
    ? job.state === 'running'
    : job.state === 'pending' && job.execution_state === 'running';

// O trabalho `turnId` de p (pedido de resposta ou turno) está no modo credential. `job`, quando quem
// chama já leu a linha, evita a nova leitura.
function credentialJob(store, p, turnId, job) {
  const row =
    job ??
    store.get('SELECT lease_mode FROM response_requests WHERE id=? AND recipient_id=?', turnId, p.id) ??
    store.get('SELECT lease_mode FROM turns WHERE id=? AND agent_id=?', turnId, p.id);
  return row?.lease_mode === 'credential';
}

export class LeaseMethods {
  // Grava a licença do trabalho `id` de `table` (na transação de quem assume) e devolve o que o
  // executor recebe: { token } no modo token; { license: 'credential' }, sem token, no outro.
  leaseGrant(p, table, id, expires, { license = 'token' } = {}) {
    if (!leaseTables.has(table)) throw new Error(msg('store.leases.unknownTable', { table }));
    if (license === 'credential') {
      this.run(
        `UPDATE ${table} SET lease_mode='credential',lease_holder=?,lease_hash=?,lease_expires=? WHERE id=?`,
        this.holderKey(p),
        digest('credential-lease:' + secret()),
        expires,
        id,
      );
      return { license: 'credential' };
    }
    if (license !== 'token') throw new Error(msg('store.leases.unknownMode', { license }));
    const token = secret();
    this.run(
      `UPDATE ${table} SET lease_mode='token',lease_holder=NULL,lease_hash=?,lease_expires=? WHERE id=?`,
      digest(token),
      expires,
      id,
    );
    return { token };
  }
  // A licença apresentada é a vigente do trabalho `job` (linha de turns ou response_requests). Modo
  // token: o token confere com o hash. Modo credential: nenhum token, o portador é a credencial de p
  // e o trabalho está em execução. Nenhum dos dois aceita a forma do outro.
  leaseHeld(p, job, token, expectedDispatchSeq = undefined) {
    // A mesma credencial pode ter reassumido o mesmo ID após uma pausa.
    if (!job?.lease_hash || (expectedDispatchSeq !== undefined && expectedDispatchSeq !== job.dispatch_seq))
      return false;
    if (job.lease_mode === 'credential')
      return token === undefined && job.lease_holder === this.holderKey(p) && running(job);
    return typeof token === 'string' && sameDigest(job.lease_hash, digest(token));
  }
  // Argumentos de licença de um envio, antes de leaseHeld: turn_id e turn_token juntos, ou turn_id
  // sozinho quando esse trabalho de p está no modo credential. `job` é a linha de turn_id já lida, ou
  // undefined (lida aqui). Cada ponto de chamada mantém a própria recusa (status e message), com o
  // código do catálogo para o status: license_required (400) ou license_invalid (409, licença
  // ausente onde é obrigatória); required exige a licença; typed confere os dois como texto. A
  // validade da licença fica com leaseHeld, no ponto de chamada (409 license_invalid).
  assertLeaseArgs(
    p,
    input,
    job,
    { status = 400, message = msg('store.leases.incomplete'), required = false, typed = false } = {},
  ) {
    if (input.expected_dispatch_seq !== undefined) {
      readInput(inputs.sendMessage.fields.expected_dispatch_seq, input.expected_dispatch_seq);
      required = true;
    }
    if (!required && input.turn_id === undefined && input.turn_token === undefined) return;
    const given = typed ? value => typeof value === 'string' : value => value !== undefined;
    if (given(input.turn_id) && given(input.turn_token)) return;
    if (given(input.turn_id) && input.turn_token === undefined && credentialJob(this, p, input.turn_id, job)) return;
    const code = { 400: 'license_required', 409: 'license_invalid' }[status];
    throw code ? codedError(code, message) : new AppError(status, message);
  }
  // Portador de uma licença credential: a credencial que assumiu (sessão ou conexão), nunca o token.
  holderKey(p) {
    const key = this.connections.credentialKey(p);
    if (!key) throw new Error(msg('store.leases.noCredential'));
    return digest('lease:' + key);
  }
}
