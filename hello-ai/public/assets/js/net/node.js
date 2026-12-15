import { Greeter } from "./greeter.js";
import { Mesh } from "./mesh.js";
import { sanitizeName } from "./protocol.js";
import { LobbySocket } from "./lobby-socket.js";

const opposite = (color) => (color === "white" ? "black" : "white");

export const NODE_DEFAULTS = Object.freeze({
  maintainMs: 5000,
  greeterHoldMs: 30000,
  retryMinMs: 8000,
  retrySpreadMs: 8000,
  hiddenLeaveMs: 120000,
  isolatedMs: 20000,
  anchorMs: 10 * 60 * 1000, // REST fallback only: periodic re-join heals partitions; 0 disables
  socketFallbackMs: 12000,
  socketJoinRetryMs: 3000,
  socketFailbackMs: 5000,
  successionRankDelayMs: 2000,
  anchorResignGraceMs: 30000,
  anchorRetryMs: 30000
});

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
    onListings = () => {}, onStatus = () => {}, wsEnabled = false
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
    this.wsEnabled = wsEnabled;
    this.state = "idle"; // idle | connecting | seed | online | stopped | failed
    this.games = new Map(); // listing id -> { id, ruleset, color, visibility, secret, locked }
    this.timers = new Set();
    this.mesh = null;
    this.greeter = null;
    this.hiddenTimer = null;
    this.retryTimer = null;
    this.lowSince = null;
    this.lastAnchor = clock.now();
    this.pausedByHidden = false;
    this.socket = null;
    this.pendingAnchorSocket = null;
    this.anchorResignTimer = null;
    this.successionTimers = new Map();
    this.listingSeenAt = new Map();
    this.anchorRetryAt = 0;
    this.bootstrapMode = wsEnabled ? "socket" : "rest"; // socket-primary, or REST fallback
    this.socketFallbackTimer = null;
    this.socketRecoveryTimer = null;
    this.socketRecoveryCandidate = null;
    this.socketJoinAt = 0;
    this.starting = null;
  }

  get id() {
    return this.identity ? this.identity.id : null;
  }

  #rememberListings(listings) {
    const now = this.clock.now();
    for (const listing of listings) {
      if (listing && typeof listing.id === "string" && !this.listingSeenAt.has(listing.id)) {
        this.listingSeenAt.set(listing.id, now);
      }
    }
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
        config: this.meshConfig,
        rng: this.rng,
        onAnchorCall: (call) => this.#onAnchorCall(call),
        onServerRelay: (envelope) => this.socket?.role === "anchor" ? this.socket.relay(envelope) : false,
        onChange: (listings) => {
          this.#rememberListings(listings);
          this.onListings(listings);
          this.#refreshStatus();
          if (this.socket && this.socket.role === "joiner" && this.mesh.degree > 0) {
            this.socket.close();
            this.socket = null;
          }
        }
      });
      await this.mesh.start();
      this.greeter = new Greeter({
        api: this.api,
        connector: this.connectors.mesh,
        mesh: this.mesh,
        clock: this.clock,
        peerId: me.id,
        shard: me.shard,
        eligible: () => this.visible(),
        config: this.greeterConfig,
        randomId: () => this.suite.randomId(6),
        rng: this.rng
      });
      this.stopped = false;
      this.greeter.start();
      if (this.wsEnabled) {
        this.bootstrapMode = "socket";
        this.greeter.setRestEnabled(false);
        this.#startLobbySocket({ primary: true });
      } else {
        this.bootstrapMode = "rest";
        await this.#bootstrap();
      }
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
    if (this.socketFallbackTimer) this.socketFallbackTimer();
    this.socketFallbackTimer = null;
    if (this.socketRecoveryTimer) this.socketRecoveryTimer();
    this.socketRecoveryTimer = null;
    this.socketRecoveryCandidate = null;
    this.timers.forEach((cancel) => cancel());
    this.timers.clear();
    if (this.hiddenTimer) this.hiddenTimer();
    this.hiddenTimer = null;
    if (this.greeter) this.greeter.stop();
    if (this.anchorResignTimer) this.anchorResignTimer();
    this.anchorResignTimer = null;
    for (const cancel of this.successionTimers.values()) cancel();
    this.successionTimers.clear();
    if (this.socket) this.socket.close();
    this.socket = null;
    if (this.mesh) this.mesh.leave();
    this.games.clear();
    this.#setState("stopped");
  }

  /** Drops every mesh link so repair re-forms them under the current ICE policy (Hide my IP turned on). */
  closeLinks() {
    if (this.mesh) this.mesh.closeAllLinks();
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
    } else if (!this.hiddenTimer && this.state !== "stopped" && this.state !== "idle") {
      this.#armHiddenTimer();
    }
  }

  #armHiddenTimer() {
    this.hiddenTimer = this.clock.after(this.cfg.hiddenLeaveMs, () => {
      this.hiddenTimer = null;
      // stop() clears the hosted listing and a return would mint a new identity, so a hosted game keeps the node up.
      if (this.games.size > 0) return this.#armHiddenTimer();
      this.pausedByHidden = true;
      this.stop();
    });
  }

  // --- bootstrap and upkeep ----------------------------------------------------

  async #bootstrap() {
    if (this.stopped || (this.wsEnabled && this.bootstrapMode === "socket")) return;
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
        const epoch = this.mesh.linkEpoch;
        this.connectors.mesh
          .answer(offer.greeterId, offer.offer)
          .then(async (answer) => {
            await this.api.answer({ id: offer.id, claimToken: offer.claimToken, answer: answer.sdp });
            answer.link.then((link) => this.mesh.attachIfCurrent(link, epoch, { tag: entryTag }), () => {});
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
      const anchorDue = (!this.wsEnabled || this.bootstrapMode === "rest") && this.cfg.anchorMs > 0 &&
        this.clock.now() - this.lastAnchor >= this.cfg.anchorMs * (0.7 + this.rng() * 0.6);
      if (anchorDue && !this.retryTimer) this.#bootstrap();
      if (this.mesh.degree >= 2) this.greeter.force(false);
      if (this.socket) {
        const socket = this.socket;
        const capacity = Math.max(0, this.mesh.cfg.maxDegree + this.mesh.cfg.joinerSlack - this.mesh.degree);
        socket.report({ degree: this.mesh.degree, capacity });
        if (socket.role === "joiner" && this.mesh.degree === 0 && this.bootstrapMode === "socket" &&
            this.clock.now() - this.socketJoinAt >= this.cfg.socketJoinRetryMs) {
          this.socketJoinAt = this.clock.now();
          socket.join(2);
        }
        if (socket.role === "joiner" && this.mesh.degree > 0 && this.pendingAnchorSocket !== socket) {
          this.#socketProgress(socket);
          socket.close();
          this.socket = null;
        }
        if (this.socket && socket.role !== "anchor" && this.pendingAnchorSocket !== socket && this.#ranksIn()) {
          this.#startLobbySocket({ volunteer: true });
        }
        if (this.socket && !this.visible() && socket.role === "anchor") {
          socket.close();
          this.socket = null;
          this.greeter.setSocketAnchor(false);
        }
      } else if (this.wsEnabled && !this.pausedByHidden &&
          ((this.bootstrapMode === "socket" && this.mesh.degree === 0) ||
           (this.mesh.degree >= 2 && this.#ranksIn() && this.clock.now() >= this.anchorRetryAt))) {
        this.#startLobbySocket({ volunteer: this.mesh.degree >= 2 && this.#ranksIn() });
      }
      this.#checkAnchorResignation(this.clock.now());
      // isolated or stuck in a tiny island for a while: go back to the server (this also heals partitions)
      if (this.mesh.degree >= 2) this.lowSince = null;
      else if (this.lowSince == null) this.lowSince = this.clock.now();
      if (this.bootstrapMode === "rest" && this.lowSince != null &&
          this.clock.now() - this.lowSince >= this.cfg.isolatedMs && !this.retryTimer) this.#bootstrap();
      this.#refreshStatus();
      this.#maintain();
    });
    this.timers.add(tick);
  }

  /** Volunteer for the lobby socket only when the candidate election ranks this peer in the top G. */
  #ranksIn() {
    return this.visible() && this.mesh.degree >= 2 && this.greeter.wantsToServe();
  }

  #clearSocketFallbackTimer() {
    if (this.socketFallbackTimer) this.socketFallbackTimer();
    this.socketFallbackTimer = null;
  }

  #armSocketFallback(socket) {
    this.#clearSocketFallbackTimer();
    this.socketFallbackTimer = this.clock.after(this.cfg.socketFallbackMs, () => {
      this.socketFallbackTimer = null;
      if (this.socket !== socket || socket.closed || this.bootstrapMode !== "socket" ||
          this.mesh.degree > 0 || socket.role === "anchor") return;
      this.#activateRestFallback();
    });
  }

  #socketProgress(socket) {
    if (this.socket !== socket || socket.closed) return;
    this.#clearSocketFallbackTimer();
    if (this.bootstrapMode === "socket") return;
    if (this.socketRecoveryCandidate === socket) return;
    if (this.socketRecoveryTimer) this.socketRecoveryTimer();
    this.socketRecoveryCandidate = socket;
    this.socketRecoveryTimer = this.clock.after(this.cfg.socketFailbackMs, () => {
      this.socketRecoveryTimer = null;
      this.socketRecoveryCandidate = null;
      if (this.socket !== socket || socket.closed || this.bootstrapMode !== "rest" ||
          (socket.role !== "anchor" && this.mesh.degree === 0)) return;
      this.bootstrapMode = "socket";
      if (this.retryTimer) this.retryTimer();
      this.retryTimer = null;
      this.greeter.setRestEnabled(false);
    });
  }

  #cancelSocketRecovery(socket = null) {
    if (socket && this.socketRecoveryCandidate !== socket) return;
    if (this.socketRecoveryTimer) this.socketRecoveryTimer();
    this.socketRecoveryTimer = null;
    this.socketRecoveryCandidate = null;
  }

  #activateRestFallback() {
    if (this.stopped || this.bootstrapMode === "rest") return;
    this.bootstrapMode = "rest";
    this.#clearSocketFallbackTimer();
    if (this.socketRecoveryTimer) this.socketRecoveryTimer();
    this.socketRecoveryTimer = null;
    this.socketRecoveryCandidate = null;
    const socket = this.socket;
    this.socket = null;
    this.pendingAnchorSocket = null;
    if (socket) socket.close();
    this.greeter.setRestEnabled(true);
    if (this.mesh.degree < 2) this.#bootstrap();
  }

  #startLobbySocket({ volunteer = false, succession = false, primary = false } = {}) {
    if (this.stopped || !this.visible()) return;
    if (volunteer && !succession && this.clock.now() < this.anchorRetryAt) return;
    if (this.socket) {
      if (volunteer && this.socket.role !== "anchor") {
        this.pendingAnchorSocket = this.socket;
        this.socket.volunteer();
      }
      return;
    }
    const socket = new LobbySocket({
      api: this.api,
      identity: this.identity,
      suite: this.suite,
      connector: this.connectors.mesh,
      mesh: this.mesh,
      onMessage: (message) => {
        if (message.t === "anchor-wanted" && socket.role === "anchor") {
          const epoch = Math.floor(this.clock.now() / this.greeter.cfg.epochMs);
          this.mesh.publishAnchorCall({ epoch, need: message.need }).catch(() => {});
        }
        if (message.t === "stand-down") {
          this.anchorRetryAt = this.clock.now() + this.cfg.anchorRetryMs;
          this.pendingAnchorSocket = null;
          this.#cancelSocketRecovery(socket);
          this.greeter.setSocketAnchor(false);
          socket.close();
          if (this.socket === socket) this.socket = null;
        }
        if (message.t === "volunteer-accepted") {
          socket.role = "anchor";
          this.pendingAnchorSocket = null;
          this.greeter.setSocketAnchor(true);
          this.#socketProgress(socket);
          if (this.mesh.degree === 0) this.#setState("seed");
        }
      },
      onClose: () => {
        this.#cancelSocketRecovery(socket);
        if (socket.role === "anchor" || this.pendingAnchorSocket === socket) this.greeter.setSocketAnchor(false);
        if (this.pendingAnchorSocket === socket) this.pendingAnchorSocket = null;
        if (this.socket === socket) this.socket = null;
        if (this.bootstrapMode === "socket") this.#activateRestFallback();
      }
    });
    this.socket = socket;
    if (primary || this.mesh.degree === 0) this.#armSocketFallback(socket);
    if (volunteer) this.pendingAnchorSocket = socket;
    socket.connect({ degree: this.mesh.degree, capacity: this.mesh.cfg.maxDegree + this.mesh.cfg.joinerSlack - this.mesh.degree })
      .then((welcome) => {
        if (this.socket !== socket || socket.closed) return socket.close();
        const seedAnchor = this.mesh.degree === 0 && welcome.population <= 1 && welcome.anchorsWanted > 0;
        if (volunteer || seedAnchor || (welcome.anchorsWanted > 0 && this.#ranksIn())) {
          this.pendingAnchorSocket = socket;
          socket.volunteer();
          this.#armSocketFallback(socket);
        } else if (this.mesh.degree > 0) {
          this.anchorRetryAt = this.clock.now() + this.cfg.anchorRetryMs;
          socket.close();
          if (this.socket === socket) this.socket = null;
        } else {
          this.socketJoinAt = this.clock.now();
          socket.join(2);
          this.#armSocketFallback(socket);
        }
      })
      .catch(() => {
        socket.close();
        if (this.socket === socket) {
          this.socket = null;
          if (this.bootstrapMode === "socket") this.#activateRestFallback();
        }
      });
  }

  #onAnchorCall(call) {
    if (this.stopped || !this.visible() || this.mesh.degree < 2 || !this.greeter ||
        call.epoch !== Math.floor(this.clock.now() / this.greeter.cfg.epochMs) ||
        this.socket?.role === "anchor" || this.pendingAnchorSocket) return;
    const ranked = this.greeter.rankCandidates(this.clock.now());
    const mine = ranked.find((candidate) => candidate.id === this.identity.id);
    if (!mine || mine.anchor || mine.rank > this.greeter.cfg.greeters + call.need) return;
    const key = `${call.owner}|${call.epoch}|${call.need}`;
    if (this.successionTimers.has(key)) return;
    const cancel = this.clock.after((mine.rank - 1) * this.cfg.successionRankDelayMs, () => {
      this.successionTimers.delete(key);
      if (this.stopped || !this.visible() || this.mesh.degree < 2 || this.socket?.role === "anchor" ||
          this.pendingAnchorSocket || call.exp <= this.clock.now()) return;
      const current = this.greeter.rankCandidates(this.clock.now()).find((candidate) => candidate.id === this.identity.id);
      if (!current || current.anchor || current.rank > this.greeter.cfg.greeters + call.need) return;
      this.#startLobbySocket({ volunteer: true, succession: true });
    });
    this.successionTimers.set(key, cancel);
  }

  #checkAnchorResignation(now) {
    const socket = this.socket;
    if (!socket || socket.role !== "anchor" || !this.greeter?.shouldStandDown(now)) {
      if (this.anchorResignTimer) this.anchorResignTimer();
      this.anchorResignTimer = null;
      return;
    }
    if (this.anchorResignTimer) return;
    this.anchorResignTimer = this.clock.after(this.cfg.anchorResignGraceMs, () => {
      this.anchorResignTimer = null;
      if (this.socket !== socket || socket.role !== "anchor" || !this.greeter.shouldStandDown(this.clock.now())) return;
      socket.resign();
      this.greeter.setSocketAnchor(false);
      socket.close();
      if (this.socket === socket) this.socket = null;
    });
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
      .map((g) => ({ id: g.id, name: this.name, ruleset: g.ruleset, color: g.color, room: g.room.id, claim: g.room.claim }));
  }

  /**
   * Host a game as a lobby listing. Its seat is claimed through the server room (`room` = {id, claim}),
   * never over the mesh: the lobby only names the room.
   */
  async hostGame({ ruleset, color, room }) {
    const id = this.suite.randomId(6).replace(/[-_]/g, "x").slice(0, 8);
    this.games.set(id, { id, ruleset, color, room });
    await this.mesh.publish(this.#publicListings(), { alive: true });
    return { id };
  }

  async withdraw(id) {
    this.games.delete(id);
    await this.mesh.publish(this.#publicListings(), { alive: this.games.size > 0 });
  }

  /**
   * Try the oldest compatible room listings one after another, claiming each through `joinRoom(listing)`
   * (supplied by the caller). Listings without a room cannot be joined.
   */
  async quickMatch({ ruleset = null, joinRoom = null } = {}) {
    const listings = this.mesh.listings();
    this.#rememberListings(listings);
    const candidates = listings
      .filter((l) => l.owner !== this.identity.id && l.room !== undefined && (!ruleset || l.ruleset === ruleset))
      .sort((a, b) => (this.listingSeenAt.get(a.id) ?? a.exp) - (this.listingSeenAt.get(b.id) ?? b.exp));
    for (const listing of joinRoom ? candidates : []) {
      try {
        return await joinRoom(listing);
      } catch {
        /* taken, closed or unreachable: try the next one */
      }
    }
    throw new Error("none-available");
  }
}
