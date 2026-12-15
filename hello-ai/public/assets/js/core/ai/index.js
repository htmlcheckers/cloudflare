import { scoreMove } from "./heuristics.js";
import { applyStep } from "../replay.js";
import { lookupOneVsOne } from "./tablebase.js";
import { findProvenWinningMove } from "./proof-number.js";

export const DIFFICULTIES = Object.freeze(["easy", "medium", "hard", "extreme"]);

export function isDifficulty(value) {
  return DIFFICULTIES.includes(value);
}

/** Probability that the computer plays a random legal move instead of the best one. */
const RANDOM_MOVE_CHANCE = Object.freeze({ easy: 1, medium: 0.35, hard: 0, extreme: 0 });

/** [minimum, spread] of the computer's simulated thinking time in ms. */
const THINK_TIME = Object.freeze({
  easy: [1800, 2000],
  medium: [1200, 1300],
  hard: [550, 700],
  extreme: [800, 900]
});

function simulateMove(engine, state, move) {
  const simulation = state.clone();
  const result = applyStep(engine, simulation, move);
  if (!result.valid) throw new Error(`AI search generated an invalid move: ${result.error}`);
  return simulation;
}

function getCandidates(engine, state) {
  const candidates = [];
  engine.getAllLegalMoves(state, state.turn).forEach((moves, from) => {
    moves.forEach((move) => candidates.push({ from, ...move }));
  });
  return candidates;
}

const SEARCH_NODE_LIMIT = 30000;
const SEARCH_TOTAL_NODE_LIMIT = 120000;
const SEARCH_MAX_DEPTH = 8;
const MAX_TRANSPOSITION_ENTRIES = 30000;
const MATE_SCORE = 30000;
const SEARCH_LIMIT_REACHED = Symbol("search limit reached");

function evaluatePosition(engine, state, perspective, ownMoves) {
  const size = Math.sqrt(state.squares.length);
  const center = (size - 1) / 2;
  const opponent = perspective === "white" ? "black" : "white";
  let score = 0;

  state.squares.forEach((piece, index) => {
    if (!piece) return;
    const row = Math.floor(index / size);
    const column = index % size;
    const forwardProgress = piece.color === "white" ? size - 1 - row : row;
    const centerDistance = Math.abs(column - center) + Math.abs(row - center);
    const pieceScore = piece.king
      ? 180 + (size - centerDistance) * 2
      : 100 + forwardProgress * 3 - centerDistance;
    score += piece.color === perspective ? pieceScore : -pieceScore;
  });

  let opponentMoveCount = 0;
  let largestCaptureThreat = 0;
  engine.getAllLegalMoves(state, opponent).forEach((moves) => {
    moves.forEach((move) => {
      opponentMoveCount += 1;
      const captureValue = (move.captures || []).reduce((sum, square) => {
        const captured = state.squares[square];
        return sum + (captured?.king ? 180 : captured ? 100 : 0);
      }, 0);
      largestCaptureThreat = Math.max(largestCaptureThreat, captureValue);
    });
  });

  return score + (ownMoves.length - opponentMoveCount) * 2 - largestCaptureThreat * 0.65;
}

function stateKey(state) {
  return `${state.ruleset}|${state.toNotation()}|${state.continuationSquare ?? "-"}|${state.pendingCaptures.join(",")}`;
}

function moveKey(move) {
  return `${move.from}:${move.to}`;
}

function orderMoves(engine, state, moves, preferred, killers, history) {
  const size = engine.boardSize;
  const historyScore = (move) => history.get(moveKey(move)) || 0;
  const score = (move) => {
    let value = 0;
    const captures = move.captures || [];
    if (captures.length) {
      value += 1000 + captures.length * 100;
      captures.forEach((square) => {
        if (state.squares[square]?.king) value += 80;
      });
    }
    const piece = state.squares[move.from];
    const row = Math.floor(move.to / size);
    if (piece && !piece.king && (row === 0 || row === size - 1)) value += 500;
    if (preferred && moveKey(move) === moveKey(preferred)) value += 100000;
    if (killers?.some((killer) => moveKey(killer) === moveKey(move))) value += 400;
    return value + historyScore(move);
  };
  return moves.sort((a, b) => score(b) - score(a));
}

function searchExtremeMove(engine, state, rng) {
  const initialMoves = getCandidates(engine, state);
  if (initialMoves.length === 0) return null;

  // International flying-king move generation is much more expensive on the
  // 10x10 board, so keep its synchronous browser search within a smaller budget.
  const nodeLimit = engine.boardSize === 10 ? 3000 : SEARCH_NODE_LIMIT;
  const totalNodeLimit = engine.boardSize === 10 ? 10000 : SEARCH_TOTAL_NODE_LIMIT;
  const maxDepth = engine.boardSize === 10 ? 6 : SEARCH_MAX_DEPTH;
  const now = () => globalThis.performance?.now?.() ?? Date.now();
  const deadline = now() + (engine.boardSize === 10 ? 300 : 600);

  const provenMove = lookupOneVsOne(engine, state) === null
    ? findProvenWinningMove(engine, state)
    : null;
  if (provenMove) return { ...provenMove, score: MATE_SCORE };

  let bestMove = initialMoves[0];
  let bestScore = -Infinity;
  let preferredMove = bestMove;
  const transpositions = new Map();
  const killers = [];
  const history = new Map();
  let totalNodes = 0;

  for (let depth = 1; depth <= maxDepth; depth += 1) {
    if (now() >= deadline) break;
    let nodes = 0;
    let iterationBest = null;
    let iterationScore = -Infinity;
    const moves = orderMoves(engine, state, initialMoves.slice(), preferredMove, killers[0], history);

    function negamax(position, remainingDepth, alpha, beta, ply, allowTable = true) {
      nodes += 1;
      totalNodes += 1;
      if (nodes > nodeLimit || totalNodes > totalNodeLimit || now() >= deadline) {
        throw SEARCH_LIMIT_REACHED;
      }

      const tablebase = lookupOneVsOne(engine, position);
      if (tablebase !== null) {
        return tablebase === 0 ? 0 : tablebase > 0 ? MATE_SCORE - 100 : -MATE_SCORE + 100;
      }

      const originalAlpha = alpha;
      const originalBeta = beta;
      const key = stateKey(position);
      const cached = allowTable && remainingDepth > 0 ? transpositions.get(key) : null;
      let tableMove = null;
      if (cached) {
        tableMove = cached.bestMove;
        if (cached.depth >= remainingDepth) {
          if (cached.flag === "exact") return cached.score;
          if (cached.flag === "lower") alpha = Math.max(alpha, cached.score);
          if (cached.flag === "upper") beta = Math.min(beta, cached.score);
          if (alpha >= beta) return cached.score;
        }
      }

      let candidates = getCandidates(engine, position);
      if (candidates.length === 0) return -MATE_SCORE + ply;
      if (remainingDepth <= 0) {
        const captures = candidates.filter((candidate) => candidate.capture);
        if (captures.length === 0) return evaluatePosition(engine, position, position.turn, candidates);
        // Continue forced captures past the nominal search depth so the AI
        // doesn't evaluate a position halfway through a tactical exchange.
        candidates = captures;
      }
      candidates = orderMoves(
        engine,
        position,
        candidates,
        tableMove,
        killers[ply],
        history
      );

      let value = -Infinity;
      let bestAtNode = null;
      for (const candidate of candidates) {
        const child = simulateMove(engine, position, candidate);
        const samePlayerContinues = child.turn === position.turn;
        const childScore = negamax(
          child,
          Math.max(0, remainingDepth - 1),
          samePlayerContinues ? alpha : -beta,
          samePlayerContinues ? beta : -alpha,
          ply + 1,
          allowTable && remainingDepth > 0
        );
        value = Math.max(value, samePlayerContinues ? childScore : -childScore);
        if (value > (bestAtNode?.score ?? -Infinity)) bestAtNode = { move: candidate, score: value };
        alpha = Math.max(alpha, value);
        if (alpha >= beta) {
          if (!candidate.capture) {
            killers[ply] ||= [];
            killers[ply] = [candidate, ...killers[ply].filter((move) => moveKey(move) !== moveKey(candidate))].slice(0, 2);
            history.set(
              moveKey(candidate),
              (history.get(moveKey(candidate)) || 0) + remainingDepth * remainingDepth
            );
          }
          break;
        }
      }

      if (allowTable && remainingDepth > 0 && bestAtNode) {
        if (!transpositions.has(key) && transpositions.size >= MAX_TRANSPOSITION_ENTRIES) {
          transpositions.delete(transpositions.keys().next().value);
        }
        transpositions.set(key, {
          depth: remainingDepth,
          score: value,
          bestMove: bestAtNode.move,
          flag: value <= originalAlpha ? "upper" : value >= originalBeta ? "lower" : "exact"
        });
      }
      return value;
    }

    try {
      for (const move of moves) {
        const child = simulateMove(engine, state, move);
        const samePlayerContinues = child.turn === state.turn;
        const score = samePlayerContinues
          ? negamax(child, depth - 1, iterationScore, Infinity, 1)
          : -negamax(child, depth - 1, -Infinity, -iterationScore, 1);
        if (score > iterationScore) {
          iterationScore = score;
          iterationBest = [move];
        } else if (score === iterationScore) {
          iterationBest.push(move);
        }
      }
    } catch (error) {
      if (error !== SEARCH_LIMIT_REACHED) throw error;
      break;
    }

    if (iterationBest?.length) {
      bestMove = iterationBest[Math.floor(rng() * iterationBest.length)];
      bestScore = iterationScore;
      preferredMove = bestMove;
    }
  }

  return { ...bestMove, score: bestScore };
}

export function getThinkDelay(difficulty, rng = Math.random) {
  const [base, spread] = THINK_TIME[difficulty] || THINK_TIME.easy;
  return base + rng() * spread;
}

/**
 * Pick a move for the side to move in `state`.
 * @returns {{from:number,to:number,captures:number[],capture:boolean,score:number}|null}
 */
export function chooseMove(engine, state, difficulty = "easy", rng = Math.random) {
  if (difficulty === "extreme") return searchExtremeMove(engine, state, rng);

  const candidates = getCandidates(engine, state);
  if (candidates.length === 0) return null;

  const randomChance = RANDOM_MOVE_CHANCE[difficulty] ?? 1;
  if (rng() < randomChance) {
    const choice = candidates[Math.floor(rng() * candidates.length)];
    return { ...choice, score: NaN };
  }

  let best = [];
  let bestScore = -Infinity;
  candidates.forEach((candidate) => {
    const score = scoreMove(engine, state, candidate);
    if (score > bestScore) {
      bestScore = score;
      best = [candidate];
    } else if (score === bestScore) {
      best.push(candidate);
    }
  });
  const choice = best[Math.floor(rng() * best.length)];
  return { ...choice, score: bestScore };
}
