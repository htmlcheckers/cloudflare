import test from "node:test";
import assert from "node:assert/strict";
import { GamesClient, GamesError, errorKind, inviteSecretHash } from "../public/assets/js/net/games-client.js";
import { BootstrapClient } from "../public/assets/js/net/bootstrap-client.js";
import { createSuite } from "../public/assets/js/net/crypto-suite.js";
import { verifyStepMac } from "../src/game-room.js";

const ID = "game_0001";
const WHITE_SECRET = "white-seat-secret-123456";
const BLACK_SECRET = "black-seat-secret-123456";

test("games routes send their expected bodies through the authenticated bootstrap client", async () => {
  const calls = [];
  const bootstrap = new BootstrapClient({
    base: "https://game.test",
    fetchImpl: async (url, init) => {
      calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
      return new Response(JSON.stringify(url.endsWith("/summary") ? [] : { ok: true }));
    }
  });
  bootstrap.token = "session-token";
  const games = new GamesClient({ client: bootstrap });

  await games.create({
    id: ID,
    ruleset: "british",
    seats: {
      white: { name: "White", secret: WHITE_SECRET },
      black: { name: "Black", secretHash: "b".repeat(43) }
    }
  });
  await games.join(ID, { inviteSecret: "invite-secret", seatSecret: BLACK_SECRET, name: "Black", cert: "certificate" });
  await games.push(ID, {
    seat: "white",
    secret: WHITE_SECRET,
    baseRev: 0,
    steps: [{ from: 40, to: 33, mac: "step-mac" }]
  });
  await games.sync(ID, {
    seat: "black",
    secret: BLACK_SECRET,
    haveRev: 2,
    signalSince: 3,
    presence: { cert: "certificate" }
  });
  await games.signal(ID, { seat: "white", secret: WHITE_SECRET, enc: "encrypted-signal" });
  await games.event(ID, { seat: "black", secret: BLACK_SECRET, type: "draw", action: "offer" });
  const summaries = await games.summary(Array.from({ length: 11 }, (_, i) => ({
    id: `game_${String(i).padStart(4, "0")}`,
    seat: "white",
    secret: WHITE_SECRET
  })));

  assert.deepEqual(summaries, []);
  assert.deepEqual(calls.map(({ url }) => url), [
    "https://game.test/api/games",
    `https://game.test/api/games/${ID}/join`,
    `https://game.test/api/games/${ID}/push`,
    `https://game.test/api/games/${ID}/sync`,
    `https://game.test/api/games/${ID}/signal`,
    `https://game.test/api/games/${ID}/event`,
    "https://game.test/api/games/summary",
    "https://game.test/api/games/summary"
  ]);
  assert.deepEqual(calls[0].body.seats.black, { name: "Black", secretHash: "b".repeat(43) });
  assert.deepEqual(calls[1].body, { inviteSecret: "invite-secret", seatSecret: BLACK_SECRET, name: "Black", cert: "certificate" });
  assert.deepEqual(calls[2].body.steps, [{ from: 40, to: 33, mac: "step-mac" }]);
  assert.equal(calls[3].body.haveRev, 2);
  assert.equal(calls[3].body.signalSince, 3);
  assert.deepEqual(calls[3].body.presence, { cert: "certificate" });
  assert.equal(calls[4].body.enc, "encrypted-signal");
  assert.equal(calls[5].body.action, "offer");
  assert.equal(calls[6].body.games.length, 10);
  assert.equal(calls[7].body.games.length, 1);
  for (const { init } of calls) assert.equal(init.headers.Authorization, "Bearer session-token");
});

test("BootstrapClient request preserves response errors and supports timeout and keepalive", async () => {
  const denied = new BootstrapClient({
    fetchImpl: async () => new Response(JSON.stringify({ error: "conflict", rev: 4, tail: [] }), { status: 409 })
  });
  denied.token = "token";
  await assert.rejects(denied.request("/api/test"), (error) => {
    assert.equal(error.status, 409);
    assert.equal(error.code, "conflict");
    assert.deepEqual(error.data, { error: "conflict", rev: 4, tail: [] });
    return true;
  });

  const malformed = new GamesClient({
    client: new BootstrapClient({ fetchImpl: async () => new Response("not-json") })
  });
  await assert.rejects(
    malformed.sync(ID, { seat: "white", secret: WHITE_SECRET }),
    (error) => error instanceof GamesError && error.code === "invalid-response" && error.status === 200
  );

  let keepaliveSeen = false;
  const keepaliveClient = new BootstrapClient({
    fetchImpl: async (_url, init) => {
      keepaliveSeen = init.keepalive === true;
      return new Response("{}");
    }
  });
  await keepaliveClient.request("/api/test", { keepalive: true });
  assert.equal(keepaliveSeen, true);

  const timeoutClient = new BootstrapClient({
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    })
  });
  await assert.rejects(timeoutClient.request("/api/test", { timeoutMs: 5 }), (error) => {
    assert.equal(error.name, "AbortError");
    assert.equal(error.code, "timeout");
    return true;
  });
});

test("HTTP failures have stable transient, auth, conflict, and terminal classifications", async () => {
  assert.equal(errorKind(0), "transient");
  assert.equal(errorKind(401), "auth");
  assert.equal(errorKind(408), "transient");
  assert.equal(errorKind(429), "transient");
  assert.equal(errorKind(503), "transient");
  assert.equal(errorKind(409, "conflict"), "conflict");
  assert.equal(errorKind(409, "ahead"), "conflict");
  assert.equal(errorKind(409, "taken"), "terminal");
  assert.equal(errorKind(403), "terminal");
  assert.equal(errorKind(422), "terminal");

  const bootstrap = new BootstrapClient({
    fetchImpl: async () => new Response(JSON.stringify({ error: "ahead", rev: 2, tail: [] }), { status: 409 })
  });
  const games = new GamesClient({ client: bootstrap });
  await assert.rejects(
    games.push(ID, { seat: "white", secret: WHITE_SECRET, baseRev: 3, steps: [] }),
    (error) => error instanceof GamesError && error.kind === "conflict" && error.data.rev === 2
  );
});

test("concurrent unauthorized requests share one session refresh and retry once", async () => {
  const client = {
    token: "expired",
    async request(_path) {
      if (this.token === "expired") {
        const error = new Error("unauthorized");
        error.status = 401;
        error.data = { error: "unauthorized" };
        throw error;
      }
      return { ok: true };
    }
  };
  let refreshes = 0;
  const games = new GamesClient({
    client,
    refreshSession: async () => {
      refreshes++;
      await new Promise((resolve) => setTimeout(resolve, 5));
      client.token = "fresh";
    }
  });

  const results = await Promise.all([
    games.sync(ID, { seat: "white", secret: WHITE_SECRET }),
    games.sync(ID, { seat: "black", secret: BLACK_SECRET })
  ]);
  assert.deepEqual(results, [{ ok: true }, { ok: true }]);
  assert.equal(refreshes, 1);
});

test("step MAC matches the server verification format and invite hashes use SHA-256", async () => {
  const suite = createSuite();
  const signature = await suite.mac(WHITE_SECRET, ID, 1, 40, 33);
  assert.equal(await verifyStepMac(WHITE_SECRET, ID, 1, 40, 33, signature), true);
  assert.equal(await verifyStepMac(WHITE_SECRET, ID, 1, 40, 34, signature), false);
  assert.equal((await inviteSecretHash("invite-secret")).length, 43);
});

test("bad local arguments fail before a request is made", async () => {
  let requests = 0;
  const games = new GamesClient({
    client: { request: async () => { requests++; return {}; } }
  });

  assert.throws(() => games.create({ id: "bad", ruleset: "british", seats: {} }), TypeError);
  assert.throws(() => games.join(ID, { inviteSecret: "x", seatSecret: "short" }), TypeError);
  assert.throws(() => games.push(ID, { seat: "red", secret: WHITE_SECRET, baseRev: 0, steps: [] }), TypeError);
  assert.throws(() => games.sync(ID, { seat: "white", secret: WHITE_SECRET, haveRev: -1 }), TypeError);
  assert.throws(() => games.signal(ID, { seat: "white", secret: WHITE_SECRET, enc: "" }), TypeError);
  assert.throws(() => games.event(ID, { seat: "white", secret: WHITE_SECRET, type: "unknown" }), TypeError);
  await assert.rejects(games.summary([{ id: ID, seat: "white", secret: "" }]), TypeError);
  assert.equal(requests, 0);
});

test("pushOnLeave sends a keepalive request without retrying", async () => {
  const calls = [];
  let fail = false;
  const client = {
    token: "session-token",
    request: async (...args) => {
      calls.push(args);
      if (fail) throw new Error("offline");
      return {};
    }
  };
  const games = new GamesClient({ client, refreshSession: async () => { throw new Error("must not refresh"); } });

  assert.equal(await games.pushOnLeave(ID, {
    seat: "white",
    secret: WHITE_SECRET,
    baseRev: 0,
    steps: [{ from: 40, to: 33, mac: "step-mac" }]
  }), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], `/api/games/${ID}/push`);
  assert.equal(calls[0][1].keepalive, true);
  assert.equal(await games.pushOnLeave(ID, { seat: "white", secret: WHITE_SECRET, baseRev: 0, steps: [] }), false);
  fail = true;
  assert.equal(await games.pushOnLeave(ID, {
    seat: "white",
    secret: WHITE_SECRET,
    baseRev: 0,
    steps: [{ from: 40, to: 33, mac: "step-mac" }]
  }), false);
  assert.equal(calls.length, 2, "a failed keepalive push is not retried");
});

test("watchOpenGames connects, delivers snapshots, reconnects on drop, and closes cleanly", async () => {
  const sockets = [];
  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.closed = null;
      this.listeners = {};
      sockets.push(this);
    }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    send(text) { this.sent.push(JSON.parse(text)); }
    close(code, reason) { this.closed = { code, reason }; this.readyState = 3; }
    emit(type, data = {}) { for (const fn of this.listeners[type] || []) fn(data); }
    open() { this.readyState = 1; this.emit("open"); }
    receive(msg) { this.emit("message", { data: JSON.stringify(msg) }); }
    drop() { this.readyState = 3; this.emit("close"); }
  }

  let tokenIndex = 0;
  const bootstrap = new BootstrapClient({ base: "https://game.test", fetchImpl: async () => new Response("{}") });
  bootstrap.freshToken = async () => `tok-${++tokenIndex}`;
  const games = new GamesClient({ client: bootstrap });

  const states = [];
  const snapshots = [];
  const watcher = games.watchOpenGames({
    WebSocketCtor: FakeSocket,
    onState: (s) => states.push(s),
    onListings: (list) => snapshots.push(list)
  });

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, "wss://game.test/api/games/open/ws");
  sockets[0].open();
  assert.deepEqual(sockets[0].sent[0], { t: "hello", v: 1, token: "tok-1" });

  sockets[0].receive({ t: "snapshot", listings: [{ id: "g1" }] });
  assert.deepEqual(states, [true]);
  assert.deepEqual(snapshots, [[{ id: "g1" }]]);

  // Dropping the socket marks disconnected and schedules a reconnect.
  sockets[0].drop();
  assert.deepEqual(states, [true, false]);

  await new Promise((r) => setTimeout(r, 1100));
  assert.equal(sockets.length, 2);
  sockets[1].open();
  assert.deepEqual(sockets[1].sent[0], { t: "hello", v: 1, token: "tok-2" });
  sockets[1].receive({ t: "snapshot", listings: [{ id: "g2" }] });
  assert.deepEqual(states, [true, false, true]);
  assert.deepEqual(snapshots, [[{ id: "g1" }], [{ id: "g2" }]]);

  watcher.close();
  assert.deepEqual(sockets[1].sent.at(-1), { t: "bye" });
  assert.deepEqual(sockets[1].closed, { code: 1000, reason: "done" });

  // Missing WebSocketCtor stays disconnected without throwing or scheduling reconnects.
  const noWsStates = [];
  const noop = games.watchOpenGames({ WebSocketCtor: null, onState: (s) => noWsStates.push(s) });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(noWsStates, []);
  noop.close();
});
