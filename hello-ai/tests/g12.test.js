import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { Menu } from "../public/assets/js/ui/menu.js";

test("main menu shows Continue only when a saved active game exists", () => {
  const dom = new JSDOM("<!doctype html><div id='game'></div>");
  globalThis.document = dom.window.document;
  let continued = false;
  const menu = new Menu({
    gameEl: dom.window.document.getElementById("game"),
    session: { status: "idle", opponentKind: "computer" },
    i18n: { t: (key) => key, onChange: () => null },
    sound: { play() {} },
    scores: {},
    presenter: {},
    onRestart() {},
    onOnline() {},
    onContinue: () => { continued = true; },
    hasContinue: () => true,
    doc: dom.window.document
  });
  menu.createMenu();
  const button = dom.window.document.querySelector("#continue-game");
  assert.ok(button);
  assert.equal(button.textContent, "onlineContinue");
  button.click();
  assert.equal(continued, true);
});
