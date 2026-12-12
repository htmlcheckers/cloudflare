import test from "node:test";
import assert from "node:assert/strict";
import { RoomSocket } from "../public/assets/js/net/room-socket.js";
import { GameRendezvous } from "../public/assets/js/net/game-rendezvous.js";

/** Minimal stand-in for the browser WebSocket: records sent frames and lets the test fire events. */
class FakeSocket {
  constructor() { this.readyState = 0; this.sent = []; this.closed = null; this.listeners = {}; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  send(text) { this.sent.push(JSON.parse(text)); }
  close(code, reason) { this.closed = { code, reason }; this.readyState = 3; }
  emit(type, data = {}) { for (const fn of this.listeners[type] || []) fn(data); }
  open() { this.readyState = 1; this.emit("open"); }
  receive(message) { this.emit("message", { data: JSON.stringify(message) }); }
  drop() { this.readyState = 3; this.emit("close"); }
}

const api = { websocketUrl: (path) => `wss://example.test${path}` };
const ID = "room-socket-game-01";
const SECRET = "room-socket-secret-0123456789";
const SNAPSHOT = { status: "live", rev: 0, peer: null, signals: [], steps: [] };
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fakeSockets() {
  const sockets = [];
  const WebSocketCtor = function FakeWebSocket() {
    const ws = new FakeSocket();
    sockets.push(ws);
    return ws;
  };
  return { sockets, WebSocketCtor };
}

/** Timers are held until the test decides to run them, so polling stays under the test's control. */
function manualClock() {
  const timers = [];
  return {
    timers,
    live: () => timers.filter((t) => t.live),
    now: () => 0,
    after(ms, callback) {
      const timer = { ms, callback, live: true };
      timers.push(timer);
      return () => { timer.live = false; };
    }
  };
}

function rendezvous({
  wsEnabled = true,
  WebSocketCtor,
  games,
  suite = { async verifyCert() { return null; }, sharedKey() {} },
  connector = { offer() {}, answer() {} },
  seat = "white",
  clock = manualClock()
} = {}) {
  const calls = { sync: 0, errors: [], snapshots: [] };
  const rv = new GameRendezvous({
    games: {
      async sync() { calls.sync++; return SNAPSHOT; },
      async signal() { return { n: 1 }; },
      ...games
    },
    suite,
    identity: { id: "me-identity-01", cert: "CERT" },
    connector,
    id: ID,
    seat,
    secret: SECRET,
    clock,
    api,
    wsEnabled,
    WebSocketCtor,
    onSnapshot: (snapshot) => calls.snapshots.push(snapshot),
    onError: (error) => calls.errors.push(error)
  });
  return { rv, calls, clock };
}

test("connect sends hello, resolves with the state reply and forwards only later notices", async () => {
  const { sockets, WebSocketCtor } = fakeSockets();
  const messages = [];
  const room = new RoomSocket({ api, WebSocketCtor, onMessage: (m) => messages.push(m) });
  const pending = room.connect({ id: ID, seat: "white", secret: SECRET, cert: "CERT", haveRev: 3, signalSince: 7 });
  const ws = sockets[0];
  ws.open();
  assert.deepEqual(ws.sent[0], { t: "hello", v: 1, seat: "white", secret: SECRET, cert: "CERT", haveRev: 3, signalSince: 7 });
  ws.receive({ t: "state", snapshot: SNAPSHOT });
  assert.deepEqual(await pending, SNAPSHOT);

  ws.receive({ t: "ping" });
  ws.receive({ t: "sig", n: 4 });
  ws.receive({ t: "changed" });
  assert.deepEqual(messages, [{ t: "sig", n: 4 }, { t: "changed" }]);
});

test("connect rejects when the socket closes before the state reply", async () => {
  const { sockets, WebSocketCtor } = fakeSockets();
  const room = new RoomSocket({ api, WebSocketCtor });
  const pending = room.connect({ id: ID, seat: "black", secret: SECRET, cert: "CERT" });
  sockets[0].drop();
  await assert.rejects(pending, /websocket-closed/);
});

test("close says bye once, closes the socket and does not report an intentional close", async () => {
  const { sockets, WebSocketCtor } = fakeSockets();
  let dropped = 0;
  const room = new RoomSocket({ api, WebSocketCtor, onClose: () => dropped++ });
  const pending = room.connect({ id: ID, seat: "black", secret: SECRET, cert: "CERT" });
  const ws = sockets[0];
  ws.open();
  ws.receive({ t: "state", snapshot: SNAPSHOT });
  await pending;

  room.close();
  room.close();
  assert.deepEqual(ws.sent.filter((m) => m.t === "bye"), [{ t: "bye" }]);
  assert.deepEqual(ws.closed, { code: 1000, reason: "done" });
  ws.drop();
  assert.equal(dropped, 0);
});

test("a waiting seat opens the room socket and consumes the hello snapshot without a REST sync", async () => {
  const { sockets, WebSocketCtor } = fakeSockets();
  const { rv, calls } = rendezvous({ WebSocketCtor });
  const started = rv.start();
  const ws = sockets[0];
  ws.open();
  assert.equal(ws.sent[0].t, "hello");
  ws.receive({ t: "state", snapshot: SNAPSHOT });
  await started;

  assert.equal(calls.sync, 0, "the socket replaced the start-up sync");
  assert.deepEqual(calls.snapshots, [SNAPSHOT]);
  rv.stop();
});

test("a change notice triggers one REST sync", async () => {
  const { sockets, WebSocketCtor } = fakeSockets();
  const { rv, calls } = rendezvous({ WebSocketCtor });
  const started = rv.start();
  sockets[0].open();
  sockets[0].receive({ t: "state", snapshot: SNAPSHOT });
  await started;

  sockets[0].receive({ t: "changed" });
  await flush();
  assert.equal(calls.sync, 1);
  rv.stop();
});

test("a dropped room socket reopens once; a second drop leaves polling only", async () => {
  const { sockets, WebSocketCtor } = fakeSockets();
  const { rv, calls } = rendezvous({ WebSocketCtor });
  const started = rv.start();
  sockets[0].open();
  sockets[0].receive({ t: "state", snapshot: SNAPSHOT });
  await started;

  sockets[0].drop();
  assert.equal(sockets.length, 2, "first drop reopens the socket");
  sockets[1].open();
  sockets[1].receive({ t: "state", snapshot: SNAPSHOT });
  await flush();

  sockets[1].drop();
  await flush();
  assert.equal(sockets.length, 2, "second drop: no further room socket");
  rv.kick();
  await flush();
  assert.equal(sockets.length, 2, "kick does not reopen it either");
  assert.equal(calls.sync >= 2, true, "polling carries on after the drops");
  rv.stop();
});

test("a room socket that cannot connect falls back to polling at once", async () => {
  class FailingSocket {
    constructor() { this.listeners = {}; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    send() {}
    close() {}
    emit(type) { for (const fn of this.listeners[type] || []) fn({}); }
  }
  const made = [];
  const WebSocketCtor = function FailingWebSocket() {
    const ws = new FailingSocket();
    made.push(ws);
    queueMicrotask(() => ws.emit("error"));
    return ws;
  };
  const { rv, calls, clock } = rendezvous({ WebSocketCtor });
  await rv.start();
  assert.equal(made.length, 1);
  assert.equal(calls.sync, 0, "nothing synced before the first timer");
  assert.equal(clock.live().length, 1, "a poll is scheduled at once");
  clock.live()[0].callback();
  await flush();
  assert.equal(calls.sync, 1);
  rv.stop();
});

test("without the room socket flag the seat polls at once and opens no socket", async () => {
  const { sockets, WebSocketCtor } = fakeSockets();
  const { rv, calls, clock } = rendezvous({ wsEnabled: false, WebSocketCtor });
  await rv.start();
  assert.equal(sockets.length, 0);
  assert.equal(clock.live().length, 1, "the first poll is scheduled at once");
  clock.live()[0].callback();
  await flush();
  assert.equal(calls.sync, 1);
  rv.stop();
});

test("a connected game closes the room socket with bye", async () => {
  const { sockets, WebSocketCtor } = fakeSockets();
  const { rv } = rendezvous({ WebSocketCtor });
  const started = rv.start();
  sockets[0].open();
  sockets[0].receive({ t: "state", snapshot: SNAPSHOT });
  await started;

  rv.connectionRestored();
  assert.deepEqual(sockets[0].sent.at(-1), { t: "bye" });
  assert.deepEqual(sockets[0].closed, { code: 1000, reason: "done" });
  rv.kick();
  await flush();
  assert.equal(sockets.length, 1, "a connected game opens no new socket");
  rv.stop();
});

// Signaling over the room socket: a fake suite that "encrypts" by prefixing, and a peer that is "PEER_CERT".
const PEER = { id: "peer-identity-01", ap: "PEER_AP" };
const CRYPTO = {
  async verifyCert(cert) { return cert === "PEER_CERT" ? { id: PEER.id, ap: PEER.ap } : null; },
  sharedKey() { return "KEY"; },
  randomId() { return "offer-cid-0001"; },
  async encrypt(key, plain) { return `BOX:${plain}`; },
  async decrypt(key, box) { return box.slice(4); }
};
const PEER_SNAPSHOT = { ...SNAPSHOT, peer: { cert: "PEER_CERT", name: "Opp", lastSeenAt: 0 } };

function peerEnvelope(type, cid) {
  const payload = { v: 1, type, gameId: ID, cid, from: PEER.id, to: "me-identity-01", sdp: `${type.toUpperCase()}_SDP` };
  return JSON.stringify({ v: 1, type, cid, box: `BOX:${JSON.stringify(payload)}` });
}

test("white sends its offer as a sig frame on the room socket, not over REST", async () => {
  const { sockets, WebSocketCtor } = fakeSockets();
  const signals = [];
  const connector = { offer: async () => ({ sdp: "OFFER_SDP", finish() {}, cancel() {} }), answer() {} };
  const { rv, calls } = rendezvous({
    WebSocketCtor,
    suite: CRYPTO,
    connector,
    games: { async signal(id, body) { signals.push(body); return { n: 1 }; } }
  });
  const started = rv.start();
  sockets[0].open();
  sockets[0].receive({ t: "state", snapshot: PEER_SNAPSHOT });
  await started;
  await flush();

  const frames = sockets[0].sent.filter((m) => m.t === "sig");
  assert.equal(frames.length, 1);
  assert.equal(JSON.parse(frames[0].enc).type, "offer");
  assert.deepEqual(signals, [], "REST signal not used while the socket is open");
  assert.equal(calls.errors.length, 0);
  rv.stop();
});

test("black answers a sig frame pushed by the socket and does not sync for it", async () => {
  const { sockets, WebSocketCtor } = fakeSockets();
  const answered = [];
  const connector = {
    offer() {},
    async answer(peerId, sdp) {
      answered.push([peerId, sdp]);
      return { sdp: "ANSWER_SDP", channels: new Promise(() => {}), cancel() {} };
    }
  };
  const item = { n: 5, enc: peerEnvelope("offer", "offer-cid-0001") };
  let syncs = 0;
  const { rv } = rendezvous({
    WebSocketCtor,
    suite: CRYPTO,
    connector,
    seat: "black",
    games: { async sync() { syncs++; return { ...PEER_SNAPSHOT, signals: [item] }; } }
  });
  const started = rv.start();
  sockets[0].open();
  sockets[0].receive({ t: "state", snapshot: PEER_SNAPSHOT });
  await started;
  await flush();

  sockets[0].receive({ t: "sig", n: 5, enc: item.enc });
  await flush();
  await flush();
  assert.deepEqual(answered, [[PEER.id, "OFFER_SDP"]]);
  assert.equal(syncs, 0, "a pushed signal is handled without a REST sync");
  const answers = sockets[0].sent.filter((m) => m.t === "sig");
  assert.equal(answers.length, 1);
  assert.equal(JSON.parse(answers[0].enc).type, "answer");

  // A later sync returns the same mailbox item: it is recognised and not answered twice.
  sockets[0].receive({ t: "changed" });
  await flush();
  await flush();
  assert.equal(syncs, 1);
  assert.deepEqual(answered, [[PEER.id, "OFFER_SDP"]]);
  rv.stop();
});

test("with no ready socket the signal goes over REST", async () => {
  const { sockets, WebSocketCtor } = fakeSockets();
  const signals = [];
  const connector = { offer: async () => ({ sdp: "OFFER_SDP", finish() {}, cancel() {} }), answer() {} };
  const { rv } = rendezvous({
    WebSocketCtor,
    suite: CRYPTO,
    connector,
    games: { async signal(id, body) { signals.push(body); return { n: 1 }; } }
  });
  const started = rv.start();
  const ws = sockets[0];
  ws.open();
  const send = ws.send.bind(ws);
  ws.send = (text) => {
    if (text.includes('"sig"')) throw new Error("socket send failed");
    send(text);
  };
  ws.receive({ t: "state", snapshot: PEER_SNAPSHOT });
  await started;
  await flush();

  assert.equal(signals.length, 1);
  assert.equal(signals[0].seat, "white");
  assert.equal(JSON.parse(signals[0].enc).type, "offer");
  rv.stop();
});
