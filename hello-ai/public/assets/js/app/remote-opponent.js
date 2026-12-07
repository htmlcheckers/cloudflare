import { PROTOCOL_VERSION, parseGameMessage, sanitizeName } from "../net/protocol.js";
import { MoveOutbox } from "./move-outbox.js";
import { sha256Bytes, toB64u } from "../net/crypto-suite.js";

/**
 * A human on the other end of a reliable, ordered channel
 * ({ send(obj), close(), onmessage, onclose }). Implements the game protocol:
 * hello, move (with revision and, at the end of a turn, the position notation),
 * resign, draw, rematch, ping/pong. Every incoming move is validated by the same
 * rules engine as local moves; a bad move or a position mismatch aborts the game.
 *
 * Events (onEvent): hello, draw-offer, draw-declined, rematch-offer,
 * rematch-declined, rematch-agreed, disconnected, reconnected, abandon-available,
 * problem { reason }.
 */
export class RemoteOpponent {
  kind = "remote";

  constructor({
    channel,
    name = "Player",
    onEvent = () => {},
    pingMs = 10000,
    deadMs = 25000,
    graceMs = 60000,
    now = Date.now,
    game = null,
    moveMac = null,
    pushMoves = null,
    getPendingMoves = () => [],
    markDelivered = () => {},
    onMovePending = () => {},
    onSeatHash = () => {},
    scheduler = null
  }) {
    this.channel = channel;
    this.name = sanitizeName(name);
    this.onEvent = onEvent;
    this.pingMs = pingMs;
    this.deadMs = deadMs;
    this.graceMs = graceMs;
    this.now = now;
    this.game = game;
    this.onSeatHash = onSeatHash;
    this.moveMac = moveMac;
    this.peerCaps = new Set();
    this.session = null;
    this.started = false;
    this.queue = [];
    this.peerName = null;
    this.lastSeen = now();
    this.lost = null; // null | "closed" | "timeout"
    this.lostAt = null;
    this.abandonRemaining = graceMs;
    this.selfOffline = false;
    this.drawOffered = false;
    this.rematchOffered = false;
    this.rematchPeer = false;
    this.pingCount = 0;
    this.cancelPing = null;
    this.cancelGrace = null;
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
    if (this.selfOffline) {
      if (this.cancelGrace) {
        this.cancelGrace();
        this.cancelGrace = null;
      }
      if (this.lost && this.lostAt != null) {
        this.abandonRemaining = Math.max(0, this.abandonRemaining - Math.max(0, this.now() - this.lostAt));
      }
      return;
    }
    if (this.lost && this.session && this.session.status === "playing") this.#scheduleGrace();
  }

  setConnectivityOffline(offline) {
    this.setSelfOffline(offline);
  }

  onLocalMove({ from, to }) {
    const state = this.session.state;
    const rev = state.revision;
    const send = (m) => {
      const message = {
        t: "move", from, to, rev: rev - 1,
        n: state.continuationSquare == null ? state.toNotation() : undefined,
        ...(m ? { m } : {})
      };
      this.moveOutbox.sendMove({ rev, from, to, mac: m || "" }, message);
    };
    if (typeof this.moveMac === "function") Promise.resolve(this.moveMac(rev, from, to)).then(send, () => send(""));
    else send("");
  }

  dispose() {
    if (this.cancelPing) this.cancelPing();
    if (this.cancelGrace) this.cancelGrace();
    this.cancelPing = this.cancelGrace = null;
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

  /** The opponent has been silent or gone for a while: claim the win. */
  claimAbandon() {
    return this.lost ? this.session.finish("player", "abandon") : false;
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
      this.lostAt = null;
      this.abandonRemaining = this.graceMs;
      if (this.cancelGrace) this.cancelGrace();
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
    switch (msg.t) {
      case "hello":
        if (msg.v !== PROTOCOL_VERSION || msg.ruleset !== session.ruleset || msg.color === session.humanColor || (this.game && this.game.gameId && msg.gameId && msg.gameId !== this.game.gameId)) {
          return this.#problem("config-mismatch");
        }
        if (typeof msg.seatHash === "string" && msg.seatHash) this.onSeatHash(msg.seatHash);
        this.peerCaps = new Set(msg.caps || []);
        if (this.peerCaps.has("resume") && Number.isInteger(msg.rev)) {
          if (msg.rev > session.state.revision) this.#send({ t: "sync-request", fromRev: session.state.revision });
          else if (msg.rev < session.state.revision) this.#sendSteps(msg.rev);
          else if (msg.notation && msg.notation !== session.state.toNotation()) return this.#problem("desync");
          // The peer holds every move up to its revision, so those moves are delivered.
          this.moveOutbox.acknowledgeThrough(msg.rev);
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
        const result = session.applyOpponentMove(msg.from, msg.to);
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

  async #sendHello() {
    const game = this.game || {};
    let seatHash = game.seatHash;
    if (!seatHash && typeof game.seatSecret === "string" && game.seatSecret.length >= 16) {
      try {
        seatHash = toB64u(await sha256Bytes(game.seatSecret));
      } catch {
        seatHash = undefined;
      }
    }
    const state = this.session.state;
    this.#send({
      t: "hello", v: PROTOCOL_VERSION, name: this.name,
      ruleset: this.session.ruleset, color: this.session.humanColor,
      gameId: game.gameId, rev: state.revision, notation: state.toNotation(),
      seatHash, caps: ["ack", "resume"]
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
    return undefined;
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

  #schedulePing() {
    if (this.cancelPing) this.cancelPing();
    this.cancelPing = this.session.schedule(this.pingMs, () => {
      if (this.now() - this.lastSeen > this.deadMs) return this.#lose("timeout");
      this.#send({ t: "ping", n: ++this.pingCount });
      return this.#schedulePing();
    });
  }

  #lose(kind) {
    if (this.lost) return;
    this.lost = kind;
    this.lostAt = this.now();
    this.abandonRemaining = this.graceMs;
    // A closed channel means P2P delivery has failed: only now is the queued tail written to the server.
    if (kind === "closed") this.moveOutbox.pushPending();
    this.onEvent({ type: "disconnected", kind });
    if (!this.selfOffline && this.session && this.session.status === "playing") this.#scheduleGrace();
  }

  #scheduleGrace() {
    if (this.cancelGrace) this.cancelGrace();
    const delay = this.abandonRemaining;
    this.lostAt = this.now();
    this.cancelGrace = this.session.schedule(delay, () =>
      this.onEvent({ type: "abandon-available" })
    );
  }
}
