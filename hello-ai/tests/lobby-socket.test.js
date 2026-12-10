import test from "node:test";
import assert from "node:assert/strict";
import { LobbySocket, STATUS_HEARTBEAT_MS } from "../public/assets/js/net/lobby-socket.js";

/** Minimal stand-in for the browser WebSocket: records sent frames and lets the test fire events. */
class FakeSocket {
  constructor() { this.readyState = 0; this.sent = []; this.closed = null; this.listeners = {}; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  send(text) { this.sent.push(JSON.parse(text)); }
  close(code, reason) { this.closed = { code, reason }; this.readyState = 3; }
  emit(type, data = {}) { for (const fn of this.listeners[type] || []) fn(data); }
  open() { this.readyState = 1; this.emit("open"); }
  receive(message) { this.emit("message", { data: JSON.stringify(message) }); }
}

const api = { token: "tok", websocketUrl: (path) => `wss://example.test${path}` };
const identity = { id: "me", cert: "CERT" };

function setup(extra = {}) {
  const ws = new FakeSocket();
  const events = { messages: [], closes: 0 };
  const lobby = new LobbySocket({
    api, identity, suite: {}, connector: null, mesh: null,
    WebSocketCtor: function FakeWebSocket() { return ws; },
    onMessage: (m) => events.messages.push(m),
    onClose: () => { events.closes++; },
    ...extra
  });
  return { ws, lobby, events };
}

test("connect sends hello with role and resolves on welcome", async () => {
  const { ws, lobby } = setup();
  const pending = lobby.connect({ role: "anchor", degree: 2, capacity: 3 });
  ws.open();
  assert.deepEqual(ws.sent[0], { t: "hello", v: 1, token: "tok", cert: "CERT", role: "anchor", degree: 2, capacity: 3 });
  ws.receive({ t: "welcome", shard: "main-0", population: 5, anchorsWanted: 1, ttl: 45000 });
  const welcome = await pending;
  assert.equal(welcome.ttl, 45000);
  assert.equal(lobby.role, "anchor");
});

test("connect rejects when no WebSocket implementation is available", async () => {
  const { lobby } = setup({ WebSocketCtor: null });
  await assert.rejects(lobby.connect(), /websocket-unavailable/);
});

test("connect rejects on socket error and does not call onClose twice", async () => {
  const { ws, lobby, events } = setup();
  const pending = lobby.connect();
  ws.emit("error");
  await assert.rejects(pending, /websocket-failed/);
  ws.emit("close");
  assert.equal(events.closes, 1);
  assert.equal(lobby.closed, true);
});

test("routes anchor-wanted, stand-down and volunteer-accepted to onMessage, ignores others", async () => {
  const { ws, lobby, events } = setup();
  const pending = lobby.connect();
  ws.open();
  ws.receive({ t: "welcome", ttl: 45000 });
  await pending;
  ws.receive({ t: "anchor-wanted", need: 2 });
  ws.receive({ t: "stand-down" });
  ws.receive({ t: "volunteer-accepted" });
  ws.receive({ t: "unknown-thing" });
  assert.deepEqual(events.messages.map((m) => m.t), ["anchor-wanted", "stand-down", "volunteer-accepted"]);
});

test("report sends on change and at most once per heartbeat otherwise", async () => {
  const { ws, lobby } = setup();
  const pending = lobby.connect();
  ws.open();
  ws.receive({ t: "welcome", ttl: 45000 });
  await pending;
  const statuses = () => ws.sent.filter((m) => m.t === "status").length;
  lobby.report({ degree: 2, capacity: 3 }, 0);
  assert.equal(statuses(), 1);
  lobby.report({ degree: 2, capacity: 3 }, 5000);
  assert.equal(statuses(), 1, "unchanged within heartbeat is suppressed");
  lobby.report({ degree: 3, capacity: 3 }, 6000);
  assert.equal(statuses(), 2, "a change is sent at once");
  lobby.report({ degree: 3, capacity: 3 }, 6000 + STATUS_HEARTBEAT_MS);
  assert.equal(statuses(), 3, "heartbeat resends the same status");
});

test("close says bye, closes the socket and is idempotent", async () => {
  const { ws, lobby } = setup();
  const pending = lobby.connect();
  ws.open();
  ws.receive({ t: "welcome", ttl: 45000 });
  await pending;
  lobby.close();
  assert.equal(ws.sent.at(-1).t, "bye");
  assert.deepEqual(ws.closed, { code: 1000, reason: "done" });
  lobby.close();
  assert.equal(lobby.socket, null);
});
