import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { InstallService } from "../public/assets/js/services/install.js";
import { Menu } from "../public/assets/js/ui/menu.js";

function fakeWindow({ standalone = false } = {}) {
  const target = new EventTarget();
  target.matchMedia = () => ({ matches: standalone });
  return target;
}

function promptEvent(outcome = "accepted") {
  const event = new Event("beforeinstallprompt", { cancelable: true });
  event.prompted = false;
  event.prompt = () => { event.prompted = true; };
  event.userChoice = Promise.resolve({ outcome });
  return event;
}

test("install service exposes the deferred browser prompt once", async () => {
  const win = fakeWindow();
  const install = new InstallService({ win });
  assert.equal(install.canInstall(), false);
  const event = promptEvent("accepted");
  win.dispatchEvent(event);
  assert.equal(event.defaultPrevented, true, "the browser mini-infobar is suppressed");
  assert.equal(install.canInstall(), true);
  assert.equal(await install.install(), "accepted");
  assert.equal(event.prompted, true);
  assert.equal(install.canInstall(), false, "a prompt can only be shown once");
  assert.equal(await install.install(), "unavailable");
});

test("already-installed apps never offer the install option", () => {
  const install = new InstallService({ win: fakeWindow({ standalone: true }) });
  assert.equal(install.installed, true);
});

test("the menu always offers Install app, except in an installed app", () => {
  const dom = new JSDOM("<!doctype html><div id='game'></div>");
  const doc = dom.window.document;
  globalThis.document = doc;
  const build = (win) => {
    const menu = new Menu({
      gameEl: doc.getElementById("game"),
      session: { status: "idle", opponentKind: "computer", ruleset: "british" },
      i18n: { language: "en", onChange() {}, t: (key) => key }, sound: { play() {} }, scores: {}, presenter: {},
      onRestart() {}, onOnline() {}, install: new InstallService({ win }), doc
    });
    menu.createMenu();
    return menu;
  };
  build(fakeWindow());
  const button = doc.getElementById("install-app");
  assert.ok(button, "the button exists in the main menu");
  assert.equal(button.hidden, false);
  assert.equal(doc.getElementById("install-hint").hidden, true);
  doc.getElementById("game").replaceChildren();
  build(fakeWindow({ standalone: true }));
  assert.equal(doc.getElementById("install-app").hidden, true);
});

test("without a browser prompt, Install app explains the browser menu", () => {
  const dom = new JSDOM("<!doctype html><div id='game'></div>");
  const doc = dom.window.document;
  globalThis.document = doc;
  const menu = new Menu({
    gameEl: doc.getElementById("game"),
    session: { status: "idle", opponentKind: "computer", ruleset: "british" },
    i18n: { language: "en", onChange() {}, t: (key) => key }, sound: { play() {} }, scores: {}, presenter: {},
    onRestart() {}, onOnline() {}, install: new InstallService({ win: fakeWindow() }), doc
  });
  menu.createMenu();
  menu.installHint.hidden = true;
  menu.installButton.click();
  assert.equal(menu.installHint.hidden, false);
});
