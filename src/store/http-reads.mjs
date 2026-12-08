import { digest } from '../errors.mjs';
import { streamCloseReasons } from '../credentials.mjs';

// Consultas do HTTP. As da Onda 3 eram SQL cru nas rotas e mantêm o mesmo SQL e a mesma semântica.
// Só executam a consulta: autenticação, ACL e checagem de admin continuam nas rotas.
export class HttpReadMethods {
  // Login: principal humano pelo nome de usuário já normalizado, habilitado ou não.
  humanByUsername(username) {
    return this.get("SELECT * FROM principals WHERE username=? AND kind='human'", username);
  }
  // Lista do painel de participantes (a rota exige admin antes).
  principalsByCreation() {
    return this.all('SELECT * FROM principals ORDER BY created_at');
  }
  // Logout: apaga a sessão do token do cookie, vigente ou não.
  deleteSessionByToken(token) {
    this.run('DELETE FROM sessions WHERE hash=?', digest(token));
  }
  // Exportação da sala (a rota confere o membro antes): mensagens com o nome e o tipo do autor.
  roomMessagesForExport(roomId) {
    return this.all(
      'SELECT m.*,p.name AS author_name,p.kind AS author_kind FROM messages m JOIN principals p ON p.id=m.author_id WHERE m.room_id=? ORDER BY id',
      roomId,
    );
  }
  // SSE do painel: heads e lotes de até 200; a rota relê sessão e ACL por frame.
  maxMessageId() {
    return this.get('SELECT COALESCE(MAX(id),0) AS id FROM messages').id;
  }
  maxDirectMessageId() {
    return this.get('SELECT COALESCE(MAX(id),0) AS id FROM direct_messages').id;
  }
  messagesAfterId(afterId) {
    return this.all('SELECT id,room_id,author_id FROM messages WHERE id>? ORDER BY id LIMIT 200', afterId);
  }
  directMessagesForPanel(recipientId, afterId, upToId) {
    return this.all(
      'SELECT id,author_id FROM direct_messages WHERE recipient_id=? AND id>? AND id<=? ORDER BY id LIMIT 200',
      recipientId,
      afterId,
      upToId,
    );
  }
  // SSE de agentes, protocolo 2: motivo do quadro `closed` para a credencial do próprio fluxo, lido
  // depois da recusa. Só leitura; estado esperado não lança. Na conexão durável, revogada (ou
  // ausente) e encerrada vêm antes de tudo. No token de sessão, a troca vem antes da desativação:
  // reativar o participante não devolve validade a um token substituído.
  streamClosure({ principalId, connectionId, credentialKind, credentialHash }) {
    const closure = reason => ({ reason, recoverable: streamCloseReasons[reason] }),
      p = this.principal(principalId);
    if (connectionId) {
      const c = this.get(
        'SELECT state FROM principal_connections WHERE id=? AND principal_id=?',
        connectionId,
        principalId,
      );
      if (!c || c.state === 'revoked') return closure('connection_revoked');
      if (c.state === 'closed') return closure('connection_closed');
      if (!p?.enabled) return closure('disabled');
      return closure(credentialKind === 'listen' ? 'credential_expired' : 'refused');
    }
    if (!p) return closure('refused');
    if (p.token_hash !== credentialHash || p.identity_mode !== 'session') return closure('credential_replaced');
    return closure(p.enabled ? 'refused' : 'disabled');
  }
}
