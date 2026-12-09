import test from "node:test";
import assert from "node:assert/strict";
import { GameSession } from "../public/assets/js/app/game-session.js";
import { RemoteOpponent } from "../public/assets/js/app/remote-opponent.js";
import { EventBus } from "../public/assets/js/services/event-bus.js";
import { channelPair, settle } from "./helpers/channels.js";
import { manualScheduler } from "./helpers.js";
import { PROTOCOL_VERSION } from "../public/assets/js/net/protocol.js";

function makePair(ruleset = "british", options = {}) {
  const [ca, cb] = channelPair(options.channel);
  const side = (channel, color, name) => {
    const bus = new EventBus();
    const scheduler = manualScheduler();
    const session = new GameSession({ bus, scheduler });
    const events = [];
    const over = [];
    bus.on("game:over", (e) => over.push(e));
    const remote = new RemoteOpponent({ channel, name, onEvent: (e) => events.push(e), ...options.remote });
    session.configure({ ruleset, humanColor: color, opponent: remote });
    return { bus, scheduler, session, remote, events, over };
  };
  const white = side(ca, "white", "Ann");
  const black = side(cb, "black", "Bob");
  return { white, black, channels: [ca, cb] };
}

const randomMove = (session) => {
  const all = [...session.getLegalMoves()].flatMap(([from, list]) => list.map((m) => ({ from, to: m.to })));
  return all[Math.floor(Math.random() * all.length)];
};

for (const ruleset of ["british", "international"]) {
  test(`two sessions play random full ${ruleset} games and stay in sync`, async () => {
    for (let game = 0; game < 4; game++) {
      const { white, black } = makePair(ruleset);
      white.session.start();
      await settle();
      black.session.start();
      await settle();
      let plies = 0;
      while (white.session.status === "playing" && black.session.status === "playing" && plies++ < 500) {
        const mover = white.session.isHumanTurn() ? white : black;
        assert.ok(mover.session.isHumanTurn());
        const pick = randomMove(mover.session);
        assert.equal(mover.session.tryMove(pick.from, pick.to).valid, true);
        await settle();
        assert.equal(white.session.state.toNotation(), black.session.state.toNotation());
        assert.equal(white.session.state.revision, black.session.state.revision);
      }
      assert.equal(white.events.filter((e) => e.type === "problem").length, 0);
      assert.equal(black.events.filter((e) => e.type === "problem").length, 0);
      if (white.over.length) {
        assert.equal(white.over.length, 1);
        assert.equal(black.over.length, 1);
        assert.equal(white.over[0].winnerColor, black.over[0].winnerColor);
        assert.notEqual(white.over[0].winner, black.over[0].winner);
      }
      assert.equal(white.remote.peerName, "Bob");
      assert.equal(black.remote.peerName, "Ann");
    }
  });
}

test("messages that arrive before the local game starts are queued", async () => {
  const { white, black } = makePair();
  white.session.start();
  const pick = randomMove(white.session);
  white.session.tryMove(pick.from, pick.to);
  await settle();
  black.session.start(); // late start: the queued hello and move are applied now
  assert.equal(black.session.state.toNotation(), white.session.state.toNotation());
  assert.equal(black.session.isHumanTurn(), true);
});

test("an illegal move from the opponent aborts the game", async () => {
  const { white, black, channels } = makePair();
  white.session.start(); black.session.start();
  await settle();
  channels[0].send({ t: "move", from: 0, to: 63, rev: 0 }); // cheating white
  await settle();
  assert.deepEqual(black.events.find((e) => e.type === "problem"), { type: "problem", reason: "illegal-move" });
  assert.equal(black.over[0].winner, null);
  assert.equal(black.over[0].reason, "illegal-move");
});

test("stale revisions and notation mismatches are desyncs", async () => {
  let { white, black, channels } = makePair();
  white.session.start(); black.session.start();
  await settle();
  const [from, list] = [...white.session.getLegalMoves()][0];
  channels[0].send({ t: "move", from, to: list[0].to, rev: 7 });
  await settle();
  assert.equal(black.over[0].reason, "desync");

  ({ white, black, channels } = makePair());
  white.session.start(); black.session.start();
  await settle();
  const [f2, l2] = [...white.session.getLegalMoves()][0];
  channels[0].send({ t: "move", from: f2, to: l2[0].to, rev: 0, n: "b wrong" });
  await settle();
  assert.equal(black.over[0].reason, "desync");
});

test("garbage on the wire aborts instead of crashing", async () => {
  const { white, black, channels } = makePair();
  white.session.start(); black.session.start();
  await settle();
  channels[0].onmessage; // (sender side unused)
  channels[1].onmessage({ t: "move", from: "a" });
  assert.equal(black.over[0].reason, "bad-message");
});

test("hello mismatches (same colour or other ruleset) are rejected", async () => {
  const [ca, cb] = channelPair();
  const mk = (channel, color, ruleset) => {
    const bus = new EventBus();
    const session = new GameSession({ bus, scheduler: manualScheduler() });
    const events = [];
    session.configure({ ruleset, humanColor: color, opponent: new RemoteOpponent({ channel, onEvent: (e) => events.push(e) }) });
    return { session, events };
  };
  const a = mk(ca, "white", "british");
  const b = mk(cb, "white", "british"); // both white
  a.session.start(); b.session.start();
  await settle();
  assert.ok(a.events.some((e) => e.reason === "config-mismatch"));
  assert.ok(b.events.some((e) => e.reason === "config-mismatch"));
});

test("a v1 peer is reported as a protocol configuration mismatch", async () => {
  const { black, channels } = makePair();
  black.session.start();
  channels[1].onmessage({ t: "hello", v: 1, name: "Legacy", ruleset: "british", color: "white" });
  assert.ok(black.events.some((event) => event.type === "problem" && event.reason === "config-mismatch"));
});

test("a live opponent move keeps its MAC, so the receiver can later push it to the server", async () => {
  const [ca, cb] = channelPair();
  const side = (channel, color, name, extra = {}) => {
    const session = new GameSession({ bus: new EventBus(), scheduler: manualScheduler() });
    const remote = new RemoteOpponent({ channel, name, pingMs: 100000, ...extra });
    session.configure({ ruleset: "british", humanColor: color, opponent: remote });
    return { session, remote };
  };
  const white = side(ca, "white", "Ann", { moveMac: async () => "signed" });
  const black = side(cb, "black", "Bob");
  white.session.start(); black.session.start();
  await settle();
  const [from, moves] = [...white.session.getLegalMoves()][0];
  white.session.tryMove(from, moves[0].to);
  await settle();
  assert.equal(black.session.state.revision, 1);
  assert.equal(black.session.macs[0], "signed");
  white.remote.dispose(); black.remote.dispose();
});

test("dropping peer acknowledgements resends once, then falls back to one server push", async () => {
  const [ca, cb] = channelPair({ drop: (message) => message.t === "ack" });
  const pending = [];
  const pushed = [];
  const scheduler = manualScheduler();
  const makeSide = (channel, color, name, extra = {}) => {
    const bus = new EventBus();
    const session = new GameSession({ bus, scheduler: manualScheduler() });
    const remote = new RemoteOpponent({
      channel, name, pingMs: 100000,
      ...extra
    });
    session.configure({ ruleset: "british", humanColor: color, opponent: remote });
    return { session, remote };
  };
  const white = makeSide(ca, "white", "Ann", {
    moveMac: async () => "signed",
    scheduler: scheduler.after.bind(scheduler),
    getPendingMoves: () => pending,
    pushMoves: async (steps) => { pushed.push(steps); return { rev: 1 }; },
    markDelivered: (rev) => { while (pending.length && pending[0].rev <= rev) pending.shift(); }
  });
  const black = makeSide(cb, "black", "Bob", { scheduler: (ms, fn) => setTimeout(fn, ms) });
  white.session.start(); black.session.start();
  await settle();
  const [from, moves] = [...white.session.getLegalMoves()][0];
  white.session.tryMove(from, moves[0].to);
  pending.push({ rev: 1, from, to: moves[0].to, mac: "signed" });
  await settle();
  assert.equal(black.session.state.revision, 1, "the move still reached the opponent");
  scheduler.runNext(); // first ack deadline: resend over P2P
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pushed.length, 0);
  scheduler.runNext(); // second ack deadline: server push
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0][0].mac, "signed");
  white.remote.dispose(); black.remote.dispose();
});

test("resign and draw outcomes", async () => {
  let { white, black } = makePair();
  white.session.start(); black.session.start();
  await settle();
  white.remote.resign();
  await settle();
  assert.deepEqual([white.over[0].winner, white.over[0].reason], ["computer", "resign"]);
  assert.deepEqual([black.over[0].winner, black.over[0].reason], ["player", "resign"]);

  ({ white, black } = makePair());
  white.session.start(); black.session.start();
  await settle();
  white.remote.offerDraw();
  await settle();
  assert.ok(black.events.some((e) => e.type === "draw-offer"));
  black.remote.answerDraw(true);
  await settle();
  assert.deepEqual([white.over[0].winner, white.over[0].reason], [null, "draw"]);
  assert.deepEqual([black.over[0].winner, black.over[0].reason], [null, "draw"]);

  ({ white, black } = makePair());
  white.session.start(); black.session.start();
  await settle();
  white.remote.offerDraw();
  await settle();
  black.remote.answerDraw(false);
  await settle();
  assert.ok(white.events.some((e) => e.type === "draw-declined"));
  assert.equal(white.session.status, "playing");

  ({ white, black } = makePair()); // simultaneous offers count as agreement
  white.session.start(); black.session.start();
  await settle();
  white.remote.offerDraw(); black.remote.offerDraw();
  await settle();
  assert.equal(white.over[0].reason, "draw");
});

test("rematch needs both sides", async () => {
  const { white, black } = makePair();
  white.session.start(); black.session.start();
  await settle();
  white.remote.offerRematch();
  await settle();
  assert.ok(black.events.some((e) => e.type === "rematch-offer"));
  assert.ok(!white.events.some((e) => e.type === "rematch-agreed"));
  black.remote.answerRematch(true);
  await settle();
  assert.ok(white.events.some((e) => e.type === "rematch-agreed"));
  assert.ok(black.events.some((e) => e.type === "rematch-agreed"));
});

test("a rematch offer cut off by a drop is not agreed, and a new game starts with no pending offer (REVIEW §7.3)", async () => {
  const first = makePair("british");
  first.white.session.start(); first.black.session.start();
  await settle();
  first.white.remote.offerRematch();
  await settle();
  assert.ok(first.black.events.some((e) => e.type === "rematch-offer"));
  first.channels[0].close();
  await settle();
  assert.ok(!first.black.events.some((e) => e.type === "rematch-agreed"));
  assert.ok(!first.white.events.some((e) => e.type === "rematch-agreed"));
  assert.equal(first.white.remote.rematchOffered, true, "the offer stays pending until the game is restarted");

  const second = makePair("british");
  second.white.session.start(); second.black.session.start();
  await settle();
  assert.equal(second.white.remote.rematchOffered, false);
  second.black.remote.answerRematch(true);
  await settle();
  assert.ok(!second.white.events.some((e) => e.type === "rematch-agreed"), "an answer without an offer agrees nothing");
});

test("disconnect: the game stays open, with no automatic win", async () => {
  const { white, black, channels } = makePair("british");
  white.session.start(); black.session.start();
  await settle();
  channels[1].close();
  await settle();
  assert.ok(white.events.some((e) => e.type === "disconnected"));
  assert.equal(white.over.length, 0);
  assert.equal(white.remote.claimAbandon, undefined);
});

test("silence is detected with ping timeouts and can recover", async () => {
  let t = 0;
  const { white, black } = makePair("british", { remote: { now: () => t, pingMs: 1000, deadMs: 2500 } });
  white.session.start(); black.session.start();
  await settle();
  // first ping fires, peer answers (ping loop keeps the link alive)
  t = 1000; white.scheduler.runNext(); await settle();
  assert.equal(white.remote.lost, null);
  // peer goes quiet: advance the clock beyond deadMs without answers
  t = 10000;
  white.scheduler.runNext(); // next ping tick sees silence
  assert.equal(white.remote.lost, "timeout");
  assert.ok(white.events.some((e) => e.type === "disconnected" && e.kind === "timeout"));
});

test("ComputerOpponent games are unchanged and finish() works for them", async () => {
  const bus = new EventBus();
  const scheduler = manualScheduler();
  const session = new GameSession({ bus, scheduler });
  session.configure({ ruleset: "british", humanColor: "white" });
  assert.equal(session.opponentKind, "computer");
  session.start();
  assert.equal(session.finish("player", "resign"), true);
  assert.equal(session.finish("player", "resign"), false, "only once");
  assert.equal(session.status, "over");
  assert.equal(scheduler.pending, 0);
});

test("an illegal computer choice falls back to a random legal move instead of stalling (REVIEW §4.2)", async () => {
  const bus = new EventBus();
  const scheduler = manualScheduler();
  const session = new GameSession({ bus, scheduler });
  session.configure({ ruleset: "british", humanColor: "black" });
  session.start();
  assert.equal(session.isHumanTurn(), false, "the computer (White) moves first");
  const calls = [];
  const real = session.applyOpponentMove.bind(session);
  session.applyOpponentMove = (from, to, mac) => {
    calls.push({ from, to });
    return calls.length === 1 ? { valid: false, error: "forced" } : real(from, to, mac);
  };
  assert.doesNotThrow(() => scheduler.runNext());
  assert.equal(calls.length, 2, "one bad choice, then one fallback");
  assert.equal(session.status, "playing");
  assert.equal(session.isHumanTurn(), true, "the fallback move was played");
});

test("a ping timeout followed by a closed channel still pushes the pending tail (REVIEW §2.4)", async () => {
  let t = 0;
  const { white, black, channels } = makePair("british", { remote: { now: () => t, pingMs: 1000, deadMs: 2500 } });
  white.session.start(); black.session.start();
  await settle();
  const pushes = [];
  white.remote.moveOutbox.pushPending = () => pushes.push("pushed");
  t = 10000;
  white.scheduler.runNext();
  assert.equal(white.remote.lost, "timeout");
  assert.equal(pushes.length, 0, "a timeout alone does not write to the server");
  channels[1].close(); // the peer closes, so white's onclose fires
  await settle();
  assert.equal(white.remote.lost, "closed");
  assert.equal(pushes.length, 1, "the close after the timeout pushes the tail");
  assert.equal(white.events.filter((e) => e.type === "disconnected").length, 1, "the upgrade emits no second disconnected event");
  black.remote.dispose();
});

test("probe() declares a silent peer lost after probeMs instead of waiting for deadMs (REVIEW §2.3)", async () => {
  let t = 0;
  // The peer's end drops every message, so no pong can come back.
  const { white, black, channels } = makePair("british", {
    channel: { drop: () => true },
    remote: { now: () => t, pingMs: 10000, deadMs: 25000, probeMs: 3000 }
  });
  white.session.start(); black.session.start();
  await settle();
  t = 1000;
  white.remote.probe();
  assert.equal(white.remote.lost, null, "not lost before probeMs elapses");
  t = 4000;
  for (let i = 0; i < 20 && white.remote.lost === null; i++) white.scheduler.runNext(); // reach the probe deadline
  assert.equal(white.remote.lost, "timeout");
  assert.ok(white.events.some((e) => e.type === "disconnected" && e.kind === "timeout"));
  channels.forEach((c) => c.close());
});

test("isChannelOpen() follows the channel state (REVIEW §3.4)", async () => {
  const { white, channels } = makePair();
  assert.equal(white.remote.isChannelOpen(), true);
  channels[0].close();
  assert.equal(white.remote.isChannelOpen(), false);
});

test("probe() keeps a responsive peer alive", async () => {
  let t = 0;
  const { white, black } = makePair("british", { remote: { now: () => t, pingMs: 10000, deadMs: 25000, probeMs: 3000 } });
  white.session.start(); black.session.start();
  await settle();
  t = 1000;
  white.remote.probe();
  await settle(); // the peer answers with a pong
  t = 4000;
  for (let i = 0; i < 20; i++) white.scheduler.runNext(); // timers fire, but the pong refreshed lastSeen
  assert.equal(white.remote.lost, null);
  assert.equal(white.events.filter((e) => e.type === "disconnected").length, 0);
  black.remote.dispose(); white.remote.dispose();
});

test("a hello whose log digest differs from ours is a desync (REVIEW §2.8)", async () => {
  const { white, black, channels: [, cb] } = makePair();
  const deliver = cb.onmessage;
  cb.onmessage = (raw) => deliver(raw.t === "hello" ? { ...raw, digest: "00000000" } : raw);
  white.session.start();
  black.session.start();
  await settle();
  assert.equal(black.over[0]?.reason, "desync");
});

test("a peer ahead of us is checked against its digest once the sync steps arrive (REVIEW §2.8)", async () => {
  const { black, channels: [ca, cb] } = makePair();
  const probe = makePair().white; // only supplies a legal opening move
  probe.session.start();
  const pick = randomMove(probe.session);
  black.session.start();
  await settle();
  ca.send({ t: "hello", v: PROTOCOL_VERSION, ruleset: "british", color: "white", name: "Ann", rev: 1, digest: "00000000", caps: ["ack", "resume"] });
  await settle();
  assert.equal(black.over.length, 0, "black waits for the steps before judging the digest");
  assert.equal(cb.sent.filter((m) => m.t === "sync-request").length, 1);
  ca.send({ t: "steps", fromRev: 0, steps: [{ from: pick.from, to: pick.to, m: "" }], more: false });
  await settle();
  assert.equal(black.over[0]?.reason, "desync");
});
