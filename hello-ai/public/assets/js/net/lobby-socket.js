const MAX_SIGNAL = 24000;
/** Send `status` on change, and at least this often (the server lease is 45 s). */
export const STATUS_HEARTBEAT_MS = 30000;

const aad = ({ from, to, k, step, cid }) => `${from}|${to}|${k}|${step}|${cid}`;

/** WebSocket bootstrap transport. SDP stays encrypted end to end; REST remains the fallback. */
export class LobbySocket {
  constructor({ api, identity, suite, connector, mesh, WebSocketCtor = globalThis.WebSocket, onMessage = () => {}, onClose = () => {} }) {
    this.api = api;
    this.identity = identity;
    this.suite = suite;
    this.connector = connector;
    this.mesh = mesh;
    this.WebSocketCtor = WebSocketCtor;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.socket = null;
    this.role = "joiner";
    this.pending = new Map();
    this.ready = null;
    this.closed = false;
  }

  async connect({ role = "joiner", degree = 0, capacity = 1 } = {}) {
    if (!this.WebSocketCtor) throw new Error("websocket-unavailable");
    this.role = role;
    const socket = new this.WebSocketCtor(this.api.websocketUrl("/api/ws/lobby"));
    this.socket = socket;
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("websocket-timeout")), 8000);
      socket.addEventListener("open", () => {
        socket.send(JSON.stringify({
          t: "hello", v: 1, token: this.api.token, cert: this.identity.cert,
          role, degree, capacity
        }));
      }, { once: true });
      socket.addEventListener("message", (event) => {
        let message;
        try { message = JSON.parse(typeof event.data === "string" ? event.data : ""); } catch { return; }
        if (message.t === "welcome") {
          clearTimeout(timer);
          resolve(message);
        }
      });
      socket.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("websocket-failed"));
      }, { once: true });
      socket.addEventListener("close", () => {
        clearTimeout(timer);
        if (this.closed) return;
        this.closed = true;
        this.onClose();
      });
    });
    const welcome = await this.ready;
    socket.addEventListener("message", (event) => {
      let message;
      try { message = JSON.parse(typeof event.data === "string" ? event.data : ""); } catch { return; }
      if (message.t === "routed-sig") this.mesh.receiveServerSignal(message.envelope).catch(() => {});
      else if (message.t === "sig") this.#signal(message.envelope).catch(() => {});
      else if (message.t === "anchor-wanted" || message.t === "stand-down" || message.t === "volunteer-accepted") this.onMessage(message);
    });
    return welcome;
  }

  send(message) {
    if (!this.socket || this.socket.readyState !== 1) throw new Error("websocket-closed");
    this.socket.send(JSON.stringify(message));
  }

  join(want = 2) {
    this.send({ t: "join", want: Math.max(1, Math.min(2, want)) });
  }

  report({ degree, capacity }, now = Date.now()) {
    if (this.closed || this.socket?.readyState !== 1) return;
    const last = this.lastReport;
    if (last && last.degree === degree && last.capacity === capacity && now - last.at < STATUS_HEARTBEAT_MS) return;
    this.lastReport = { degree, capacity, at: now };
    this.send({ t: "status", degree, capacity });
  }

  volunteer() {
    if (!this.closed && this.socket?.readyState === 1) this.send({ t: "volunteer" });
  }

  resign() {
    if (!this.closed && this.socket?.readyState === 1) this.send({ t: "resign" });
  }

  relay(envelope) {
    if (this.closed || this.role !== "anchor" || this.socket?.readyState !== 1) return false;
    try {
      this.send({ t: "relay", envelope });
      return true;
    } catch { return false; }
  }

  close() {
    this.closed = true;
    for (const offer of this.pending.values()) if (offer.cancel) offer.cancel();
    this.pending.clear();
    if (this.socket?.readyState === 1) {
      try { this.socket.send(JSON.stringify({ t: "bye" })); } catch {}
      this.socket.close(1000, "done");
    } else this.socket?.close();
    this.socket = null;
  }

  async #seal({ from, to, peerCert, step, cid, sdp }) {
    const peer = await this.suite.verifyCert(peerCert);
    if (!peer || peer.id !== to) throw new Error("invalid-peer-cert");
    const key = await this.suite.sharedKey(this.identity, peer.ap);
    const box = await this.suite.encrypt(key, JSON.stringify({ v: 1, sdp }), aad({ from, to, k: "link", step, cid }));
    if (box.length > MAX_SIGNAL) throw new Error("signal-too-large");
    this.send({ t: "sig", envelope: { v: 1, t: "sig", id: this.suite.randomId(8), k: "link", step, from, to, cid, ttl: 0, fc: this.identity.cert, box } });
  }

  async #open(envelope) {
    if (!envelope || envelope.v !== 1 || envelope.k !== "link" || envelope.to !== this.identity.id ||
        typeof envelope.from !== "string" || typeof envelope.cid !== "string" || typeof envelope.box !== "string" || envelope.box.length > MAX_SIGNAL) return null;
    const peer = await this.suite.verifyCert(envelope.fc);
    if (!peer || peer.id !== envelope.from) return null;
    const key = await this.suite.sharedKey(this.identity, peer.ap);
    const plain = await this.suite.decrypt(key, envelope.box, aad(envelope));
    const payload = JSON.parse(plain);
    return payload && payload.v === 1 && typeof payload.sdp === "string" ? { peer, payload } : null;
  }

  async #signal(envelope) {
    if (!envelope || envelope.to !== this.identity.id) return;
    if (envelope.step === "req") {
      const peer = await this.suite.verifyCert(envelope.fc);
      if (!peer || peer.id !== envelope.from || this.mesh.links.has(peer.id) || this.mesh.degree + this.pending.size >= this.mesh.cfg.maxDegree) {
        this.send({ t: "sig", envelope: { v: 1, t: "sig", id: this.suite.randomId(8), k: "link", step: "decline", from: this.identity.id, to: envelope.from, cid: envelope.cid, ttl: 0, fc: this.identity.cert } });
        return;
      }
      const offer = await this.connector.offer(peer.id);
      this.pending.set(envelope.cid, { ...offer, peerId: peer.id, peerCert: envelope.fc });
      await this.#seal({ from: this.identity.id, to: peer.id, peerCert: envelope.fc, step: "offer", cid: envelope.cid, sdp: offer.sdp });
      return;
    }
    if (envelope.step === "decline") {
      const pending = this.pending.get(envelope.cid);
      if (pending?.cancel) pending.cancel();
      this.pending.delete(envelope.cid);
      return;
    }
    const opened = await this.#open(envelope);
    if (!opened) return;
    const { peer, payload } = opened;
    if (envelope.step === "offer") {
      const answer = await this.connector.answer(peer.id, payload.sdp);
      await this.#seal({ from: this.identity.id, to: peer.id, peerCert: envelope.fc, step: "answer", cid: envelope.cid, sdp: answer.sdp });
      answer.link.then((link) => this.mesh.attachLink(link, { tag: "joiner" }), () => {});
    } else if (envelope.step === "answer") {
      const pending = this.pending.get(envelope.cid);
      if (!pending || pending.peerId !== peer.id) return;
      this.pending.delete(envelope.cid);
      pending.finish(payload.sdp).then((link) => this.mesh.attachLink(link), () => {});
    }
  }
}
