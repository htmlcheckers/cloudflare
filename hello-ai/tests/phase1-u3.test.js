import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { OnlineControls } from "../public/assets/js/ui/online-controls.js";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
globalThis.document = dom.window.document;
const doc = dom.window.document;
const i18n = { language: "en", onChange() {}, t: (key) => key };

function fakeSchedule() {
  const timers = [];
  return {
    schedule(fn, ms) {
      const timer = { fn, ms, active: true };
      timers.push(timer);
      return () => { timer.active = false; };
    },
    fire() {
      const timer = timers.find((t) => t.active);
      timer.active = false;
      timer.fn();
    },
    get active() { return timers.filter((t) => t.active).length; },
    timers
  };
}

function make() {
  const calls = [];
  const remote = new Proxy({}, { get: (_, name) => (...args) => calls.push([name, ...args]) });
  const container = doc.createElement("div");
  doc.body.append(container);
  const clock = fakeSchedule();
  const controls = new OnlineControls({ container, i18n, remote, schedule: clock.schedule });
  const $ = (id) => container.querySelector(`#${id}`);
  const notice = () => container.querySelector(".online-notice").textContent;
  return { controls, calls, clock, $, notice };
}
const resigned = (calls) => calls.filter(([name]) => name === "resign").length;

test("one click on Resign only asks for confirmation", () => {
  const { calls, $, notice, clock, controls } = make();
  assert.equal(controls.root.tagName, "DETAILS");
  assert.equal(controls.root.open, false, "game actions menu starts collapsed");
  assert.equal(controls.root.querySelector("summary").textContent, "onlineGameActions");
  $("online-resign").click();
  assert.equal(resigned(calls), 0);
  assert.equal(notice(), "resignConfirm");
  assert.ok($("online-resign-yes") && $("online-resign-no"));
  assert.equal($("online-resign"), null);
  assert.equal(clock.timers[0].ms, 5000);
});

test("Yes resigns exactly once and clears the question", () => {
  const { calls, $, notice, clock } = make();
  $("online-resign").click();
  $("online-resign-yes").click();
  assert.equal(resigned(calls), 1);
  assert.equal(notice(), "");
  assert.equal(clock.active, 0, "timer cancelled");
});

test("No and the 5 s timeout both restore the idle buttons without resigning", () => {
  const { calls, $, notice, clock } = make();
  $("online-resign").click();
  $("online-resign-no").click();
  assert.ok($("online-resign") && $("online-draw"));
  assert.equal(notice(), "");
  assert.equal(clock.active, 0);

  $("online-resign").click();
  clock.fire();
  assert.ok($("online-resign"));
  assert.equal(notice(), "");
  assert.equal(resigned(calls), 0);
});

test("an incoming draw offer, game over or dispose cancels a pending confirmation", () => {
  let t = make();
  t.$("online-resign").click();
  t.controls.handle({ type: "draw-offer" });
  assert.equal(t.clock.active, 0);
  assert.equal(t.controls.root.open, true, "incoming offer opens the action menu");
  assert.ok(t.$("online-accept"));
  assert.equal(t.notice(), "drawOffered");

  t = make();
  t.$("online-resign").click();
  t.controls.gameOver();
  assert.equal(t.clock.active, 0);
  assert.equal(t.$("online-resign-yes"), null);

  t = make();
  t.$("online-resign").click();
  t.controls.dispose();
  assert.equal(t.clock.active, 0);
});

test("Draw still works with a single click", () => {
  const { calls, $, notice } = make();
  $("online-draw").click();
  assert.deepEqual(calls.at(-1), ["offerDraw"]);
  assert.equal(notice(), "onlineDrawSent");
});
