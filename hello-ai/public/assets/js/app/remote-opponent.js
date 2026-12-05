import { PROTOCOL_VERSION, parseGameMessage, sanitizeName } from "../net/protocol.js";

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
    now = Date.now
  }) {
    this.channel = channel;
    this.name = sanitizeName(name);
    this.onEvent = onEvent;
    this.pingMs = pingMs;
    this.deadMs = deadMs;
    this.graceMs = graceMs;
    this.now = now;
    this.session = null;
    this.started = false;
    this.queue = [];
    this.peerName = null;
    this.lastSeen = now();
    this.lost = null; // null | "closed" | "timeout"
    this.drawOffered = false;
    this.rematchOffered = false;
    this.rematchPeer = false;
    this.pingCount = 0;
    this.cancelPing = null;
    this.cancelGrace = null;
    channel.onmessage = (raw) => this.#receive(raw);
    channel.onclose = () => this.#lose("closed");
  }

  // --- Opponent port -------------------------------------------------------

  attach(session) {
    this.session = session;
    this.#send({
      t: "hello",
      v: PROTOCOL_VERSION,
      name: this.name,
      ruleset: session.ruleset,
      color: session.humanColor
    });
  }

  onGameStart() {
    this.started = true;
    this.drawOffered = false;
    this.rematchOffered = false;
    this.rematchPeer = false;
    this.lastSeen = this.now();
    this.#schedulePing();
    const pending = this.queue.splice(0);
    pending.forEach((msg) => this.#handle(msg));
  }

  onTurnStart() {}

  onLocalMove({ from, to }) {
    const state = this.session.state;
    this.#send({
      t: "move",
      from,
      to,
      rev: state.revision - 1,
      n: state.continuationSquare == null ? state.toNotation() : undefined
    });
  }

  dispose() {
    if (this.cancelPing) this.cancelPing();
    if (this.cancelGrace) this.cancelGrace();
    this.cancelPing = this.cancelGrace = null;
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
      if (this.cancelGrace) this.cancelGrace();
      this.onEvent({ type: "reconnected" });
    }
    const msg = parseGameMessage(raw);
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
        if (msg.ruleset !== session.ruleset || msg.color === session.humanColor) {
          return this.#problem("config-mismatch");
        }
        this.peerName = msg.name;
        return this.onEvent({ type: "hello", name: msg.name });
      case "move": {
        if (session.status !== "playing") return undefined;
        if (msg.rev !== session.state.revision) return this.#problem("desync");
        const result = session.applyOpponentMove(msg.from, msg.to);
        if (!result.valid) return this.#problem("illegal-move");
        if (msg.n !== undefined && session.state.toNotation() !== msg.n) return this.#problem("desync");
        return undefined;
      }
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

  #checkRematch() {
    if (this.rematchOffered && this.rematchPeer) {
      this.rematchOffered = this.rematchPeer = false;
      this.onEvent({ type: "rematch-agreed" });
    }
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
    this.onEvent({ type: "disconnected", kind });
    if (this.session && this.session.status === "playing") {
      this.cancelGrace = this.session.schedule(this.graceMs, () =>
        this.onEvent({ type: "abandon-available" })
      );
    }
  }
}
