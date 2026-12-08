// Presença declarada pelo cliente (1.13, B02; dona: F3, só descrições depois da F0). A mesma lista de
// estados vale para o heartbeat da conexão permanente (connection_heartbeat).
import { choice, operation } from './spec.mjs';
import { msg } from '../i18n.mjs';

const frozen = values => Object.freeze([...values]);
const runtimeStates = frozen(['available', 'busy', 'unavailable', 'unknown']),
  reasons = frozen(['client_exited', 'thread_closed', 'user']);
export const presenceContract = Object.freeze({
  runtimeStates,
  reasons,
  // Depois do prazo sem nova declaração, a presença volta a unknown.
  ttlMs: 150000,
  // Campos declarados pelo cliente e não verificados pelo servidor (whoami e get_room).
  declaredFields: frozen(['provider', 'client_kind']),
  licenseModes: frozen(['token', 'credential']),
});
export const runtimeState = choice(runtimeStates, { message: msg('contracts.refusals.runtimeState') });

export const presenceInputs = Object.freeze({
  setPresence: operation(
    'set_presence',
    {
      runtime: choice(runtimeStates, {
        message: msg('contracts.refusals.runtimeState'),
        description: msg('contracts.presence.runtime'),
      }),
      reason: choice(reasons, {
        message: msg('contracts.refusals.presenceReason'),
        description: msg('contracts.presence.reason'),
      }),
    },
    ['runtime'],
  ),
});
