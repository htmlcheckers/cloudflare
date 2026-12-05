/**
 * Server-side state of the bootstrap plane for one shard. Deliberately tiny and
 * ephemeral: it knows only the current greeters and their single-use offers
 * (never listings, never chat). Pure logic, so it is unit-testable and the
 * Durable Object is only a thin HTTP shell around it.
 */
export class BootstrapStore {
  constructor({
    now = Date.now,
    randomToken = () => crypto.randomUUID(),
    rng = Math.random,
    greeters = 3,
    maxOffers = 5,
    greeterTtlMs = 20000,
    claimTtlMs = 20000,
    peerTtlMs = 15 * 60 * 1000
  } = {}) {
    this.now = now;
    this.randomToken = randomToken;
    this.rng = rng;
    this.limit = greeters;
    this.maxOffers = maxOffers;
    this.greeterTtlMs = greeterTtlMs;
    this.claimTtlMs = claimTtlMs;
    this.peerTtlMs = peerTtlMs;
    this.greeters = new Map(); // peerId -> { lastSeen, offers: Map(id -> offer) }
    this.peers = new Map(); // peerId -> lastSeen (population estimate)
  }

  get population() {
    return Math.max(1, this.peers.size);
  }

  #prune() {
    const t = this.now();
    for (const [id, g] of this.greeters) {
      if (t - g.lastSeen > this.greeterTtlMs) this.greeters.delete(id);
      else {
        for (const offer of g.offers.values()) {
          if (offer.state === "claimed" && t - offer.claimedAt > this.claimTtlMs) {
            offer.state = "open";
            offer.claimToken = offer.claimedBy = null;
          }
        }
      }
    }
    for (const [id, seen] of this.peers) if (t - seen > this.peerTtlMs) this.peers.delete(id);
  }

  /** Greeter heartbeat. `add` = new offers [{id, sdp}], `keep` = ids still alive on the client. */
  greet({ peerId, add = [], keep = [] }) {
    this.#prune();
    const t = this.now();
    this.peers.set(peerId, t);
    let g = this.greeters.get(peerId);
    if (!g) {
      if (this.greeters.size >= this.limit) {
        return { ok: true, standDown: true, answers: [], ids: [], hot: false, population: this.population };
      }
      g = { lastSeen: t, offers: new Map() };
      this.greeters.set(peerId, g);
    }
    g.lastSeen = t;
    const alive = new Set([...keep, ...add.map((o) => o.id)]);
    for (const [id, offer] of g.offers) {
      if (offer.state === "open" && !alive.has(id)) g.offers.delete(id);
    }
    for (const offer of add) {
      if (g.offers.size >= this.maxOffers) break;
      if (!g.offers.has(offer.id)) g.offers.set(offer.id, { id: offer.id, sdp: offer.sdp, state: "open" });
    }
    const answers = [];
    let hot = false;
    for (const [id, offer] of [...g.offers]) {
      if (offer.state === "answered") {
        answers.push({ id, answer: offer.answer });
        g.offers.delete(id);
        hot = true;
      } else if (offer.state === "claimed") hot = true;
    }
    return { ok: true, standDown: false, answers, ids: [...g.offers.keys()], hot, population: this.population };
  }

  /** A new peer asks for up to two offers from two different greeters. */
  join({ peerId }) {
    this.#prune();
    this.peers.set(peerId, this.now());
    const greeters = [...this.greeters.entries()].filter(([id]) => id !== peerId);
    for (let i = greeters.length - 1; i > 0; i--) {
      const j = Math.floor(this.rng() * (i + 1));
      [greeters[i], greeters[j]] = [greeters[j], greeters[i]];
    }
    const offers = [];
    for (const [greeterId, g] of greeters) {
      const offer = [...g.offers.values()].find((o) => o.state === "open");
      if (!offer) continue;
      offer.state = "claimed";
      offer.claimToken = this.randomToken();
      offer.claimedBy = peerId;
      offer.claimedAt = this.now();
      // the id handed to the joiner names the greeter too, so two greeters can never collide
      offers.push({ id: `${greeterId}:${offer.id}`, greeterId, claimToken: offer.claimToken, offer: offer.sdp });
      if (offers.length === 2) break;
    }
    return { offers, population: this.population };
  }

  answer({ peerId, id, claimToken, answer }) {
    this.#prune();
    const cut = typeof id === "string" ? id.indexOf(":") : -1;
    const g = cut > 0 ? this.greeters.get(id.slice(0, cut)) : null;
    const offer = g && g.offers.get(id.slice(cut + 1));
    if (!offer) return { ok: false, error: "unknown-offer" };
    if (offer.state !== "claimed" || offer.claimToken !== claimToken || offer.claimedBy !== peerId) {
      return { ok: false, error: "not-claimed" };
    }
    offer.state = "answered";
    offer.answer = answer;
    return { ok: true };
  }

  leave(peerId) {
    this.greeters.delete(peerId);
  }
}
