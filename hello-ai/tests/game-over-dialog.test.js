import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { EventBus } from "../public/assets/js/services/event-bus.js";
import { GamePresenter } from "../public/assets/js/ui/game-presenter.js";

/** A real GamePresenter on a JSDOM page; only the board and session are stubbed. */
function setup() {
  const dom = new JSDOM("<!doctype html><body><div id='game'></div></body>");
  const previous = globalThis.document;
  globalThis.document = dom.window.document;
  const doc = dom.window.document;
  const bus = new EventBus();
  const session = {
    opponentKind: "computer",
    humanColor: "white",
    ruleset: "international",
    state: { squares: [] }
  };
  const boardView = {
    squares: [],
    buildGrid() {},
    setOrientation() {},
    render() {},
    setInteractive() {}
  };
  const presenter = new GamePresenter({
    bus,
    session,
    boardView,
    i18n: { t: (key) => key, onChange() {} },
    sound: { play() {} },
    scores: { getByPersona: () => ({}) },
    messagesEl: doc.createElement("div"),
    gameEl: doc.getElementById("game"),
    onExit() {},
    onRematch() {}
  });
  const restore = () => {
    presenter.dispose();
    globalThis.document = previous;
  };
  return { bus, doc, presenter, restore };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("the game-over dialog appears after game:over and closeGameOver removes it from the document", async () => {
  const { bus, doc, presenter, restore } = setup();
  try {
    bus.emit("game:over", { winnerColor: "white", reason: "checkmate" });
    await wait(1100);
    assert.ok(doc.getElementById("game-over"), "the dialog is attached to the document body");

    presenter.closeGameOver();
    assert.equal(doc.getElementById("game-over"), null, "closeGameOver removes the dialog");
  } finally {
    restore();
  }
});

test("starting a new game (rematch or local) removes the game-over dialog", async () => {
  const { bus, doc, restore } = setup();
  try {
    bus.emit("game:over", { winnerColor: "black", reason: "checkmate" });
    await wait(1100);
    assert.ok(doc.getElementById("game-over"));

    bus.emit("game:started", { resumed: false });
    assert.equal(doc.getElementById("game-over"), null, "a new game hides the previous result");
  } finally {
    restore();
  }
});
