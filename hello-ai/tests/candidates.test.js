import test from "node:test";
import assert from "node:assert/strict";
import { CandidateTable, makeCandidate } from "../public/assets/js/net/gossip.js";

const NOW = 1_000_000;
const cand = (owner, extra = {}) => ({
  t: "cand", owner, seq: 1, exp: NOW + 150000, cls: "desktop", uptimeMs: 600000, capacity: 4, anchor: false, sig: "x", ...extra
});

test("a candidate record must carry a device class, uptime, capacity and anchor flag", async () => {
  const table = new CandidateTable({ directory: null, now: () => NOW });
  assert.equal(await table.accept(cand("a"), { trusted: true }), "new");
  assert.equal(await table.accept(cand("b", { cls: "tablet" }), { trusted: true }), "invalid", "unknown class");
  assert.equal(await table.accept(cand("c", { capacity: 9 }), { trusted: true }), "invalid", "capacity above 4");
  assert.equal(await table.accept(cand("d", { uptimeMs: -1 }), { trusted: true }), "invalid", "negative uptime");
  assert.equal(await table.accept(cand("e", { anchor: "yes" }), { trusted: true }), "invalid", "non-boolean anchor");
});

test("higher seq wins and a stale record is ignored", async () => {
  const table = new CandidateTable({ directory: null, now: () => NOW });
  await table.accept(cand("a", { seq: 2, capacity: 4 }), { trusted: true });
  assert.equal(await table.accept(cand("a", { seq: 1, capacity: 1 }), { trusted: true }), "stale");
  assert.equal(await table.accept(cand("a", { seq: 3, capacity: 2 }), { trusted: true }), "new");
  assert.equal(table.get("a").capacity, 2);
});

test("a withdrawal (capacity 0) replaces the earlier record; ranking then treats it as ineligible", async () => {
  const table = new CandidateTable({ directory: null, now: () => NOW });
  await table.accept(cand("a"), { trusted: true });
  await table.accept(cand("a", { seq: 2, capacity: 0, exp: NOW + 120000 }), { trusted: true });
  assert.equal(table.get("a").capacity, 0);
  assert.equal(table.get("a").seq, 2);
});

test("records past their expiry are dropped by expire()", async () => {
  let now = NOW;
  const table = new CandidateTable({ directory: null, now: () => now });
  await table.accept(cand("a", { exp: NOW + 1000 }), { trusted: true });
  await table.accept(cand("b", { exp: NOW + 150000 }), { trusted: true });
  now += 2000;
  table.expire();
  assert.deepEqual(table.candidates().map((c) => c.id), ["b"]);
  assert.equal(table.get("a"), null);
});

test("candidates() returns the live records in a stable order, ready for ranking", async () => {
  const table = new CandidateTable({ directory: null, now: () => NOW });
  await table.accept(cand("zed"), { trusted: true });
  await table.accept(cand("amy"), { trusted: true });
  assert.deepEqual(table.candidates().map((c) => c.id), ["amy", "zed"]);
  assert.equal(table.candidates()[0].id, "amy", "candidates expose the owner as id for election.js");
});

test("the digest changes when a record changes, so anti-entropy can spot it", async () => {
  const table = new CandidateTable({ directory: null, now: () => NOW });
  const before = table.digest();
  await table.accept(cand("a"), { trusted: true });
  const after = table.digest();
  assert.equal(after.n, 1);
  assert.notDeepEqual(after.b, before.b);
});

test("makeCandidate signs the record with the identity and sets exp from the TTL", async () => {
  const suite = { sign: async (identity, text) => `${identity.id}:${text.length}` };
  const rec = await makeCandidate({ suite, identity: { id: "me" }, seq: 4, now: NOW, ttlMs: 150000, cls: "mobile", uptimeMs: 0, capacity: 2, anchor: true });
  assert.equal(rec.t, "cand");
  assert.equal(rec.owner, "me");
  assert.equal(rec.exp, NOW + 150000);
  assert.equal(rec.cls, "mobile");
  assert.ok(rec.sig.startsWith("me:"));
});
