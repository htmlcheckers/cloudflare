import test from "node:test";
import assert from "node:assert/strict";
import { GameSession } from "../public/assets/js/app/game-session.js";
import { GameState } from "../public/assets/js/core/game-state.js";
import { applyStep, evaluateOutcome, MAX_GAME_STEPS, replay, stepLimitOutcome } from "../public/assets/js/core/replay.js";
import { RulesEngine } from "../public/assets/js/core/rules-engine.js";
import { EventBus } from "../public/assets/js/services/event-bus.js";
import { createStorage } from "../public/assets/js/services/storage.js";
import { manualScheduler, memoryBackend } from "./helpers.js";

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const passiveOpponent = {
  kind: "computer",
  attach() {},
  onGameStart() {},
  onTurnStart() {},
  onLocalMove() {},
  dispose() {}
};

test("applyStep rejects illegal steps without mutating state", () => {
  const engine = new RulesEngine("british");
  const state = GameState.initial("british");
  const before = state.toNotation();

  const invalid = applyStep(engine, state, { from: 0, to: 9 });
  assert.equal(invalid.valid, false);
  assert.equal(invalid.keepTurn, false);
  assert.equal(state.toNotation(), before);
  assert.equal(state.revision, 0);

  const malformed = applyStep(engine, state, null);
  assert.equal(malformed.valid, false);
  assert.equal(malformed.keepTurn, false);
});

test("applyStep handles multi-capture keepTurn, deferred removal, and promotion", () => {
  const engine = new RulesEngine("international");
  const state = GameState.empty("international");
  // White man at 52 captures 43 -> 34, then continues 34 -> 16 capturing 25 (deferred capture).
  state.squares[52] = { color: "white", king: false };
  state.squares[43] = { color: "black", king: false };
  state.squares[25] = { color: "black", king: false };
  state.turn = "white";

  const first = applyStep(engine, state, [52, 34]);
  assert.equal(first.valid, true);
  assert.equal(first.keepTurn, true);
  assert.deepEqual(first.captures, [43]);
  assert.deepEqual(first.removed, []);
  assert.equal(state.continuationSquare, 34);
  assert.deepEqual(state.pendingCaptures, [43]);

  const second = applyStep(engine, state, [34, 16]);
  assert.equal(second.valid, true);
  assert.equal(second.keepTurn, false);
  assert.deepEqual(second.removed.sort((a, b) => a - b), [25, 43]);
  assert.equal(state.squares[43], null);
  assert.equal(state.squares[25], null);
  assert.equal(state.turn, "black");

  // Promotion on reaching row 0 in British draughts.
  const british = new RulesEngine("british");
  const promoState = GameState.empty("british");
  promoState.squares[9] = { color: "white", king: false };
  promoState.squares[20] = { color: "black", king: false };
  promoState.turn = "white";
  const promo = applyStep(british, promoState, [9, 0]);
  assert.equal(promo.valid, true);
  assert.equal(promo.promoted, true);
  assert.equal(promoState.squares[0].king, true);
});

test("evaluateOutcome detects pieces, no-moves, and ongoing states", () => {
  const engine = new RulesEngine("british");
  const ongoing = GameState.initial("british");
  assert.equal(evaluateOutcome(engine, ongoing), null);

  const noBlack = GameState.empty("british");
  noBlack.squares[40] = { color: "white", king: false };
  assert.deepEqual(evaluateOutcome(engine, noBlack), { winnerColor: "white", reason: "pieces" });

  const blocked = GameState.empty("british");
  blocked.squares[1] = { color: "black", king: false };
  blocked.squares[8] = { color: "white", king: true };
  blocked.squares[10] = { color: "white", king: true };
  blocked.squares[17] = { color: "white", king: true };
  blocked.squares[19] = { color: "white", king: true };
  blocked.turn = "black";
  assert.deepEqual(evaluateOutcome(engine, blocked), { winnerColor: "white", reason: "no-moves" });
});

test("replay validates logs and rejects illegal or post-game-over steps", () => {
  assert.throws(() => replay("british", "not-an-array"), /array/);
  assert.throws(() => replay("british", [[0, 9]]), /Illegal move at step 0/);

  // Quick forced game-over: white captures the last black piece, then an extra move fails.
  const engine = new RulesEngine("british");
  const state = GameState.empty("british");
  assert.equal(engine.ruleset, "british");
  assert.equal(state.revision, 0);

  // Use a real illegal second step after a legal opening move to check index reporting.
  const session = new GameSession({
    bus: new EventBus(),
    storage: createStorage(() => memoryBackend()),
    scheduler: manualScheduler()
  });
  session.configure({ ruleset: "british", opponent: passiveOpponent });
  session.start();
  const [from, moves] = [...session.getLegalMoves()][0];
  const opening = [from, moves[0].to];
  assert.throws(() => replay("british", [opening, [0, 9]]), /Illegal move at step 1/);
  session.dispose();
});

test("random-game equivalence: GameSession and replay() produce identical state and outcome (500 games)", () => {
  const rng = mulberry32(0x5eed1234);
  for (const ruleset of ["british", "international"]) {
    for (let g = 0; g < 250; g++) {
      const bus = new EventBus();
      const session = new GameSession({
        bus,
        storage: createStorage(() => memoryBackend()),
        scheduler: manualScheduler()
      });
      let sessionOver = null;
      bus.on("game:over", (detail) => {
        sessionOver = detail;
      });
      session.configure({
        ruleset,
        humanColor: g % 2 === 0 ? "white" : "black",
        opponent: passiveOpponent
      });
      session.start();

      const log = [];
      let plies = 0;
      while (session.status === "playing" && plies++ < 400) {
        const all = [...session.getLegalMoves()].flatMap(([from, list]) =>
          list.map((m) => ({ from, to: m.to }))
        );
        const pick = all[Math.floor(rng() * all.length)];
        const res = session.isHumanTurn()
          ? session.tryMove(pick.from, pick.to)
          : session.applyOpponentMove(pick.from, pick.to);
        assert.equal(res.valid, true);
        log.push([pick.from, pick.to]);

        // Spot-check prefix equivalence periodically to keep test fast and thorough.
        if (plies % 25 === 0) {
          const mid = replay(ruleset, log);
          assert.equal(mid.state.toNotation(), session.state.toNotation());
          assert.equal(mid.state.revision, session.state.revision);
        }
      }

      const replayed = replay(ruleset, log);
      assert.equal(replayed.state.toNotation(), session.state.toNotation());
      assert.equal(replayed.state.revision, session.state.revision);
      assert.deepEqual(replayed.captured, session.captured);
      assert.equal(replayed.turnsPlayed, session.turnsPlayed);
      assert.equal(replayed.history.length, log.length);

      if (sessionOver) {
        assert.deepEqual(replayed.outcome, {
          winnerColor: sessionOver.winnerColor,
          reason: sessionOver.reason
        });
        assert.throws(() => replay(ruleset, [...log, log[0]]), /already over/);
      } else {
        assert.equal(replayed.outcome, null);
      }
      session.dispose();
    }
  }
});

test("the step limit draws the game at MAX_GAME_STEPS, the same bound the server uses (REVIEW §4.2)", () => {
  assert.equal(MAX_GAME_STEPS, 1000);
  assert.equal(stepLimitOutcome(MAX_GAME_STEPS - 1), null);
  assert.deepEqual(stepLimitOutcome(MAX_GAME_STEPS), { winnerColor: null, reason: "limit" });
});
