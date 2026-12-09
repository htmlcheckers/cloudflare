import { chooseMove, getThinkDelay } from "../core/ai/index.js";

/**
 * Opponent port used by GameSession:
 *   kind                          "computer" | "remote"
 *   attach(session)               optional, called by session.configure
 *   onGameStart(session)          optional, called by session.start
 *   onTurnStart(session, cont)    the opponent's side is to move
 *   onLocalMove(move)             the local player just moved
 *   dispose()
 */
export class ComputerOpponent {
  kind = "computer";

  onTurnStart(session, continuing) {
    const delay = continuing ? 500 : getThinkDelay(session.difficulty, session.rng);
    session.schedule(delay, () => this.#step(session));
  }

  #step(session) {
    if (session.status !== "playing" || session.isHumanTurn()) return;
    const move = chooseMove(session.engine, session.state, session.difficulty, session.rng);
    if (!move) {
      session.evaluateOutcome();
      return;
    }
    const result = session.applyOpponentMove(move.from, move.to);
    if (result.valid) return;
    // Never stall the game on a bad choice: fall back to a random legal move.
    const fallback = this.#randomLegalMove(session);
    if (!fallback) {
      session.evaluateOutcome();
      return;
    }
    const retry = session.applyOpponentMove(fallback.from, fallback.to);
    if (!retry.valid) session.evaluateOutcome();
  }

  #randomLegalMove(session) {
    const candidates = [];
    session.engine.getAllLegalMoves(session.state, session.state.turn).forEach((moves, from) => {
      moves.forEach((move) => candidates.push({ from, ...move }));
    });
    if (candidates.length === 0) return null;
    return candidates[Math.floor(session.rng() * candidates.length)];
  }

  onLocalMove() {}

  dispose() {}
}
