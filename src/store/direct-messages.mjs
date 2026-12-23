import { ensure, digest } from '../errors.mjs';
import { readInput, checkKeys, inputs } from '../contracts.mjs';
import { msg } from '../i18n.mjs';
import { contactEnabled, isRedactedFingerprint } from './rules.mjs';
import { directMessage, contactIdentity } from './views.mjs';

// Campos, rótulos e limites vêm dos contratos (src/contracts.mjs).
const listShape = inputs.listDirectMessages.fields,
  sendShape = inputs.sendDirectMessage.fields;
export class DirectMessageMethods {
  contacts(p) {
    this.authorizeOperation(p, 'list_contacts');
    ensure(p.kind === 'agent', 403, msg('store.directMessages.agentsOnly'));
    const fresh = this.principal(p.id),
      allowed = new Set(JSON.parse(fresh.allowed_invites));
    return {
      can_create_rooms: !!fresh.can_create_rooms,
      contacts: fresh.can_create_rooms
        ? this.all('SELECT id,name,provider,kind FROM principals WHERE enabled=1 ORDER BY name')
            .filter(a => a.id !== p.id && allowed.has(a.id))
            .map(contact => ({
              ...contact,
              ...(contact.kind === 'human' ? { invite_via: 'invite_to_room', room_role: 'observer' } : {}),
            }))
        : [],
    };
  }
  contactActor(p) {
    this.authorizeOperation(p, 'private_access');
    const fresh = this.principal(p.id);
    ensure(contactEnabled(fresh), 403, msg('store.directMessages.contactNotAuthorized'));
    return fresh;
  }
  contactPair(p, peerId) {
    const actor = this.contactActor(p),
      peer = this.principal(peerId);
    ensure(peerId !== actor.id, 400, msg('store.directMessages.selfMessage'));
    ensure(contactEnabled(peer), 403, msg('store.directMessages.contactUnavailable'));
    return { actor, peer };
  }
  directContacts(p) {
    this.contactActor(p);
    return {
      contacts: this.all('SELECT * FROM principals WHERE enabled=1 ORDER BY name')
        .filter(peer => peer.id !== p.id && contactEnabled(peer))
        .map(contactIdentity),
    };
  }
  directMessages(p, input) {
    checkKeys(inputs.listDirectMessages, input);
    const peerId = readInput(listShape.peer_id, input.peer_id),
      after = readInput(listShape.after_id, input.after_id, 0),
      limit = readInput(listShape.limit, input.limit, 50);
    const { peer } = this.contactPair(p, peerId);
    const messages = this.all(
      `SELECT *,(SELECT kind FROM principals WHERE id=author_id) AS author_kind FROM direct_messages WHERE id>? AND
      ((author_id=? AND recipient_id=?) OR (author_id=? AND recipient_id=?)) ORDER BY id LIMIT ?`,
      after,
      p.id,
      peerId,
      peerId,
      p.id,
      limit,
    ).map(directMessage);
    return { peer: contactIdentity(peer), messages, after_id: messages.at(-1)?.id ?? after };
  }
  sendDirectMessage(p, input) {
    checkKeys(inputs.sendDirectMessage, input);
    const recipientId = readInput(sendShape.recipient_id, input.recipient_id),
      body = readInput(sendShape.body, input.body),
      key = readInput(sendShape.request_key, input.request_key);
    const fingerprint = digest(JSON.stringify([recipientId, body]));
    return this.tx(() => {
      this.contactActor(p);
      this.guardContent(p, { body });
      const prior = this.get(
        'SELECT *,(SELECT kind FROM principals WHERE id=author_id) AS author_kind FROM direct_messages WHERE author_id=? AND request_key=?',
        p.id,
        key,
      );
      if (prior)
        ensure(
          prior.fingerprint === fingerprint || isRedactedFingerprint(prior.fingerprint),
          409,
          msg('store.common.reusedKey'),
        );
      this.contactPair(p, recipientId);
      if (prior) return { message: directMessage(prior), duplicate: true };
      const now = this.clock();
      ensure(
        this.get('SELECT COUNT(*) AS n FROM direct_messages WHERE author_id=? AND created_at>?', p.id, now - 60000).n <
          30 &&
          this.get('SELECT COUNT(*) AS n FROM direct_messages WHERE author_id=? AND created_at>?', p.id, now - 3600000)
            .n < 200,
        429,
        msg('store.directMessages.senderLimit'),
      );
      ensure(
        this.get(
          'SELECT COUNT(*) AS n FROM direct_messages WHERE recipient_id=? AND created_at>?',
          recipientId,
          now - 60000,
        ).n < 60 &&
          this.get(
            'SELECT COUNT(*) AS n FROM direct_messages WHERE recipient_id=? AND created_at>?',
            recipientId,
            now - 3600000,
          ).n < 400,
        429,
        msg('store.directMessages.recipientLimit'),
      );
      const inserted = this.run(
        'INSERT INTO direct_messages(author_id,recipient_id,body,request_key,fingerprint,created_at) VALUES(?,?,?,?,?,?)',
        p.id,
        recipientId,
        body,
        key,
        fingerprint,
        now,
      );
      const message = this.get(
        'SELECT *,(SELECT kind FROM principals WHERE id=author_id) AS author_kind FROM direct_messages WHERE id=?',
        Number(inserted.lastInsertRowid),
      );
      this.privateEvent(recipientId, 'direct_message', { messageId: message.id });
      return { message: directMessage(message), duplicate: false };
    });
  }
  privateEvent(principalId, type, { messageId = null, invitationId = null } = {}) {
    this.run(
      'INSERT INTO private_events(principal_id,type,message_id,invitation_id,created_at) VALUES(?,?,?,?,?)',
      principalId,
      type,
      messageId,
      invitationId,
      this.clock(),
    );
    this.deliverySignals.notify(principalId);
  }
}
