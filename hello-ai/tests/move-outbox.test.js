import test from "node:test";
import assert from "node:assert/strict";
import { MoveOutbox } from "../public/assets/js/app/move-outbox.js";

function scheduler() {
  const queue = [];
  return {
    schedule(ms, fn) {
      const item = { ms, fn, active: true };
      queue.push(item);
      return () => { item.active = false; };
    },
    runNext() {
      const item = queue.find((entry) => entry.active);
      if (!item) return false;
      item.active = false;
      item.fn();
      return item.ms;
    }
  };
}

test("ack cancels timeout and clears the acknowledged checkpoint", () => {
  const clock = scheduler();
  const cleared = [];
  let pushes = 0;
  const outbox = new MoveOutbox({
    send() {}, push: async () => { pushes++; }, pending: () => [],
    delivered: (rev) => cleared.push(rev), schedule: clock.schedule
  });
  outbox.sendMove({ rev: 1, from: 40, to: 33 }, { t: "move", rev: 0 });
  assert.equal(outbox.acknowledge(1), true);
  assert.deepEqual(cleared, [1]);
  assert.equal(clock.runNext(), false);
  assert.equal(pushes, 0);
});

test("a dropped ack resends once over P2P before any server push", async () => {
  const clock = scheduler();
  const sent = [];
  const pushed = [];
  const delivered = [];
  const pending = [{ rev: 1, from: 40, to: 33, mac: "m1" }];
  const outbox = new MoveOutbox({
    send: (message) => sent.push(message),
    push: async (steps) => { pushed.push(steps); return { rev: 1 }; },
    pending: () => pending,
    delivered: (rev) => { delivered.push(rev); pending.splice(0); },
    schedule: clock.schedule
  });
  outbox.sendMove({ rev: 1, from: 40, to: 33, mac: "m1" }, { t: "move", rev: 0 });
  assert.equal(clock.runNext(), 3000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 2, "the first ack deadline resends the move");
  assert.equal(pushed.length, 0, "no server write after the first deadline");
  assert.equal(clock.runNext(), 3000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pushed.length, 1, "a second missing ack pushes the pending tail");
  assert.deepEqual(pushed[0], [{ rev: 1, from: 40, to: 33, mac: "m1" }]);
  assert.deepEqual(delivered, [1]);
  assert.equal(clock.runNext(), false);
});

test("reconnect flush resends unacknowledged moves and never pushes", async () => {
  const clock = scheduler();
  const sent = [];
  let pushes = 0;
  const outbox = new MoveOutbox({
    send: (message) => sent.push(message),
    push: async () => { pushes++; return { rev: 1 }; },
    pending: () => [{ rev: 1, from: 40, to: 33, mac: "m1" }],
    schedule: clock.schedule
  });
  outbox.sendMove({ rev: 1, from: 40, to: 33, mac: "m1" }, { t: "move", rev: 0 });
  outbox.flush();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 2);
  assert.equal(pushes, 0);
  outbox.close();
});

test("reconnect flush resends unacknowledged moves and never pushes", async () => {
  const clock = scheduler();
  const sent = [];
  let pushes = 0;
  const outbox = new MoveOutbox({
    send: (message) => sent.push(message),
    push: async () => { pushes++; return { rev: 1 }; },
    pending: () => [{ rev: 1, from: 40, to: 33, mac: "m1" }],
    schedule: clock.schedule
  });
  outbox.sendMove({ rev: 1, from: 40, to: 33, mac: "m1" }, { t: "move", rev: 0 });
  outbox.flush();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 2);
  assert.equal(pushes, 0);
  outbox.close();
});

test("failed push leaves moves queued and retries with the planned backoff", async () => {
  const clock = scheduler();
  const pending = [{ rev: 1, from: 40, to: 33, mac: "m1" }];
  const warnings = [];
  let calls = 0;
  const outbox = new MoveOutbox({
    send() { throw new Error("closed"); },
    push: async () => { calls++; throw new Error("offline"); },
    pending: () => pending,
    onPending: (event) => warnings.push(event),
    schedule: clock.schedule
  });
  outbox.sendMove({ rev: 1, from: 40, to: 33, mac: "m1" }, { t: "move", rev: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal(clock.runNext(), 2000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.equal(pending.length, 1);
  assert.ok(warnings.length >= 1);
  outbox.close();
});
