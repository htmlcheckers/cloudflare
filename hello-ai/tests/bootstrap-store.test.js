import test from "node:test";
import assert from "node:assert/strict";
import { BootstrapStore } from "../src/bootstrap-store.js";

const mk = () => {
  let t = 1000;
  const store = new BootstrapStore({ now: () => t, randomToken: (() => { let n = 0; return () => `tok${++n}`; })(), rng: () => 0 });
  return { store, advance: (ms) => (t += ms) };
};
const offers = (...ids) => ids.map((id) => ({ id, sdp: `sdp-${id}` }));

test("offer ids from different greeters cannot collide", () => {
  const { store } = mk();
  store.greet({ peerId: "g1", add: offers("o1") });
  store.greet({ peerId: "g2", add: offers("o1") });
  const { offers: claimed } = store.join({ peerId: "j" });
  assert.equal(claimed.length, 2);
  assert.notEqual(claimed[0].id, claimed[1].id);
  for (const c of claimed) assert.ok(store.answer({ peerId: "j", id: c.id, claimToken: c.claimToken, answer: `ans-${c.greeterId}` }).ok);
  assert.deepEqual(store.greet({ peerId: "g1", keep: ["o1"] }).answers, [{ id: "o1", answer: "ans-g1" }]);
  assert.deepEqual(store.greet({ peerId: "g2", keep: ["o1"] }).answers, [{ id: "o1", answer: "ans-g2" }]);
  assert.deepEqual(store.greet({ peerId: "g1" }).answers, [], "an answer is delivered once");
});

test("only the claimer, with the right token, can answer", () => {
  const { store } = mk();
  store.greet({ peerId: "g", add: offers("a") });
  const [o] = store.join({ peerId: "j" }).offers;
  assert.equal(store.answer({ peerId: "x", id: o.id, claimToken: o.claimToken, answer: "s" }).ok, false);
  assert.equal(store.answer({ peerId: "j", id: o.id, claimToken: "wrong", answer: "s" }).ok, false);
  assert.equal(store.answer({ peerId: "j", id: "nope:a", claimToken: o.claimToken, answer: "s" }).error, "unknown-offer");
  assert.equal(store.answer({ peerId: "j", id: o.id, claimToken: o.claimToken, answer: "s" }).ok, true);
});

test("an offer is claimed by one joiner at a time and freed when unanswered", () => {
  const { store, advance } = mk();
  store.greet({ peerId: "g", add: offers("a") });
  assert.equal(store.join({ peerId: "j1" }).offers.length, 1);
  assert.equal(store.join({ peerId: "j2" }).offers.length, 0, "already claimed");
  advance(15000);
  store.greet({ peerId: "g", keep: ["a"] }); // greeter keeps heartbeating
  advance(7000);
  store.greet({ peerId: "g", keep: ["a"] });
  assert.equal(store.join({ peerId: "j2" }).offers.length, 1, "claim expired, offer is open again");
});

test("greeters expire without heartbeat, are capped, and never get their own offers", () => {
  const { store, advance } = mk();
  for (const g of ["g1", "g2", "g3"]) assert.equal(store.greet({ peerId: g, add: offers("x") }).standDown, false);
  assert.equal(store.greet({ peerId: "g4", add: offers("x") }).standDown, true);
  assert.equal(store.join({ peerId: "g1" }).offers.every((o) => o.greeterId !== "g1"), true);
  advance(21000);
  assert.equal(store.join({ peerId: "j" }).offers.length, 0, "everyone timed out and took their offers with them");
  assert.equal(store.greet({ peerId: "g4", add: offers("x") }).standDown, false, "a slot is free again");
});

test("offers are capped per greeter and dropped when the client no longer has them", () => {
  const { store } = mk();
  const res = store.greet({ peerId: "g", add: offers("1", "2", "3", "4", "5", "6", "7") });
  assert.equal(res.ids.length, 5);
  assert.deepEqual(store.greet({ peerId: "g", keep: ["1", "2"] }).ids.sort(), ["1", "2"]);
});

test("population estimate counts recent peers", () => {
  const { store, advance } = mk();
  store.join({ peerId: "a" }); store.join({ peerId: "b" });
  assert.equal(store.population, 2);
  advance(16 * 60 * 1000);
  store.join({ peerId: "c" });
  assert.equal(store.population, 1);
});
