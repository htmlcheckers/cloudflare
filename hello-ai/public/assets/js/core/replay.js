import { GameState } from "./game-state.js";
import { RulesEngine } from "./rules-engine.js";
import { DEFAULT_RULESET, RULESETS } from "./rulesets.js";

const opposite = (color) => (color === "white" ? "black" : "white");

function normalizeStep(step) {
  if (Array.isArray(step)) return { from: step[0], to: step[1] };
  if (step && typeof step === "object") return { from: step.from, to: step.to };
  return null;
}

/**
 * Validate and apply one step onto `state` using `engine`.
 * Mutates `state` only when the step is legal.
 */
export function applyStep(engine, state, step) {
  const move = normalizeStep(step);
  const validation = engine.validateMove(state, move);
  if (!validation.valid) return { ...validation, keepTurn: false };

  const { from, to } = move;
  const piece = state.squares[from];
  const color = piece.color;
  const wasMan = !piece.king;
  const wasKing = Boolean(piece.king);

  let keepTurn = false;
  if (validation.capture) {
    const provisional = state.clone();
    provisional.applyMove({
      from,
      to,
      captures: validation.captures,
      keepTurn: true,
      revision: state.revision
    });
    const crowned = wasMan && provisional.squares[to].king;
    keepTurn = !crowned && engine.getCaptureOptions(provisional, to).length > 0;
  }

  const capturedPieces = validation.captures.map((square) => ({
    square,
    color: state.squares[square].color,
    king: Boolean(state.squares[square].king)
  }));
  const removed =
    RULESETS[engine.ruleset].deferCapturedPieces && keepTurn
      ? []
      : [...new Set([...state.pendingCaptures, ...validation.captures])];

  state.applyMove({
    from,
    to,
    captures: validation.captures,
    keepTurn,
    revision: state.revision
  });

  const promoted = !wasKing && Boolean(state.squares[to].king);
  return {
    valid: true,
    captures: validation.captures,
    capture: validation.capture,
    keepTurn,
    promoted,
    color,
    capturedPieces,
    removed
  };
}

/**
 * Return `{ winnerColor, reason }` if the position is over by no pieces or
 * no legal moves, or `null` while play continues.
 */
export function evaluateOutcome(engine, state) {
  const material = state.getMaterial();
  const count = (color) => material[color].men + material[color].kings;
  if (count("white") === 0) return { winnerColor: "black", reason: "pieces" };
  if (count("black") === 0) return { winnerColor: "white", reason: "pieces" };
  if (!engine.hasLegalMoves(state, state.turn)) {
    return { winnerColor: opposite(state.turn), reason: "no-moves" };
  }
  return null;
}

/** Longest game the server accepts. Reaching it ends the game as a draw (`reason: "limit"`). */
export const MAX_GAME_STEPS = 1000;

/** `{ winnerColor: null, reason: "limit" }` once `stepCount` reaches MAX_GAME_STEPS, else null. */
export function stepLimitOutcome(stepCount) {
  return stepCount >= MAX_GAME_STEPS ? { winnerColor: null, reason: "limit" } : null;
}

/**
 * Replay a full step log `[[from, to], ...]` from the initial position of
 * `ruleset`. Throws if any step is malformed, illegal, or follows game over.
 */
export function replay(ruleset = DEFAULT_RULESET, log = []) {
  if (!Array.isArray(log)) throw new TypeError("log must be an array");
  const engine = new RulesEngine(ruleset);
  const state = GameState.initial(ruleset);
  const captured = { white: 0, black: 0 };
  const history = [];
  let turnsPlayed = 0;
  let outcome = null;

  for (let i = 0; i < log.length; i++) {
    if (outcome) {
      throw new Error(`Cannot replay step ${i}: game is already over`);
    }
    const move = normalizeStep(log[i]);
    const result = applyStep(engine, state, move);
    if (!result.valid) {
      throw new Error(`Illegal move at step ${i}: ${result.error}`);
    }
    captured[result.color] += result.captures.length;
    if (!result.keepTurn) {
      turnsPlayed += 1;
      outcome = evaluateOutcome(engine, state);
    }
    if (!outcome) outcome = stepLimitOutcome(i + 1);
    history.push({
      color: result.color,
      from: move.from,
      to: move.to,
      captures: result.captures.length,
      promoted: result.promoted,
      keepTurn: result.keepTurn,
      capturedPieces: result.capturedPieces,
      pendingCaptures: state.pendingCaptures.slice(),
      turnCompleted: !result.keepTurn,
      capturedByColor: { ...captured }
    });
  }

  return { state, captured, history, turnsPlayed, outcome };
}
