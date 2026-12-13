import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { GameSession } from "../public/assets/js/app/game-session.js";
import { ChatPanel } from "../public/assets/js/ui/chat-panel.js";
import { GameTools } from "../public/assets/js/ui/game-tools.js";
import { EventBus } from "../public/assets/js/services/event-bus.js";
import { createStorage } from "../public/assets/js/services/storage.js";
import { manualScheduler, memoryBackend } from "./helpers.js";

const i18n = { language: "en", onChange() {}, t: (key) => key };

function newSession(opts = {}) {
  const bus = new EventBus();
  const scheduler = manualScheduler();
  const storage = createStorage(() => memoryBackend());
  return { session: new GameSession({ bus, storage, scheduler, ...opts }), scheduler };
}

function easyGame(humanColor = "white") {
  const made = newSession();
  made.session.configure({ ruleset: "british", humanColor, difficulty: "easy" });
  made.session.start();
  return made;
}

function playHumanMove({ session: game, scheduler }) {
  const [from, moves] = [...game.getLegalMoves()][0];
  assert.equal(game.tryMove(from, moves[0].to).valid, true);
  scheduler.runNext();
}

test("undo is offered only on easy against the computer, once the human has moved", () => {
  const fresh = easyGame();
  assert.equal(fresh.session.canUndo(), false, "nothing to take back before the first move");

  const played = easyGame();
  playHumanMove(played);
  assert.equal(played.session.canUndo(), true);

  const hard = newSession();
  hard.session.configure({ ruleset: "british", humanColor: "white", difficulty: "hard" });
  hard.session.start();
  playHumanMove(hard);
  assert.equal(hard.session.canUndo(), false);
});

test("undo rolls back the player's last turn including the computer reply", () => {
  const game = easyGame();
  const before = game.session.snapshot();
  playHumanMove(game);
  assert.equal(game.session.snapshot().history.length, 2);

  assert.equal(game.session.undo(), true);
  assert.equal(game.session.status, "playing");
  assert.equal(game.session.isHumanTurn(), true);
  assert.equal(game.session.snapshot().notation, before.notation);
  assert.equal(game.session.snapshot().history.length, 0);
  assert.equal(game.session.canUndo(), false);
  assert.equal(game.scheduler.pending, 0, "the cancelled computer reply does not run");
});

test("hint suggests a legal move only on the player's turn", () => {
  const game = easyGame();
  const hint = game.session.suggestMove();
  assert.ok(hint, "a hint on the opening move");
  assert.ok(game.session.getMovesFrom(hint.from).some((move) => move.to === hint.to));

  playHumanMove(game);
  assert.equal(game.session.isHumanTurn(), true);
  assert.ok(game.session.suggestMove(), "the player's turn again after the reply");
});

function dom() {
  const jsdom = new JSDOM("<!doctype html><body><section id='panel'></section></body>");
  globalThis.document = jsdom.window.document;
  return jsdom.window.document;
}

test("chat chips send their text and are disabled while a reply is pending", () => {
  const doc = dom();
  const chips = doc.createElement("div");
  const panel = new ChatPanel({
    center: doc.createElement("div"), toggleButton: doc.createElement("button"), panel: doc.getElementById("panel"),
    log: doc.createElement("div"), personaLabel: doc.createElement("span"), form: doc.createElement("form"),
    input: doc.createElement("input"), sendButton: doc.createElement("button"), chips, i18n,
    matchMedia: () => ({ matches: false, addEventListener() {} })
  });
  const sent = [];
  panel.onSubmit((text) => sent.push(text));
  const buttons = [...chips.querySelectorAll("button.chat-chip")];
  assert.equal(buttons.length, 3);
  buttons[1].click();
  assert.deepEqual(sent, ["chatChipGoodGame"]);

  panel.setPending(true);
  assert.equal(buttons.every((button) => button.disabled), true);
  buttons[0].click();
  assert.deepEqual(sent, ["chatChipGoodGame"], "no send while pending");
  panel.setPending(false);
  assert.equal(buttons[0].disabled, false);
});

test("game tools show only in a running computer game; undo only on easy", () => {
  const doc = dom();
  const root = doc.createElement("div");
  root.hidden = true;
  const undoButton = doc.createElement("button");
  const hintButton = doc.createElement("button");
  const bus = new EventBus();
  const shown = [];
  let undone = 0;
  const game = {
    status: "idle", opponentKind: "computer", difficulty: "easy",
    canUndo: () => true, isHumanTurn: () => true,
    undo: () => { undone += 1; }, suggestMove: () => ({ from: 9, to: 13 })
  };
  const boardView = { showHint: (from, to) => shown.push([from, to]), clearHint() {}, announce() {} };
  new GameTools({ bus, session: game, boardView, i18n, root, undoButton, hintButton });
  assert.equal(root.hidden, true, "hidden before a game starts");

  game.status = "playing";
  bus.emit("game:started", {});
  assert.equal(root.hidden, false);
  assert.equal(undoButton.hidden, false);
  undoButton.click();
  hintButton.click();
  assert.equal(undone, 1);
  assert.deepEqual(shown, [[9, 13]]);

  game.difficulty = "hard";
  bus.emit("game:turn", {});
  assert.equal(undoButton.hidden, true);

  game.status = "idle";
  bus.emit("game:stopped", {});
  assert.equal(root.hidden, true);
});
