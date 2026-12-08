import { ensure } from '../errors.mjs';
import { msg } from '../i18n.mjs';

export class AccessMethods {
  active(p) {
    const fresh = p && this.principal(p.id);
    ensure(
      fresh?.enabled &&
        (fresh.kind !== 'agent' ||
          p.connection_id ||
          (fresh.token_hash === p.token_hash && fresh.identity_mode !== 'durable')),
      401,
      msg('store.access.revoked'),
    );
    if (p.connection_id) this.connections.assertActive(p);
  }
  admin(p) {
    this.active(p);
    const fresh = this.principal(p.id);
    ensure(fresh.role === 'admin' && fresh.kind === 'human', 403, msg('store.access.adminOnly'));
  }
  authorizeOperation(p, operation) {
    this.connections.authorize(p, operation);
  }
  currentPrincipal(p) {
    this.active(p);
    return this.connections.restoreContext(p);
  }
}
