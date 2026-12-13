import { GameState } from "../core/game-state.js";
import { applyStep, evaluateOutcome as evaluateStateOutcome, replay, stepLimitOutcome } from "../core/replay.js";
import { RulesEngine } from "../core/rules-engine.js";
import {
  DEFAULT_RULESET,
  isRuleset,
  toSquareNumber
} from "../core/rulesets.js";
import { chooseMove, isDifficulty } from "../core/ai/index.js";
import { ComputerOpponent } from "./opponent.js";

/**
 * Events emitted on the bus (all payloads are plain data):
 *
 *  game:configured { changed: string[], ruleset, difficulty, humanColor }
 *  game:started    { snapshot, resumed?, moves? }  moves: replayed log when resumed
 *  game:move       { by, color, from, to, captures, capturedPieces, removed,
 *                    pendingCaptures, promoted, turnCompleted, totals,
 *                    capturedByColor, revision }
 *  game:turn       { turn, color, continuing, revision }
 *  game:frozen     { reason }  a sync conflict stopped move intake (see freeze)
 *  game:stopped   {}  the game was abandoned by the player and the session is back to idle
 *  game:over       { winner, winnerColor, reason, resumed? }
 *                    winner is null for a draw or an aborted game;
 *                    resumed is true when restore() re-opens an already finished game;
 *                    reason: pieces | no-moves | resign | abandon | draw | limit | desync | illegal-move
 *
 * `by` / `turn` / `winner` are roles ("player" | "computer"), never CSS classes.
 */

const timeoutScheduler = {
  after(ms, callback) {
    const id = setTimeout(callback, ms);
    return () => clearTimeout(id);
  }
};

const opposite = (color) => (color === "white" ? "black" : "white");

/**
 * Owns the game: state, turn order, history, outcome and the computer player.
 * Contains no DOM code. The UI sends intents (tryMove) and listens to events.
 */
export class GameSession {
  #legalCache = null;
  #pending = new Set();

  constructor({
    bus,
    storage,
    scheduler = timeoutScheduler,
    rng = Math.random,
    historyLimit = 24,
    checkpoint = null
  }) {
    this.bus = bus;
    this.storage = storage;
    this.scheduler = scheduler;
    this.rng = rng;
    this.historyLimit = historyLimit;
    this.checkpoint = typeof checkpoint === "function" ? checkpoint : null;

    const savedRuleset = storage ? storage.get("ruleset") : null;
    const savedDifficulty = storage ? storage.get("difficulty") : null;
    this.ruleset = isRuleset(savedRuleset) ? savedRuleset : DEFAULT_RULESET;
    this.difficulty = isDifficulty(savedDifficulty) ? savedDifficulty : "easy";
    this.humanColor = "white";
    this.opponent = new ComputerOpponent();
    this.engine = new RulesEngine(this.ruleset);
    this.state = GameState.empty(this.ruleset);
    this.status = "idle"; // idle | playing | over
    this.#reset();
  }

  #reset() {
    this.captured = { white: 0, black: 0 }; // pieces captured BY each colour
    this.history = [];
    this.log = [];
    this.macs = [];
    this.turnsPlayed = 0;
    this.frozen = null; // reason string once a sync conflict froze the game
    this.#legalCache = null;
  }

  /** "computer" or "remote": who plays the other side. */
  get opponentKind() {
    return this.opponent.kind;
  }

  get computerColor() {
    return opposite(this.humanColor);
  }

  roleOf(color) {
    if (color == null) return null; // draw or aborted game: nobody won
    return color === this.humanColor ? "player" : "computer";
  }

  isHumanTurn() {
    return this.status === "playing" && !this.frozen && this.state.turn === this.humanColor;
  }

  configure({ ruleset, difficulty, humanColor, opponent } = {}) {
    const changed = [];
    if (ruleset !== undefined && ruleset !== this.ruleset) {
      if (!isRuleset(ruleset)) throw new RangeError(`Unsupported ruleset: ${ruleset}`);
      if (this.status === "playing") throw new Error("Cannot change the ruleset during a game");
      this.ruleset = ruleset;
      this.engine = new RulesEngine(ruleset);
      this.state = GameState.empty(ruleset);
      this.#reset();
      if (this.storage) this.storage.set("ruleset", ruleset);
      changed.push("ruleset");
    }
    if (difficulty !== undefined && difficulty !== this.difficulty) {
      if (!isDifficulty(difficulty)) throw new RangeError(`Unsupported difficulty: ${difficulty}`);
      this.difficulty = difficulty;
      if (this.storage) this.storage.set("difficulty", difficulty);
      changed.push("difficulty");
    }
    if (humanColor !== undefined && humanColor !== this.humanColor) {
      if (humanColor !== "white" && humanColor !== "black") {
        throw new RangeError(`Unsupported player color: ${humanColor}`);
      }
      if (this.status === "playing") throw new Error("Cannot change colour during a game");
      this.humanColor = humanColor;
      changed.push("humanColor");
    }
    if (opponent !== undefined && opponent !== this.opponent) {
      if (this.status === "playing") throw new Error("Cannot change the opponent during a game");
      this.opponent.dispose();
      this.opponent = opponent;
      changed.push("opponent");
    }
    if (changed.length > 0) {
      if (changed.includes("opponent") && this.opponent.attach) this.opponent.attach(this);
      this.bus.emit("game:configured", {
        changed,
        ruleset: this.ruleset,
        difficulty: this.difficulty,
        humanColor: this.humanColor,
        opponentKind: this.opponent.kind
      });
    }
  }

  replaceOpponent(opponent) {
    if (!opponent || typeof opponent !== "object") throw new TypeError("opponent is required");
    if (opponent === this.opponent) return false;
    const previous = this.opponent;
    this.opponent = opponent;
    if (this.opponent.attach) this.opponent.attach(this);
    if (previous && previous.dispose) previous.dispose();
    if (this.status === "playing" && this.opponent.onGameStart) this.opponent.onGameStart(this);
    this.bus.emit("game:configured", {
      changed: ["opponent"],
      ruleset: this.ruleset,
      difficulty: this.difficulty,
      humanColor: this.humanColor,
      opponentKind: this.opponent.kind
    });
    return true;
  }

  start() {
    this.#cancelTimers();
    this.state = GameState.initial(this.ruleset);
    this.status = "playing";
    this.#reset();
    this.bus.emit("game:started", { snapshot: this.snapshot() });
    this.bus.emit("game:turn", this.#turnPayload(false));
    if (this.opponent.onGameStart) this.opponent.onGameStart(this);
    this.#scheduleOpponent(false);
  }

  /**
   * Silently rebuild a position from a move log and notify listeners that the
   * game resumed rather than starting fresh.
   */
  restore({
    ruleset = this.ruleset,
    humanColor = this.humanColor,
    log = [],
    macs = [],
    opponent,
    difficulty
  } = {}) {
    if (!isRuleset(ruleset)) throw new RangeError(`Unsupported ruleset: ${ruleset}`);
    if (humanColor !== "white" && humanColor !== "black") {
      throw new RangeError(`Unsupported player color: ${humanColor}`);
    }
    if (difficulty !== undefined && !isDifficulty(difficulty)) {
      throw new RangeError(`Unsupported difficulty: ${difficulty}`);
    }
    if (!Array.isArray(log)) throw new TypeError("log must be an array");
    if (macs != null && !Array.isArray(macs)) throw new TypeError("macs must be an array");

    const replayed = replay(ruleset, log);
    this.#cancelTimers();
    this.frozen = null;
    if (difficulty !== undefined) this.difficulty = difficulty;
    if (opponent !== undefined && opponent !== this.opponent) {
      this.opponent.dispose();
      this.opponent = opponent;
      if (this.opponent.attach) this.opponent.attach(this);
    }

    this.ruleset = ruleset;
    this.engine = new RulesEngine(ruleset);
    this.humanColor = humanColor;
    this.#load(replayed, log, macs);

    if (replayed.outcome) {
      this.status = "over";
      this.bus.emit("game:started", { snapshot: this.snapshot(), resumed: true, moves: replayed.history });
      this.bus.emit("game:over", {
        winner: this.roleOf(replayed.outcome.winnerColor),
        winnerColor: replayed.outcome.winnerColor,
        reason: replayed.outcome.reason,
        resumed: true
      });
      return;
    }

    this.status = "playing";
    const continuing = this.state.continuationSquare != null;
    this.bus.emit("game:started", { snapshot: this.snapshot(), resumed: true, moves: replayed.history });
    this.bus.emit("game:turn", this.#turnPayload(continuing));
    if (this.opponent.onGameStart) this.opponent.onGameStart(this);
    this.#scheduleOpponent(continuing);
  }

  /**
   * Can the player take back their last turn? Only against the computer on easy, while the game runs.
   * The position is rolled back to the start of the player's most recent turn (computer reply included).
   */
  canUndo() {
    return this.status === "playing" && !this.frozen && this.opponentKind === "computer" &&
      this.difficulty === "easy" && this.#undoCut() >= 0;
  }

  undo() {
    if (!this.canUndo()) return false;
    const cut = this.#undoCut();
    const log = this.log.slice(0, cut);
    this.#cancelTimers();
    const replayed = replay(this.ruleset, log);
    this.#load(replayed, log, this.macs.slice(0, cut));
    if (this.checkpoint) this.checkpoint({ by: "undo", snapshot: this.snapshot() });
    this.bus.emit("game:undone", { snapshot: this.snapshot(), moves: replayed.history });
    this.bus.emit("game:turn", this.#turnPayload(false));
    return true;
  }

  /** A move the strongest level would play now, as {from, to}, or null when it is not the player's turn. */
  suggestMove() {
    if (!this.isHumanTurn()) return null;
    const move = chooseMove(this.engine, this.state, "hard", this.rng);
    return move ? { from: move.from, to: move.to } : null;
  }

  /** Legal moves of the side to move: Map<from, [{to, captures, capture}]>. */
  getLegalMoves() {
    if (this.status !== "playing") return new Map();
    const cache = this.#legalCache;
    if (cache && cache.revision === this.state.revision && cache.turn === this.state.turn) {
      return cache.moves;
    }
    const moves = this.engine.getAllLegalMoves(this.state, this.state.turn);
    this.#legalCache = { revision: this.state.revision, turn: this.state.turn, moves };
    return moves;
  }

  getMovesFrom(from) {
    return this.getLegalMoves().get(from) || [];
  }

  /** Squares whose pieces must capture this turn. */
  getForcedCaptureSquares() {
    const squares = [];
    this.getLegalMoves().forEach((moves, from) => {
      if (moves.some((move) => move.capture)) squares.push(from);
    });
    return squares;
  }

  /** Human intent. Returns { valid, error?, keepTurn? }. */
  tryMove(from, to, mac = "") {
    if (!this.isHumanTurn()) return { valid: false, error: "It is not the player's turn" };
    return this.#applyMove(from, to, "player", mac);
  }

  /** Move chosen by the opponent (computer or remote). Returns { valid, error? }. */
  applyOpponentMove(from, to, mac = "") {
    if (this.frozen) return { valid: false, error: "The game is frozen" };
    if (this.status !== "playing" || this.state.turn === this.humanColor) {
      return { valid: false, error: "It is not the opponent's turn" };
    }
    return this.#applyMove(from, to, "computer", mac);
  }

  /**
   * Stop accepting moves after a sync conflict (RESUMABLE_GAMES_PLAN §7). Nothing is
   * overwritten or sent; the player can still resign. Returns false if not applied.
   */
  freeze(reason) {
    if (this.status !== "playing" || this.frozen) return false;
    this.frozen = reason;
    this.#cancelTimers();
    this.bus.emit("game:frozen", { reason });
    return true;
  }

  /** Tracked timer for opponents; cancelled when the game ends or restarts. */
  schedule(ms, callback) {
    const handle = { cancel: null };
    handle.cancel = this.scheduler.after(ms, () => {
      this.#pending.delete(handle);
      callback();
    });
    this.#pending.add(handle);
    return () => {
      handle.cancel();
      this.#pending.delete(handle);
    };
  }

  /** Re-check "no pieces / no legal moves" (used when an opponent has nothing to play). */
  evaluateOutcome() {
    return this.status === "playing" && this.#checkGameOver();
  }

  /**
   * End the game from outside the rules: resign, draw, abandon, desync.
   * winner: "player" | "computer" | null (draw or aborted).
   */
  finish(winner, reason) {
    if (this.status !== "playing") return false;
    const winnerColor =
      winner === "player" ? this.humanColor : winner === "computer" ? this.computerColor : null;
    this.status = "over";
    this.#cancelTimers();
    this.bus.emit("game:over", { winner: winner || null, winnerColor, reason });
    return true;
  }

  snapshot() {
    const material = this.state.getMaterial();
    const humanColor = this.humanColor;
    const computerColor = this.computerColor;
    return {
      ruleset: this.ruleset,
      difficulty: this.difficulty,
      status: this.status,
      opponentKind: this.opponent.kind,
      humanColor,
      turn: this.roleOf(this.state.turn),
      turnColor: this.state.turn,
      turnsPlayed: this.turnsPlayed,
      moveNumber: this.turnsPlayed + 1,
      captureScore: {
        player: this.captured[humanColor],
        computer: this.captured[computerColor]
      },
      material: {
        player: material[humanColor],
        computer: material[computerColor]
      },
      history: this.history.slice(-this.historyLimit).map((entry) => ({
        by: entry.by,
        from: toSquareNumber(entry.from, this.ruleset),
        to: toSquareNumber(entry.to, this.ruleset),
        captures: entry.captures,
        promoted: entry.promoted
      })),
      log: this.log.map(([from, to]) => [from, to]),
      macs: this.macs.slice(),
      notation: this.state.toNotation(),
      revision: this.state.revision,
      rev: this.state.revision
    };
  }

  /** Abandons the current game without an outcome and returns the session to idle (in place restart). */
  stop() {
    this.#cancelTimers();
    this.state = GameState.empty(this.ruleset);
    this.status = "idle";
    this.#reset();
    this.bus.emit("game:stopped", {});
  }

  dispose() {
    this.#cancelTimers();
    this.opponent.dispose();
  }

  // --- internals ---------------------------------------------------------

  #turnPayload(continuing) {
    return {
      turn: this.roleOf(this.state.turn),
      color: this.state.turn,
      continuing,
      revision: this.state.revision
    };
  }

  /** Adopts a replayed position and its log. */
  #load(replayed, log, macs) {
    this.state = replayed.state;
    this.captured = { ...replayed.captured };
    this.turnsPlayed = replayed.turnsPlayed;
    this.#legalCache = null;
    this.log = log.map((step) => (Array.isArray(step) ? [step[0], step[1]] : [step.from, step.to]));
    this.macs = this.log.map((_, index) => (macs && typeof macs[index] === "string" ? macs[index] : ""));
    this.history = replayed.history.slice(-this.historyLimit).map((entry) => ({
      by: this.roleOf(entry.color),
      from: entry.from,
      to: entry.to,
      captures: entry.captures,
      promoted: entry.promoted
    }));
  }

  /** Log length of the start of the player's most recent turn before the current position, or -1. */
  #undoCut() {
    for (let length = this.log.length - 1; length >= 0; length -= 1) {
      const { state } = replay(this.ruleset, this.log.slice(0, length));
      if (state.turn === this.humanColor && state.continuationSquare == null) return length;
    }
    return -1;
  }

  #applyMove(from, to, by, mac = "") {
    const result = applyStep(this.engine, this.state, { from, to });
    if (!result.valid) return result;

    const { color, captures, capture, keepTurn, promoted, capturedPieces, removed } = result;
    const stepMac = typeof mac === "string" ? mac : "";
    this.captured[color] += captures.length;
    if (!keepTurn) this.turnsPlayed += 1;
    this.log.push([from, to]);
    this.macs.push(stepMac);
    this.history.push({ by, from, to, captures: captures.length, promoted });
    if (this.history.length > this.historyLimit * 2) {
      this.history.splice(0, this.history.length - this.historyLimit);
    }
    this.#legalCache = null;

    if (this.checkpoint) {
      this.checkpoint({
        by,
        color,
        from,
        to,
        mac: stepMac,
        rev: this.state.revision,
        keepTurn,
        promoted,
        captures: captures.slice(),
        snapshot: this.snapshot()
      });
    }

    if (by === "player") this.opponent.onLocalMove({ from, to });

    this.bus.emit("game:move", {
      by,
      color,
      from,
      to,
      captures: captures.slice(),
      capturedPieces,
      removed,
      pendingCaptures: this.state.pendingCaptures.slice(),
      promoted,
      turnCompleted: !keepTurn,
      totals: {
        player: this.captured[this.humanColor],
        computer: this.captured[this.computerColor]
      },
      capturedByColor: { ...this.captured },
      revision: this.state.revision
    });

    if (this.#checkGameOver(keepTurn)) {
      return { valid: true, captures, capture, keepTurn };
    }
    this.bus.emit("game:turn", this.#turnPayload(keepTurn));
    this.#scheduleOpponent(keepTurn);
    return { valid: true, captures, capture, keepTurn };
  }

  #checkGameOver(continuing) {
    const outcome =
      (continuing ? null : evaluateStateOutcome(this.engine, this.state)) ?? stepLimitOutcome(this.log.length);
    if (!outcome) return false;

    this.status = "over";
    this.#cancelTimers();
    this.bus.emit("game:over", {
      winner: this.roleOf(outcome.winnerColor),
      winnerColor: outcome.winnerColor,
      reason: outcome.reason
    });
    return true;
  }

  #scheduleOpponent(continuing) {
    if (this.status !== "playing" || this.state.turn === this.humanColor) return;
    this.opponent.onTurnStart(this, continuing);
  }

  #cancelTimers() {
    this.#pending.forEach((handle) => handle.cancel());
    this.#pending.clear();
  }
}
