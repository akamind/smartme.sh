import { ensure } from '../errors.mjs';
import { readInput, checkKeys, inputs, presenceContract } from '../contracts.mjs';
import { runtimePresence } from '../connections/presence.mjs';
import { msg } from '../i18n.mjs';

// Presença declarada do runtime (1.13, B02; dona: F3). set_presence grava o estado e o motivo
// declarados: na identidade de sessão, em principals; na conexão permanente, como o heartbeat, em
// principal_connections. Vale por presenceContract.ttlMs e sobrevive ao reinício do servidor (fica no
// banco, com o instante da declaração). É declaração do cliente, não prova de execução. A credencial
// listen é recusada pela autorização.
const presenceFields = inputs.setPresence.fields;
const sessionAgent = p => p?.kind === 'agent' && p.identity_mode === 'session';
// Campos declarados pelo cliente e não verificados, nas vistas de participante.
const declaredFields = () => [...presenceContract.declaredFields];
// Mudou o que os painéis mostram: estado ou motivo vigentes.
const changed = (before, after) => before.state !== after.state || before.reason !== after.reason;

export class PresenceMethods {
  setPresence(p, input) {
    checkKeys(inputs.setPresence, input);
    this.authorizeOperation(p, 'set_presence');
    const runtime = readInput(presenceFields.runtime, input.runtime),
      reason = input.reason === undefined ? null : readInput(presenceFields.reason, input.reason);
    return this.tx(() => {
      this.active(p);
      const now = this.clock();
      if (p.connection_id) {
        const before = runtimePresence(
          this.get('SELECT * FROM principal_connections WHERE id=?', p.connection_id),
          now,
        );
        this.connections.heartbeat(p, { runtime });
        this.run('UPDATE principal_connections SET runtime_reason=? WHERE id=?', reason, p.connection_id);
        const after = runtimePresence(this.get('SELECT * FROM principal_connections WHERE id=?', p.connection_id), now);
        if (changed(before, after))
          for (const room of this.all('SELECT room_id FROM connection_rooms WHERE connection_id=?', p.connection_id))
            this.event(room.room_id, 'presence');
        return { presence: { runtime: after } };
      }
      const fresh = this.principal(p.id);
      ensure(sessionAgent(fresh), 403, msg('store.presence.agentsOnly'));
      const before = runtimePresence(fresh, now);
      this.run(
        'UPDATE principals SET runtime_state=?,runtime_reported_at=?,runtime_reason=? WHERE id=?',
        runtime,
        now,
        reason,
        p.id,
      );
      const after = runtimePresence(this.principal(p.id), now);
      if (changed(before, after))
        for (const room of this.all('SELECT room_id FROM members WHERE principal_id=?', p.id))
          this.event(room.room_id, 'presence');
      return { presence: { runtime: after } };
    });
  }
  // Runtime declarado de uma identidade de sessão (whoami.presence.runtime); null para outra identidade.
  sessionPresence(p) {
    const fresh = p && this.principal(p.id);
    return sessionAgent(fresh) ? runtimePresence(fresh, this.clock(), !!fresh.enabled) : null;
  }
  // Campos de presença de um participante nas vistas da sala (get_room e list_rooms): o runtime
  // declarado da identidade de sessão (null nas demais: a da conexão permanente fica em
  // connection_presence) e a lista dos campos declarados pelo cliente.
  participantPresence(member) {
    return { runtime_presence: this.sessionPresence(member), declared_fields: declaredFields() };
  }
}
