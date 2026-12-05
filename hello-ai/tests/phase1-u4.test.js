import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { EventBus } from "../public/assets/js/services/event-bus.js";
import { createOnline } from "../public/assets/js/online.js";
import { makeEnv, workerFetch } from "./helpers/worker-env.js";
import { makeFakeRtc } from "./helpers/fake-rtc.js";

const dom = new JSDOM(`<!doctype html><body><div id="game"></div><div id="center"></div></body>`, { pretendToBeVisual: true, url: "https://game.test/" });
globalThis.document = dom.window.document;
const doc = dom.window.document;
const i18n = { language: "en", onChange() {}, t: (key, params) => (params ? `${key}${JSON.stringify(params)}` : key) };

const fast = {
  greeter: { epochMs: 400, tickMs: 80, hotMs: 30, minUptimeMs: 0 },
  config: { maintainMs: 150, isolatedMs: 1500, retryMinMs: 250, retrySpreadMs: 250, anchorMs: 0 },
  mesh: { digestMs: 400, shuffleMs: 250, repairMs: 120, sweepMs: 400, linkTimeoutMs: 3000, gameTimeoutMs: 5000, resendMs: 1000, refreshMs: 2000, graftMs: 150 }
};

function make(env, locationRef) {
  const store = new Map();
  return createOnline({
    doc, config: {}, session: { opponentKind: "computer" }, bus: new EventBus(), i18n, panel: {},
    gameEl: doc.getElementById("game"), center: doc.getElementById("center"),
    storage: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
    fetchImpl: workerFetch(env), RTC: makeFakeRtc().FakePC, locationRef,
    clipboard: { writeText: async () => {} }, nodeOptions: fast
  });
}

test("opening the lobby with an invite hash consumes it, shows 'joining', and a failed join stays in the lobby", { timeout: 30000 }, async () => {
  const { env } = await makeEnv();
  const locationRef = { origin: "https://game.test", pathname: "/", hash: "#join=not-a-real-invite" };
  const online = make(env, locationRef);
  assert.ok(online);
  try {
    const opened = online.open();
    assert.equal(doc.querySelector(".lobby-notice").textContent, "onlineJoiningInvite");
    await opened;
    assert.equal(locationRef.hash, "", "the hash is consumed so a reload does not retry");
    assert.equal(doc.querySelector(".lobby-error").textContent, "onlineGameTaken");
    assert.equal(doc.querySelector(".lobby-notice").textContent, "", "the error replaces the 'joining' notice");
    assert.ok(doc.querySelector("#lobby"), "the lobby stays open");
  } finally {
    online.stop();
    doc.getElementById("game").replaceChildren();
  }
});

test("without an invite hash the lobby opens quietly", { timeout: 30000 }, async () => {
  const { env } = await makeEnv();
  const online = make(env, { origin: "https://game.test", pathname: "/", hash: "" });
  try {
    await online.open();
    assert.equal(doc.querySelector(".lobby-notice").textContent, "");
    assert.equal(doc.querySelector(".lobby-error").textContent, "");
  } finally {
    online.stop();
    doc.getElementById("game").replaceChildren();
  }
});
