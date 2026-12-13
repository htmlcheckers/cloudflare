import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { GameSession } from "../public/assets/js/app/game-session.js";
import { createOnline } from "../public/assets/js/online.js";
import { EventBus } from "../public/assets/js/services/event-bus.js";
import {
  ACTIVE_TTL_MS,
  FINISHED_TTL_MS,
  INDEX_KEY,
  INDEX_LIMIT,
  LAST_GAME_KEY,
  RECORD_PREFIX,
  SCHEMA_VERSION,
  createGameStore
} from "../public/assets/js/services/game-store.js";
import { createStorage } from "../public/assets/js/services/storage.js";
import { channelPair, settle } from "./helpers/channels.js";
import { makeFakeRtc } from "./helpers/fake-rtc.js";
import { makeEnv, workerFetch } from "./helpers/worker-env.js";
import { manualScheduler, memoryBackend } from "./helpers.js";

test("save, get, index, lastGame, and reload from a fresh store instance", () => {
  const backend = memoryBackend();
  const storage = createStorage(() => backend);
  let t = 1000;
  const store = createGameStore({ storage, now: () => t });

  const saved = store.save({
    id: "g1",
    mode: "live",
    ruleset: "british",
    myColor: "white",
    myName: "Ann",
    opponentName: "Bob",
    persona: "Lucas",
    seatSecret: "sec-1",
    log: [[40, 33]],
    macs: ["m1"],
    rev: 1,
    notation: "b ...",
    status: "playing"
  }, { myTurn: false });

  assert.equal(saved.ok, true);
  assert.equal(saved.record.v, SCHEMA_VERSION);
  assert.equal(store.getLastGameId(), "g1");

  // Simulate reload: fresh storage wrapper & store reading the same backend.
  const reloadedStore = createGameStore({ storage: createStorage(() => backend), now: () => t + 500 });
  const loaded = reloadedStore.get("g1");
  assert.equal(loaded.v, 1);
  assert.equal(loaded.opponentName, "Bob");
  assert.equal(loaded.persona, "Lucas");
  assert.deepEqual(loaded.log, [[40, 33]]);
  assert.equal(reloadedStore.getLastGame().id, "g1");
  assert.deepEqual(reloadedStore.list(), [{
    id: "g1",
    myName: "Ann",
    opponentName: "Bob",
    seatOpen: false,
    ruleset: "british",
    myColor: "white",
    opponentKind: "remote",
    status: "playing",
    myTurn: false,
    updatedAt: 1000
  }]);

  // Corrupt JSON in storage is handled gracefully without throwing.
  backend.setItem(`${RECORD_PREFIX}corrupt`, "{bad json");
  backend.setItem(INDEX_KEY, "{bad json");
  assert.equal(reloadedStore.get("corrupt"), null);
  assert.deepEqual(reloadedStore.list(), []);
});

test("myTurn is derived from the notation when the caller does not pass it (REVIEW §3.4)", () => {
  const store = createGameStore({ storage: createStorage(() => memoryBackend()), now: () => 1000 });
  const base = { mode: "live", ruleset: "british", myColor: "black", seatSecret: "sec", log: [[40, 33]], macs: ["m"], rev: 1, status: "playing" };

  // White has moved; black (us) is to move.
  store.save({ ...base, id: "joined-late", notation: "b ..../...." });
  assert.equal(store.list().find((g) => g.id === "joined-late").myTurn, true);

  // Black's own move was not last: white is to move, so black is waiting.
  store.save({ ...base, id: "waiting", notation: "w ..../...." });
  assert.equal(store.list().find((g) => g.id === "waiting").myTurn, false);
});

test("prune enforces 30d active TTL, 7d finished TTL, and 20-entry index cap", () => {
  const backend = memoryBackend();
  const storage = createStorage(() => backend);
  let t = 100_000_000_000;
  const store = createGameStore({ storage, now: () => t });

  store.save({ id: "old-finished", status: "over", updatedAt: t - FINISHED_TTL_MS - 10 });
  store.save({ id: "old-active", status: "playing", updatedAt: t - ACTIVE_TTL_MS - 10 });
  for (let i = 0; i < INDEX_LIMIT + 3; i++) {
    store.save({ id: `g-${i}`, status: "playing", updatedAt: t + i });
  }

  const entries = store.list();
  assert.equal(entries.length, INDEX_LIMIT);
  assert.equal(entries[0].id, `g-${INDEX_LIMIT + 2}`);
  assert.equal(backend.getItem(`${RECORD_PREFIX}old-finished`), null);
  assert.equal(backend.getItem(`${RECORD_PREFIX}old-active`), null);
  assert.equal(backend.getItem(`${RECORD_PREFIX}g-0`), null);

  // Finishing the last game promotes the next active game (or clears lastGame if none).
  const saved = store.markOver(`g-${INDEX_LIMIT + 2}`, { winnerColor: "white", reason: "resign" });
  assert.equal(saved.record.status, "over");
  assert.notEqual(store.getLastGameId(), `g-${INDEX_LIMIT + 2}`);
  for (const entry of store.list()) store.remove(entry.id);
  assert.equal(backend.getItem(LAST_GAME_KEY), null);
});

test("quota failures degrade to a warning without throwing and flush() retries when space frees", () => {
  const backend = memoryBackend();
  let failWrites = false;
  const limitedBackend = {
    getItem: (k) => backend.getItem(k),
    setItem: (k, v) => {
      if (failWrites) throw new Error("QuotaExceededError");
      backend.setItem(k, v);
    },
    removeItem: (k) => backend.removeItem(k)
  };
  const storage = createStorage(() => limitedBackend);
  const warnings = [];
  const store = createGameStore({ storage, onWarning: (w) => warnings.push(w) });

  store.save({ id: "old-done", status: "over", updatedAt: 100 });
  failWrites = true;
  const res = store.save({ id: "live-1", status: "playing", log: [[40, 33]], macs: ["mac"] });
  assert.equal(res.ok, false);
  assert.equal(res.quotaExceeded, true);
  assert.ok(warnings.some((w) => w.code === "quota-exceeded"));
  assert.equal(store.dirtyCount(), 1);

  failWrites = false;
  assert.equal(store.flush(), true);
  assert.equal(store.dirtyCount(), 0);
  assert.equal(createGameStore({ storage: createStorage(() => backend) }).get("live-1").rev, 1);
});

test("after each move a reload restores the exact same position from storage; pagehide flushes dirty writes", async () => {
  const dom = new JSDOM(`<!doctype html><body><div id="game"></div><div id="center"></div></body>`, {
    pretendToBeVisual: true,
    url: "https://game.test/"
  });
  const doc = dom.window.document;
  const backend = memoryBackend();
  let failWrites = false;
  const controlledBackend = {
    getItem: (k) => backend.getItem(k),
    setItem: (k, v) => {
      if (failWrites) throw new Error("QuotaExceededError");
      backend.setItem(k, v);
    },
    removeItem: (k) => backend.removeItem(k)
  };
  const storage = createStorage(() => controlledBackend);
  const warnings = [];
  const gameStore = createGameStore({ storage, onWarning: (w) => warnings.push(w) });

  const bus = new EventBus();
  const scheduler = manualScheduler();
  let online = null;
  const session = new GameSession({
    bus,
    storage,
    scheduler,
    checkpoint: (entry) => online && online.onCheckpoint(entry)
  });

  // Persistence is opt-in; a bare computer session has no server outbox.
  session.configure({ ruleset: "british", humanColor: "white" });
  session.start();
  const [cFrom, cMoves] = [...session.getLegalMoves()][0];
  session.tryMove(cFrom, cMoves[0].to);
  assert.equal(gameStore.list().length, 0);

  const i18n = { language: "en", onChange() {}, t: (k) => k };
  const panel = {
    panel: doc.createElement("section"),
    clear() {}, activate() {}, setPersona() {}, setPending() {}, setPresence() {}, setForgetVisible() {}, onSubmit() {}, onForget() {},
    addMessage() {}, clearInput() {}, focusIfOpen() {}
  };
  panel.panel.appendChild(doc.createElement("div")).className = "chat-header";

  const env = await makeEnv();
  const rtc = makeFakeRtc();
  online = createOnline({
    doc,
    config: {},
    session,
    bus,
    i18n,
    panel,
    gameEl: doc.getElementById("game"),
    center: doc.getElementById("center"),
    storage,
    fetchImpl: workerFetch(env, { turn: {} }),
    RTC: rtc.FakePC,
    locationRef: { origin: "https://game.test", pathname: "/", hash: "" },
    gameStore
  });

  // Simulate an online game starting with a pair of channels.
  const [gA, gB] = channelPair();
  const [cA, cB] = channelPair();
  const { RemoteOpponent } = await import("../public/assets/js/app/remote-opponent.js");
  const peer = new RemoteOpponent({ channel: gB, name: "Bob" });
  const peerBus = new EventBus();
  const peerSession = new GameSession({ bus: peerBus, storage: createStorage(() => memoryBackend()), scheduler });
  peerSession.configure({ ruleset: "british", humanColor: "black", opponent: peer });

  // Simulate an online game session with gameStore checkpointing + pagehide flush.
  const recordId = "online-test-1";
  gameStore.save({
    id: recordId,
    mode: "live",
    ruleset: "british",
    myColor: "white",
    myName: "Ann",
    opponentName: "Bob",
    status: "playing"
  });

  const remote = new RemoteOpponent({ channel: gA, name: "Ann" });
  const session2 = new GameSession({
    bus: new EventBus(),
    storage,
    scheduler,
    checkpoint: (entry) => gameStore.checkpointStep(recordId, entry)
  });
  session2.configure({ ruleset: "british", humanColor: "white", opponent: remote });
  session2.start();
  peerSession.start();
  await settle();

  const [from, moves] = [...session2.getLegalMoves()][0];
  session2.tryMove(from, moves[0].to);
  await settle();

  // Reload from raw storage backend and restore into a brand-new GameSession.
  const reloadedStore = createGameStore({ storage: createStorage(() => backend) });
  const savedRecord = reloadedStore.get(recordId);
  assert.equal(savedRecord.rev, 1);
  assert.equal(savedRecord.outbox.length, 1);

  const restored = new GameSession({ bus: new EventBus(), storage: createStorage(() => backend), scheduler });
  restored.restore({ ruleset: savedRecord.ruleset, humanColor: savedRecord.myColor, log: savedRecord.log, macs: savedRecord.macs });
  assert.equal(restored.state.toNotation(), session2.state.toNotation());

  // Make storage fail on the next move, then free it and fire pagehide to verify flush hook.
  failWrites = true;
  const [pFrom, pMoves] = [...peerSession.getLegalMoves()][0];
  peerSession.tryMove(pFrom, pMoves[0].to);
  await settle();
  assert.equal(gameStore.dirtyCount(), 1);
  assert.ok(warnings.some((w) => w.code === "quota-exceeded"));

  failWrites = false;
  dom.window.dispatchEvent(new dom.window.Event("pagehide"));
  assert.equal(gameStore.dirtyCount(), 0);
  assert.equal(createGameStore({ storage: createStorage(() => backend) }).get(recordId).rev, 2);

  online.stop();
  cA.close();
  cB.close();
  session.dispose();
  session2.dispose();
  peerSession.dispose();
  restored.dispose();
});

test("seat MAC is persisted into both the checkpoint log and queued step", () => {
  const storage = createStorage(() => memoryBackend());
  const store = createGameStore({ storage, now: () => 1 });
  store.save({ id: "mac-step-123", mode: "live", ruleset: "british", myColor: "white", seatSecret: "s".repeat(24), log: [], macs: [], rev: 0, outbox: [] });
  store.checkpointStep("mac-step-123", {
    by: "player", from: 40, to: 33, rev: 1, mac: "", snapshot: {
      ruleset: "british", humanColor: "white", log: [[40, 33]], macs: [""], rev: 1,
      notation: "b state", status: "playing", turnColor: "black"
    }
  });
  store.setMoveMac("mac-step-123", 1, "signed-step");
  assert.equal(store.get("mac-step-123").macs[0], "signed-step");
  assert.equal(store.get("mac-step-123").outbox[0].mac, "signed-step");
});
