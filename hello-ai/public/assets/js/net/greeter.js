import { fnv1a } from "./gossip.js";

/** Uniform-ish value in [0, 1) derived from (peer, shard, epoch). */
export function lotteryValue(peerId, shard, epoch) {
  let h = fnv1a(`${peerId}|${shard}|${epoch}`);
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/**
 * Decentralised round robin: in every epoch each eligible peer wins with
 * probability about 2G/N, so roughly 2G volunteers appear and the server keeps
 * the first G. Over many epochs every peer serves equally often.
 */
export function shouldVolunteer({ peerId, shard, epoch, population, greeters }) {
  const threshold = Math.min(1, (2 * greeters) / Math.max(1, population));
  return lotteryValue(peerId, shard, epoch) < threshold;
}

export const GREETER_DEFAULTS = Object.freeze({
  epochMs: 5 * 60 * 1000,
  tickMs: 5000,
  hotMs: 1000,
  offers: 5,
  greeters: 3,
  minUptimeMs: 60000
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
    this.stopped = true;
    this.cancelTick = null;
    this.population = 1;
    this.startedAt = clock.now();
    this.stats = { ticks: 0, joined: 0, epochsServed: new Set() };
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
    const ready = this.eligible() && now - this.startedAt >= this.cfg.minUptimeMs && this.mesh.degree >= 2;
    const volunteer =
      this.forced ||
      (ready && shouldVolunteer({ peerId: this.peerId, shard: this.shard, epoch, population: this.population, greeters: this.cfg.greeters }));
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
    if (this.stopped) return;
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
