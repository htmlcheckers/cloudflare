import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { Menu } from "../public/assets/js/ui/menu.js";

test("main menu has no Continue; saved computer games are listed under vs-computer and can be resumed", () => {
  const dom = new JSDOM("<!doctype html><div id='game'></div>");
  const doc = dom.window.document;
  globalThis.document = doc;
  let resumedId = null;
  const game = { id: "g1", opponentKind: "computer", persona: "Ada", ruleset: "british", createdAt: 0, myName: "You" };
  const menu = new Menu({
    gameEl: doc.getElementById("game"),
    session: { status: "idle", opponentKind: "computer" },
    i18n: { t: (key) => key, onChange: () => null },
    sound: { play() {} },
    scores: {},
    presenter: {},
    getComputerGames: () => [game],
    onResumeComputerGame: (id) => { resumedId = id; },
    onRestart() {},
    onOnline() {},
    doc
  });
  menu.createMenu();
  assert.equal(doc.querySelector("#continue-game"), null);

  doc.getElementById("vs-computer").click();
  doc.getElementById("continue-computer").click();
  const resume = doc.querySelector('.computer-saved-game[data-game-id="g1"] .computer-resume');
  assert.ok(resume);
  resume.click();
  assert.equal(resumedId, "g1");
});

test("vs computer offers Continue (greyed without saved games) and New; New opens the setup screen", () => {
  const dom = new JSDOM("<!doctype html><div id='game'></div>");
  const doc = dom.window.document;
  globalThis.document = doc;
  const session = { status: "idle", opponentKind: "computer", humanColor: "white", difficulty: "easy", ruleset: "british", configure() {}, start() {} };
  const menu = new Menu({
    gameEl: doc.getElementById("game"),
    session,
    i18n: { t: (key) => key, onChange: () => null },
    sound: { play() {} },
    scores: {},
    presenter: {},
    getComputerGames: () => [],
    onResumeComputerGame() {},
    onRestart() {},
    onOnline() {},
    doc
  });
  menu.createMenu();
  doc.getElementById("vs-computer").click();
  assert.equal(doc.getElementById("continue-computer").disabled, true);
  assert.equal(doc.getElementById("start-computer"), null);
  doc.getElementById("new-computer").click();
  assert.ok(doc.getElementById("start-computer"));
  assert.ok(doc.getElementById("difficulty-select"));
});
