import { ensure } from '../errors.mjs';
import { integer } from '../validation.mjs';
import { msg } from '../i18n.mjs';
import { readInput, checkKeys, inputs } from '../contracts.mjs';
import { checkRoomRevision, adminHuman, fixedRoom, roomExpired, freeRoom } from './rules.mjs';

// Chaves, rótulos, limites e opções de configure_room vêm do contrato (src/contracts.mjs); room_id
// chega pelo caminho. Limites que dependem de estado ou papel (turnos já usados, prorrogação do
// admin, prazo futuro) seguem medidos aqui.
const configShape = inputs.configureRoom.fields;
const MAX_AGENT_ROOM_SECONDS = 10800;
export class RoomConfigMethods {
  configureRoom(p, id, input) {
    this.authorizeOperation(p, 'configure_room');
    this.active(p);
    checkKeys(inputs.configureRoom, input, { omit: ['room_id'] });
    this.sweep();
    let countersReset = null;
    this.tx(() => {
      const room = this.member(p, id),
        fresh = this.principal(p.id),
        admin = adminHuman(fresh),
        now = this.clock();
      ensure(
        admin || (fresh.kind === 'agent' && room.created_by === p.id && fresh.can_create_rooms),
        403,
        msg('store.roomConfig.notAllowed'),
      );
      ensure(!fixedRoom(room) || admin, 403, msg('store.roomConfig.fixedAdminOnly'));
      ensure(
        admin ||
          !['title', 'objective', 'room_type', 'deadline', 'max_chars', 'coordinator_id'].some(key =>
            Object.hasOwn(input, key),
          ),
        403,
        msg('store.roomConfig.fieldsAdminOnly'),
      );
      checkRoomRevision(room, input);
      ensure(!['closed', 'archived'].includes(room.state), 409, msg('store.rooms.closed'));
      ensure(!roomExpired(room, now), 409, msg('store.common.roomTimeLimit'));
      const type = input.room_type === undefined ? room.room_type : input.room_type;
      readInput(configShape.room_type, type);
      const title = input.title === undefined ? room.title : readInput(configShape.title, input.title),
        objective = input.objective === undefined ? room.objective : readInput(configShape.objective, input.objective);
      this.guardContent(p, { title: input.title, objective: input.objective });
      const coordinator =
        input.coordinator_id === undefined ? room.coordinator_id : this.coordinatorInput(input.coordinator_id, id);
      const mode = input.participation_mode ?? room.participation_mode;
      readInput(configShape.participation_mode, mode);
      const policy = input.limit_policy ?? room.limit_policy;
      readInput(configShape.limit_policy, policy);
      // Em time_only os contadores somam mensagens livres, não turnos. Ao limitar a
      // sala, o administrador humano zera a contagem (os tetos valem a partir daqui);
      // o agente criador não zera, para não burlar tetos alternando políticas.
      const converting = room.limit_policy === 'time_only' && policy === 'bounded',
        reset = converting && admin;
      ensure(
        !converting || admin || (room.turn_count <= 50 && room.chars_used <= 200000),
        409,
        msg('store.roomConfig.countAboveCap'),
      );
      const turnCount = reset ? 0 : room.turn_count,
        charsUsed = reset ? 0 : room.chars_used;
      const turns = integer(
        input.max_turns,
        room.max_turns,
        policy === 'time_only' ? 1 : Math.max(1, turnCount),
        50,
        msg('store.roomConfig.turnsLabel'),
      );
      const chars = readInput(configShape.max_chars, input.max_chars, room.max_chars);
      ensure(policy === 'time_only' || chars >= charsUsed, 400, msg('store.roomConfig.budgetBelowUsed'));
      // Ausente é sem prorrogação; informada, de 1 s ao teto do papel (1.16: o 0 deixou de valer).
      const extension =
        input.extend_seconds === undefined
          ? 0
          : readInput(configShape.extend_seconds, input.extend_seconds, undefined, { max: admin ? 86400 : 7200 });
      ensure(!(extension && input.max_seconds !== undefined), 400, msg('store.roomConfig.durationOrExtension'));
      if (input.max_seconds !== undefined) readInput(configShape.max_seconds, input.max_seconds, room.max_seconds);
      const seconds = (input.max_seconds ?? room.max_seconds) + extension;
      ensure(
        Number.isSafeInteger(seconds) &&
          seconds >= 30 &&
          (admin || (!extension && input.max_seconds === undefined) || seconds <= 10800),
        400,
        msg('store.roomConfig.durationOutOfRange'),
      );
      let deadline = room.deadline;
      if (type === 'fixed') {
        ensure(input.deadline === undefined || input.deadline === null, 400, msg('store.roomConfig.fixedNoDeadline'));
        ensure(!extension, 400, msg('store.roomConfig.fixedNoExtension'));
        deadline = null;
      } else if (input.deadline !== undefined) {
        ensure(!extension, 400, msg('store.roomConfig.deadlineOrExtension'));
        deadline = integer(input.deadline, undefined, now + 1, 8640000000000000, msg('store.roomConfig.deadlineLabel'));
      } else {
        ensure(!fixedRoom(room), 400, msg('store.roomConfig.deadlineRequired'));
        if (extension && deadline !== null) deadline += extension * 1000;
        else if (input.max_seconds !== undefined && deadline !== null) deadline = now + seconds * 1000;
      }
      // O teto de 3 h vale para o prazo total, não por operação: sem ele o criador
      // renovaria a sala indefinidamente repetindo duração ou prorrogação. Sem started_at (prazo
      // definido antes da primeira mensagem, ou conversão para temporária), conta da criação.
      if (!admin && (extension || input.max_seconds !== undefined) && deadline !== null)
        ensure(
          deadline <= (room.started_at ?? room.created_at) + MAX_AGENT_ROOM_SECONDS * 1000,
          400,
          msg('store.roomConfig.agentMaxDuration'),
        );
      this.run(
        `UPDATE rooms SET title=?,objective=?,room_type=?,participation_mode=?,limit_policy=?,max_turns=?,max_seconds=?,max_chars=?,deadline=?,coordinator_id=?,turn_count=?,chars_used=?,updated_at=?,config_revision=config_revision+1
        WHERE id=?`,
        title,
        objective,
        type,
        mode,
        policy,
        turns,
        seconds,
        chars,
        deadline,
        coordinator,
        turnCount,
        charsUsed,
        now,
        id,
      );
      if (reset) countersReset = { turn_count: room.turn_count, chars_used: room.chars_used };
      // Sair do modo livre encerra os pedidos de resposta pendentes como a revogação
      // faz: a sala não aceita mais envio livre, então nenhuma licença pode concluí-los.
      const leavingFree = freeRoom(room) && !freeRoom({ participation_mode: mode, limit_policy: policy });
      const reason = String(msg('store.roomConfig.leftFreeMode')),
        dismissed = leavingFree
          ? this.dismissRequestsInternal('room_id=?', [id], { reason, actorId: p.id, error: reason })
          : 0;
      const after = {
        title,
        objective,
        room_type: type,
        participation_mode: mode,
        limit_policy: policy,
        max_turns: turns,
        max_seconds: seconds,
        max_chars: chars,
        deadline,
        coordinator_id: coordinator,
      };
      const changed = Object.keys(after).filter(key => after[key] !== room[key]);
      // O objetivo (texto livre) entra só pelo nome do campo.
      const values = Object.fromEntries(changed.filter(key => key !== 'objective').map(key => [key, after[key]]));
      this.adminAuditInternal(p.id, 'configure_room', 'room', id, id, {
        fields: changed,
        values,
        ...(countersReset ? { counters_reset: countersReset } : {}),
        ...(dismissed ? { dismissed_response_requests: dismissed } : {}),
      });
      this.event(id, 'room');
    });
    // counters_reset: contagem anterior quando a conversão para bounded a zerou; senão null.
    return { ...this.roomDetail(p, id), counters_reset: countersReset };
  }
}
