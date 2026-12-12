import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { EventBus } from "../public/assets/js/services/event-bus.js";
import { GamePresenter } from "../public/assets/js/ui/game-presenter.js";

const dom = new JSDOM("<!doctype html><body><div id='game'></div><div id='messages'></div></body>", { pretendToBeVisual: true });
globalThis.document = dom.window.document;
const doc = dom.window.document;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function make(session = {}) {
  const bus = new EventBus();
  const noop = () => {};
  const presenter = new GamePresenter({
    bus,
    session: { ruleset: "british", humanColor: "white", state: { squares: [] }, status: "over", opponentKind: "computer", opponent: {}, isHumanTurn: () => false, ...session },
    boardView: { squares: [], buildGrid: noop, setOrientation: noop, render: noop, setInteractive: noop },
    i18n: { language: "en", onChange: noop, t: (key, params) => (params ? `${key}${JSON.stringify(params)}` : key) },
    sound: { play: noop },
    scores: { getByPersona: () => ({}) },
    messagesEl: doc.getElementById("messages"),
    gameEl: doc.getElementById("game"),
    onExit: noop,
    onRematch: noop
  });
  return { bus, presenter };
}
const over = { winner: "player", winnerColor: "white", reason: "resign" };
const overlay = () => doc.querySelector("#game-over");

test("remote turns say whose turn it is and local games keep their colour wording", () => {
  const messages = doc.getElementById("messages");
  const remote = make({
    status: "playing",
    opponentKind: "remote",
    opponent: { peerName: "Bob" },
    isHumanTurn: () => false,
    getLegalMoves: () => new Map(),
    getForcedCaptureSquares: () => []
  });
  let headerMessage = "";
  remote.presenter.setOpponentBar({ setTurnMessage: (message) => { headerMessage = message; } });
  remote.presenter.refreshTurn();
  assert.equal(headerMessage, 'opponentTurn{"name":"Bob"}');
  assert.equal(messages.textContent, "");

  remote.presenter.session.isHumanTurn = () => true;
  remote.presenter.refreshTurn();
  assert.equal(headerMessage, "yourTurn");
  assert.equal(messages.textContent, "");
  remote.presenter.dispose();

  const local = make({
    status: "playing",
    humanColor: "black",
    opponentKind: "computer",
    isHumanTurn: () => true,
    getLegalMoves: () => new Map(),
    getForcedCaptureSquares: () => []
  });
  local.presenter.refreshTurn();
  assert.equal(messages.textContent, "blackTurn");
  local.presenter.dispose();
});

test("the game-over dialog shows rematch feedback and disables the button", async () => {
  const { bus, presenter } = make();
  bus.emit("game:over", over);
  await wait(1100); // the dialog appears one second after the game ends
  assert.equal(overlay().parentElement, doc.body, "dialog is outside the board's stacking context");
  const button = overlay().querySelector(".game-over-button");
  const notice = overlay().querySelector(".game-over-notice");
  assert.equal(notice.getAttribute("role"), "status");
  assert.equal(notice.textContent, "");
  assert.equal(button.textContent, "rematchGame");

  presenter.setGameOverNotice("rematchWaiting");
  presenter.disableRematch(true);
  assert.equal(notice.textContent, "rematchWaiting");
  assert.equal(button.disabled, true);

  presenter.setGameOverNotice("rematchOffered");
  presenter.setRematchLabel("drawAccept");
  presenter.disableRematch(false);
  assert.equal(button.textContent, "drawAccept");
  assert.equal(button.disabled, false);

  presenter.setRematchLabel("");
  assert.equal(button.textContent, "rematchGame", "empty label restores the default");
  presenter.dispose();
  assert.equal(overlay(), null, "disposing the presenter removes the dialog from the document");
});

test("feedback set before the dialog exists is applied when it opens, and a new game clears it", async () => {
  const { bus, presenter } = make();
  presenter.setGameOverNotice("rematchWaiting");
  presenter.disableRematch(true);
  bus.emit("game:over", over);
  await wait(1100);
  assert.equal(overlay().querySelector(".game-over-notice").textContent, "rematchWaiting");
  assert.equal(overlay().querySelector(".game-over-button").disabled, true);

  overlay().remove();
  bus.emit("game:started", { snapshot: {} });
  bus.emit("game:over", over);
  await wait(1100);
  assert.equal(overlay().querySelector(".game-over-notice").textContent, "", "state reset by game:started");
  assert.equal(overlay().querySelector(".game-over-button").disabled, false);
  presenter.dispose();
});
