import { rankCandidates } from "./election.js";

export const GREETER_DEFAULTS = Object.freeze({
  epochMs: 5 * 60 * 1000,
  tickMs: 5000,
  hotMs: 1000,
  offers: 5,
  greeters: 3,
  minUptimeMs: 60000,
  candRefreshMs: 120000, // refresh well inside candTtlMs (mesh.js) so records do not lapse
  cls: "unknown" // device class for election weights: desktop | unknown | mobile
});

/**
 * Keeps a few single-use offers on the bootstrap server while this peer holds
 * a greeter slot, and turns the answers of new joiners into mesh links.
 */
export class Greeter {
  constructor({ api, connector, mesh, clock, peerId, shard, eligible = () => true, config = {}, randomId, rng = Math.random }) {
    this.api = api;
    this.connector = connector;
    this.mesh = mesh;
    this.clock = clock;
    this.peerId = peerId;
    this.shard = shard;
    this.eligible = eligible;
    this.cfg = { ...GREETER_DEFAULTS, ...config };
    this.randomId = randomId;
    this.rng = rng;
    this.offers = new Map(); // id -> { finish, cancel }
    this.forced = false;
    this.active = false;
    this.restEnabled = true;
    this.restGeneration = 0;
    this.socketAnchor = false;
    this.stopped = true;
    this.cancelTick = null;
    this.population = 1;
    this.startedAt = clock.now();
    this.stats = { ticks: 0, joined: 0, epochsServed: new Set() };
    this.announced = null; // key of the last published candidate record
    this.announcedAt = -Infinity;
  }

  start() {
    this.stopped = false;
    this.#schedule(this.cfg.tickMs * (0.3 + this.rng() * 0.7));
  }

  stop() {
    this.stopped = true;
    if (this.cancelTick) this.cancelTick();
    this.cancelTick = null;
    this.#release();
  }

  /** Seed mode: nobody else is greeting, so this peer must. */
  force(on) {
    this.forced = Boolean(on);
  }

  /** Enable or pause the REST offer broker without stopping mesh candidate announcements. */
  setRestEnabled(enabled) {
    const next = Boolean(enabled);
    if (this.restEnabled === next) return;
    this.restEnabled = next;
    this.restGeneration++;
    if (!next) {
      this.#release();
      Promise.resolve(this.api.leave?.()).catch(() => {});
    }
  }

  /** Own candidate fields: capacity is 0 unless this peer can take joiners now (see election.js). */
  #self(now) {
    const ready = this.eligible() && now - this.startedAt >= this.cfg.minUptimeMs && this.mesh.degree >= 2;
    const room = this.mesh.cfg.maxDegree + this.mesh.cfg.joinerSlack - this.mesh.degree;
    return {
      cls: this.cfg.cls,
      uptimeMs: now - this.startedAt,
      capacity: ready ? Math.max(0, Math.min(4, room)) : 0,
      anchor: this.active || this.socketAnchor,
    };
  }

  /** Publishes the candidate record when its fields change, and at least every candRefreshMs. */
  #announce(now) {
    const self = this.#self(now);
    const key = `${self.capacity}|${self.cls}|${self.anchor}`;
    if (key === this.announced && now - this.announcedAt < this.cfg.candRefreshMs) return;
    const changed = key !== this.announced;
    this.announced = key;
    this.announcedAt = now;
    this.mesh.publishCandidate(self, { eager: changed }).catch(() => {});
  }

  /** Election (election.js): true when this peer ranks inside the top G of the candidates it knows. */
  wantsToServe(now = this.clock.now()) {
    return this.rankCandidates(now).slice(0, this.cfg.greeters).some((c) => c.id === this.peerId);
  }

  rankCandidates(now = this.clock.now()) {
    const self = this.#self(now);
    if (self.capacity <= 0) return [];
    const epoch = Math.floor(now / this.cfg.epochMs);
    const others = this.mesh.candidateList().filter((c) => c.id !== this.peerId);
    return rankCandidates([...others, { id: this.peerId, ...self }], { shard: this.shard, epoch });
  }

  shouldStandDown(now = this.clock.now()) {
    const ranked = this.rankCandidates(now);
    const mine = ranked.find((candidate) => candidate.id === this.peerId);
    return Boolean(mine && mine.rank > this.cfg.greeters &&
      ranked.slice(0, this.cfg.greeters).some((candidate) => candidate.id !== this.peerId && !candidate.anchor));
  }

  setSocketAnchor(anchor) {
    const next = Boolean(anchor);
    if (this.socketAnchor === next) return;
    this.socketAnchor = next;
    this.#announce(this.clock.now());
  }

  #schedule(ms) {
    if (this.stopped) return;
    this.cancelTick = this.clock.after(ms, () => this.tick().catch(() => {}).finally(() => this.#schedule(this.nextDelay || this.cfg.tickMs)));
  }

  #release() {
    for (const offer of this.offers.values()) if (offer.cancel) offer.cancel();
    this.offers.clear();
    this.active = false;
  }

  async tick() {
    if (this.stopped) return;
    this.stats.ticks++;
    this.nextDelay = this.cfg.tickMs;
    const now = this.clock.now();
    const epoch = Math.floor(now / this.cfg.epochMs);
    this.#announce(now);
    if (!this.restEnabled) {
      this.#release();
      return;
    }
    const restGeneration = this.restGeneration;
    const volunteer = this.forced || this.wantsToServe(now);
    if (!volunteer) {
      if (this.active) this.#release();
      return;
    }
    const add = [];
    while (this.offers.size < this.cfg.offers) {
      let made;
      try {
        made = await this.connector.offer(null);
      } catch {
        break;
      }
      const id = this.randomId();
      this.offers.set(id, { finish: made.finish, cancel: made.cancel });
      add.push({ id, sdp: made.sdp });
    }
    const keep = [...this.offers.keys()].filter((id) => !add.some((a) => a.id === id));
    const res = await this.api.greet({ epoch, add, keep });
    if (this.stopped || restGeneration !== this.restGeneration || !this.restEnabled) {
      if (!this.restEnabled) Promise.resolve(this.api.leave?.()).catch(() => {});
      return;
    }
    this.population = Math.max(res.population || 1, this.mesh.peerCount);
    if (res.standDown) {
      this.#release();
      return;
    }
    this.active = true;
    this.stats.epochsServed.add(epoch);
    const known = new Set(res.ids || []);
    for (const [id, offer] of [...this.offers]) {
      if (!known.has(id) && !(res.answers || []).some((a) => a.id === id)) {
        if (offer.cancel) offer.cancel();
        this.offers.delete(id);
      }
    }
    for (const answer of res.answers || []) {
      const offer = this.offers.get(answer.id);
      if (!offer) continue;
      this.offers.delete(answer.id);
      this.stats.joined++;
      offer.finish(answer.answer).then((link) => this.mesh.attachLink(link, { tag: "joiner" }), () => {});
    }
    if (res.hot) this.nextDelay = this.cfg.hotMs;
  }
}
