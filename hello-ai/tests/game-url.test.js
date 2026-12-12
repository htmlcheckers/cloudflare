import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { createApp } from "../public/assets/js/app.js";
import { EventBus } from "../public/assets/js/services/event-bus.js";
import { createGameStore } from "../public/assets/js/services/game-store.js";
import {
  buildResumeUrl,
  clearGameHash,
  formatHash,
  parseHash,
  setGameHash
} from "../public/assets/js/services/game-url.js";
import { createStorage } from "../public/assets/js/services/storage.js";
import { createOnline } from "../public/assets/js/online.js";
import { GameSession } from "../public/assets/js/app/game-session.js";
import { makeFakeRtc } from "./helpers/fake-rtc.js";
import { makeEnv, workerFetch } from "./helpers/worker-env.js";
import { manualScheduler, memoryBackend } from "./helpers.js";

test("parseHash and formatHash handle game, resume, v2 join, legacy v1 join, and invalid hashes", () => {
  assert.deepEqual(parseHash("#game=abc_123-Z"), { kind: "game", id: "abc_123-Z", secret: null });
  assert.deepEqual(parseHash("#game=abc_123.sec-XYZ"), { kind: "game", id: "abc_123", secret: "sec-XYZ" });
  assert.deepEqual(parseHash("#join=room1.invSec2"), {
    kind: "join",
    version: 2,
    id: "room1",
    secret: "invSec2",
    raw: "room1.invSec2"
  });
  assert.deepEqual(parseHash("#join=cert~gid~sec"), {
    kind: "join",
    version: 1,
    raw: "cert~gid~sec"
  });
  assert.equal(parseHash(""), null);
  assert.equal(parseHash("#"), null);
  assert.equal(parseHash("#game=bad!id"), null);
  assert.equal(parseHash("#other=123"), null);

  assert.equal(formatHash({ kind: "game", id: "g1" }), "#game=g1");
  assert.equal(formatHash({ kind: "game", id: "g1", secret: "s1" }), "#game=g1.s1");
  assert.equal(formatHash({ kind: "join", id: "r1", secret: "i1" }), "#join=r1.i1");
  assert.equal(
    buildResumeUrl({ id: "g1", secret: "s1" }, { origin: "https://game.test", pathname: "/app/" }),
    "https://game.test/app/#game=g1.s1"
  );
});

test("setGameHash and clearGameHash use history.replaceState and ignore non-game hashes", () => {
  const replaced = [];
  const locationRef = { pathname: "/", search: "?x=1", hash: "" };
  const historyRef = {
    replaceState(_state, _title, url) {
      replaced.push(url);
      const at = url.indexOf("#");
      locationRef.hash = at >= 0 ? url.slice(at) : "";
    }
  };

  setGameHash("g42", { locationRef, historyRef });
  assert.equal(locationRef.hash, "#game=g42");
  assert.deepEqual(replaced, ["/?x=1#game=g42"]);

  clearGameHash({ locationRef, historyRef });
  assert.equal(locationRef.hash, "");
  assert.deepEqual(replaced, ["/?x=1#game=g42", "/?x=1"]);

  locationRef.hash = "#join=abc.def";
  clearGameHash({ locationRef, historyRef });
  assert.equal(locationRef.hash, "#join=abc.def", "unrelated hashes are preserved");
});

test("startup with #game= calls online.resume(id) and Restart clears #game= before reload", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const dom = new JSDOM(html, { url: "https://game.test/#game=g-99.sec-77", pretendToBeVisual: true });
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;

  const storage = createStorage(() => memoryBackend());
  storage.set("language", "en");
  storage.set("soundEnabled", "false");

  const resumedCalls = [];
  let reloaded = 0;
  const app = createApp({
    config: { version: "0.60", online: true },
    doc: dom.window.document,
    storage,
    scheduler: manualScheduler(),
    locationRef: dom.window.location,
    historyRef: dom.window.history,
    reload: () => { reloaded += 1; },
    createOnlineImpl: () => ({
      active: true,
      open() {},
      resume(id, opts) { resumedCalls.push({ id, opts }); },
      rematch() {},
      stop() {},
      onCheckpoint() {}
    })
  });

  assert.deepEqual(resumedCalls, [{ id: "g-99", opts: { secret: "sec-77" } }]);

  // Simulate Restart from menu while #game= is present in the URL.
  app.menu.onRestart();
  assert.equal(dom.window.location.hash, "");
  assert.equal(reloaded, 1);

  app.dispose();
});

test("createOnline.resume restores active games, copies resume link with warning, and never reopens finished games", async () => {
  const dom = new JSDOM(`<!doctype html><body><div id="game"></div><div id="center"></div><div id="messages"></div></body>`, {
    url: "https://game.test/#game=active-1.portableSecret",
    pretendToBeVisual: true
  });
  globalThis.document = dom.window.document;
  const doc = dom.window.document;
  const storage = createStorage(() => memoryBackend());
  const gameStore = createGameStore({ storage });

  gameStore.save({
    id: "active-1",
    mode: "live",
    ruleset: "british",
    myColor: "white",
    myName: "Ann",
    opponentName: "Bob",
    seatSecret: "",
    log: [[40, 33]],
    macs: ["m1"],
    rev: 1,
    notation: "b bbbbbbbbbbbb/........../....w......./..wwwwwwwwwww",
    status: "playing"
  });
  gameStore.save({
    id: "done-1",
    mode: "live",
    ruleset: "british",
    myColor: "white",
    myName: "Ann",
    opponentName: "Bob",
    log: [[40, 33]],
    macs: ["m1"],
    rev: 1,
    status: "over",
    result: { winnerColor: "white", reason: "resign" }
  });

  const bus = new EventBus();
  const session = new GameSession({ bus, storage, scheduler: manualScheduler() });
  const i18n = { language: "en", onChange() {}, t: (k) => k };
  const copied = [];
  let allowClipboard = true;
  const env = await makeEnv();
  let startedCount = 0;

  const online = createOnline({
    doc,
    config: {},
    session,
    bus,
    i18n,
    panel: {},
    gameEl: doc.getElementById("game"),
    center: doc.getElementById("center"),
    storage,
    fetchImpl: workerFetch(env),
    RTC: makeFakeRtc().FakePC,
    locationRef: dom.window.location,
    historyRef: dom.window.history,
    clipboard: {
      async writeText(text) {
        if (!allowClipboard) throw new Error("denied");
        copied.push(text);
      }
    },
    gameStore,
    onGameStarted: () => { startedCount += 1; }
  });

  // 1. Resume active game via hash; secret is stripped from the address bar and saved locally.
  const res = await online.resume("active-1", { secret: "portableSecret" });
  assert.deepEqual(res, { ok: true, id: "active-1" });
  assert.equal(startedCount, 1);
  assert.equal(dom.window.location.hash, "#game=active-1");
  assert.equal(session.status, "playing");
  assert.equal(session.snapshot().rev, 1);
  assert.equal(gameStore.get("active-1").seatSecret, "portableSecret");

  // 2. "Copy my resume link" button and warning text are present; copies portable secret link.
  const copyBtn = doc.getElementById("online-copy-resume");
  const warning = doc.getElementById("online-resume-warning");
  assert.ok(copyBtn && warning);
  assert.equal(warning.textContent, "onlineResumeLinkWarning");
  copyBtn.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(copied, ["https://game.test/#game=active-1.portableSecret"]);
  assert.equal(doc.querySelector(".online-notice").textContent, "onlineResumeLinkCopied");

  // 3. Clipboard failure reveals and selects the fallback input.
  allowClipboard = false;
  copyBtn.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(doc.getElementById("online-resume-url").hidden, false);
  assert.equal(doc.getElementById("online-resume-url").value, "https://game.test/#game=active-1.portableSecret");
  assert.equal(doc.querySelector(".online-notice").textContent, "onlineCopyManual");

  // 4. Game over clears #game= hash, and resuming a finished game never reopens it.
  session.finish("player", "resign");
  assert.equal(dom.window.location.hash, "");

  dom.window.history.replaceState(null, "", "/#game=done-1");
  const finishedSession = new GameSession({ bus: new EventBus(), storage, scheduler: manualScheduler() });
  const online2 = createOnline({
    doc,
    config: {},
    session: finishedSession,
    bus: new EventBus(),
    i18n,
    panel: {},
    gameEl: doc.getElementById("game"),
    center: doc.getElementById("center"),
    storage,
    fetchImpl: workerFetch(env),
    RTC: makeFakeRtc().FakePC,
    locationRef: dom.window.location,
    historyRef: dom.window.history,
    gameStore
  });
  const blocked = await online2.resume("done-1");
  assert.deepEqual(blocked, { ok: false, reason: "finished" });
  assert.equal(finishedSession.status, "idle");
  assert.equal(dom.window.location.hash, "");

  online.stop();
  online2.stop();
  session.dispose();
  finishedSession.dispose();
});

test("online.resume discards an unreplayable local copy instead of blanking the board (REVIEW §3.1)", async () => {
  const dom = new JSDOM(`<!doctype html><body><div id="game"></div><div id="center"></div><div id="messages"></div></body>`, {
    url: "https://game.test/#game=corrupt-1",
    pretendToBeVisual: true
  });
  globalThis.document = dom.window.document;
  const doc = dom.window.document;
  const storage = createStorage(() => memoryBackend());
  const gameStore = createGameStore({ storage });
  gameStore.save({
    id: "corrupt-1",
    mode: "live",
    ruleset: "british",
    myColor: "white",
    myName: "Ann",
    opponentName: "Bob",
    seatSecret: "",
    log: [[1, 1]],
    macs: ["m1"],
    rev: 1,
    status: "playing"
  });

  const bus = new EventBus();
  const session = new GameSession({ bus, storage, scheduler: manualScheduler() });
  const i18n = { language: "en", onChange() {}, t: (k) => k };
  const env = await makeEnv();
  const online = createOnline({
    doc,
    config: {},
    session,
    bus,
    i18n,
    panel: {},
    gameEl: doc.getElementById("game"),
    center: doc.getElementById("center"),
    storage,
    fetchImpl: workerFetch(env),
    RTC: makeFakeRtc().FakePC,
    locationRef: dom.window.location,
    historyRef: dom.window.history,
    gameStore
  });

  const res = await online.resume("corrupt-1");
  assert.equal(res.ok, false);
  assert.equal(gameStore.get("corrupt-1"), null, "the unreplayable local copy is removed");
  assert.equal(session.status, "idle", "no game is started from the corrupt record");

  online.stop();
  session.dispose();
});

test("the online lobby drops finished or vanished remote games from storage, and keeps live and computer games", async () => {
  const dom = new JSDOM(`<!doctype html><body><div id="game"></div><div id="center"></div></body>`, {
    url: "https://game.test/",
    pretendToBeVisual: true
  });
  globalThis.document = dom.window.document;
  const doc = dom.window.document;
  const storage = createStorage(() => memoryBackend());
  const gameStore = createGameStore({ storage });
  const base = { mode: "live", ruleset: "british", myColor: "white", myName: "Ann", opponentName: "Bob", seatSecret: "s".repeat(24), log: [], macs: [], rev: 1 };
  gameStore.save({ ...base, id: "local-over", status: "over" });
  gameStore.save({ ...base, id: "srv-over", status: "playing" });
  gameStore.save({ ...base, id: "srv-gone", status: "playing" });
  gameStore.save({ ...base, id: "srv-live", status: "playing" });
  gameStore.save({ ...base, id: "cpu-over", opponentKind: "computer", status: "over" });

  const { env } = await makeEnv();
  const realFetch = workerFetch(env, { turn: {} });
  const summaryRequests = [];
  const fetchImpl = async (url, init) => {
    if (/\/api\/games\/summary$/.test(String(url))) {
      const { games } = JSON.parse(init.body);
      summaryRequests.push(games.map((g) => g.id));
      const answers = {
        "srv-over": { id: "srv-over", found: true, status: "over" },
        "srv-gone": { id: "srv-gone", found: false },
        "srv-live": { id: "srv-live", found: true, status: "playing", turn: "white" }
      };
      return new Response(JSON.stringify(games.map((g) => answers[g.id]).filter(Boolean)), { status: 200, headers: { "content-type": "application/json" } });
    }
    return realFetch(url, init);
  };

  const bus = new EventBus();
  const session = new GameSession({ bus, storage, scheduler: manualScheduler() });
  const online = createOnline({
    doc,
    config: {},
    session,
    bus,
    i18n: { language: "en", onChange() {}, t: (k) => k },
    panel: {},
    gameEl: doc.getElementById("game"),
    center: doc.getElementById("center"),
    storage,
    fetchImpl,
    RTC: makeFakeRtc().FakePC,
    locationRef: dom.window.location,
    historyRef: dom.window.history,
    gameStore
  });

  online.open({ onBack() {} });
  const end = Date.now() + 5000;
  while (Date.now() < end && (gameStore.get("srv-over") || gameStore.get("srv-gone"))) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(gameStore.get("local-over"), null);
  assert.equal(gameStore.get("srv-over"), null);
  assert.equal(gameStore.get("srv-gone"), null);
  assert.ok(gameStore.get("srv-live"));
  assert.ok(gameStore.get("cpu-over"), "computer games are not part of the online lobby purge");
  const rows = [...doc.querySelectorAll("#game .lobby-my-game")].map((row) => row.getAttribute("data-game-id") || row.dataset.gameId);
  assert.ok(!rows.includes("local-over") && !rows.includes("srv-over") && !rows.includes("srv-gone"));
  online.stop();
});
