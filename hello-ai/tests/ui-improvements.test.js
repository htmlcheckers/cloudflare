import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { ChatPanel } from "../public/assets/js/ui/chat-panel.js";
import { Menu } from "../public/assets/js/ui/menu.js";
import { GamePresenter } from "../public/assets/js/ui/game-presenter.js";
import { EventBus } from "../public/assets/js/services/event-bus.js";

const i18n = { language: "en", onChange() {}, t: (key) => key };

test("a computer message while the chat is closed marks the toggle unread; opening clears it", () => {
  const dom = new JSDOM("<!doctype html><body></body>");
  globalThis.document = dom.window.document;
  const doc = dom.window.document;
  const toggleButton = doc.createElement("button");
  const chat = new ChatPanel({
    center: doc.createElement("div"), toggleButton, panel: doc.createElement("section"),
    log: doc.createElement("div"), personaLabel: doc.createElement("span"), form: doc.createElement("form"),
    input: doc.createElement("input"), sendButton: doc.createElement("button"), i18n,
    matchMedia: () => ({ matches: false, addEventListener() {} })
  });
  chat.activate();
  chat.setOpen(false);
  chat.addMessage("my own message", "player");
  assert.equal(toggleButton.dataset.unread, undefined, "player messages are never unread");
  chat.addMessage("hello", "computer");
  assert.equal(toggleButton.dataset.unread, "true");
  chat.setOpen(true);
  assert.equal(toggleButton.dataset.unread, undefined);
  chat.addMessage("seen at once", "computer");
  assert.equal(toggleButton.dataset.unread, undefined, "an open chat has nothing unread");
});

test("rules screen: Back is a real button and headings do not reuse menu button ids", () => {
  const dom = new JSDOM("<!doctype html><div id='game'></div>");
  const doc = dom.window.document;
  globalThis.document = doc;
  const menu = new Menu({
    gameEl: doc.getElementById("game"),
    session: { status: "idle", opponentKind: "computer", ruleset: "british" },
    i18n, sound: { play() {} }, scores: {}, presenter: {}, onRestart() {}, onOnline() {}, doc
  });
  menu.createMenu();
  doc.getElementById("rules").click();
  assert.equal(doc.getElementById("rules-back").tagName, "BUTTON");
  assert.equal(doc.querySelectorAll("#options").length, 0);
  assert.ok(doc.getElementById("rules-title"));
});

test("the computer's turn shows a status message", () => {
  const dom = new JSDOM("<!doctype html><body><div id='game'></div><div id='messages'></div></body>");
  globalThis.document = dom.window.document;
  const doc = dom.window.document;
  const noop = () => {};
  const presenter = new GamePresenter({
    bus: new EventBus(),
    session: {
      ruleset: "british", humanColor: "white", state: { squares: [] }, status: "playing",
      opponentKind: "computer", opponent: {}, frozen: null, isHumanTurn: () => false
    },
    boardView: { squares: [], buildGrid: noop, setOrientation: noop, render: noop, setInteractive: noop },
    i18n, sound: { play: noop }, scores: { getByPersona: () => ({}) },
    messagesEl: doc.getElementById("messages"), gameEl: doc.getElementById("game"), onExit: noop
  });
  presenter.refreshTurn();
  assert.equal(doc.getElementById("messages").textContent, "computerThinking");
  presenter.dispose();
});

test("Tab stays inside the game-over dialog", async () => {
  const dom = new JSDOM("<!doctype html><body><div id='game'></div></body>");
  globalThis.document = dom.window.document;
  const doc = dom.window.document;
  const bus = new EventBus();
  const noop = () => {};
  const presenter = new GamePresenter({
    bus,
    session: { opponentKind: "computer", humanColor: "white", ruleset: "british", state: { squares: [] } },
    boardView: { squares: [], buildGrid: noop, setOrientation: noop, render: noop, setInteractive: noop },
    i18n, sound: { play: noop }, scores: { getByPersona: () => ({}) },
    messagesEl: doc.createElement("div"), gameEl: doc.getElementById("game"), onExit: noop, onRematch: noop
  });
  bus.emit("game:over", { winnerColor: "white", reason: "pieces" });
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const overlay = doc.getElementById("game-over");
  const [rematch, restart] = overlay.querySelectorAll(".game-over-button");
  assert.equal(doc.activeElement, rematch);
  restart.focus();
  const tab = new dom.window.KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
  restart.dispatchEvent(tab);
  assert.equal(tab.defaultPrevented, true);
  assert.equal(doc.activeElement, rematch, "Tab from the last button wraps to the first");
  const back = new dom.window.KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
  rematch.dispatchEvent(back);
  assert.equal(doc.activeElement, restart, "Shift+Tab from the first button wraps to the last");
  presenter.dispose();
});
