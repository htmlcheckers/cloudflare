import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { EventBus } from "../public/assets/js/services/event-bus.js";
import { createOnline } from "../public/assets/js/online.js";
import { LobbyView } from "../public/assets/js/ui/lobby-view.js";
import { makeEnv, workerFetch } from "./helpers/worker-env.js";
import { makeFakeRtc } from "./helpers/fake-rtc.js";

const dom = new JSDOM("<!doctype html><body><div id=\"game\"></div><div id=\"center\"></div></body>", {
  pretendToBeVisual: true,
  url: "https://game.test/"
});
globalThis.document = dom.window.document;
const doc = dom.window.document;
const i18n = { language: "en", onChange() {}, t: (key, params) => (params ? `${key}${JSON.stringify(params)}` : key) };

test("lobby status pill reflects each state and only offers Retry on failure", () => {
  const calls = [];
  const root = doc.createElement("div");
  const view = new LobbyView({
    gameEl: root,
    i18n,
    actions: { onRetry: () => calls.push("retry") }
  });
  view.show();
  const status = root.querySelector(".lobby-status");
  const retry = root.querySelector("#lobby-retry");

  for (const state of ["connecting", "seed", "online", "failed"]) {
    view.setStatus({ state, peers: 7 });
    assert.equal(status.dataset.state, state);
    assert.equal(retry.hidden, state !== "failed");
    if (state === "online") assert.match(status.textContent, /onlineStatusOnline.*7/);
  }
  assert.equal(retry.textContent, "onlineRetry");
  retry.click();
  assert.deepEqual(calls, ["retry"]);
  view.hide();
});

test("Retry stops the failed node and starts a fresh lobby node", { timeout: 30000 }, async () => {
  const { env } = await makeEnv();
  const callWorker = workerFetch(env);
  let sessionCalls = 0;
  const fetchImpl = (url, init) => {
    if (url === "/api/session" && sessionCalls++ === 0) {
      return Promise.resolve(new Response(JSON.stringify({ error: "temporary" }), {
        status: 503,
        headers: { "Content-Type": "application/json" }
      }));
    }
    return callWorker(url, init);
  };
  const gameEl = doc.getElementById("game");
  const online = createOnline({
    doc,
    config: {},
    session: {},
    bus: new EventBus(),
    i18n,
    panel: {},
    gameEl,
    center: doc.getElementById("center"),
    fetchImpl,
    RTC: makeFakeRtc().FakePC,
    locationRef: { origin: "https://game.test", pathname: "/", hash: "" },
    nodeOptions: {
      greeter: { epochMs: 400, tickMs: 80, hotMs: 30, minUptimeMs: 0 },
      config: { maintainMs: 150, retryMinMs: 250, retrySpreadMs: 250, anchorMs: 0 }
    }
  });
  const until = async (condition) => {
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      if (condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("timed out waiting for retry");
  };

  try {
    await online.open();
    assert.equal(gameEl.querySelector(".lobby-status").dataset.state, "failed");
    const retry = gameEl.querySelector("#lobby-retry");
    assert.equal(retry.hidden, false);
    retry.click();
    await until(() => ["seed", "online"].includes(gameEl.querySelector(".lobby-status").dataset.state));
    assert.equal(sessionCalls, 2, "retry creates a fresh session/node");
    assert.equal(retry.hidden, true);
  } finally {
    online.stop();
    gameEl.replaceChildren();
  }
});
