import test from "node:test";
import assert from "node:assert/strict";
import { Bootstrap, SOCKET_TTL_MS } from "../src/online.js";

// Fake hibernatable socket: attachment is cloned on each read/write, as in the runtime.
function fakeSocket(attachment) {
  return {
    attachment: structuredClone(attachment),
    sent: [],
    closed: null,
    serializeAttachment(value) { this.attachment = structuredClone(value); },
    deserializeAttachment() { return structuredClone(this.attachment); },
    send(text) { this.sent.push(JSON.parse(text)); },
    close(code, reason) { this.closed = { code, reason }; }
  };
}

function fakeState() {
  const sockets = [];
  let alarmAt = null;
  return {
    sockets,
    get alarmAt() { return alarmAt; },
    acceptWebSocket(ws) { sockets.push(ws); },
    getWebSockets() { return sockets.filter((ws) => !ws.closed); },
    storage: {
      async getAlarm() { return alarmAt; },
      async setAlarm(time) { alarmAt = time; }
    }
  };
}

function fakeClock(start = 1_000_000) {
  const real = Date.now;
  let t = start;
  Date.now = () => t;
  return {
    now: () => t,
    advance(ms) { t += ms; },
    restore() { Date.now = real; }
  };
}

let serial = 0;
/** An authenticated socket, as left behind by a successful hello. */
function peerSocket(state, attachment = {}) {
  const ws = fakeSocket({
    authenticated: true, peerId: `p${++serial}`, role: "joiner", degree: 0, capacity: 1,
    windowAt: 0, messages: 0, seenAt: Date.now(), ...attachment
  });
  state.acceptWebSocket(ws);
  return ws;
}

async function say(bootstrap, ws, message) {
  await bootstrap.webSocketMessage(ws, JSON.stringify(message));
}

function lastType(ws) {
  return ws.sent.at(-1)?.t;
}

async function withClock(fn) {
  const clock = fakeClock();
  try { await fn(clock); } finally { clock.restore(); }
}

test("volunteers fill the G anchor slots, then the next one is told to stand down", () => withClock(async () => {
  const state = fakeState();
  const bootstrap = new Bootstrap(state, { GREETERS: "2" });
  const a = peerSocket(state);
  const b = peerSocket(state);
  const c = peerSocket(state);

  await say(bootstrap, a, { t: "volunteer" });
  // While a slot is open, live anchors are asked for the missing ones (spec 5.4).
  assert.deepEqual(a.sent.map((m) => m.t), ["volunteer-accepted", "anchor-wanted"]);
  assert.equal(a.sent.at(-1).need, 1);

  await say(bootstrap, b, { t: "volunteer" });
  assert.equal(lastType(b), "volunteer-accepted");
  assert.equal(a.sent.length, 2, "no slot is open after b, so a is not asked again");

  await say(bootstrap, c, { t: "volunteer" });
  assert.equal(lastType(c), "stand-down");
  assert.equal(c.attachment.role, "joiner");
}));

test("an anchor whose lease expired no longer holds a slot", () => withClock(async (clock) => {
  const state = fakeState();
  const bootstrap = new Bootstrap(state, { GREETERS: "2" });
  const a = peerSocket(state);
  const b = peerSocket(state);
  const c = peerSocket(state);
  const d = peerSocket(state);

  await say(bootstrap, a, { t: "volunteer" });
  clock.advance(30_000);
  await say(bootstrap, b, { t: "volunteer" });
  clock.advance(16_000); // a is 46 s stale (lease 45 s); b is 16 s old
  await say(bootstrap, c, { t: "volunteer" });
  assert.equal(lastType(c), "volunteer-accepted");
  await say(bootstrap, d, { t: "volunteer" });
  assert.equal(lastType(d), "stand-down", "b and c now hold both slots");
}));

test("status from an anchor renews its lease", () => withClock(async (clock) => {
  const state = fakeState();
  const bootstrap = new Bootstrap(state, { GREETERS: "1" });
  const a = peerSocket(state);
  const b = peerSocket(state);

  await say(bootstrap, a, { t: "volunteer" });
  clock.advance(40_000);
  await say(bootstrap, a, { t: "status", degree: 0, capacity: 1 });
  clock.advance(40_000); // 80 s after volunteering, 40 s after the renewal
  await say(bootstrap, b, { t: "volunteer" });
  assert.equal(lastType(b), "stand-down");
}));

test("resign frees the slot and returns the peer to joiner", () => withClock(async () => {
  const state = fakeState();
  const bootstrap = new Bootstrap(state, { GREETERS: "1" });
  const a = peerSocket(state);
  const b = peerSocket(state);

  await say(bootstrap, a, { t: "volunteer" });
  await say(bootstrap, a, { t: "resign" });
  assert.equal(a.attachment.role, "joiner");
  await say(bootstrap, b, { t: "volunteer" });
  assert.equal(lastType(b), "volunteer-accepted");
}));

test("the idle alarm closes silent sockets and re-arms for the next deadline", () => withClock(async (clock) => {
  const state = fakeState();
  const bootstrap = new Bootstrap(state, {});
  const t0 = clock.now();
  const silent = fakeSocket({});
  await bootstrap.acceptSocket(silent);
  assert.equal(state.alarmAt, t0 + SOCKET_TTL_MS);

  clock.advance(20_000);
  const late = fakeSocket({});
  await bootstrap.acceptSocket(late);
  assert.equal(state.alarmAt, t0 + SOCKET_TTL_MS, "a later socket does not move the alarm");

  clock.advance(SOCKET_TTL_MS - 20_000); // now = t0 + TTL: only the first socket is due
  await bootstrap.alarm();
  assert.deepEqual(silent.closed, { code: 1001, reason: "idle" });
  assert.equal(late.closed, null);
  assert.equal(state.alarmAt, t0 + 20_000 + SOCKET_TTL_MS, "re-armed for the late socket");
}));
