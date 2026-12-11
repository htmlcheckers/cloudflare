import test from "node:test";
import assert from "node:assert/strict";
import { OnlineNode } from "../public/assets/js/net/node.js";
import { createSuite } from "../public/assets/js/net/crypto-suite.js";
import { BootstrapClient } from "../public/assets/js/net/bootstrap-client.js";
import { SimNet, realClock, seededRng } from "./helpers/sim.js";
import { makeEnv, workerFetch } from "./helpers/worker-env.js";

const until = async (cond, ms = 15000, label = "condition") => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
};

const FAST = {
  greeter: { epochMs: 400, tickMs: 80, hotMs: 30, minUptimeMs: 0 },
  config: { maintainMs: 150, isolatedMs: 1500, retryMinMs: 250, retrySpreadMs: 250, anchorMs: 0, greeterHoldMs: 1000 },
  mesh: { digestMs: 400, shuffleMs: 250, repairMs: 120, sweepMs: 400, linkTimeoutMs: 3000, refreshMs: 2000, graftMs: 150 }
};

const fourPeersJoin = async ({ wsEnabled = false } = {}) => {
  const { env, keys } = await makeEnv();
  const suite = createSuite({ serverPublicJwk: keys.publicJwk });
  const net = new SimNet({ clock: realClock, rng: seededRng(5), minLatency: 2, maxLatency: 8 });
  const nodes = [];
  const add = (name) => {
    const client = new BootstrapClient({ fetchImpl: workerFetch(env) });
    const node = new OnlineNode({
      suite, clock: realClock, name, api: client, connectors: net.connectors(name), wsEnabled,
      ...FAST
    });
    nodes.push(node);
    return node;
  };
  try {
    const [a, b, c, d] = ["Ann", "Bob", "Cy", "Di"].map(add);
    await a.start();
    await until(() => a.state === "seed", 3000, "A to become the seed greeter");
    await new Promise((r) => setTimeout(r, 300));
    await b.start();
    await until(() => a.mesh.degree >= 1 && b.mesh.degree >= 1, 8000, "A and B linked");
    await c.start();
    await d.start();
    await until(() => nodes.every((n) => n.mesh.degree >= 1), 15000, "everyone linked");

    await a.hostGame({ ruleset: "british", color: "white", room: { id: "room1234", claim: "c".repeat(16) } });
    await until(() => d.mesh.listings().some((l) => l.owner === a.id && l.name === "Ann"), 8000, "D to see A's listing");
    assert.equal(d.mesh.listings().find((l) => l.owner === a.id).room, "room1234");
  } finally {
    nodes.forEach((n) => n.stop());
  }
};

test("real crypto + real Worker routes: four peers join and see a room listing", { timeout: 60000 }, () => fourPeersJoin());

test("with WebSocket blocked (APP_WS on, every socket fails) the same four peers still join over REST", { timeout: 60000 }, async () => {
  const attempts = [];
  class BlockedWebSocket {
    constructor(url) {
      this.listeners = {};
      attempts.push(url);
      queueMicrotask(() => this.emit("error"));
    }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    emit(type) { for (const fn of this.listeners[type] || []) fn({}); }
    send() {}
    close() {}
  }
  // BootstrapClient has no base here, so the socket URL needs an origin; fetches are unaffected.
  const savedWS = globalThis.WebSocket;
  const savedLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  globalThis.WebSocket = BlockedWebSocket;
  Object.defineProperty(globalThis, "location", { value: { href: "https://game.test/" }, configurable: true, writable: true });
  try {
    await fourPeersJoin({ wsEnabled: true });
    assert.equal(attempts.length > 0, true, "the lobby socket was tried and blocked");
  } finally {
    globalThis.WebSocket = savedWS;
    if (savedLocation) Object.defineProperty(globalThis, "location", savedLocation); else delete globalThis.location;
  }
});
