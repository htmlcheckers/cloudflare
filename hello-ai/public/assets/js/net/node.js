import { Greeter } from "./greeter.js";
import { Mesh } from "./mesh.js";
import { sanitizeName } from "./protocol.js";

const opposite = (color) => (color === "white" ? "black" : "white");

export const NODE_DEFAULTS = Object.freeze({
  maintainMs: 5000,
  greeterHoldMs: 30000,
  retryMinMs: 8000,
  retrySpreadMs: 8000,
  hiddenLeaveMs: 120000,
  isolatedMs: 20000,
  anchorMs: 10 * 60 * 1000 // periodic re-join: heals partitions; 0 disables
});

export function encodeInvite({ cert, id, secret }) {
  return `${cert}~${id}~${secret}`;
}

export function parseInvite(text) {
  const parts = String(text || "").split("~");
  if (parts.length !== 3 || parts.some((p) => !p || p.length > 1300)) return null;
  return { cert: parts[0], id: parts[1], secret: parts[2] };
}

/**
 * Orchestrates one player's presence in the online lobby:
 * session -> membership certificate -> bootstrap join -> mesh -> greeter duty,
 * plus hosting, joining and quick-matching games.
 *
 * `api`: { session({sp, ap}), join(), answer({id, claimToken, answer}), greet({epoch, add, keep}) }
 * `connectors`: { mesh, game } (see Mesh)
 */
export class OnlineNode {
  constructor({
    suite, api, connectors, clock, name = "Player", visible = () => true, config = {}, mesh = {}, greeter = {}, rng = Math.random,
    onListings = () => {}, onStatus = () => {}, onGame = () => {}
  }) {
    this.suite = suite;
    this.api = api;
    this.connectors = connectors;
    this.clock = clock;
    this.name = sanitizeName(name);
    this.visible = visible;
    this.cfg = { ...NODE_DEFAULTS, ...config };
    this.meshConfig = mesh;
    this.greeterConfig = greeter;
    this.rng = rng;
    this.onListings = onListings;
    this.onStatus = onStatus;
    this.onGame = onGame;
    this.state = "idle"; // idle | connecting | seed | online | stopped | failed
    this.games = new Map(); // listing id -> { id, ruleset, color, visibility, secret, locked }
    this.playing = false;
    this.timers = new Set();
    this.mesh = null;
    this.greeter = null;
    this.hiddenTimer = null;
    this.retryTimer = null;
    this.lowSince = null;
    this.lastAnchor = clock.now();
    this.pausedByHidden = false;
    this.starting = null;
  }

  get id() {
    return this.identity ? this.identity.id : null;
  }

  async start() {
    if (this.state === "connecting" || this.state === "seed" || this.state === "online") return;
    this.#setState("connecting");
    try {
      this.identity = await this.suite.generateIdentity();
      const session = await this.api.session({ sp: this.identity.sp, ap: this.identity.ap });
      this.identity.cert = session.cert;
      const me = await this.suite.verifyCert(session.cert);
      if (!me) throw new Error("Invalid certificate from the server");
      this.identity.id = me.id;
      this.mesh = new Mesh({
        suite: this.suite,
        identity: this.identity,
        clock: this.clock,
        connector: this.connectors.mesh,
        gameConnector: this.connectors.game,
        config: this.meshConfig,
        rng: this.rng,
        onChange: (listings) => {
          this.onListings(listings);
          this.#refreshStatus();
        },
        onGameRequest: (request) => this.#decide(request),
        onGame: (game) => this.#ownerGame(game)
      });
      await this.mesh.start();
      this.greeter = new Greeter({
        api: this.api,
        connector: this.connectors.mesh,
        mesh: this.mesh,
        clock: this.clock,
        peerId: me.id,
        shard: me.shard,
        eligible: () => this.visible() && !this.playing,
        config: this.greeterConfig,
        randomId: () => this.suite.randomId(6)
      });
      this.stopped = false;
      await this.#bootstrap();
      this.greeter.start();
      this.#maintain();
    } catch (error) {
      this.#setState("failed");
      throw error;
    }
  }

  async whenReady({ minLinks = 1, timeoutMs = 15000 } = {}) {
      if (this.state === "stopped" || this.state === "failed") throw new Error("node-not-ready");
      if (this.mesh && this.mesh.degree >= minLinks) return this;
      const start = this.clock.now();
      return new Promise((resolve, reject) => {
        let cancelled = false;
        const cancelTimeout = this.clock.after(timeoutMs, () => {
          cancelled = true;
          reject(new Error("timeout"));
        });
        const poll = () => {
          if (cancelled) return;
          if (this.mesh && this.mesh.degree >= minLinks) {
            cancelled = true;
            cancelTimeout();
            resolve(this);
            return;
          }
          if (this.clock.now() - start >= timeoutMs) return;
          this.clock.after(100, poll);
        };
        poll();
      });
  }

  stop() {
    this.stopped = true;
    this.timers.forEach((cancel) => cancel());
    this.timers.clear();
    if (this.hiddenTimer) this.hiddenTimer();
    this.hiddenTimer = null;
    if (this.greeter) this.greeter.stop();
    if (this.mesh) this.mesh.leave();
    this.games.clear();
    this.#setState("stopped");
  }

  /** Tab visibility: the mesh is only worth its cost while the lobby is on screen. */
  setVisible(visible) {
    if (visible) {
      if (this.hiddenTimer) this.hiddenTimer();
      this.hiddenTimer = null;
      if (this.pausedByHidden) {
        this.pausedByHidden = false;
        this.start().catch(() => {});
      }
    } else if (!this.hiddenTimer && !this.playing && this.state !== "stopped" && this.state !== "idle") {
      this.hiddenTimer = this.clock.after(this.cfg.hiddenLeaveMs, () => {
        this.hiddenTimer = null;
        this.pausedByHidden = true;
        this.stop();
      });
    }
  }

  /** Playing a game: keep a couple of links, stop forwarding and greeting. */
  setPlaying(playing) {
    this.playing = Boolean(playing);
    if (!this.mesh) return;
    this.mesh.setLeaf(this.playing);
    if (this.playing && this.greeter) this.greeter.stop();
    else if (this.greeter && !this.stopped) this.greeter.start();
  }

  // --- bootstrap and upkeep ----------------------------------------------------

  async #bootstrap() {
    if (this.stopped) return;
    this.lastAnchor = this.clock.now();
    if (this.retryTimer) this.retryTimer();
    this.retryTimer = null;
    // while still isolated the greeter link is only an entry point; later joins are permanent bridges
    const entryTag = this.mesh.degree < 2 ? "entry" : null;
    let res = null;
    try {
      res = await this.api.join();
    } catch {
      /* retry below */
    }
    if (res) {
      this.greeter.population = Math.max(this.greeter.population, res.population || 1);
      if (res.offers.length === 0) {
        this.greeter.force(true);
        this.#setState("seed");
      }
      for (const offer of res.offers) {
        this.connectors.mesh
          .answer(offer.greeterId, offer.offer)
          .then(async (answer) => {
            await this.api.answer({ id: offer.id, claimToken: offer.claimToken, answer: answer.sdp });
            answer.link.then((link) => this.mesh.attachLink(link, { tag: entryTag }), () => {});
          })
          .catch(() => {});
      }
    }
    this.retryTimer = this.clock.after(this.cfg.retryMinMs + this.rng() * this.cfg.retrySpreadMs, () => {
      this.retryTimer = null;
      if (!this.stopped && this.mesh.degree < 2) this.#bootstrap();
    });
    this.timers.add(this.retryTimer);
  }

  #maintain() {
    const tick = this.clock.after(this.cfg.maintainMs, () => {
      this.timers.delete(tick);
      if (this.stopped) return;
      // new peer: once two other links exist, let go of the entry link to the greeter
      if (this.mesh.countLinks((tag) => tag !== "entry") >= 2) this.mesh.closeLinksTagged("entry", 3000);
      // greeters accumulate joiners: past the maximum, drop the oldest ones (they have had time to find other neighbours)
      if (this.mesh.degree > this.mesh.cfg.maxDegree) this.mesh.trimTagged("joiner", this.mesh.cfg.maxDegree, this.cfg.greeterHoldMs);
      // safeguard against islands: re-join through the server now and then
      const anchorDue = this.cfg.anchorMs > 0 && this.clock.now() - this.lastAnchor >= this.cfg.anchorMs * (0.7 + this.rng() * 0.6);
      if (anchorDue && !this.retryTimer) this.#bootstrap();
      if (this.mesh.degree >= 2) this.greeter.force(false);
      // isolated or stuck in a tiny island for a while: go back to the server (this also heals partitions)
      if (this.mesh.degree >= 2) this.lowSince = null;
      else if (this.lowSince == null) this.lowSince = this.clock.now();
      if (this.lowSince != null && this.clock.now() - this.lowSince >= this.cfg.isolatedMs && !this.retryTimer) this.#bootstrap();
      this.#refreshStatus();
      this.#maintain();
    });
    this.timers.add(tick);
  }

  #refreshStatus() {
    if (this.stopped || !this.mesh) return;
    if (this.mesh.degree > 0 && this.state !== "online") this.#setState("online");
    else if (this.mesh.degree === 0 && this.state === "online") this.#setState("connecting");
  }

  #setState(state) {
    this.state = state;
    this.onStatus({ state, degree: this.mesh ? this.mesh.degree : 0, peers: this.mesh ? this.mesh.peerCount : 0 });
  }

  // --- hosting -------------------------------------------------------------------

  #publicListings() {
    return [...this.games.values()]
      .filter((g) => g.visibility === "public")
      .map((g) => ({ id: g.id, name: this.name, ruleset: g.ruleset, color: g.color, ...(g.room ? { room: g.room.id, claim: g.room.claim } : {}) }));
  }

  /**
   * Host a game. Private games return an invite link payload instead of appearing in the lobby.
   * A `room` ({id, claim}) lists a game whose seat is claimed through the server room, not over the mesh.
   */
  async hostGame({ ruleset, color, visibility = "public", room = null }) {
    const id = this.suite.randomId(6).replace(/[-_]/g, "x").slice(0, 8);
    const game = { id, ruleset, color, visibility, secret: visibility === "private" ? this.suite.randomId(16) : null, locked: false, room };
    this.games.set(id, game);
    await this.mesh.publish(this.#publicListings(), { alive: true });
    return {
      id,
      invite: game.secret ? encodeInvite({ cert: this.identity.cert, id, secret: game.secret }) : null
    };
  }

  async withdraw(id) {
    this.games.delete(id);
    await this.mesh.publish(this.#publicListings(), { alive: this.games.size > 0 });
  }

  #decide({ listingId, secret }) {
    const game = this.games.get(listingId);
    if (!game || game.room) return { accept: false, reason: "closed" };
    if (game.locked) return { accept: false, reason: "taken" };
    if (game.visibility === "private" && secret !== game.secret) return { accept: false, reason: "forbidden" };
    game.locked = true;
    return { accept: true, info: { ruleset: game.ruleset, color: game.color, name: this.name } };
  }

  #ownerGame({ peer, name, listingId, channels, failed }) {
    const game = this.games.get(listingId);
    if (failed || !channels) {
      if (game) game.locked = false;
      return;
    }
    if (!game) return;
    this.games.clear();
    this.mesh.publish([], { alive: false }).catch(() => {});
    this.setPlaying(true);
    this.onGame({ role: "owner", gameId: listingId, ruleset: game.ruleset, color: game.color, peerId: peer.id, peerName: name, channels });
  }

  // --- joining ---------------------------------------------------------------------

  async #join({ owner, listingId, secret = null }) {
    const result = await this.mesh.requestGame({ owner, listingId, secret, name: this.name });
    this.setPlaying(true);
    const game = {
      role: "guest",
      gameId: listingId,
      ruleset: result.info.ruleset,
      color: opposite(result.info.color),
      peerId: result.peer.id,
      peerName: result.info.name,
      channels: result.channels
    };
    this.onGame(game);
    return game;
  }

  async joinListing({ owner, id }) {
    await this.whenReady({ minLinks: 1, timeoutMs: 15000 });
    let lastError = null;
    for (const delay of [1000, 2000, 4000]) {
      try {
        return await this.#join({ owner, listingId: id });
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => this.clock.after(delay, resolve));
      }
    }
    throw lastError || new Error("timeout");
  }

  async joinInvite(text) {
    const invite = parseInvite(text);
    if (!invite) throw new Error("bad-invite");
    const info = await this.mesh.directory.add(invite.cert);
    if (!info) throw new Error("bad-invite");
    return this.#join({ owner: info.id, listingId: invite.id, secret: invite.secret });
  }

  /**
   * Try the oldest compatible public games one after another. Room-hosted listings are claimed
   * through `joinRoom(listing)` (supplied by the caller) and are skipped without it.
   */
  async quickMatch({ ruleset = null, joinRoom = null } = {}) {
    const candidates = this.mesh
      .listings()
      .filter((l) => l.owner !== this.identity.id && (!ruleset || l.ruleset === ruleset))
      .sort((a, b) => a.exp - b.exp);
    for (const listing of candidates) {
      try {
        if (listing.room !== undefined) {
          if (!joinRoom) continue;
          return await joinRoom(listing);
        }
        return await this.#join({ owner: listing.owner, listingId: listing.id });
      } catch {
        /* taken, closed or unreachable: try the next one */
      }
    }
    throw new Error("none-available");
  }
}
