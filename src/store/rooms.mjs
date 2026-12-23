import { randomUUID } from 'node:crypto';
import { ensure, digest } from '../errors.mjs';
import { integer } from '../validation.mjs';
import { msg } from '../i18n.mjs';
import { readInput, checkKeys, inputs } from '../contracts.mjs';
import { adminHuman } from './rules.mjs';
import { roomView, publicMessage } from './views.mjs';

// Chaves (inclusive as da pergunta inicial), rótulos, limites e opções de create_room vêm do
// contrato (src/contracts.mjs).
const createShape = inputs.createRoom.fields,
  questionShape = createShape.initial_question.fields;
// Campos que definem a sala na criação, normalizados como na gravação.
function creationFields(input) {
  const title = readInput(createShape.title, input.title),
    objective = readInput(createShape.objective, input.objective);
  const turns = readInput(createShape.max_turns, input.max_turns, 6);
  const seconds = readInput(createShape.max_seconds, input.max_seconds, 300);
  const mode = input.participation_mode ?? 'directed';
  readInput(createShape.participation_mode, mode);
  const policy =
    input.limit_policy ??
    (mode === 'open' && input.max_turns === undefined && input.max_chars === undefined ? 'time_only' : 'bounded');
  readInput(createShape.limit_policy, policy);
  const chars = readInput(createShape.max_chars, input.max_chars, 60000);
  return { title, objective, turns, seconds, mode, policy, chars };
}
function creationMembers(p, input) {
  const ids = input.participants ?? (p.kind === 'agent' ? [p.id] : []);
  ensure(
    Array.isArray(ids) && ids.length <= 20 && ids.every(x => typeof x === 'string' && x.length >= 1 && x.length <= 80),
    400,
    msg('store.rooms.participantsInvalid'),
  );
  return [...new Set(p.kind === 'agent' ? [p.id, ...ids] : ids)];
}
// Pergunta inicial: objeto só com as chaves do contrato (body e recipient_id). Desde a 1.16 o
// destinatário é obrigatório também no chat livre, como no schema do MCP: a @menção no texto não basta.
function questionInput(input) {
  const q = input.initial_question;
  ensure(q && typeof q === 'object' && !Array.isArray(q), 400, msg('store.rooms.initialQuestionInvalid'));
  checkKeys(createShape.initial_question, q);
  readInput(createShape.initial_question.fields.recipient_id, q.recipient_id);
  return q;
}
const openingKey = creationKey => 'room-open:' + digest(creationKey);
function openingQuestion(store, p, roomId, input, creationKey, inTransaction) {
  const q = questionInput(input);
  return store.postMessage(
    p,
    roomId,
    {
      body: q.body,
      recipient_id: q.recipient_id,
      requires_response: true,
      kind: 'question',
      request_key: openingKey(creationKey),
    },
    { startQuestion: p.kind === 'agent', inTransaction },
  );
}
// Reenvio de create_room: mesma chave exige o mesmo conteúdo (AGENTS.md). Só dá para comparar
// enquanto a sala está como foi criada: na revisão de configuração inicial (0). Reconfigurada
// (configure_room, pausa, retomada, encerramento, coordenador removido), devolve a sala como na
// 1.9.0. Participantes só entram na comparação se nenhuma mudança de membros foi registrada
// (convite aceito, set_member ou aprovação de adesão com esta sala). A pergunta inicial é
// comparada com a mensagem gravada, que nunca muda.
function membershipChanged(store, roomId) {
  return !!store.get(
    `SELECT EXISTS(SELECT 1 FROM invitation_grants WHERE room_id=?)
      OR EXISTS(SELECT 1 FROM admin_audit WHERE room_id=? AND action IN ('set_member','leave_room'))
      OR EXISTS(SELECT 1 FROM admin_audit a, json_each(a.details,'$.rooms') r
        WHERE a.action='approve_join' AND json_extract(r.value,'$.room_id')=?) AS changed`,
    roomId,
    roomId,
    roomId,
  ).changed;
}
function sameQuestion(store, p, room, input, creationKey) {
  const opened = store.get(
    'SELECT body,recipient_id,mentions FROM messages WHERE room_id=? AND author_id=? AND request_key=?',
    room.id,
    p.id,
    openingKey(creationKey),
  );
  if (input.initial_question === undefined) return !opened;
  const q = questionInput(input);
  const body = readInput(questionShape.body, q.body),
    recipient = readInput(questionShape.recipient_id, q.recipient_id);
  return (
    !!opened &&
    opened.body === body &&
    (opened.recipient_id === recipient || JSON.parse(opened.mentions).includes(recipient))
  );
}
function sameCreation(store, p, room, input, type, creationKey) {
  if (room.config_revision !== 0) return;
  const fields = creationFields(input),
    members = creationMembers(p, input),
    current = new Set(store.all('SELECT principal_id FROM members WHERE room_id=?', room.id).map(m => m.principal_id)),
    coordinator =
      input.coordinator_id === undefined || input.coordinator_id === null
        ? null
        : readInput(createShape.coordinator_id.field, input.coordinator_id);
  ensure(
    room.title === fields.title &&
      room.objective === fields.objective &&
      room.room_type === type &&
      room.participation_mode === fields.mode &&
      room.limit_policy === fields.policy &&
      room.max_turns === fields.turns &&
      room.max_seconds === fields.seconds &&
      room.max_chars === fields.chars &&
      (room.coordinator_id ?? null) === coordinator &&
      (membershipChanged(store, room.id) ||
        (members.length === current.size && members.every(id => current.has(id)))) &&
      sameQuestion(store, p, room, input, creationKey),
    409,
    msg('store.common.reusedKey'),
  );
}
export class RoomMethods {
  roomList(p) {
    this.active(p);
    this.sweep();
    const rows =
      p.role === 'admin'
        ? this.all('SELECT * FROM rooms ORDER BY updated_at DESC LIMIT 200')
        : this.all(
            'SELECT r.* FROM rooms r JOIN members m ON m.room_id=r.id WHERE m.principal_id=? AND (? IS NULL OR EXISTS(SELECT 1 FROM connection_rooms s WHERE s.connection_id=? AND s.room_id=r.id)) ORDER BY r.updated_at DESC LIMIT 200',
            p.id,
            p.connection_id ?? null,
            p.connection_id ?? null,
          );
    if (!rows.length) return [];
    // Participantes, turnos e pedidos de todas as salas em consultas únicas,
    // agrupados por sala na mesma ordem das consultas individuais anteriores.
    const roomIds = JSON.stringify(rows.map(r => r.id)),
      grouped = list => {
        const out = new Map();
        for (const { group_room_id: roomId, ...row } of list) {
          if (!out.has(roomId)) out.set(roomId, []);
          out.get(roomId).push(row);
        }
        return out;
      };
    const members = grouped(
      this.all(
        `SELECT m.room_id AS group_room_id,p.id,p.name,p.kind,p.provider,p.identity_mode,m.role,p.enabled${p.role === 'admin' ? ',p.server_name,p.server_ip,p.connected_ip,p.client_kind,p.last_seen_at,p.session_id,p.project_path,p.profile_label' : ''}
        FROM members m JOIN principals p ON p.id=m.principal_id WHERE m.room_id IN (SELECT value FROM json_each(?)) ORDER BY m.room_id,m.principal_id`,
        roomIds,
      ),
    );
    const connected = new Set(
      this.all(
        'SELECT DISTINCT c.principal_id FROM principal_connections c JOIN members m ON m.principal_id=c.principal_id WHERE m.room_id IN (SELECT value FROM json_each(?))',
        roomIds,
      ).map(row => row.principal_id),
    );
    const turns = new Map(
      this.all(
        "SELECT t.id,t.agent_id,t.state,t.request_message_id,t.room_id,t.target_connection_id,t.target_generation,t.dispatch_seq,p.name FROM turns t JOIN principals p ON p.id=t.agent_id WHERE t.room_id IN (SELECT value FROM json_each(?)) AND t.state IN ('pending','running')",
        roomIds,
      ).map(turn => [turn.room_id, turn]),
    );
    const requests = grouped(
      this.all(
        "SELECT room_id AS group_room_id,* FROM response_requests WHERE room_id IN (SELECT value FROM json_each(?)) AND state='pending' ORDER BY room_id,(recipient_id=?) DESC,created_at,id",
        roomIds,
        p.id,
      ),
    );
    return rows.map(r => ({
      ...roomView(r),
      participants: (members.get(r.id) ?? []).map(member => ({
        ...member,
        connection_presence: connected.has(member.id) ? this.connectionPresence(member.id, r.id) : [],
        ...this.participantPresence(member),
      })),
      current_turn: turns.get(r.id) ?? null,
      turn_request: this.turnRequestStatus(p, r),
      permissions: this.roomPermissions(p, r),
      response_requests: this.responseRequestViews(p, (requests.get(r.id) ?? []).slice(0, 200)),
    }));
  }
  createRoom(p, input) {
    this.authorizeOperation(p, 'create_room');
    this.active(p);
    const fresh = this.principal(p.id);
    ensure(input.coordinator_id === undefined || adminHuman(fresh), 403, msg('store.rooms.coordinatorAdminOnly'));
    const type = input.room_type === undefined ? 'temporary' : input.room_type;
    readInput(createShape.room_type, type);
    ensure(type !== 'fixed' || adminHuman(fresh), 403, msg('store.rooms.fixedAdminOnly'));
    // Prazo não é campo da criação: recusa própria, antes da recusa genérica de chaves.
    ensure(input.deadline === undefined, 400, msg('store.rooms.deadlineAfterCreation'));
    ensure(
      p.role === 'admin' || (p.kind === 'agent' && fresh.can_create_rooms),
      403,
      msg('store.rooms.createNotAllowed'),
    );
    // Antes do reenvio: a mesma chave numa sala já reconfigurada também confere a pergunta.
    checkKeys(inputs.createRoom, input);
    if (input.initial_question !== undefined) questionInput(input);
    const creationKey =
      input.request_key === undefined ? randomUUID() : readInput(createShape.request_key, input.request_key);
    const existing = this.get('SELECT * FROM rooms WHERE created_by=? AND creation_key=?', p.id, creationKey);
    if (existing) {
      sameCreation(this, p, existing, input, type, creationKey);
      return this.roomDetail(p, existing.id);
    }
    if (p.kind === 'agent') {
      ensure(
        this.get('SELECT COUNT(*) AS n FROM rooms WHERE created_by=? AND created_at>?', p.id, this.clock() - 3600000)
          .n < 10,
        429,
        msg('store.rooms.hourlyLimit'),
      );
      ensure(
        this.get("SELECT COUNT(*) AS n FROM rooms WHERE created_by=? AND state NOT IN ('closed','archived')", p.id).n <
          20,
        429,
        msg('store.rooms.openLimit'),
      );
    }
    const members = creationMembers(p, input);
    const allowed = new Set([p.id, ...JSON.parse(fresh.allowed_invites)]);
    for (const id of members) {
      const participant = this.principal(id);
      ensure(participant?.enabled, 400, msg('store.rooms.participantUnavailable'));
      ensure(p.role === 'admin' || allowed.has(id), 403, msg('store.common.inviteNotAuthorized'));
      ensure(p.role === 'admin' || participant.kind === 'agent', 403, msg('store.rooms.inviteHuman'));
    }
    const id = randomUUID(),
      now = this.clock();
    const owner = this.get("SELECT id FROM principals WHERE role='admin' AND enabled=1");
    ensure(owner, 409, msg('store.rooms.adminUnavailable'));
    const { title, objective, turns, seconds, mode, policy, chars } = creationFields(input);
    this.guardContent(p, { title, objective, initial_question: input.initial_question?.body });
    this.tx(() => {
      this.active(p);
      const current = this.principal(p.id),
        admin = adminHuman(current);
      ensure(admin || (current.kind === 'agent' && current.can_create_rooms), 403, msg('store.rooms.createNotAllowed'));
      ensure(input.coordinator_id === undefined || admin, 403, msg('store.rooms.coordinatorAdminOnly'));
      ensure(type !== 'fixed' || admin, 403, msg('store.rooms.fixedAdminOnly'));
      const currentAllowed = new Set([p.id, ...JSON.parse(current.allowed_invites)]);
      for (const member of members) {
        const target = this.principal(member);
        ensure(target?.enabled, 400, msg('store.rooms.participantUnavailable'));
        ensure(
          admin || (target.kind === 'agent' && currentAllowed.has(member)),
          403,
          msg('store.common.inviteNotAuthorized'),
        );
      }
      this.run(
        'INSERT INTO rooms(id,title,objective,owner_id,max_turns,max_seconds,max_chars,created_at,updated_at,created_by,creation_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        id,
        title,
        objective,
        owner.id,
        turns,
        seconds,
        chars,
        now,
        now,
        p.id,
        creationKey,
      );
      this.run('UPDATE rooms SET participation_mode=?,limit_policy=?,room_type=? WHERE id=?', mode, policy, type, id);
      for (const member of members)
        this.run(
          'INSERT INTO members VALUES(?,?,?)',
          id,
          member,
          this.principal(member).kind === 'agent' ? 'speaker' : 'observer',
        );
      if (input.coordinator_id !== undefined)
        this.run('UPDATE rooms SET coordinator_id=? WHERE id=?', this.coordinatorInput(input.coordinator_id, id), id);
      // Criação por agente autorizado é rotina; a auditoria registra a do administrador.
      if (admin)
        this.adminAuditInternal(p.id, 'create_room', 'room', id, id, {
          title,
          room_type: type,
          participation_mode: mode,
          limit_policy: policy,
          participants: members,
          coordinator_id: input.coordinator_id ?? null,
        });
      this.event(id, 'room');
      if (input.initial_question !== undefined) openingQuestion(this, p, id, input, creationKey, true);
    });
    return this.roomDetail(p, id);
  }
  // 1.21: nas mensagens do próprio autor, delivered_to lista os participantes cujo receptor do diário aceitou a
  // entrega delas (estado accepted). Outro participante não vê; o diário guarda as concluídas por 14 dias.
  withDeliveredTo(p, roomId, messages) {
    const ownIds = messages.filter(m => m.author_id === p.id).map(m => m.id);
    if (!ownIds.length) return messages;
    const rows = this.all(
      `SELECT DISTINCT d.message_id,c.principal_id FROM deliveries d JOIN delivery_consumers c ON c.id=d.consumer_id
      WHERE d.message_id IN (${ownIds.map(() => '?').join(',')}) AND d.room_id=? AND d.state='accepted'
      AND c.principal_id<>? ORDER BY d.message_id,c.principal_id`,
      ...ownIds,
      roomId,
      p.id,
    );
    if (!rows.length) return messages;
    const byMessage = new Map();
    for (const row of rows) byMessage.set(row.message_id, [...(byMessage.get(row.message_id) ?? []), row.principal_id]);
    return messages.map(m => (byMessage.has(m.id) ? { ...m, delivered_to: byMessage.get(m.id) } : m));
  }
  roomDetail(p, id, after = 0, before = null) {
    // 1.16: o cursor é inteiro ≥ 0, como no schema de get_room.after_id.
    after = integer(after, 0, 0, Number.MAX_SAFE_INTEGER, msg('store.rooms.cursorLabel'));
    this.sweep();
    const room = this.member(p, id);
    let messages;
    if (before !== null)
      messages = this.all(
        `SELECT m.*,p.name AS author_name,p.provider,p.kind AS author_kind FROM messages m JOIN principals p ON p.id=m.author_id WHERE m.room_id=? AND m.id<? ORDER BY m.id DESC LIMIT 100`,
        id,
        before,
      ).reverse();
    else if (after)
      messages = this.all(
        `SELECT m.*,p.name AS author_name,p.provider,p.kind AS author_kind FROM messages m JOIN principals p ON p.id=m.author_id WHERE m.room_id=? AND m.id>? ORDER BY m.id LIMIT 100`,
        id,
        after,
      );
    else
      messages = this.all(
        `SELECT m.*,p.name AS author_name,p.provider,p.kind AS author_kind FROM messages m JOIN principals p ON p.id=m.author_id WHERE m.room_id=? ORDER BY m.id DESC LIMIT 100`,
        id,
      ).reverse();
    return {
      ...roomView(room),
      messages: this.withDeliveredTo(p, id, messages.map(publicMessage)),
      has_older: !!(
        messages.length && this.get('SELECT id FROM messages WHERE room_id=? AND id<? LIMIT 1', id, messages[0].id)
      ),
      participants: this.all(
        `SELECT p.id,p.name,p.kind,p.provider,p.identity_mode,p.enabled,m.role${p.role === 'admin' ? ',p.server_name,p.server_ip,p.connected_ip,p.client_kind,p.last_seen_at,p.session_id,p.project_path,p.profile_label' : ''} FROM members m JOIN principals p ON p.id=m.principal_id WHERE m.room_id=?`,
        id,
      ).map(member => ({
        ...member,
        connection_presence: this.connectionPresence(member.id, id),
        ...this.participantPresence(member),
      })),
      current_turn:
        this.get(
          "SELECT id,agent_id,state,request_message_id,room_id,lease_expires,target_connection_id,target_generation,dispatch_seq FROM turns WHERE room_id=? AND state IN ('pending','running')",
          id,
        ) ?? null,
      turn_request: this.turnRequestStatus(p, room),
      permissions: this.roomPermissions(p, room),
      response_requests: this.responseRequestViews(
        p,
        this.all(
          "SELECT * FROM response_requests WHERE room_id=? ORDER BY (state='pending') DESC,(recipient_id=?) DESC,created_at DESC,id LIMIT 200",
          id,
          p.id,
        ),
      ),
    };
  }
  coordinatorInput(value, roomId) {
    if (value === null) return null;
    const id = readInput(createShape.coordinator_id.field, value);
    ensure(
      this.get(
        "SELECT 1 FROM principals p JOIN members m ON m.principal_id=p.id WHERE p.id=? AND p.kind='agent' AND p.enabled=1 AND m.room_id=? AND m.role='speaker'",
        id,
        roomId,
      ),
      400,
      msg('store.rooms.coordinatorInvalid'),
    );
    return id;
  }
  clearCoordinatorInternal(principalId, roomId = null) {
    const rooms =
      roomId === null
        ? this.all('SELECT id FROM rooms WHERE coordinator_id=?', principalId)
        : this.all('SELECT id FROM rooms WHERE id=? AND coordinator_id=?', roomId, principalId);
    for (const room of rooms) {
      this.run(
        'UPDATE rooms SET coordinator_id=NULL,config_revision=config_revision+1,updated_at=? WHERE id=?',
        this.clock(),
        room.id,
      );
      this.event(room.id, 'room');
    }
  }
  canUpdateSummary(p, room) {
    this.active(p);
    const author = this.principal(p.id),
      current = this.get('SELECT coordinator_id FROM rooms WHERE id=?', room.id);
    const coordinator =
      current?.coordinator_id &&
      this.get(
        "SELECT 1 FROM principals p JOIN members m ON m.principal_id=p.id WHERE p.id=? AND p.kind='agent' AND p.enabled=1 AND m.room_id=? AND m.role='speaker'",
        current.coordinator_id,
        room.id,
      );
    return adminHuman(author) || !coordinator || current.coordinator_id === author.id;
  }
}
