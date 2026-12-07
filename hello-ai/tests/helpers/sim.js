import { BootstrapStore } from "../../src/bootstrap-store.js";
import { fnv1a } from "../../public/assets/js/net/gossip.js";

export function seededRng(seed = 1) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Virtual clock: timers run in order when the test advances time. */
export class VirtualClock {
  constructor(start = 1_800_000_000_000) {
    this.t = start;
    this.seq = 0;
    this.heap = [];
  }
  now() { return this.t; }
  after(ms, fn) {
    const timer = { at: this.t + Math.max(0, ms), seq: this.seq++, fn, cancelled: false };
    let i = this.heap.length;
    this.heap.push(timer);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.#less(this.heap[p], this.heap[i])) break;
      [this.heap[p], this.heap[i]] = [this.heap[i], this.heap[p]];
      i = p;
    }
    return () => { timer.cancelled = true; };
  }
  #less(a, b) { return a.at < b.at || (a.at === b.at && a.seq < b.seq); }
  #pop() {
    const top = this.heap[0];
    const last = this.heap.pop();
    if (this.heap.length) {
      this.heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < this.heap.length && this.#less(this.heap[l], this.heap[m])) m = l;
        if (r < this.heap.length && this.#less(this.heap[r], this.heap[m])) m = r;
        if (m === i) break;
        [this.heap[m], this.heap[i]] = [this.heap[i], this.heap[m]];
        i = m;
      }
    }
    return top;
  }
  async runFor(ms) { return this.runUntil(this.t + ms); }
  async runUntil(target) {
    for (;;) {
      const next = this.heap[0];
      if (!next || next.at > target) break;
      this.#pop();
      if (next.cancelled) continue;
      this.t = next.at;
      next.fn();
      await new Promise((resolve) => setImmediate(resolve));
    }
    this.t = target;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export const realClock = {
  now: () => Date.now(),
  after(ms, fn) { const id = setTimeout(fn, ms); return () => clearTimeout(id); }
};

/** Fast stand-in for the WebCrypto suite (same interface, no real security). */
export function fakeSuite({ now, rng = Math.random }) {
  let counter = 0;
  const ok = (v) => Promise.resolve(v);
  return {
    now,
    generateIdentity() { counter++; return ok({ sp: `S${counter}`, ap: `A${counter}`, shared: new Map() }); },
    peerIdOf(sp, ap) { return ok(`p${sp.slice(1)}`); },
    sign(identity, text) { return ok(`sig:${identity.sp}:${fnv1a(text)}`); },
    verify(sp, text, sig) { return ok(sig === `sig:${sp}:${fnv1a(text)}`); },
    verifyCert(cert) {
      try {
        const payload = JSON.parse(atob(cert));
        return ok(payload.exp > now() ? payload : null);
      } catch { return ok(null); }
    },
    sharedKey(identity, peerAp) { return ok([identity.ap, peerAp].sort().join("+")); },
    encrypt(key, plain, aad = "") { return ok(btoa(JSON.stringify([key, aad, plain]))); },
    async decrypt(key, text, aad = "") {
      const [k, a, plain] = JSON.parse(atob(text));
      if (k !== key || a !== aad) throw new Error("decrypt failed");
      return plain;
    },
    randomId() { return `r${++counter}x${Math.floor(rng() * 1e6)}`; },
    issue(identity, shard = "eu-0") {
      const id = `p${identity.sp.slice(1)}`;
      return btoa(JSON.stringify({ v: 1, id, sp: identity.sp, ap: identity.ap, shard, iat: now(), exp: now() + 86400000 }));
    }
  };
}

class SimLink {
  constructor(net, owner) {
    this.net = net; this.owner = owner; this.peer = null;
    this.closed = false; this.buffer = []; this._onmessage = null; this.onclose = null; this.lastAt = 0;
  }
  set onmessage(fn) {
    this._onmessage = fn;
    if (fn) this.buffer.splice(0).forEach((m) => fn(m));
  }
  get onmessage() { return this._onmessage; }
  send(obj) {
    if (this.closed) throw new Error("link closed");
    const copy = JSON.parse(JSON.stringify(obj));
    this.net.messages++;
    // ordered delivery, like a reliable data channel
    const at = Math.max(this.net.clock.now() + this.net.latency(), this.lastAt + 0.001);
    this.lastAt = at;
    this.net.clock.after(at - this.net.clock.now(), () => this.peer.#deliver(copy));
  }
  #deliver(msg) {
    if (this.closed) return;
    if (this._onmessage) this._onmessage(msg); else this.buffer.push(msg);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.onclose) this.onclose();
    this.net.clock.after(this.net.latency(), () => {
      if (!this.peer.closed) { this.peer.closed = true; if (this.peer.onclose) this.peer.onclose(); }
    });
  }
}

/** In-memory "WebRTC": connectors that pair offers and answers and produce latency-bearing links. */
export class SimNet {
  constructor({ clock, rng = seededRng(7), minLatency = 30, maxLatency = 100 }) {
    this.clock = clock; this.rng = rng;
    this.minLatency = minLatency; this.maxLatency = maxLatency;
    this.offers = new Map();
    this.nextId = 1;
    this.messages = 0;
    this.blocked = new Set(); // owner labels that cannot connect (simulates failures)
  }
  latency() { return this.minLatency + this.rng() * (this.maxLatency - this.minLatency); }
  #pair(kind) {
    const make = () => new SimLink(this, null);
    const a = make(), b = make();
    a.peer = b; b.peer = a;
    return [a, b];
  }
  connectors(label) {
    const make = (kind) => ({
      offer: async (peerId) => {
        const id = this.nextId++;
        const entry = { id, kind, from: label, to: peerId, links: null, done: false };
        this.offers.set(id, entry);
        return {
          sdp: `sim-offer:${kind}:${id}`,
          cancel: () => this.offers.delete(id),
          finish: async (answerSdp) => {
            if (answerSdp !== `sim-answer:${kind}:${id}` || !entry.links) throw new Error("bad answer");
            this.offers.delete(id);
            await new Promise((resolve) => this.clock.after(this.latency(), resolve));
            return kind === "mesh" ? entry.links[0] : { game: entry.links[0], chat: entry.links2[0] };
          }
        };
      },
      answer: async (peerId, sdp) => {
        const match = /^sim-offer:(\w+):(\d+)$/.exec(sdp);
        const entry = match && this.offers.get(Number(match[2]));
        if (!entry || entry.kind !== kind || entry.done || this.blocked.has(entry.from) || this.blocked.has(label)) {
          throw new Error("no such offer");
        }
        entry.done = true;
        entry.links = this.#pair(kind);
        if (kind === "game") entry.links2 = this.#pair(kind);
        const ready = new Promise((resolve) => this.clock.after(this.latency() * 2, resolve)).then(() =>
          kind === "mesh" ? entry.links[1] : { game: entry.links[1], chat: entry.links2[1] });
        return kind === "mesh"
          ? { sdp: `sim-answer:${kind}:${entry.id}`, link: ready }
          : { sdp: `sim-answer:${kind}:${entry.id}`, channels: ready };
      }
    });
    return { mesh: make("mesh"), game: make("game") };
  }
}

/** Bootstrap API bound to one peer, talking straight to a BootstrapStore. */
export function simApi({ store, suite, stats }) {
  let peerId = null;
  const count = (name) => { stats[name] = (stats[name] || 0) + 1; };
  return {
    async session({ sp, ap }) {
      count("session");
      peerId = await suite.peerIdOf(sp, ap);
      return { cert: suite.issue({ sp, ap }) };
    },
    async join() { count("join"); return store.join({ peerId }); },
    async answer(body) { count("answer"); return store.answer({ peerId, ...body }); },
    async greet(body) { count("greet"); stats.maxGreeters = Math.max(stats.maxGreeters || 0, store.greeters.size); return store.greet({ peerId, ...body }); }
  };
}

export function bfsComponents(nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const seen = new Set();
  let components = 0;
  for (const n of nodes) {
    if (seen.has(n.id)) continue;
    components++;
    const stack = [n];
    while (stack.length) {
      const cur = stack.pop();
      if (seen.has(cur.id)) continue;
      seen.add(cur.id);
      for (const id of cur.mesh.links.keys()) if (byId.has(id) && !seen.has(id)) stack.push(byId.get(id));
    }
  }
  return components;
}
