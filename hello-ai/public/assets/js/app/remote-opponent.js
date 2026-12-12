import { PROTOCOL_VERSION, parseGameMessage, sanitizeName } from "../net/protocol.js";
import { MoveOutbox } from "./move-outbox.js";

/**
 * A short digest of the first `length` log entries, sent in hello so both sides can
 * tell whether their histories match (REVIEW §2.8). FNV-1a: it catches honest
 * divergence, not a deliberate forgery; moves are already checked by the rules engine.
 */
function logDigest(log, length) {
  const text = JSON.stringify(log.slice(0, length));
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16);
}

/**
 * A human on the other end of a reliable, ordered channel
 * ({ send(obj), close(), onmessage, onclose }). Implements the game protocol:
 * hello, move (with revision and, at the end of a turn, the position notation),
 * resign, draw, rematch, ping/pong. Every incoming move is validated by the same
 * rules engine as local moves; a bad move or a position mismatch aborts the game.
 *
 * Events (onEvent): hello, draw-offer, draw-declined, rematch-offer,
 * rematch-declined, rematch-agreed, disconnected, reconnected, problem { reason }.
 */
export class RemoteOpponent {
  kind = "remote";
  #pendingPeerHello = null;
  #sendChain = Promise.resolve();

  constructor({
    channel,
    name = "Player",
    onEvent = () => {},
    pingMs = 10000,
    deadMs = 15000,
    probeMs = 3000,
    now = Date.now,
    game = null,
    moveMac = null,
    pushMoves = null,
    getPendingMoves = () => [],
    markDelivered = () => {},
    onMovePending = () => {},
    scheduler = null
  }) {
    this.channel = channel;
    this.name = sanitizeName(name);
    this.onEvent = onEvent;
    this.pingMs = pingMs;
    this.deadMs = deadMs;
    this.probeMs = probeMs;
    this.now = now;
    this.game = game;
    this.moveMac = moveMac;
    this.peerCaps = new Set();
    this.session = null;
    this.started = false;
    this.queue = [];
    this.peerName = null;
    this.lastSeen = now();
    this.lost = null; // null | "closed" | "timeout"
    this.selfOffline = false;
    this.drawOffered = false;
    this.rematchOffered = false;
    this.rematchPeer = false;
    this.pingCount = 0;
    this.cancelPing = null;
    this.cancelProbe = null;
    this.moveOutbox = new MoveOutbox({
      send: (message) => this.channel.send(message),
      push: pushMoves,
      pending: getPendingMoves,
      delivered: markDelivered,
      onPending: onMovePending,
      schedule: scheduler || ((ms, fn) => {
        const id = setTimeout(fn, ms);
        return () => clearTimeout(id);
      })
    });
    channel.onmessage = (raw) => this.#receive(raw);
    channel.onclose = () => this.#lose("closed");
  }

  // --- Opponent port -------------------------------------------------------

  attach(session) {
    this.session = session;
  }

  onGameStart() {
    this.started = true;
    this.drawOffered = false;
    this.rematchOffered = false;
    this.rematchPeer = false;
    this.lastSeen = this.now();
    this.#sendHello();
    this.#schedulePing();
    const pending = this.queue.splice(0);
    pending.forEach((msg) => this.#handle(msg));
  }

  onTurnStart() {}

  /** Resend unacknowledged moves over the channel; the server is written only if a send fails. */
  flushOutbox() {
    return this.moveOutbox.flush();
  }

  setSelfOffline(offline) {
    this.selfOffline = Boolean(offline);
  }

  /** True while the peer channel is still open and can carry moves. */
  isChannelOpen() {
    return this.channel.readyState === "open";
  }

  setConnectivityOffline(offline) {
    this.setSelfOffline(offline);
  }

  onLocalMove({ from, to }) {
    const state = this.session.state;
    const rev = state.revision;
    const notation = state.continuationSquare == null ? state.toNotation() : undefined;
    this.#sendChain = this.#sendChain.then(async () => {
      let moveMac = "";
      try {
        if (typeof this.moveMac === "function") moveMac = await this.moveMac(rev, from, to) || "";
      } catch { /* send without a MAC; server fallback can still reconcile */ }
      const message = { t: "move", from, to, rev: rev - 1, n: notation, ...(moveMac ? { m: moveMac } : {}) };
      this.moveOutbox.sendMove({ rev, from, to, mac: moveMac }, message);
    }).catch(() => {});
  }

  dispose() {
    if (this.cancelPing) this.cancelPing();
    this.cancelPing = null;
    if (this.cancelProbe) this.cancelProbe();
    this.cancelProbe = null;
    this.moveOutbox.close();
    this.channel.onmessage = null;
    this.channel.onclose = null;
    try {
      this.channel.close();
    } catch {
      /* already closed */
    }
  }

  // --- local actions -------------------------------------------------------

  resign() {
    this.#send({ t: "resign" });
    this.session.finish("computer", "resign");
  }

  offerDraw() {
    this.drawOffered = true;
    this.#send({ t: "draw", action: "offer" });
  }

  answerDraw(accept) {
    this.#send({ t: "draw", action: accept ? "accept" : "decline" });
    if (accept) this.session.finish(null, "draw");
  }

  offerRematch() {
    this.rematchOffered = true;
    this.#send({ t: "rematch", action: "offer" });
    this.#checkRematch();
  }

  answerRematch(accept) {
    this.#send({ t: "rematch", action: accept ? "accept" : "decline" });
    if (accept) {
      this.rematchOffered = true;
      this.#checkRematch();
    }
  }

  sendRematchReady({ seatHash, gameId } = {}) {
    this.#send({ t: "rematch", action: "ready", seatHash, ...(gameId ? { gameId } : {}) });
  }

  sendRematchStart(gameId) {
    this.#send({ t: "rematch", action: "start", gameId });
  }

  // --- internals -----------------------------------------------------------

  #send(message) {
    try {
      this.channel.send(message);
    } catch {
      this.#lose("closed");
    }
  }

  #receive(raw) {
    this.lastSeen = this.now();
    if (this.lost === "timeout") {
      this.lost = null;
      this.onEvent({ type: "reconnected" });
    }
    const msg = parseGameMessage(raw);
    if (msg && msg.t === "unknown") return undefined;
    if (!msg) return this.#problem("bad-message");
    if (msg.t === "ping") return this.#send({ t: "pong", n: msg.n });
    if (msg.t === "pong") return undefined;
    if (!this.started) {
      this.queue.push(msg);
      return undefined;
    }
    return this.#handle(msg);
  }

  #handle(msg) {
    const session = this.session;
    // A frozen game (sync conflict, RESUMABLE_GAMES_PLAN §7) takes no more moves from either path.
    if (session.frozen && (msg.t === "move" || msg.t === "steps")) return undefined;
    switch (msg.t) {
      case "hello":
        if (msg.v !== PROTOCOL_VERSION || msg.ruleset !== session.ruleset || msg.color === session.humanColor || (this.game && this.game.gameId && msg.gameId && msg.gameId !== this.game.gameId)) {
          return this.#problem("config-mismatch");
        }
        this.peerCaps = new Set(msg.caps || []);
        if (this.peerCaps.has("resume") && Number.isInteger(msg.rev)) {
          if (msg.rev > session.state.revision) this.#send({ t: "sync-request", fromRev: session.state.revision });
          else if (msg.rev < session.state.revision) this.#sendSteps(msg.rev);
          else if (msg.notation && msg.notation !== session.state.toNotation()) return this.#problem("desync");
          // The peer's moves are delivered once its log is known to match ours (see #checkPeerHello).
          this.#pendingPeerHello = { rev: msg.rev, digest: msg.digest };
          if (!this.#checkPeerHello()) return undefined;
        }
        this.peerName = msg.name;
        return this.onEvent({ type: "hello", name: msg.name });
      case "move": {
        if (session.status !== "playing") return undefined;
        if (msg.rev < session.state.revision) {
          const previous = session.log[msg.rev];
          if (previous && previous[0] === msg.from && previous[1] === msg.to) {
            if (this.peerCaps.has("ack")) this.#send({ t: "ack", rev: msg.rev + 1 });
            return undefined;
          }
          return this.#problem("desync");
        }
        if (msg.rev !== session.state.revision) return this.#problem("desync");
        const result = session.applyOpponentMove(msg.from, msg.to, msg.m || "");
        if (!result.valid) return this.#problem("illegal-move");
        if (msg.n !== undefined && session.state.toNotation() !== msg.n) return this.#problem("desync");
        if (this.peerCaps.has("ack")) this.#send({ t: "ack", rev: msg.rev + 1 });
        return undefined;
      }
      case "ack":
        // The peer holds every move up to msg.rev. This also clears moves that were
        // only in storage, such as a pending tail re-sent after a reload.
        this.moveOutbox.acknowledgeThrough(msg.rev);
        return undefined;
      case "sync-request":
        return this.#sendSteps(msg.fromRev);
      case "steps":
        return this.#applySteps(msg);
      case "resign":
        return void (session.finish("player", "resign"), this.onEvent({ type: "resign" }));
      case "draw":
        if (msg.action === "offer") {
          if (this.drawOffered) return void session.finish(null, "draw");
          return this.onEvent({ type: "draw-offer" });
        }
        if (msg.action === "accept") return this.drawOffered ? void session.finish(null, "draw") : undefined;
        this.drawOffered = false;
        return this.onEvent({ type: "draw-declined" });
      case "rematch":
        if (msg.action === "ready") return this.onEvent({ type: "rematch-ready", seatHash: msg.seatHash, gameId: msg.gameId });
        if (msg.action === "start") return this.onEvent({ type: "rematch-start", gameId: msg.gameId });
        if (msg.action === "offer" || msg.action === "accept") {
          this.rematchPeer = true;
          if (msg.action === "offer") this.onEvent({ type: "rematch-offer" });
          return this.#checkRematch();
        }
        this.rematchOffered = false;
        return this.onEvent({ type: "rematch-declined" });
      default:
        return undefined;
    }
  }

  #sendHello() {
    const game = this.game || {};
    const state = this.session.state;
    this.#send({
      t: "hello", v: PROTOCOL_VERSION, name: this.name,
      ruleset: this.session.ruleset, color: this.session.humanColor,
      gameId: game.gameId, rev: state.revision, notation: state.toNotation(),
      digest: logDigest(this.session.log, state.revision),
      caps: ["ack", "resume"]
    });
  }

  #checkRematch() {
    if (this.rematchOffered && this.rematchPeer) {
      this.rematchOffered = this.rematchPeer = false;
      this.onEvent({ type: "rematch-agreed" });
    }
  }

  #applySteps(msg) {
    const session = this.session;
    if (msg.fromRev > session.state.revision || msg.fromRev + msg.steps.length < session.state.revision) return this.#problem("desync");
    for (let i = 0; i < msg.steps.length; i++) {
      const rev = msg.fromRev + i;
      const step = msg.steps[i];
      if (rev < session.state.revision) {
        const previous = session.log[rev];
        if (!previous || previous[0] !== step.from || previous[1] !== step.to) return this.#problem("desync");
        continue;
      }
      const result = session.applyOpponentMove(step.from, step.to, step.m || "");
      if (!result.valid) return this.#problem("illegal-move");
    }
    if (msg.more) this.#send({ t: "sync-request", fromRev: session.state.revision });
    else if (this.peerCaps.has("ack") && msg.steps.length) this.#send({ t: "ack", rev: session.state.revision });
    this.#checkPeerHello();
    return undefined;
  }

  /**
   * Acknowledges the peer's hello revision once our log reaches it and its digest matches
   * (REVIEW §2.8). A peer ahead of us is checked after the sync steps arrive. Returns false
   * after reporting a desync.
   */
  #checkPeerHello() {
    const pending = this.#pendingPeerHello;
    if (!pending || this.session.state.revision < pending.rev) return true;
    this.#pendingPeerHello = null;
    if (pending.digest !== undefined && pending.digest !== logDigest(this.session.log, pending.rev)) {
      this.#problem("desync");
      return false;
    }
    this.moveOutbox.acknowledgeThrough(pending.rev);
    return true;
  }

  #sendSteps(fromRev) {
    const session = this.session;
    return this.#send({
      t: "steps", fromRev,
      steps: session.log.slice(fromRev, fromRev + 200).map(([from, to], i) => ({ from, to, m: session.macs[fromRev + i] || "" })),
      more: fromRev + 200 < session.log.length
    });
  }

  #problem(reason) {
    this.onEvent({ type: "problem", reason });
    if (this.session) this.session.finish(null, reason);
  }

  /**
   * Checks the channel right away, e.g. after a phone wakes or the tab becomes visible again (REVIEW §2.3).
   * Sends a ping; if nothing arrives within probeMs the link is declared lost without waiting for deadMs.
   */
  probe() {
    if (!this.started || this.lost) return;
    const sentAt = this.now();
    this.#send({ t: "ping", n: ++this.pingCount });
    if (this.cancelProbe) this.cancelProbe();
    this.cancelProbe = this.session.schedule(this.probeMs, () => {
      this.cancelProbe = null;
      if (this.lastSeen < sentAt) this.#lose("timeout");
    });
  }

  #schedulePing() {
    if (this.cancelPing) this.cancelPing();
    this.cancelPing = this.session.schedule(this.pingMs, () => {
      if (this.now() - this.lastSeen > this.deadMs) return this.#lose("timeout");
      this.#send({ t: "ping", n: ++this.pingCount });
      return this.#schedulePing();
    });
  }

  #lose(kind) {
    // A ping timeout may be followed by the channel actually closing (REVIEW §2.4).
    // That upgrade must still push the queued tail, so it is not dropped as a duplicate.
    const upgrade = this.lost === "timeout" && kind === "closed";
    if (this.lost && !upgrade) return;
    this.lost = kind;
    // A closed channel means P2P delivery has failed: only now is the queued tail written to the server.
    if (kind === "closed") this.moveOutbox.pushPending();
    // The timeout already announced the loss; the upgrade adds no new event for the UI.
    if (!upgrade) this.onEvent({ type: "disconnected", kind });
  }
}
