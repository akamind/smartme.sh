export class ConnectionMethods {
  requestConnection(token, input, ip) {
    return this.connections.request(token, input, ip);
  }
  connectionRequestStatus(token) {
    return this.connections.status(token);
  }
  listConnectionRequests(p) {
    return this.connections.listRequests(p);
  }
  decideConnectionRequest(p, id, input) {
    return this.connections.decide(p, id, input);
  }
  listConnections(p, input) {
    return this.connections.list(p, input);
  }
  revokeConnection(p, id) {
    return this.connections.revoke(p, id);
  }
  setConnectionRoute(p, input) {
    return this.connections.route(p, input);
  }
  listConnectionRoutes(p, input) {
    return this.connections.listRoutes(p, input);
  }
  assignExecutionConnection(p, input) {
    return this.connections.assign(p, input);
  }
  issueListenCredential(p) {
    return this.connections.listen(p);
  }
  connectionHeartbeat(p, input) {
    return this.connections.heartbeat(p, input);
  }
  observeConnectionTransport(p, action) {
    return this.connections.observe(p, action);
  }
  connectionPresence(id, roomId = null) {
    return this.connections.publicPresence(id, roomId);
  }
}
