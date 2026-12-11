import test from "node:test";
import assert from "node:assert/strict";
import { rankCandidates, candidateWeight, candidateKey, ELECTION_DEFAULTS } from "../public/assets/js/net/election.js";

const HOUR = 60 * 60 * 1000;
const base = { shard: "s1", epoch: 7 };
const peer = (id, extra = {}) => ({ id, cls: "desktop", uptimeMs: HOUR, capacity: 4, anchor: false, ...extra });

test("weight follows device class, uptime floor, capacity and stickiness", () => {
  assert.equal(candidateWeight(peer("a")), 1);
  assert.equal(candidateWeight(peer("a", { cls: "mobile" })), 0.3);
  assert.equal(candidateWeight(peer("a", { cls: "unknown" })), 0.6);
  assert.equal(candidateWeight(peer("a", { uptimeMs: 0 })), 0.1); // new nodes keep a floor
  assert.equal(candidateWeight(peer("a", { uptimeMs: 5 * 60 * 1000 })), 0.5);
  assert.equal(candidateWeight(peer("a", { capacity: 2 })), 0.5);
  assert.equal(candidateWeight(peer("a", { capacity: 9 })), 1); // capacity is capped at 4
  assert.equal(candidateWeight(peer("a", { anchor: true })), 1.5);
  assert.equal(candidateWeight(peer("a", { capacity: 0 })), 0); // ineligible
});

test("the same candidate set ranks identically on every node", () => {
  const set = [peer("a"), peer("b", { cls: "mobile" }), peer("c"), peer("d", { cls: "unknown" }), peer("e")];
  const forward = rankCandidates(set, { ...base, greeters: 3 }).map((c) => c.id);
  const shuffled = rankCandidates([...set].reverse(), { ...base, greeters: 3 }).map((c) => c.id);
  assert.deepEqual(forward, shuffled);
  assert.equal(forward.length, set.length);
});

test("the top G are this epoch's anchors and ranks start at 1", () => {
  const set = [peer("a"), peer("b"), peer("c"), peer("d")];
  const ranked = rankCandidates(set, { ...base, greeters: 2 });
  assert.deepEqual(ranked.map((c) => c.rank), [1, 2, 3, 4]);
});

test("desktop wins more epochs than mobile over many epochs", () => {
  const set = [peer("d1"), peer("d2"), peer("m1", { cls: "mobile" }), peer("m2", { cls: "mobile" })];
  const wins = { desktop: 0, mobile: 0 };
  for (let epoch = 0; epoch < 2000; epoch++) {
    const [top] = rankCandidates(set, { shard: "s1", epoch, greeters: 1 });
    wins[top.cls.startsWith("d") ? "desktop" : "mobile"]++;
  }
  assert.ok(wins.desktop > wins.mobile * 2, JSON.stringify(wins));
  assert.ok(wins.mobile > 0, "mobile can still win when no desktop is around");
});

test("an anchor keeps its place against a similar newcomer", () => {
  const anchor = peer("a", { anchor: true });
  const newcomer = peer("n");
  let anchorWins = 0;
  for (let epoch = 0; epoch < 2000; epoch++) {
    const [top] = rankCandidates([anchor, newcomer], { shard: "s1", epoch, greeters: 1 });
    if (top.id === "a") anchorWins++;
  }
  assert.ok(anchorWins > 1000 + 100, `anchor won ${anchorWins}/2000`);
});

test("ineligible candidates (weight 0) are left out of the ranking", () => {
  const ranked = rankCandidates([peer("a"), peer("full", { capacity: 0 })], { ...base, greeters: 2 });
  assert.deepEqual(ranked.map((c) => c.id), ["a"]);
});

test("candidateKey is finite for eligible peers and reflects the default epoch constants", () => {
  assert.ok(Number.isFinite(candidateKey(peer("x"), base)));
  assert.equal(candidateKey(peer("full", { capacity: 0 }), base), Infinity);
  assert.equal(ELECTION_DEFAULTS.uptimeFullMs, 10 * 60 * 1000);
});
