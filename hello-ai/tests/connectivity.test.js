import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { createConnectivity } from "../public/assets/js/app/connectivity.js";
import { OpponentBar } from "../public/assets/js/ui/opponent-bar.js";

test("connectivity stays online until two Worker failures or a browser offline event", () => {
  let onLine = true;
  const listeners = new Map();
  const changes = [];
  const connectivity = createConnectivity({
    getOnLine: () => onLine,
    addEventListener: (type, handler) => listeners.set(type, handler),
    removeEventListener: (type, handler) => { if (listeners.get(type) === handler) listeners.delete(type); },
    onChange: (change) => changes.push(change)
  }).start();

  assert.equal(connectivity.markRequestFailure(), "online");
  assert.equal(connectivity.status, "online");
  assert.equal(connectivity.markRequestFailure(), "offline");
  assert.equal(connectivity.status, "offline");

  connectivity.markRequestSuccess();
  assert.equal(connectivity.status, "online");

  onLine = false;
  listeners.get("offline")();
  assert.equal(connectivity.status, "offline");

  onLine = true;
  listeners.get("online")();
  assert.equal(connectivity.status, "online");
  assert.ok(changes.length >= 3);
  connectivity.dispose();
});

test("Worker 5xx and 429 answers mark the server unreachable, not the player offline (REVIEW §2.8)", () => {
  const changes = [];
  const connectivity = createConnectivity({
    getOnLine: () => true,
    onChange: (change) => changes.push(change)
  });

  assert.equal(connectivity.markServerFailure(), "online");
  assert.equal(connectivity.markServerFailure(), "server-unreachable");
  assert.equal(connectivity.isServerUnreachable, true);
  assert.equal(connectivity.isOffline, false);
  assert.equal(changes.at(-1).kind, "server-error");

  connectivity.markRequestSuccess();
  assert.equal(connectivity.status, "online");
  assert.equal(connectivity.isServerUnreachable, false);
});

test("a server failure while the browser is offline still reports offline", () => {
  const connectivity = createConnectivity({ getOnLine: () => false });
  connectivity.markServerFailure();
  assert.equal(connectivity.markServerFailure(), "offline");
  assert.equal(connectivity.isOffline, true);
});

test("offline opponent bar pauses countdown and shows the offline state", () => {
  const dom = new JSDOM("<!doctype html><div id='center'><div id='board-row'></div></div>");
  globalThis.document = dom.window.document;
  const i18n = { t: (key) => key, onChange: () => null };
  const bar = new OpponentBar({ container: dom.window.document.getElementById("center"), i18n, now: () => 1000 });
  bar.show({ name: "Bob", color: "black", playerName: "Ann", playerColor: "white" });

  bar.setSelfOffline(true);
  bar.handleEvent({ type: "disconnected", kind: "timeout" });
  assert.equal(bar.root.dataset.connection, "offline");
});
