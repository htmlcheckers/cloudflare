import test from "node:test";
import assert from "node:assert/strict";
import { createRematchOps } from "../public/assets/js/online/rematch.js";

function harness() {
  const calls = { answers: [], configured: [], closed: 0, disabled: [], notices: [] };
  const state = {
    rematchRequested: false,
    rematchIncoming: false,
    rematchSetup: null,
    gameId: "game1",
    controls: { setNotice: (key) => calls.notices.push(key), showIdle() {} },
    remote: {
      peerName: "Bob",
      answerRematch: (accept) => calls.answers.push(accept),
      sendRematchReady() {}
    }
  };
  const session = {
    humanColor: "white",
    ruleset: "international",
    state: { toNotation: () => "" },
    configure: (options) => calls.configured.push(options),
    start() {}
  };
  const presenter = {
    setGameOverNotice() {},
    setRematchLabel() {},
    disableRematch: (value) => calls.disabled.push(value),
    closeGameOver: () => { calls.closed += 1; }
  };
  const ops = createRematchOps({
    state,
    session,
    store: { save: (record) => ({ record }) },
    opponentBar: { resetConnection() {} },
    i18n: { t: (key) => key },
    presenter,
    locationRef: null,
    historyRef: null,
    ensureGameContext: async () => ({}),
    createGamesClient: () => ({}),
    startRendezvous() {}
  });
  return { state, ops, calls };
}

test("a rematch agreed after an earlier setup was left behind still starts (no stale 'waiting' overlay)", () => {
  const { state, ops, calls } = harness();
  const stale = { color: "black", seatSecret: "old", creating: false };
  state.rematchSetup = stale;
  ops.startRematch();
  assert.equal(calls.closed, 1, "the game-over dialog is closed through the presenter");
  assert.ok(state.rematchSetup && state.rematchSetup !== stale, "a fresh setup replaces the stale one");
  assert.equal(calls.configured.length, 1);
});

test("a drop during the rematch setup frees the rematch and forgets the setup", () => {
  const { state, ops, calls } = harness();
  state.rematchRequested = true;
  state.rematchSetup = { color: "black" };
  ops.trackRematch({ type: "disconnected" });
  assert.equal(state.rematchSetup, null);
  assert.equal(state.rematchRequested, false);
  assert.deepEqual(calls.disabled, [false]);
  assert.ok(calls.notices.includes("rematchFailed"));
});

test("a drop voids an incoming offer too", () => {
  const { state, ops } = harness();
  state.rematchIncoming = true;
  ops.trackRematch({ type: "disconnected" });
  assert.equal(state.rematchIncoming, false);
});

test("a peer decline clears a setup left by an aborted rematch", () => {
  const { state, ops } = harness();
  state.rematchRequested = true;
  state.rematchSetup = { color: "black" };
  ops.trackRematch({ type: "rematch-declined" });
  assert.equal(state.rematchSetup, null);
  assert.equal(state.rematchRequested, false);
});
