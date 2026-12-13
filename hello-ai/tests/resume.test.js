import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { GameSession } from "../public/assets/js/app/game-session.js";
import { createOnline } from "../public/assets/js/online.js";
import { EventBus } from "../public/assets/js/services/event-bus.js";
import { createGameStore } from "../public/assets/js/services/game-store.js";
import { createStorage } from "../public/assets/js/services/storage.js";
import { makeFakeRtc } from "./helpers/fake-rtc.js";
import { memoryBackend, manualScheduler } from "./helpers.js";
import { makeEnv, workerFetch } from "./helpers/worker-env.js";
import { mac as makeStepMac } from "../public/assets/js/net/crypto-suite.js";
import { pendingPushSteps, reconcile } from "../public/assets/js/app/resume.js";

const local = (log, macs = log.map(() => "m"), extras = {}) => ({
  rev: log.length, log, macs, outbox: [], notation: "same", status: "playing", ...extras
});
const server = (log, extras = {}) => ({
  found: true, rev: log.length, log, macs: log.map(() => "m"), notation: "same", status: "playing", ...extras
});

async function postGameRoom(env, id, operation, body) {
  const room = env.GAMES.get(env.GAMES.idFromName(id));
  return room.fetch(new Request(`https://games/${operation}`, {
    method: "POST",
    body: JSON.stringify(body)
  }));
}

test("reconcile: matching revisions and notation continue", () => {
  assert.deepEqual(reconcile(local([[1, 2]]), server([[1, 2]])), [{ type: "continue" }]);
});

test("reconcile: server-ahead prefix fast-forwards", () => {
  assert.deepEqual(reconcile(local([[1, 2]]), server([[1, 2], [3, 4]])), [{
    type: "fast-forward", fromRev: 1, tail: [[3, 4]], log: [[1, 2], [3, 4]], macs: ["m", "m"]
  }]);
});

test("reconcile: local-ahead prefix pushes MAC-signed tail", () => {
  assert.deepEqual(reconcile(local([[1, 2], [3, 4]]), server([[1, 2]])), [{
    type: "push-local-tail", baseRev: 1, steps: [{ from: 3, to: 4, mac: "m" }],
    log: [[1, 2], [3, 4]], macs: ["m", "m"]
  }]);
});

test("reconcile: local-ahead steps without MACs stay local as server-behind", () => {
  assert.deepEqual(reconcile(local([[1, 2], [3, 4]], ["m", ""]), server([[1, 2]])), [{
    type: "server-behind", fromRev: 1, steps: [[3, 4]], macs: [""]
  }]);
});

test("reconcile: divergent logs are a conflict and overwrite nothing (§7)", () => {
  assert.deepEqual(reconcile(local([[1, 2]]), server([[5, 6]])), [{ type: "conflict", reason: "diverged" }]);
});

test("reconcile: a new game with no recorded notation yet continues", () => {
  assert.equal(reconcile(local([], [], { rev: 0, notation: "" }), server([], { rev: 0, notation: "w initial" }))[0].type, "continue");
});

test("reconcile: a same-log notation mismatch is a conflict", () => {
  assert.equal(reconcile(local([[1, 2]]), server([[1, 2]], { notation: "different" }))[0].reason, "notation-mismatch");
});

test("reconcile: equal logs with inconsistent revisions are a conflict", () => {
  assert.deepEqual(reconcile(local([[1, 2]], ["m"], { rev: 2 }), server([[1, 2]]))[0], {
    type: "conflict", reason: "revision-mismatch"
  });
});

test("reconcile: two different MACs for the same step are a conflict", () => {
  assert.deepEqual(reconcile(local([[1, 2]], ["x"]), server([[1, 2]])), [{ type: "conflict", reason: "mac-mismatch" }]);
});

test("reconcile: a server-finished result is terminal", () => {
  assert.deepEqual(reconcile(local([[1, 2]]), server([[1, 2]], { status: "over", result: { winnerColor: "white", reason: "resign" } })), [{
    type: "server-over", log: [[1, 2]], macs: ["m"], result: { winnerColor: "white", reason: "resign" }
  }]);
});

test("reconcile: local record with an expired/missing room stays local", () => {
  assert.deepEqual(reconcile(local([]), null), [{ type: "local-only", reason: "server-missing" }]);
  assert.deepEqual(reconcile(local([]), { found: false }), [{ type: "local-only", reason: "server-missing" }]);
});

test("reconcile: portable link with server record restores a local record", () => {
  assert.deepEqual(reconcile(null, server([[1, 2]])), [{ type: "restore-server", log: [[1, 2]], macs: ["m"] }]);
});

test("reconcile: no local or server record is not found", () => {
  assert.deepEqual(reconcile(null, null), [{ type: "not-found" }]);
  assert.deepEqual(reconcile(null, { found: false }), [{ type: "not-found" }]);
});

test("pendingPushSteps: own undelivered moves only, ordered and MAC-signed", () => {
  const record = {
    serverRev: 2,
    log: [[1, 2], [3, 4], [5, 6], [7, 8]],
    macs: ["a", "b", "c", "d"],
    outbox: [
      { rev: 4, from: 7, to: 8, mac: "d" },
      { rev: 3, from: 5, to: 6, mac: "c" },
      { rev: 4, from: 7, to: 8, mac: "" }
    ]
  };
  assert.deepEqual(pendingPushSteps(record).map((s) => s.rev), [3, 4]);
  assert.equal(pendingPushSteps({ ...record, serverRev: 4 }).length, 0);
});

test("pendingPushSteps: prepends the opponent's latest turn when the server lacks it", () => {
  const record = {
    serverRev: 1,
    log: [[1, 2], [3, 4], [5, 6]],
    macs: ["a", "b", "c"],
    outbox: [{ rev: 3, from: 5, to: 6, mac: "c" }]
  };
  assert.deepEqual(pendingPushSteps(record), [
    { rev: 2, from: 3, to: 4, mac: "b" },
    { rev: 3, from: 5, to: 6, mac: "c" }
  ]);
});

test("pendingPushSteps: a gap of several turns is composed from the log when every MAC is known", () => {
  const gap = {
    serverRev: 0,
    log: [[1, 2], [3, 4], [5, 6]],
    macs: ["a", "b", "c"],
    outbox: [{ rev: 3, from: 5, to: 6, mac: "c" }]
  };
  assert.deepEqual(pendingPushSteps(gap).map((s) => s.rev), [1, 2, 3]);
  const noMac = { ...gap, serverRev: 1, macs: ["a", "", "c"] };
  assert.deepEqual(pendingPushSteps(noMac).map((s) => s.rev), [3]);
  assert.deepEqual(pendingPushSteps(null), []);
});

test("resume opens the local checkpoint immediately when the server is unreachable", async () => {
  const dom = new JSDOM(`<!doctype html><body><div id="game"></div><div id="center"></div></body>`, {
    url: "https://game.test/#game=offline-game-1", pretendToBeVisual: true
  });
  const doc = dom.window.document;
  const previousDocument = globalThis.document;
  globalThis.document = doc;
  const storage = createStorage(() => memoryBackend());
  const store = createGameStore({ storage });
  store.save({
    id: "offline-game-1", mode: "live", ruleset: "british", myColor: "white",
    myName: "Ann", opponentName: "Bob", seatSecret: "s".repeat(24),
    log: [], macs: [], rev: 0, notation: "w initial", outbox: []
  });
  const bus = new EventBus();
  const session = new GameSession({ bus, scheduler: manualScheduler() });
  const online = createOnline({
    doc, config: {}, session, bus,
    i18n: { language: "en", onChange() {}, t: (key) => key },
    panel: {}, gameEl: doc.getElementById("game"), center: doc.getElementById("center"), storage,
    fetchImpl: async () => { throw new TypeError("network unavailable"); },
    RTC: makeFakeRtc().FakePC, locationRef: dom.window.location,
    historyRef: dom.window.history, gameStore: store
  });
  try {
    const resume = online.resume("offline-game-1");
    assert.equal(session.status, "playing", "local checkpoint is restored before the first network request settles");
    assert.deepEqual(await resume, { ok: true, id: "offline-game-1" });
    assert.equal(session.status, "playing");
    assert.equal(doc.querySelector(".online-notice").textContent, "onlineResumeOffline");
  } finally {
    online.stop();
    session.dispose();
    globalThis.document = previousDocument;
    dom.window.close();
  }
});

test("resume distinguishes a missing server room from a network outage", async () => {
  const dom = new JSDOM(`<!doctype html><body><div id="game"></div><div id="center"></div></body>`, {
    url: "https://game.test/#game=missing-room-01", pretendToBeVisual: true
  });
  const doc = dom.window.document;
  const previousDocument = globalThis.document;
  globalThis.document = doc;
  const storage = createStorage(() => memoryBackend());
  const store = createGameStore({ storage });
  store.save({
    id: "missing-room-01", mode: "live", ruleset: "british", myColor: "white",
    myName: "Ann", opponentName: "Bob", seatSecret: "s".repeat(24),
    log: [], macs: [], rev: 0, notation: "w initial", outbox: []
  });
  const { env } = await makeEnv();
  const bus = new EventBus();
  const session = new GameSession({ bus, scheduler: manualScheduler() });
  const online = createOnline({
    doc, config: {}, session, bus,
    i18n: { language: "en", onChange() {}, t: (key) => key },
    panel: {}, gameEl: doc.getElementById("game"), center: doc.getElementById("center"), storage,
    fetchImpl: workerFetch(env), RTC: makeFakeRtc().FakePC,
    locationRef: dom.window.location, historyRef: dom.window.history, gameStore: store
  });
  try {
    assert.deepEqual(await online.resume("missing-room-01"), { ok: true, id: "missing-room-01" });
    assert.equal(doc.querySelector(".online-notice").textContent, "onlineResumeServerMissing");
    assert.equal(session.status, "playing");
  } finally {
    online.stop();
    session.dispose();
    globalThis.document = previousDocument;
    dom.window.close();
  }
});

test("a draw offer made while the opponent was away is shown to them on resume, with Accept and Decline", async () => {
  const dom = new JSDOM(`<!doctype html><body><div id="game"></div><div id="center"></div></body>`, {
    url: "https://game.test/#game=resume-draw-01", pretendToBeVisual: true
  });
  const doc = dom.window.document;
  const previousDocument = globalThis.document;
  globalThis.document = doc;
  const storage = createStorage(() => memoryBackend());
  const store = createGameStore({ storage });
  const id = "resume-draw-01";
  const whiteSecret = "white-seat-secret-123456";
  const blackSecret = "black-seat-secret-123456";
  store.save({
    id, mode: "live", ruleset: "british", myColor: "black",
    myName: "Bob", opponentName: "Ann", seatSecret: blackSecret,
    log: [], macs: [], rev: 0, notation: "", outbox: []
  });
  const { env } = await makeEnv();
  await postGameRoom(env, id, "create", {
    id, ruleset: "british", mode: "async",
    seats: {
      white: { name: "Ann", secret: whiteSecret },
      black: { name: "Bob", secret: blackSecret }
    }
  });
  // Ann offers a draw while Bob is offline; the server keeps the question.
  const offered = await postGameRoom(env, id, "event", { seat: "white", secret: whiteSecret, type: "draw", action: "offer", _now: 1000 });
  assert.equal(offered.status, 200);
  const bus = new EventBus();
  const session = new GameSession({ bus, scheduler: manualScheduler() });
  const online = createOnline({
    doc, config: {}, session, bus,
    i18n: { language: "en", onChange() {}, t: (key) => key },
    panel: {}, gameEl: doc.getElementById("game"), center: doc.getElementById("center"), storage,
    fetchImpl: workerFetch(env), RTC: makeFakeRtc().FakePC,
    locationRef: dom.window.location, historyRef: dom.window.history, gameStore: store
  });
  try {
    assert.deepEqual(await online.resume(id), { ok: true, id });
    assert.equal(doc.querySelector(".online-notice").textContent, "drawOffered", "Bob is told a draw was offered");
    const ids = [...doc.querySelectorAll(".online-controls button")].map((node) => node.id);
    assert.deepEqual(ids, ["online-accept", "online-decline"], "Bob can accept or decline the offer");
    assert.equal(doc.querySelector(".online-controls").closest("details").open, true, "the question is shown without a click");
  } finally {
    online.stop();
    session.dispose();
    globalThis.document = previousDocument;
    dom.window.close();
  }
});

test("resume fast-forwards a server-ahead game and replaces the rendered session once", async () => {
  const dom = new JSDOM(`<!doctype html><body><div id="game"></div><div id="center"></div></body>`, {
    url: "https://game.test/#game=resume-server-01", pretendToBeVisual: true
  });
  const doc = dom.window.document;
  const previousDocument = globalThis.document;
  globalThis.document = doc;
  const storage = createStorage(() => memoryBackend());
  const store = createGameStore({ storage });
  const id = "resume-server-01";
  const seatSecret = "white-seat-secret-123456";
  store.save({
    id, mode: "live", ruleset: "british", myColor: "white",
    myName: "Ann", opponentName: "Bob", seatSecret,
    log: [], macs: [], rev: 0, notation: "w initial", outbox: []
  });
  const { env } = await makeEnv();
  await postGameRoom(env, id, "create", {
    id, ruleset: "british", mode: "live",
    seats: {
      white: { name: "Ann", secret: seatSecret },
      black: { name: "Bob", secret: "black-seat-secret-123456" }
    }
  });
  await postGameRoom(env, id, "push", {
    seat: "white",
    secret: seatSecret,
    baseRev: 0,
    steps: [{ from: 40, to: 33, mac: await makeStepMac(seatSecret, id, 1, 40, 33) }]
  });
  const bus = new EventBus();
  const session = new GameSession({ bus, scheduler: manualScheduler() });
  const online = createOnline({
    doc, config: {}, session, bus,
    i18n: { language: "en", onChange() {}, t: (key) => key },
    panel: {}, gameEl: doc.getElementById("game"), center: doc.getElementById("center"), storage,
    fetchImpl: workerFetch(env), RTC: makeFakeRtc().FakePC,
    locationRef: dom.window.location, historyRef: dom.window.history, gameStore: store
  });
  try {
    assert.deepEqual(await online.resume(id), { ok: true, id });
    assert.equal(session.snapshot().rev, 1);
    assert.deepEqual(store.get(id).log, [[40, 33]]);
    assert.equal(doc.querySelectorAll(".online-controls").length, 1);
    assert.equal(doc.querySelector(".online-notice").textContent, "onlineResumeFastForward");
  } finally {
    online.stop();
    session.dispose();
    globalThis.document = previousDocument;
    dom.window.close();
  }
});

test("portable resume restores a server-only game into local storage", async () => {
  const dom = new JSDOM(`<!doctype html><body><div id="game"></div><div id="center"></div></body>`, {
    url: "https://game.test/#game=portable-game-01", pretendToBeVisual: true
  });
  const doc = dom.window.document;
  const previousDocument = globalThis.document;
  globalThis.document = doc;
  const storage = createStorage(() => memoryBackend());
  const store = createGameStore({ storage });
  const id = "portable-game-01";
  const seatSecret = "white-seat-secret-123456";
  const { env } = await makeEnv();
  await postGameRoom(env, id, "create", {
    id, ruleset: "british", mode: "async",
    seats: {
      white: { name: "Ann", secret: seatSecret },
      black: { name: "Bob", secret: "black-seat-secret-123456" }
    }
  });
  await postGameRoom(env, id, "push", {
    seat: "white",
    secret: seatSecret,
    baseRev: 0,
    steps: [{ from: 40, to: 33, mac: await makeStepMac(seatSecret, id, 1, 40, 33) }]
  });
  const bus = new EventBus();
  const session = new GameSession({ bus, scheduler: manualScheduler() });
  const online = createOnline({
    doc, config: {}, session, bus,
    i18n: { language: "en", onChange() {}, t: (key) => key },
    panel: {}, gameEl: doc.getElementById("game"), center: doc.getElementById("center"), storage,
    fetchImpl: workerFetch(env), RTC: makeFakeRtc().FakePC,
    locationRef: dom.window.location, historyRef: dom.window.history, gameStore: store
  });
  try {
    assert.deepEqual(await online.resume(id, { secret: seatSecret }), { ok: true, id });
    const restored = store.get(id);
    assert.equal(restored.myColor, "white");
    assert.equal(restored.seatSecret, seatSecret);
    assert.deepEqual(restored.log, [[40, 33]]);
    assert.equal(session.snapshot().rev, 1);
  } finally {
    online.stop();
    session.dispose();
    globalThis.document = previousDocument;
    dom.window.close();
  }
});

test("resume without a local record or secret shows a dismissible not-found notice", async () => {
  const dom = new JSDOM(`<!doctype html><body><div id="game"></div><div id="center"></div></body>`, {
    url: "https://game.test/#game=missing-game", pretendToBeVisual: true
  });
  const doc = dom.window.document;
  const previousDocument = globalThis.document;
  globalThis.document = doc;
  const storage = createStorage(() => memoryBackend());
  const bus = new EventBus();
  const session = new GameSession({ bus, scheduler: manualScheduler() });
  const online = createOnline({
    doc, config: {}, session, bus,
    i18n: { language: "en", onChange() {}, t: (key) => key },
    panel: {}, gameEl: doc.getElementById("game"), center: doc.getElementById("center"), storage,
    fetchImpl: async () => { throw new Error("resume should not make a request without a seat secret"); },
    RTC: makeFakeRtc().FakePC, locationRef: dom.window.location,
    historyRef: dom.window.history, gameStore: createGameStore({ storage })
  });
  try {
    assert.deepEqual(await online.resume("missing-game"), { ok: false, reason: "not-found" });
    assert.equal(doc.querySelector(".lobby-notice").textContent, "onlineResumeNotFound");
    doc.getElementById("lobby-back").click();
    assert.equal(doc.getElementById("lobby"), null);
  } finally {
    online.stop();
    session.dispose();
    globalThis.document = previousDocument;
    dom.window.close();
  }
});

test("isReplayable rejects unknown rulesets and illegal or malformed logs (REVIEW §3.1)", async () => {
  const { isReplayable } = await import("../public/assets/js/app/resume.js");
  assert.equal(isReplayable({ ruleset: "british", log: [] }), true);
  assert.equal(isReplayable({ ruleset: "nope", log: [] }), false);
  assert.equal(isReplayable({ ruleset: "british", log: [[1, 1]] }), false);
  assert.equal(isReplayable({ ruleset: "british", log: "not-an-array" }), false);
  assert.equal(isReplayable(null), false);
});

test("a finished game stays local until the peer confirms, then is dropped (REVIEW §3.4)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const dom = new JSDOM(`<!doctype html><body><div id="game"></div><div id="center"></div></body>`, {
    url: "https://game.test/#game=finish-keep-01", pretendToBeVisual: true
  });
  const doc = dom.window.document;
  const previousDocument = globalThis.document;
  globalThis.document = doc;
  const storage = createStorage(() => memoryBackend());
  const store = createGameStore({ storage });
  const id = "finish-keep-01";
  const white = "white-seat-secret-123456";
  const black = "black-seat-secret-123456";
  store.save({
    id, mode: "live", ruleset: "british", myColor: "white",
    myName: "Ann", opponentName: "Bob", seatSecret: white,
    log: [], macs: [], rev: 0, notation: "w initial", outbox: []
  });
  const { env } = await makeEnv();
  await postGameRoom(env, id, "create", {
    id, ruleset: "british", mode: "live",
    seats: { white: { name: "Ann", secret: white }, black: { name: "Bob", secret: black } }
  });
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
  const bus = new EventBus();
  const session = new GameSession({ bus, scheduler: manualScheduler() });
  const online = createOnline({
    doc, config: {}, session, bus,
    i18n: { language: "en", onChange() {}, t: (key) => key },
    panel: {}, gameEl: doc.getElementById("game"), center: doc.getElementById("center"), storage,
    fetchImpl: workerFetch(env), RTC: makeFakeRtc().FakePC,
    locationRef: dom.window.location, historyRef: dom.window.history, gameStore: store
  });
  try {
    assert.deepEqual(await online.resume(id), { ok: true, id });
    session.finish("computer", "resign");
    await settle();
    assert.equal(store.get(id).status, "over");
    t.mock.timers.tick(61 * 1000);
    await settle();
    assert.ok(store.get(id), "the record survives the old 60 s window while the peer has not confirmed");
    await postGameRoom(env, id, "confirm", { seat: "black", secret: black });
    t.mock.timers.tick(5 * 60 * 1000);
    await settle();
    assert.equal(store.get(id), null, "the record is dropped once the server reports peerConfirmed");
  } finally {
    online.stop();
    session.dispose();
    globalThis.document = previousDocument;
    dom.window.close();
  }
});
