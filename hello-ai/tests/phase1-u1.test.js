import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { LobbyView } from "../public/assets/js/ui/lobby-view.js";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
globalThis.document = dom.window.document;
const doc = dom.window.document;
const i18n = { language: "en", onChange() {}, t: (key, params) => (params ? `${key}${JSON.stringify(params)}` : key) };

function make(options = {}) {
  const calls = [];
  const actions = new Proxy({}, { get: (_, name) => (...args) => calls.push([name, ...args]) });
  const root = doc.createElement("div");
  doc.body.append(root);
  const view = new LobbyView({ gameEl: root, i18n, actions, ...options });
  view.show();
  return { view, root, calls };
}

test("setNotice renders in .lobby-notice (not the red error) and the two messages exclude each other", () => {
  const { view, root } = make();
  const notice = root.querySelector(".lobby-notice");
  const error = root.querySelector(".lobby-error");
  assert.equal(notice.getAttribute("role"), "status");
  assert.equal(error.getAttribute("role"), "alert");
  view.setNotice("onlineLinkCopied");
  assert.equal(notice.textContent, "onlineLinkCopied");
  assert.equal(error.textContent, "");
  view.setError("onlineFailed");
  assert.equal(error.textContent, "onlineFailed");
  assert.equal(notice.textContent, "", "an error replaces the notice");
  view.setNotice("onlineCopyManual");
  assert.equal(error.textContent, "", "a notice replaces the error");
  view.setError(null);
  assert.equal(notice.textContent, "onlineCopyManual", "clearing the error keeps a notice");
  view.setNotice(null);
  assert.equal(notice.textContent, "");
});

test("selectInviteField selects the whole invite link for manual copying", () => {
  const { view, root } = make();
  assert.equal(view.selectInviteField(), false, "no field before hosting");
  const url = "https://game.test/#join=abc";
  view.setWaiting(true, url);
  assert.equal(view.selectInviteField(), true);
  const field = root.querySelector(".lobby-invite-url");
  assert.equal(doc.activeElement, field);
  assert.equal(field.selectionStart, 0);
  assert.equal(field.selectionEnd, url.length);
  view.setWaiting(false);
  assert.equal(view.selectInviteField(), false, "field removed when not waiting");
});

test("Copy always shown for private games; Share only when the browser can share", () => {
  const url = "https://game.test/#join=abc";
  let { view, root, calls } = make();
  view.setWaiting(true, url);
  assert.ok(root.querySelector("#lobby-copy"));
  assert.equal(root.querySelector("#lobby-share"), null);
  root.querySelector("#lobby-copy").click();
  assert.deepEqual(calls.at(-1), ["onCopy", url]);

  ({ view, root, calls } = make({ canShare: true }));
  view.setWaiting(true, url);
  root.querySelector("#lobby-share").click();
  assert.deepEqual(calls.at(-1), ["onShare", url]);

  ({ view, root } = make({ canShare: true }));
  view.setWaiting(true, null);
  assert.equal(root.querySelector("#lobby-share"), null, "public games have no link to share");
});

test("the compact lobby restores and remembers game selections", () => {
  const values = new Map([
    ["onlineRuleset", "british"],
    ["onlineColor", "black"],
    ["onlineVisibility", "private"]
  ]);
  const storage = {
    get: (key, fallback) => values.has(key) ? values.get(key) : fallback,
    set: (key, value) => values.set(key, value)
  };
  const { root } = make({ storage });
  assert.equal(root.querySelector("#lobby-ruleset").value, "british");
  assert.equal(root.querySelector("#lobby-color").value, "black");
  assert.equal(root.querySelector("#lobby-visibility").value, "private");
  assert.ok(root.querySelector(".lobby-play"));
  assert.ok(root.querySelector(".lobby-host"));
  assert.ok(root.querySelector(".lobby-invite"));
  assert.equal(root.querySelector(".lobby-host").open, false);

  root.querySelector("#lobby-ruleset").value = "international";
  root.querySelector("#lobby-ruleset").dispatchEvent(new dom.window.Event("change"));
  root.querySelector("#lobby-color").value = "white";
  root.querySelector("#lobby-color").dispatchEvent(new dom.window.Event("change"));
  root.querySelector("#lobby-visibility").value = "public";
  root.querySelector("#lobby-visibility").dispatchEvent(new dom.window.Event("change"));
  assert.equal(values.get("onlineRuleset"), "international");
  assert.equal(values.get("onlineColor"), "white");
  assert.equal(values.get("onlineVisibility"), "public");
});
