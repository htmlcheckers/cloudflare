/** Minimal RTCPeerConnection stand-in: pairs through ids embedded in the SDP. */
const registry = new Map();
let nextId = 1;

class FakeChannel extends EventTarget {
  constructor(label, id) {
    super();
    this.label = label; this.id = id; this.readyState = "connecting";
    this.peer = null; this.onmessage = null; this.onclose = null; this.sent = [];
  }
  open() { this.readyState = "open"; this.dispatchEvent(new Event("open")); }
  send(data) {
    if (this.readyState !== "open") throw new Error("not open");
    this.sent.push(data);
    setImmediate(() => { if (this.peer && this.peer.readyState === "open" && this.peer.onmessage) this.peer.onmessage({ data }); });
  }
  close() {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.dispatchEvent(new Event("close"));
    if (this.onclose) this.onclose();
    if (this.peer) setImmediate(() => this.peer.close());
  }
}

export function makeFakeRtc({ candidate = "typ relay raddr 0.0.0.0 rport 0", pairTypes = ["relay", "relay"], extraCandidates = [] } = {}) {
  const created = [];
  class FakePC extends EventTarget {
    constructor(config) {
      super();
      this.config = config; this.id = nextId++; this.channels = []; this.iceGatheringState = "new";
      this.localDescription = null; this.remoteDescription = null; this.closed = false;
      registry.set(this.id, this);
      created.push(this);
    }
    createDataChannel(label, opts) { const c = new FakeChannel(label, opts.id); this.channels.push(c); return c; }
    #sdp() {
      const lines = ["v=0", "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", `a=fakepc:${this.id}`,
        `a=candidate:1 1 udp 41885439 198.51.100.${this.id} 50000 ${candidate}`, ...extraCandidates, ""];
      return lines.join("\r\n");
    }
    async createOffer() { return { type: "offer", sdp: this.#sdp() }; }
    async createAnswer() { return { type: "answer", sdp: this.#sdp() }; }
    async setLocalDescription(desc) {
      this.localDescription = desc;
      setImmediate(() => { this.iceGatheringState = "complete"; this.dispatchEvent(new Event("icegatheringstatechange")); });
    }
    async setRemoteDescription(desc) {
      this.remoteDescription = desc;
      const other = registry.get(Number(/a=fakepc:(\d+)/.exec(desc.sdp)[1]));
      this.other = other;
      if (desc.type === "answer") {
        // the offerer applied the answer: wire up the channels and open them
        this.channels.forEach((c, i) => { c.peer = other.channels[i]; other.channels[i].peer = c; });
        setImmediate(() => { this.channels.forEach((c) => c.open()); other.channels.forEach((c) => c.open()); });
      }
    }
    async getStats() {
      const stats = new Map();
      stats.set("T", { id: "T", type: "transport", selectedCandidatePairId: "P" });
      stats.set("P", { id: "P", type: "candidate-pair", localCandidateId: "L", remoteCandidateId: "R", state: "succeeded", nominated: true });
      stats.set("L", { id: "L", type: "local-candidate", candidateType: pairTypes[0] });
      stats.set("R", { id: "R", type: "remote-candidate", candidateType: pairTypes[1] });
      stats.forEach = Map.prototype.forEach.bind(stats);
      return stats;
    }
    close() { if (this.closed) return; this.closed = true; this.channels.forEach((c) => c.close()); }
  }
  return { FakePC, created };
}
