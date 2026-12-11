import { CandidateTable, Directory, PresenceTable, makeAnchorCall, makeCandidate, makePresence } from "./gossip.js";
import { canon } from "./canon.js";
import { SeenCache, TokenBucket } from "./limits.js";
import { sanitizeName } from "./protocol.js";

export const MESH_DEFAULTS = Object.freeze({
  degree: 4, // target number of live links
  maxDegree: 8,
  budgetRate: 1000, // bytes/s sustained, per link, outbound
  budgetBurst: 8000,
  inRate: 30, // messages/s accepted per link
  inBurst: 60,
  presTtlMs: 150000,
  candTtlMs: 240000, // candidate records (election input); must exceed candRefreshMs, shape cap 300 s in gossip.js
  refreshMs: 60000,
  digestMs: 45000,
  shuffleMs: 60000,
  graftMs: 1500,
  repairMs: 5000,
  sweepMs: 10000,
  linkTimeoutMs: 15000,
  sigTtl: 8,
  maxPendingLinks: 4,
  maxStrikes: 20,
  joinerSlack: 4
});

const MAX_QUEUE = 64;
const short = (v, n = 64) => typeof v === "string" && v.length > 0 && v.length <= n;

/**
 * Partial-mesh membership + gossip + routed signaling over authenticated links.
 *
 * A "link" is any object { send(obj), close(), onmessage, onclose }; the mesh
 * never touches WebRTC. `connector` opens new links from signaling payloads:
 *   offer(peerId)        -> { sdp, finish(answerSdp) -> Promise<link>, cancel?() }
 *   answer(peerId, sdp)  -> { sdp, link: Promise<link> }
 */
export class Mesh {
  constructor({ suite, identity, clock, connector, config = {}, onChange = () => {}, onAnchorCall = () => {}, rng = Math.random }) {
    this.suite = suite;
    this.identity = identity;
    this.clock = clock;
    this.connector = connector;
    this.cfg = { ...MESH_DEFAULTS, ...config };
    this.onChange = onChange;
    this.onAnchorCall = onAnchorCall;
    this.rng = rng;
    this.now = () => clock.now();

    this.links = new Map(); // peerId -> link state
    this.unready = new Set();
    this.pendingLinks = new Map();
    this.haves = new Map(); // owner -> { seq, from[], timer }
    this.seenSig = new SeenCache({ now: this.now });
    this.timers = new Set();
    this.local = null; // { seq, listings }
    this.stopped = false;
    this.changeTimer = null;
    this.stats = { out: 0, in: 0, sigForwarded: 0 };
    this.shard = null;
    this.directory = null;
    this.table = null;
    this.cands = null;
    this.tomb = null; // signed tombstone, sent by leave()
    this.candSeq = 0;
    this.anchorCalls = new Map();
  }

  // --- lifecycle -----------------------------------------------------------

  async start() {
    const me = await this.suite.verifyCert(this.identity.cert);
    if (!me) throw new Error("Invalid membership certificate");
    this.shard = me.shard;
    this.directory = new Directory({ suite: this.suite, shard: me.shard, now: this.now });
    this.table = new PresenceTable({ suite: this.suite, directory: this.directory, now: this.now });
    this.cands = new CandidateTable({ suite: this.suite, directory: this.directory, now: this.now });
    await this.directory.add(this.identity.cert);
    const c = this.cfg;
    this.#every(c.digestMs, () => this.#antiEntropy());
    this.#every(c.shuffleMs, () => this.#shuffle());
    this.#every(c.repairMs, () => this.#repair());
    this.#every(c.sweepMs, () => this.#sweep());
  }

  leave() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.tomb) for (const ls of this.links.values()) this.#sendCand(ls, this.tomb, true);
    for (const ls of [...this.links.values(), ...this.unready]) {
      this.#rawSend(ls, { t: "bye" });
      this.#closeLink(ls);
    }
    this.timers.forEach((cancel) => cancel());
    this.timers.clear();
    this.pendingLinks.forEach((p) => p.cancel && p.cancel());
    this.pendingLinks.clear();
    if (this.changeTimer) this.changeTimer();
  }

  /**
   * Publishes this peer's candidate record (election input, see gossip.js CandidateTable).
   * A tombstone (capacity 0, next seq) is signed now so leave() can send it synchronously.
   * eager: push to every link now (a change); otherwise a refresh that peers pull on the digest path.
   */
  async publishCandidate({ cls, uptimeMs, capacity, anchor }, { eager = true } = {}) {
    if (this.stopped || !this.cands) return null;
    const now = this.now();
    const seq = this.candSeq + 1;
    this.candSeq = seq + 1;
    const base = { suite: this.suite, identity: this.identity, now, ttlMs: this.cfg.candTtlMs, cls, uptimeMs };
    const rec = await makeCandidate({ ...base, seq, capacity, anchor });
    this.tomb = await makeCandidate({ ...base, seq: seq + 1, capacity: 0, anchor: false });
    if (this.stopped) return null;
    await this.cands.accept(rec, { trusted: true });
    if (eager) this.#spreadCand(rec, null);
    return rec;
  }

  /** Live candidate records this peer knows (capacity 0 means withdrawn). */
  candidateList() {
    return this.cands ? this.cands.candidates() : [];
  }

  /** Gossip an authenticated, short-lived request to fill free anchor slots. */
  async publishAnchorCall({ epoch, need, ttlMs = 30000 }) {
    if (this.stopped || !this.directory || !Number.isInteger(epoch) || !Number.isInteger(need) || need < 1 || need > 5) return null;
    const rec = await makeAnchorCall({
      suite: this.suite, identity: this.identity, shard: this.shard,
      epoch, need, now: this.now(), ttlMs
    });
    await this.#onAnchorCall(null, rec, true);
    return rec;
  }

  async #onAnchorCall(ls, rec, trusted = false) {
    const now = this.now();
    if (!rec || rec.t !== "anchor-call" || typeof rec.owner !== "string" || rec.owner.length > 32 ||
        typeof rec.cert !== "string" || rec.cert.length > 1200 || rec.shard !== this.shard ||
        !Number.isInteger(rec.epoch) || !Number.isInteger(rec.need) || rec.need < 1 || rec.need > 5 ||
        !Number.isInteger(rec.exp) || rec.exp <= now || rec.exp > now + 30000 ||
        typeof rec.sig !== "string" || rec.sig.length > 120) return ls ? this.#strike(ls, 2) : null;
    const info = await this.directory.add(rec.cert, ls?.id || null);
    if (!info || info.id !== rec.owner || info.shard !== rec.shard) return ls ? this.#strike(ls, 2) : null;
    const body = { t: rec.t, owner: rec.owner, cert: rec.cert, shard: rec.shard, epoch: rec.epoch, need: rec.need, exp: rec.exp };
    if (!trusted && !(await this.suite.verify(info.sp, canon(body), rec.sig))) return this.#strike(ls, 3);
    if (!trusted && !this.candidateList().some((candidate) => candidate.id === rec.owner && candidate.anchor)) return undefined;
    const key = `${rec.owner}|${rec.epoch}|${rec.need}`;
    const oldExp = this.anchorCalls.get(key) || 0;
    if (oldExp >= rec.exp) return undefined;
    this.anchorCalls.set(key, rec.exp);
    for (const [callKey, exp] of this.anchorCalls) if (exp <= now) this.anchorCalls.delete(callKey);
    for (const peer of this.links.values()) if (!ls || peer.id !== ls.id) this.#send(peer, { t: "acall", rec }, 1);
    if (rec.owner === this.identity.id) return undefined;
    return this.onAnchorCall(rec);
  }

  #sendCand(ls, rec, raw = false) {
    const send = (msg) => (raw ? this.#rawSend(ls, msg) : this.#send(ls, msg, 1));
    if (!ls.sentCerts.has(rec.owner)) {
      const entry = this.directory.get(rec.owner);
      if (entry) {
        send({ t: "cert", cert: entry.cert });
        ls.sentCerts.add(rec.owner);
      }
    }
    send({ t: "cand", rec });
  }

  /** Eager links only, as presence does; lazy links pick records up from the cdig digest. */
  #spreadCand(rec, exceptId) {
    for (const ls of this.links.values()) if (ls.id !== exceptId && ls.eager) this.#sendCand(ls, rec);
  }

  async #onCand(ls, rec) {
    if (!rec || typeof rec.owner !== "string") return this.#strike(ls);
    if (rec.exp <= this.now()) return undefined; // expired in transit: not a fault
    const status = await this.cands.accept(rec);
    if (status === "invalid") return this.#strike(ls, 3);
    if (status === "new") this.#spreadCand(rec, ls.id);
    return undefined;
  }

  #onCdig(ls, m) {
    const mine = this.cands.digest().b;
    if (!Array.isArray(m.b) || m.b.length !== mine.length) return this.#strike(ls);
    const diff = mine.map((h, i) => (h !== m.b[i] ? i : -1)).filter((i) => i >= 0);
    if (diff.length === 0) return undefined;
    for (const rec of this.cands.recordsIn(diff)) this.#sendCand(ls, rec);
    this.#send(ls, { t: "cwant", b: diff }, 2);
    return undefined;
  }

  #onCwant(ls, m) {
    if (!Array.isArray(m.b) || m.b.length > 16 || !m.b.every((i) => Number.isInteger(i))) return this.#strike(ls);
    for (const rec of this.cands.recordsIn(m.b)) this.#sendCand(ls, rec);
    return undefined;
  }

  #every(ms, fn) {
    const run = () => {
      if (this.stopped) return;
      try {
        fn();
      } finally {
        const cancel = this.clock.after(ms * (0.8 + this.rng() * 0.4), run);
        this.timers.add(cancel);
      }
    };
    this.timers.add(this.clock.after(ms * (0.3 + this.rng() * 0.7), run));
  }

  get degree() {
    return this.links.size;
  }

  get peerCount() {
    return this.directory ? this.directory.size : 0;
  }

  listings() {
    return this.table ? this.table.listings() : [];
  }

  // --- links ---------------------------------------------------------------

  attachLink(link, { tag = null } = {}) {
    if (this.stopped) {
      link.close();
      return null;
    }
    const c = this.cfg;
    const ls = {
      link,
      tag,
      since: this.now(),
      id: null,
      info: null,
      ready: false,
      closed: false,
      nonce: this.suite.randomId(12),
      authOk: false,
      eager: true,
      sentCerts: new Set(),
      bucket: new TokenBucket({ rate: c.budgetRate, burst: c.budgetBurst, now: this.now }),
      inBucket: new TokenBucket({ rate: c.inRate, burst: c.inBurst, now: this.now }),
      sigBucket: new TokenBucket({ rate: 5, burst: 10, now: this.now }),
      queue: [],
      drain: null,
      strikes: 0,
      chain: Promise.resolve(),
      timeout: null
    };
    this.unready.add(ls);
    link.onmessage = (m) => {
      ls.chain = ls.chain.then(() => this.#handle(ls, m)).catch(() => this.#strike(ls));
    };
    link.onclose = () => this.#dropLink(ls);
    ls.timeout = this.clock.after(c.linkTimeoutMs, () => {
      if (!ls.ready) this.#closeLink(ls);
    });
    this.#rawSend(ls, { t: "hello", cert: this.identity.cert, nonce: ls.nonce });
    return ls;
  }

  /** Number of live links, optionally only those matching `predicate(tag)`. */
  countLinks(predicate = () => true) {
    let n = 0;
    for (const ls of this.links.values()) if (predicate(ls.tag)) n++;
    return n;
  }

  /** Close the oldest links with `tag` (older than minAgeMs) until at most `limit` links remain. */
  trimTagged(tag, limit, minAgeMs = 0) {
    const candidates = [...this.links.values()]
      .filter((ls) => ls.tag === tag && this.now() - ls.since >= minAgeMs)
      .sort((a, b) => a.since - b.since);
    for (const ls of candidates) {
      if (this.links.size <= limit) break;
      this.#rawSend(ls, { t: "bye" });
      this.#closeLink(ls);
    }
  }

  closeLinksTagged(tag, minAgeMs = 0) {
    for (const ls of [...this.links.values()]) {
      if (ls.tag === tag && this.now() - ls.since >= minAgeMs) {
        this.#rawSend(ls, { t: "bye" });
        this.#closeLink(ls);
      }
    }
  }

  #closeLink(ls) {
    if (ls.closed) return;
    ls.closed = true;
    if (ls.timeout) ls.timeout();
    if (ls.drain) ls.drain();
    try {
      ls.link.close();
    } catch {
      /* already closed */
    }
    this.#dropLink(ls);
  }

  #dropLink(ls) {
    ls.closed = true;
    this.unready.delete(ls);
    if (ls.id && this.links.get(ls.id) === ls) {
      this.links.delete(ls.id);
      this.#changed();
    }
  }

  #strike(ls, n = 1) {
    ls.strikes += n;
    if (ls.strikes >= this.cfg.maxStrikes) this.#closeLink(ls);
  }

  #rawSend(ls, msg, size = null) {
    if (ls.closed) return;
    try {
      ls.link.send(msg);
      this.stats.out += size ?? JSON.stringify(msg).length;
    } catch {
      this.#closeLink(ls);
    }
  }

  /** Budgeted send: control traffic first, bulk (records, digests) queued when over budget. */
  #send(ls, msg, priority = 1) {
    if (ls.closed) return;
    const size = Math.min(JSON.stringify(msg).length, this.cfg.budgetBurst);
    if (ls.queue.length === 0 && ls.bucket.take(size)) return this.#rawSend(ls, msg, size);
    ls.queue.push({ msg, size, priority });
    if (ls.queue.length > MAX_QUEUE) {
      let drop = ls.queue.findIndex((q) => q.priority === 2);
      if (drop < 0) drop = 0;
      ls.queue.splice(drop, 1);
    }
    this.#scheduleDrain(ls);
    return undefined;
  }

  #scheduleDrain(ls) {
    if (ls.drain || ls.closed || ls.queue.length === 0) return;
    ls.drain = this.clock.after(ls.bucket.waitMs(ls.queue[0].size) + 5, () => {
      ls.drain = null;
      while (ls.queue.length && ls.bucket.take(ls.queue[0].size)) {
        const item = ls.queue.shift();
        this.#rawSend(ls, item.msg, item.size);
      }
      this.#scheduleDrain(ls);
    });
  }

  async #handle(ls, m) {
    if (ls.closed) return;
    if (!m || typeof m !== "object" || typeof m.t !== "string") return this.#strike(ls);
    this.stats.in += JSON.stringify(m).length;
    if (!ls.ready) {
      if (m.t === "hello") return this.#onHello(ls, m);
      if (m.t === "auth") return this.#onAuth(ls, m);
      return this.#strike(ls);
    }
    if (!ls.inBucket.take(1)) return this.#strike(ls, 2);
    switch (m.t) {
      case "cert": return this.#onCert(ls, m);
      case "pres": return this.#onPres(ls, m.rec);
      case "have": return this.#onHave(ls, m);
      case "graft": return this.#onGraft(ls, m);
      case "prune": ls.eager = false; return undefined;
      case "digest": return this.#onDigest(ls, m);
      case "want": return this.#onWant(ls, m);
      case "cand": return this.#onCand(ls, m.rec);
      case "acall": return this.#onAnchorCall(ls, m.rec);
      case "cdig": return this.#onCdig(ls, m);
      case "cwant": return this.#onCwant(ls, m);
      case "shuffle": return this.#onShuffle(ls, m);
      case "sig": return this.#onSig(ls, m);
      case "bye": return this.#closeLink(ls);
      default: return this.#strike(ls);
    }
  }

  async #onHello(ls, m) {
    if (ls.id || !short(m.nonce, 40)) return this.#closeLink(ls);
    const info = await this.directory.add(m.cert, null);
    if (!info || info.id === this.identity.id) return this.#closeLink(ls);
    ls.id = info.id;
    ls.info = info;
    this.#rawSend(ls, { t: "auth", sig: await this.suite.sign(this.identity, `auth|${m.nonce}|${this.identity.id}`) });
    return this.#maybeReady(ls);
  }

  async #onAuth(ls, m) {
    if (!ls.info || ls.authOk || !short(m.sig, 120)) return this.#closeLink(ls);
    const ok = await this.suite.verify(ls.info.sp, `auth|${ls.nonce}|${ls.id}`, m.sig);
    if (!ok) return this.#closeLink(ls);
    ls.authOk = true;
    return this.#maybeReady(ls);
  }

  #maybeReady(ls) {
    if (ls.ready || !ls.info || !ls.authOk || ls.closed) return;
    if (this.links.has(ls.id)) return this.#closeLink(ls); // duplicate link to the same peer
    ls.ready = true;
    ls.timeout();
    this.unready.delete(ls);
    this.links.set(ls.id, ls);
    ls.sentCerts.add(ls.id);
    this.#send(ls, { t: "digest", ...this.table.digest() }, 2);
    this.#send(ls, { t: "cdig", ...this.cands.digest() }, 2);
    this.#send(ls, { t: "shuffle", certs: this.directory.sample(8, [ls.id], this.rng) }, 2);
    // greeters keep some slack so new joiners are never turned away at the door
    if (this.links.size > this.cfg.maxDegree + (ls.tag === "joiner" ? this.cfg.joinerSlack : 0)) {
      this.#rawSend(ls, { t: "bye" });
      this.#closeLink(ls);
      return;
    }
    this.#changed();
  }

  // --- gossip: presence records (Plumtree-style eager/lazy push) -------------

  async #onCert(ls, m) {
    const info = await this.directory.add(m.cert, ls.id);
    if (!info) return this.#strike(ls);
    ls.sentCerts.add(info.id);
    return undefined;
  }

  #sendPres(ls, rec) {
    if (!ls.sentCerts.has(rec.owner)) {
      const entry = this.directory.get(rec.owner);
      if (entry) {
        this.#send(ls, { t: "cert", cert: entry.cert });
        ls.sentCerts.add(rec.owner);
      }
    }
    this.#send(ls, { t: "pres", rec });
  }

  #spread(rec, exceptId) {
    for (const ls of this.links.values()) {
      if (ls.id === exceptId) continue;
      if (ls.eager) this.#sendPres(ls, rec);
      else this.#send(ls, { t: "have", o: rec.owner, s: rec.seq }, 2);
    }
  }

  async #onPres(ls, rec) {
    if (!rec || typeof rec.owner !== "string") return this.#strike(ls);
    const known = this.table.get(rec.owner);
    if (known && known.rec.seq >= rec.seq) {
      if (known.rec.seq === rec.seq) this.#rawSend(ls, { t: "prune" }); // duplicate eager copy
      return undefined;
    }
    const status = await this.table.accept(rec);
    if (status === "invalid") return this.#strike(ls, 3);
    if (status !== "new") return undefined;
    this.directory.setVia(rec.owner, ls.id);
    const have = this.haves.get(rec.owner);
    if (have && have.seq <= rec.seq) {
      have.timer();
      this.haves.delete(rec.owner);
    }
    this.#spread(rec, ls.id);
    this.#changed();
    return undefined;
  }

  #onHave(ls, m) {
    if (!short(m.o, 32) || !Number.isInteger(m.s)) return this.#strike(ls);
    const known = this.table.get(m.o);
    if (known && known.rec.seq >= m.s) return undefined;
    let have = this.haves.get(m.o);
    if (have && have.seq >= m.s) {
      have.from.push(ls.id);
      return undefined;
    }
    if (have) have.timer();
    have = { seq: m.s, from: [ls.id], timer: null };
    have.timer = this.clock.after(this.cfg.graftMs, () => {
      this.haves.delete(m.o);
      const now = this.table.get(m.o);
      if (now && now.rec.seq >= m.s) return;
      const via = have.from.map((id) => this.links.get(id)).find(Boolean);
      if (via) {
        via.eager = true;
        this.#rawSend(via, { t: "graft", o: m.o, s: m.s });
      }
    });
    this.haves.set(m.o, have);
    return undefined;
  }

  #onGraft(ls, m) {
    if (!short(m.o, 32) || !Number.isInteger(m.s)) return this.#strike(ls);
    ls.eager = true;
    const known = this.table.get(m.o);
    if (known && known.rec.seq >= m.s) this.#sendPres(ls, known.rec);
    return undefined;
  }

  // --- gossip: anti-entropy and peer sampling -------------------------------

  #randomLink(exclude = null) {
    const all = [...this.links.values()].filter((ls) => ls !== exclude);
    return all.length ? all[Math.floor(this.rng() * all.length)] : null;
  }

  #antiEntropy() {
    const ls = this.#randomLink();
    if (!ls) return;
    this.#send(ls, { t: "digest", ...this.table.digest() }, 2);
    this.#send(ls, { t: "cdig", ...this.cands.digest() }, 2);
  }

  #onDigest(ls, m) {
    if (!Array.isArray(m.b) || m.b.length !== this.table.digest().b.length) return this.#strike(ls);
    const mine = this.table.digest().b;
    const diff = mine.map((h, i) => (h !== m.b[i] ? i : -1)).filter((i) => i >= 0);
    if (diff.length === 0) return;
    for (const rec of this.table.recordsIn(diff)) this.#sendPres(ls, rec);
    this.#send(ls, { t: "want", b: diff }, 2);
  }

  #onWant(ls, m) {
    if (!Array.isArray(m.b) || m.b.length > 16 || !m.b.every((i) => Number.isInteger(i))) return this.#strike(ls);
    for (const rec of this.table.recordsIn(m.b)) this.#sendPres(ls, rec);
    return undefined;
  }

  #shuffle() {
    const ls = this.#randomLink();
    if (ls) this.#send(ls, { t: "shuffle", certs: this.directory.sample(8, [ls.id], this.rng) }, 2);
  }

  async #onShuffle(ls, m) {
    if (!Array.isArray(m.certs) || m.certs.length > 10) return this.#strike(ls);
    for (const cert of m.certs) await this.directory.add(cert, ls.id);
    if (!m.reply) this.#send(ls, { t: "shuffle", reply: true, certs: this.directory.sample(8, [ls.id], this.rng) }, 2);
    return undefined;
  }

  #sweep() {
    if (this.table.expire()) this.#changed();
    this.cands.expire();
  }

  #repair() {
    const target = this.cfg.degree;
    const inflight = this.pendingLinks.size;
    let missing = target - this.links.size - inflight;
    if (missing <= 0 || this.pendingLinks.size >= this.cfg.maxPendingLinks) return;
    const busy = new Set([...this.pendingLinks.values()].map((p) => p.peerId));
    const candidates = this.directory.ids().filter((id) => id !== this.identity.id && !this.links.has(id) && !busy.has(id));
    for (let i = candidates.length - 1; i > 0; i--) {
      const j = Math.floor(this.rng() * (i + 1));
      [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
    }
    for (const id of candidates.slice(0, missing)) this.connectTo(id).catch(() => {});
  }

  // --- publishing -----------------------------------------------------------

  /** Publish (or refresh) this peer's open games. An empty array withdraws them. */
  async publish(listings, { alive = listings.length > 0 } = {}) {
    const clean = listings.slice(0, 5).map((l) => ({
      id: l.id,
      name: sanitizeName(l.name),
      ruleset: l.ruleset,
      color: l.color,
      ...(l.room === undefined ? {} : { room: l.room, claim: l.claim })
    }));
    this.local = { seq: (this.local ? this.local.seq : 0) + 1, listings: clean, alive };
    const rec = await makePresence({
      suite: this.suite,
      identity: this.identity,
      seq: this.local.seq,
      listings: clean,
      alive,
      now: this.now(),
      ttlMs: this.cfg.presTtlMs
    });
    await this.table.accept(rec, { trusted: true });
    this.#spread(rec, null);
    this.#changed();
    if (this.refreshCancel) this.refreshCancel();
    this.refreshCancel = null;
    if (alive && !this.stopped) {
      this.refreshCancel = this.clock.after(this.cfg.refreshMs, () => this.publish(this.local.listings, { alive: this.local.alive }));
      this.timers.add(this.refreshCancel);
    }
  }

  #changed() {
    if (this.changeTimer || this.stopped) return;
    this.changeTimer = this.clock.after(50, () => {
      this.changeTimer = null;
      this.onChange(this.listings());
    });
  }

  // --- routed, end-to-end encrypted signaling -------------------------------

  async sendSignal(to, payload) {
    const info = this.directory.info(to);
    if (!info) throw new Error("unknown-peer");
    if (!payload || !short(payload.cid, 32) || !["link", "game"].includes(payload.k) || !["req", "offer", "answer", "decline"].includes(payload.step)) {
      throw new TypeError("invalid signal envelope");
    }
    const key = await this.suite.sharedKey(this.identity, info.ap);
    const env = {
      v: 1, t: "sig", k: payload.k, step: payload.step,
      id: this.suite.randomId(8),
      from: this.identity.id,
      fc: this.identity.cert,
      to,
      ttl: this.cfg.sigTtl,
      cid: payload.cid,
      path: Array.isArray(payload.path) ? payload.path.slice(0, 12) : [this.identity.id],
      box: await this.suite.encrypt(key, JSON.stringify({ sdp: payload.sdp }), `${this.identity.id}|${to}|${payload.k}|${payload.step}|${payload.cid}`)
    };
    this.seenSig.seen(env.id);
    if (!this.#route(env, null)) throw new Error("no-route");
  }

  #route(env, arrivedFrom) {
    const reverse = Array.isArray(env.path) && env.path.length > 1 && env.path[0] === this.identity.id;
    if (reverse) {
      const next = this.links.get(env.path[1]);
      if (next && next.id !== arrivedFrom) {
        this.#send(next, { ...env, path: env.path.slice(1), ttl: Math.max(0, env.ttl - 1) }, 0);
        return true;
      }
    }
    const direct = this.links.get(env.to);
    if (direct && direct.id !== arrivedFrom) return this.#send(direct, env, 0) || true;
    const hint = this.directory.get(env.to);
    const via = hint && hint.via ? this.links.get(hint.via) : null;
    let targets = via && via.id !== arrivedFrom ? [via] : [];
    if (targets.length === 0) {
      targets = [...this.links.values()].filter((ls) => ls.id !== arrivedFrom).sort(() => this.rng() - 0.5).slice(0, 2);
    }
    const forwarded = { ...env, path: [...(Array.isArray(env.path) ? env.path : []), this.identity.id].slice(-12), ttl: arrivedFrom ? Math.max(0, env.ttl - 1) : env.ttl };
    targets.forEach((ls) => this.#send(ls, forwarded, 0));
    return targets.length > 0;
  }

  async #onSig(ls, m) {
    if (m.v !== 1 || m.t !== "sig" || !["link", "game"].includes(m.k) || !["req", "offer", "answer", "decline"].includes(m.step) ||
        !short(m.id, 64) || !short(m.from, 32) || !short(m.to, 32) || !short(m.fc, 1200) || !short(m.cid, 32) || !short(m.box, 24000) ||
        (m.path !== undefined && (!Array.isArray(m.path) || m.path.length > 12 || !m.path.every((id) => short(id, 32)))) ) {
      return this.#strike(ls);
    }
    if (!Number.isInteger(m.ttl) || m.ttl < 0 || m.ttl > this.cfg.sigTtl) return this.#strike(ls);
    if (!ls.sigBucket.take(1)) return this.#strike(ls);
    if (this.seenSig.seen(m.id)) return undefined;
    this.directory.setVia(m.from, ls.id);
    if (m.to !== this.identity.id) {
      if (m.ttl > 0) {
        this.stats.sigForwarded++;
        this.#route({ ...m, ttl: m.ttl - 1 }, ls.id);
      }
      return undefined;
    }
    const info = await this.directory.add(m.fc, ls.id);
    if (!info || info.id !== m.from) return this.#strike(ls);
    const key = await this.suite.sharedKey(this.identity, info.ap);
    let payload;
    try {
      payload = JSON.parse(await this.suite.decrypt(key, m.box, `${m.from}|${this.identity.id}|${m.k}|${m.step}|${m.cid}`));
    } catch {
      return this.#strike(ls, 3);
    }
    return this.#onSignal(info, { ...payload, k: m.k, step: m.step, cid: m.cid, path: [this.identity.id, ...(m.path || [m.from]).slice().reverse()] });
  }

  async #onSignal(info, p) {
    if (!p || !short(p.cid, 32)) return undefined;
    if (p.k === "link") return this.#onLinkSignal(info, p);
    return undefined;
  }

  // --- opening mesh links through signaling ---------------------------------

  async connectTo(peerId) {
    if (this.stopped || peerId === this.identity.id || this.links.has(peerId) || !this.directory.info(peerId)) return false;
    if (this.pendingLinks.size >= this.cfg.maxPendingLinks) return false;
    for (const p of this.pendingLinks.values()) if (p.peerId === peerId) return false;
    const offer = await this.connector.offer(peerId);
    const cid = this.suite.randomId(6);
    const pending = { peerId, finish: offer.finish, cancel: offer.cancel, timer: null };
    pending.timer = this.clock.after(this.cfg.linkTimeoutMs, () => {
      this.pendingLinks.delete(cid);
      if (offer.cancel) offer.cancel();
    });
    this.pendingLinks.set(cid, pending);
    try {
      await this.sendSignal(peerId, { k: "link", step: "offer", cid, sdp: offer.sdp });
    } catch (error) {
      pending.timer();
      this.pendingLinks.delete(cid);
      if (offer.cancel) offer.cancel();
      throw error;
    }
    return true;
  }

  async #onLinkSignal(info, p) {
    if (p.step === "offer") {
      const refuse = this.stopped || this.links.has(info.id) || this.links.size >= this.cfg.maxDegree || !short(p.sdp, 16384);
      if (refuse) return this.sendSignal(info.id, { k: "link", step: "decline", cid: p.cid, path: p.path }).catch(() => {});
      const answer = await this.connector.answer(info.id, p.sdp);
      await this.sendSignal(info.id, { k: "link", step: "answer", cid: p.cid, sdp: answer.sdp, path: p.path });
      answer.link.then((link) => this.attachLink(link), () => {});
      return undefined;
    }
    const pending = this.pendingLinks.get(p.cid);
    if (!pending || pending.peerId !== info.id) return undefined;
    pending.timer();
    this.pendingLinks.delete(p.cid);
    if (p.step === "decline") {
      if (pending.cancel) pending.cancel();
      return undefined;
    }
    if (p.step === "answer" && short(p.sdp, 16384)) {
      pending.finish(p.sdp).then((link) => this.attachLink(link), () => {});
    }
    return undefined;
  }
}
