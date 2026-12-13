import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { createStorage } from "../public/assets/js/services/storage.js";
import { createGameStore } from "../public/assets/js/services/game-store.js";
import { BoardView } from "../public/assets/js/ui/board-view.js";
import { manualScheduler, memoryBackend } from "./helpers.js";

function boot({ language = "en", storageBackend = memoryBackend() } = {}) {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const dom = new JSDOM(html, { url: "http://localhost/", pretendToBeVisual: true });
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  const storage = createStorage(() => storageBackend);
  storage.set("language", language);
  storage.set("soundEnabled", "false");
  return { dom, storage };
}

const click = (dom, node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));

test("computer game checkpoints resume locally from the saved-games list and #game URL", async () => {
  const backend = memoryBackend();
  const first = boot({ storageBackend: backend });
  const { createApp } = await import("../public/assets/js/app.js");
  const scheduler = manualScheduler();
  const app = createApp({
    config: { version: "test", llmEndpoint: null },
    doc: first.dom.window.document,
    storage: first.storage,
    scheduler,
    reload: () => {},
    createAudio: () => ({ play: async () => {} })
  });
  const doc = first.dom.window.document;
  click(first.dom, doc.getElementById("vs-computer"));
  click(first.dom, doc.getElementById("new-computer"));
  doc.getElementById("difficulty-select").value = "hard";
  doc.getElementById("difficulty-select").dispatchEvent(new first.dom.window.Event("change", { bubbles: true }));
  click(first.dom, doc.getElementById("start-computer"));
  const [from, moves] = [...app.session.getLegalMoves()][0];
  app.session.tryMove(from, moves[0].to);
  assert.equal(scheduler.runNext(), true);
  const saved = createGameStore({ storage: first.storage }).getLastGame();
  assert.ok(saved);
  assert.equal(saved.opponentKind, "computer");
  assert.equal(saved.persona, app.chat.persona.firstName);
  assert.equal(saved.opponentName, app.chat.persona.firstName);
  assert.equal(saved.difficulty, "hard");
  assert.equal(saved.log.length, 2);
  assert.deepEqual(saved.outbox, []);
  app.chat.bot.chat.append("user", "I remember this position.");
  app.chat.bot.chat.append("assistant", "I remember too.");
  const expectedNotation = app.session.state.toNotation();
  app.dispose();

  const resumed = boot({ storageBackend: backend });
  const resumedApp = createApp({
    config: { version: "test", llmEndpoint: null },
    doc: resumed.dom.window.document,
    storage: resumed.storage,
    scheduler: manualScheduler(),
    reload: () => {},
    createAudio: () => ({ play: async () => {} })
  });
  const resumedDoc = resumed.dom.window.document;
  click(resumed.dom, resumedDoc.getElementById("vs-computer"));
  click(resumed.dom, resumedDoc.getElementById("continue-computer"));
  const resumeButton = resumedDoc.querySelector(`.computer-saved-game[data-game-id="${saved.id}"] .computer-resume`);
  assert.ok(resumeButton);
  click(resumed.dom, resumeButton);
  assert.equal(resumedApp.session.state.toNotation(), expectedNotation);
  assert.equal(resumedApp.session.difficulty, "hard");
  assert.equal(resumed.dom.window.document.querySelector(".menu-hidden") !== null, true);
  assert.equal(resumed.dom.window.document.getElementById("computer-chat").hidden, false);
  assert.equal(resumed.dom.window.document.getElementById("chat-toggle").hidden, false);
  assert.equal(resumedApp.chat.persona.firstName, saved.persona);
  assert.match(resumed.dom.window.document.getElementById("chat-log").textContent, /I remember this position\./);
  assert.match(resumed.dom.window.document.getElementById("chat-log").textContent, /I remember too\./);
  assert.equal(resumed.dom.window.document.querySelector(".chat-divider"), null);
  resumedApp.dispose();

  const linked = boot({ storageBackend: backend });
  linked.dom.window.history.replaceState(null, "", `/#game=${saved.id}`);
  const linkedApp = createApp({
    config: { version: "test", llmEndpoint: null },
    doc: linked.dom.window.document,
    storage: linked.storage,
    scheduler: manualScheduler(),
    reload: () => {},
    createAudio: () => ({ play: async () => {} })
  });
  assert.equal(linkedApp.session.state.toNotation(), expectedNotation);
  assert.equal(linkedApp.session.difficulty, "hard");
  assert.equal(linkedApp.online, null);
  assert.equal(linked.dom.window.document.getElementById("computer-chat").hidden, false);
  assert.equal(linked.dom.window.document.getElementById("chat-toggle").hidden, false);
  assert.equal(linkedApp.chat.persona.firstName, saved.persona);
  assert.match(linked.dom.window.document.getElementById("chat-log").textContent, /I remember this position\./);
  linkedApp.dispose();
});

test("each new computer game gets its own record (REVIEW §3.4)", async () => {
  const { dom, storage } = boot();
  const { createApp } = await import("../public/assets/js/app.js");
  const doc = dom.window.document;
  const app = createApp({
    config: { version: "test", llmEndpoint: null },
    doc,
    storage,
    scheduler: manualScheduler(),
    reload: () => {},
    createAudio: () => ({ play: async () => {} })
  });
  click(dom, doc.getElementById("vs-computer"));
  click(dom, doc.getElementById("new-computer"));
  click(dom, doc.getElementById("start-computer"));
  const store = createGameStore({ storage });
  const first = store.getLastGame();
  app.session.start();
  const second = store.getLastGame();
  assert.notEqual(second.id, first.id);
  assert.ok(store.get(first.id), "the first game's record is kept");
  app.dispose();
});

test("drag preview stays clean through chained captures", () => {
  const dom = new JSDOM("<div id=\"game\"></div>", { pretendToBeVisual: true });
  globalThis.document = dom.window.document;
  const root = dom.window.document.getElementById("game");
  let moves = [{ to: 9, captures: [1] }];
  const view = new BoardView({
    root,
    getMovesFrom: () => moves,
    onMove: () => {}
  });
  view.buildGrid("british");
  const squares = Array(64).fill(null);
  squares[0] = { color: "black", king: false };
  view.render({ squares });
  view.setInteractive({ movable: [0], forced: [0] });

  const startDrag = (piece, pointerId) => {
    piece.setPointerCapture = () => {};
    const pointerEvent = (type, options) => {
      const event = new dom.window.MouseEvent(type, { bubbles: true, ...options });
      Object.defineProperty(event, "pointerId", { value: pointerId });
      piece.dispatchEvent(event);
    };
    pointerEvent("pointerdown", { button: 0, clientX: 0, clientY: 0 });
    pointerEvent("pointermove", { clientX: 10, clientY: 0 });
    return dom.window.document.querySelector(".drag-preview");
  };

  const assertCleanPreview = (piece, pointerId) => {
    const preview = startDrag(piece, pointerId);
    assert.ok(preview);
    assert.ok(preview.classList.contains("piece-black"));
    assert.ok(piece.classList.contains("dragging"));
    for (const transientClass of ["moving", "dragging", "highlight"]) {
      assert.equal(preview.classList.contains(transientClass), false);
    }
  };
  assertCleanPreview(view.squares[0].querySelector(".piece"), 1);
  root.dispatchEvent(new dom.window.Event("pointercancel", { bubbles: true }));

  squares[0] = null;
  squares[9] = { color: "black", king: false };
  view.render({ squares });
  moves = [{ to: 27, captures: [18] }];
  view.setInteractive({ movable: [9], forced: [9] });
  assertCleanPreview(view.squares[9].querySelector(".piece"), 2);
});

test("full UI flow: menu → setup → start → click-move → computer reply → chat", async () => {
  const { dom, storage } = boot();
  const { createApp } = await import("../public/assets/js/app.js");
  const scheduler = manualScheduler();
  const app = createApp({
    config: { version: "test", llmEndpoint: null },
    doc: dom.window.document,
    storage,
    scheduler,
    reload: () => {},
    createAudio: () => ({ play: async () => {} })
  });
  const doc = dom.window.document;

  // main menu
  assert.ok(doc.getElementById("menu").classList.contains("menu-main"));
  click(dom, doc.getElementById("vs-computer"));
  assert.ok(doc.getElementById("menu").classList.contains("menu-setup"));
  click(dom, doc.getElementById("new-computer"));

  // pick British + hard, white
  const ruleset = doc.getElementById("ruleset-select");
  ruleset.value = "british";
  ruleset.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  assert.equal(doc.querySelectorAll("#game .square").length, 64);
  doc.getElementById("difficulty-select").value = "hard";
  doc.getElementById("difficulty-select").dispatchEvent(new dom.window.Event("change", { bubbles: true }));

  click(dom, doc.getElementById("start-computer"));
  assert.equal(app.session.status, "playing");
  assert.equal(doc.querySelectorAll(".piece-white").length, 12);
  assert.equal(doc.querySelectorAll(".piece-black").length, 12);
  assert.equal(doc.getElementById("messages").textContent, "White's turn");
  assert.ok(doc.querySelector(".menu-hidden"), "menu collapses to the cog");
  assert.equal(doc.getElementById("computer-chat").hidden, false);
  assert.equal(doc.getElementById("chat-toggle").hidden, false);
  assert.equal(doc.getElementById("chat-persona").textContent, app.chat.bot.persona.firstName);
  assert.ok(app.chat.bot.persona.country);
  assert.ok(app.chat.bot.persona.city);

  // click a movable piece, then one of its targets
  const [from, moves] = [...app.session.getLegalMoves()][0];
  const piece = doc.getElementById(String(from)).querySelector(".piece");
  click(dom, piece);
  assert.ok(piece.classList.contains("moving"));
  const possible = doc.querySelectorAll(".possible");
  assert.equal(possible.length, moves.length);
  click(dom, possible[0]);

  assert.equal(doc.getElementById("messages").textContent, "Computer is thinking…", "computer is thinking");
  assert.equal(doc.querySelectorAll(".square.last-move").length, 2);
  assert.equal(scheduler.runNext(), true);
  assert.equal(doc.getElementById("messages").textContent, "White's turn");
  assert.equal(doc.querySelectorAll(".piece").length, 24);

  // the chat context is available and game-aware
  const context = app.chat.contextBuilder.build();
  assert.equal(context.game.ruleset, "british");
  assert.equal(context.game.turn, "player");
  assert.equal(context.game.lastMoves.length, 1);
  assert.equal("position" in context.game, false, "full notation must not leave the browser");
  assert.equal(context.session.language, "en");

  // language switch updates the chat panel and the document
  app.i18n.setLanguage("fr");
  assert.equal(doc.documentElement.lang, "fr");
  assert.equal(doc.getElementById("chat-send").textContent, "Envoyer");
  assert.equal(doc.getElementById("messages").textContent, "Aux Blancs de jouer");
  app.dispose();
  app.chat.bot?.destroy();
});

test("black side: board orientation class and computer opens", async () => {
  const { dom, storage } = boot();
  const { createApp } = await import("../public/assets/js/app.js");
  const scheduler = manualScheduler();
  const app = createApp({ config: { version: "t", llmEndpoint: null }, doc: dom.window.document, storage, scheduler, reload: () => {}, createAudio: () => ({ play: async () => {} }) });
  const doc = dom.window.document;
  click(dom, doc.getElementById("vs-computer"));
  click(dom, doc.getElementById("new-computer"));
  doc.getElementById("player-color-select").value = "black";
  click(dom, doc.getElementById("start-computer"));
  assert.ok(doc.getElementById("game").classList.contains("player-black"));
  assert.equal(doc.getElementById("messages").textContent, "Computer is thinking…");
  scheduler.runNext();
  assert.equal(app.session.isHumanTurn(), true);
  assert.equal(doc.getElementById("messages").textContent, "Black's turn");
  app.dispose();
  app.chat.bot?.destroy();
});

test("options menu: highlight toggle + language; results menu migrates legacy scores", async () => {
  const backend = memoryBackend();
  backend.setItem("whiteScore", "3");
  backend.setItem("blackScore", "5");
  const { dom, storage } = boot({ storageBackend: backend });
  const { createApp } = await import("../public/assets/js/app.js");
  const app = createApp({ config: { version: "t", llmEndpoint: null }, doc: dom.window.document, storage, scheduler: manualScheduler(), reload: () => {}, createAudio: () => ({ play: async () => {} }) });
  const doc = dom.window.document;

  click(dom, doc.getElementById("results"));
  assert.match(doc.getElementById("player-score").textContent, /Player\s+3/);
  assert.match(doc.getElementById("computer-score").textContent, /Computer\s+5/);
  for (const id of ["reset-score", "results-back"]) {
    assert.equal(doc.getElementById(id).tagName, "BUTTON", `${id} is a button (REVIEW §8)`);
  }
  click(dom, doc.getElementById("reset-score"));
  assert.match(doc.getElementById("player-score").textContent, /0/);
  click(dom, doc.getElementById("results-back"));

  click(dom, doc.getElementById("options"));
  const lang = doc.getElementById("language-select");
  lang.value = "fr";
  lang.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  assert.equal(doc.querySelector("#menu .menu-title").textContent, "Options");
  assert.equal(doc.querySelector("#language-control label").textContent, "Langue");
  const box = doc.querySelector("#highlight-switch input");
  box.checked = false;
  box.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  assert.equal(app.presenter.forcedHighlight, false);
  app.dispose();
});

test("a corrupt saved computer game keeps the menu and is discarded when resumed (REVIEW §3.1)", async () => {
  const backend = memoryBackend();
  const first = boot({ storageBackend: backend });
  const { createApp } = await import("../public/assets/js/app.js");
  const app = createApp({
    config: { version: "test", llmEndpoint: null },
    doc: first.dom.window.document,
    storage: first.storage,
    scheduler: manualScheduler(),
    reload: () => {},
    createAudio: () => ({ play: async () => {} })
  });
  const doc = first.dom.window.document;
  click(first.dom, doc.getElementById("vs-computer"));
  click(first.dom, doc.getElementById("new-computer"));
  click(first.dom, doc.getElementById("start-computer"));
  const [from, moves] = [...app.session.getLegalMoves()][0];
  app.session.tryMove(from, moves[0].to);
  const store = createGameStore({ storage: first.storage });
  const saved = store.getLastGame();
  assert.ok(saved);
  app.dispose();

  // Tamper with the stored log so it no longer replays.
  store.save({ ...saved, log: [[1, 1]], macs: ["m"], rev: 1 });

  const resumed = boot({ storageBackend: backend });
  const resumedDoc = resumed.dom.window.document;
  const resumedApp = createApp({
    config: { version: "test", llmEndpoint: null },
    doc: resumedDoc,
    storage: resumed.storage,
    scheduler: manualScheduler(),
    reload: () => {},
    createAudio: () => ({ play: async () => {} })
  });
  click(resumed.dom, resumedDoc.getElementById("vs-computer"));
  click(resumed.dom, resumedDoc.getElementById("continue-computer"));
  click(resumed.dom, resumedDoc.querySelector(`.computer-saved-game[data-game-id="${saved.id}"] .computer-resume`));
  assert.equal(resumedApp.session.status, "idle");
  assert.ok(resumedDoc.getElementById("menu"), "the menu is still on screen");
  assert.equal(createGameStore({ storage: resumed.storage }).get(saved.id), null);
  assert.match(resumedDoc.getElementById("messages").textContent, /damaged|endommagée/);
  resumedApp.dispose();
});
