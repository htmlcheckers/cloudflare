import test from "node:test";
import assert from "node:assert/strict";
import { GameSession } from "../public/assets/js/app/game-session.js";
import { ConversationStore } from "../public/assets/js/chat/bot/conversation-store.js";
import { EventBus } from "../public/assets/js/services/event-bus.js";
import { createGameStore, INDEX_LIMIT } from "../public/assets/js/services/game-store.js";
import { createStorage } from "../public/assets/js/services/storage.js";
import { manualScheduler, memoryBackend } from "./helpers.js";

const passiveOpponent = () => ({
  kind: "computer", attach() {}, onGameStart() {}, onTurnStart() {}, onLocalMove() {}, dispose() {}
});

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- #3 ------------------------------------------------------------------

test("#3 roleOf(null) is null, so a draw never counts as a computer win", () => {
  const session = new GameSession({ bus: new EventBus(), scheduler: manualScheduler() });
  assert.equal(session.roleOf(null), null);
  assert.equal(session.roleOf("white"), "player");
  assert.equal(session.roleOf("black"), "computer");

  session.configure({ ruleset: "british", opponent: passiveOpponent() });
  session.start();
  const overs = [];
  session.bus.on("game:over", (e) => overs.push(e));
  session.finish(null, "draw");
  assert.equal(overs[0].winner, null);
  session.dispose();
});

// --- #6 ------------------------------------------------------------------

function playRandomFinishedGame(ruleset, seed) {
  const rng = mulberry32(seed);
  const session = new GameSession({ bus: new EventBus(), scheduler: manualScheduler() });
  session.configure({ ruleset, opponent: passiveOpponent() });
  session.start();
  let plies = 0;
  while (session.status === "playing" && plies++ < 600) {
    const all = [...session.getLegalMoves()].flatMap(([from, list]) => list.map((m) => ({ from, to: m.to })));
    const pick = all[Math.floor(rng() * all.length)];
    const res = session.isHumanTurn() ? session.tryMove(pick.from, pick.to) : session.applyOpponentMove(pick.from, pick.to);
    assert.equal(res.valid, true);
  }
  const finished = session.status === "over";
  const log = session.snapshot().log;
  session.dispose();
  return finished ? log : null;
}

test("#6 restoring a finished game emits game:over flagged as resumed", () => {
  let log = null;
  for (let seed = 1; seed <= 40 && !log; seed++) log = playRandomFinishedGame("british", seed);
  assert.ok(log, "no random game finished within 600 plies; raise the seed range");

  const bus = new EventBus();
  const overs = [];
  bus.on("game:over", (e) => overs.push(e));
  const session = new GameSession({ bus, scheduler: manualScheduler() });
  session.restore({ ruleset: "british", humanColor: "white", log, opponent: passiveOpponent() });
  assert.equal(overs.length, 1);
  assert.equal(overs[0].resumed, true);
  session.dispose();
});

// --- #5 ------------------------------------------------------------------

function mapStorage() {
  const map = new Map();
  return { get: (k, d = null) => (map.has(k) ? map.get(k) : d), set: (k, v) => void map.set(k, String(v)), remove: (k) => void map.delete(k) };
}

test("#5 a summary that finishes after clear() cannot bring the memory back", () => {
  const storage = mapStorage();
  const store = new ConversationStore({ storage, key: "k", limits: { softChars: 100, keepRecent: 1, targetChars: 1000 } });
  for (let i = 0; i < 6; i++) store.append(i % 2 ? "assistant" : "user", "x".repeat(50));
  const ticket = store.beginCompaction();
  assert.ok(ticket);

  store.clear(); // "Forget me"
  assert.equal(store.commitCompaction(ticket, "the player likes cats"), false);
  assert.equal(store.summary, "");
  assert.equal(store.size, 0);
  assert.equal(storage.get("k", null), null, "nothing was written back");

  // a stale abort must not cancel a newer ticket
  for (let i = 0; i < 6; i++) store.append(i % 2 ? "assistant" : "user", "x".repeat(50));
  const newer = store.beginCompaction();
  store.abortCompaction(ticket);
  assert.ok(store.inFlight, "the newer ticket is still open");
  assert.equal(store.commitCompaction(newer, "ok"), true);
});

// --- #7 ------------------------------------------------------------------

test("#7 an unfinished online game survives a flood of computer games", () => {
  const storage = createStorage(() => memoryBackend());
  const store = createGameStore({ storage, now: () => 10_000 });
  store.save({
    id: "online-live-1", mode: "live", ruleset: "british", myColor: "white",
    seatSecret: "s".repeat(24), status: "playing", updatedAt: 1000
  });
  for (let i = 0; i < INDEX_LIMIT + 5; i++) {
    store.save({ id: `computer-${i}`, opponentKind: "computer", status: "playing", updatedAt: 2000 + i });
  }
  assert.equal(store.list().length, INDEX_LIMIT);
  assert.ok(store.get("online-live-1"), "the online record is still there");
  assert.equal(store.get("online-live-1").seatSecret.length, 24);
  assert.equal(store.get("computer-0"), null, "an older computer game was evicted instead");
});

test("#7 finished games are evicted before unfinished ones", () => {
  const storage = createStorage(() => memoryBackend());
  const store = createGameStore({ storage, now: () => 10_000 });
  store.save({ id: "finished-1", opponentKind: "computer", status: "over", updatedAt: 9000 });
  for (let i = 0; i < INDEX_LIMIT; i++) {
    store.save({ id: `playing-${i}`, opponentKind: "computer", status: "playing", updatedAt: 1000 + i });
  }
  assert.equal(store.get("finished-1"), null);
  assert.ok(store.get("playing-0"));
});
