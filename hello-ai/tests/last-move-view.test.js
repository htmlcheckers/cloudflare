import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { GameSession } from "../public/assets/js/app/game-session.js";
import { EventBus } from "../public/assets/js/services/event-bus.js";
import { createStorage } from "../public/assets/js/services/storage.js";
import { LastMoveView } from "../public/assets/js/ui/last-move-view.js";
import { manualScheduler, memoryBackend } from "./helpers.js";

const RULESET = "international";

function stage() {
  const dom = new JSDOM(`<!doctype html><body><div id="board"></div><div id="removedw"></div><div id="removedb"></div></body>`, {
    url: "http://localhost/"
  });
  const doc = dom.window.document;
  for (let id = 0; id < 100; id++) {
    const square = doc.createElement("div");
    square.id = String(id);
    square.className = "square";
    doc.getElementById("board").appendChild(square);
  }
  return doc;
}

function attach(doc) {
  const bus = new EventBus();
  const i18n = { t: (key) => key, onChange() {} };
  new LastMoveView({ bus, i18n, doc });
  const session = new GameSession({ bus, storage: createStorage(() => memoryBackend()), scheduler: manualScheduler() });
  return { bus, session };
}

function visibleState(doc) {
  const ids = (selector) => [...doc.querySelectorAll(selector)].map((node) => Number(node.id)).sort((a, b) => a - b);
  return {
    moves: ids(".square.last-move"),
    captures: ids(".square.last-capture"),
    ghosts: doc.querySelectorAll(".last-captured-ghost").length,
    counters: [...doc.querySelectorAll(".capture-counter")].map((node) => `${node.className}:${node.textContent}`).sort()
  };
}

/** Plays a seeded game live with a LastMoveView attached and returns its log. */
function playLive(plies) {
  const doc = stage();
  const { session } = attach(doc);
  session.restore({ ruleset: RULESET, humanColor: "white", log: [] });
  let seed = 7;
  const rng = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const log = [];
  while (session.status === "playing" && log.length < plies) {
    const all = [...session.getLegalMoves()].flatMap(([from, list]) => list.map((move) => ({ from, to: move.to })));
    const pick = all[Math.floor(rng() * all.length)];
    const result = session.isHumanTurn() ? session.tryMove(pick.from, pick.to) : session.applyOpponentMove(pick.from, pick.to);
    assert.equal(result.valid, true);
    log.push([pick.from, pick.to]);
  }
  return { log, state: visibleState(doc) };
}

test("resuming a game restores the last-move highlight, ghosts and capture counters", () => {
  for (const plies of [1, 2, 17, 40]) {
    const live = playLive(plies);
    assert.ok(live.state.moves.length > 0, `live highlight after ${plies} plies`);

    const doc = stage();
    const { session } = attach(doc);
    session.restore({ ruleset: RULESET, humanColor: "white", log: live.log });
    assert.deepEqual(visibleState(doc), live.state, `resumed view after ${plies} plies`);
  }
});
