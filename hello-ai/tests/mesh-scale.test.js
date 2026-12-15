import test from "node:test";
import assert from "node:assert/strict";
import { settle, world } from "./helpers/mesh-world.js";

test("80 peers form a connected, bounded-degree mesh and the server load stays flat", async () => {
  const w = world();
  const N = 80;
  for (let i = 0; i < N; i++) {
    await w.addNode();
    await w.clock.runFor(1500); // players arrive one by one
  }
  const healedMs = await settle(w, () => w.nodes);
  console.log(`      mesh connected ${healedMs === null ? "not within 10 min" : `after ${Math.round(healedMs / 1000)} s`} past the last join`);
  // steady-state greeting load over the next 4 minutes; the join phase is busier while peers arrive
  const greet0 = w.stats.greet;
  const steady0 = w.clock.now();
  await w.clock.runFor(240000);
  const steadyGreetPerS = (w.stats.greet - greet0) / ((w.clock.now() - steady0) / 1000);
  console.log(`      steady greet rate: ${steadyGreetPerS.toFixed(2)} req/s`);
  const degrees = w.nodes.map((n) => n.mesh.degree);
  const avg = degrees.reduce((a, b) => a + b, 0) / N;
  assert.ok(Math.min(...degrees) >= 2, `min degree ${Math.min(...degrees)}`);
  assert.ok(Math.max(...degrees) <= 12, `max degree ${Math.max(...degrees)} (8 plus greeter slack)`);
  assert.ok(degrees.filter((d) => d > 8).length <= N * 0.1, "only a few greeters exceed 8 links");
  assert.ok(avg >= 3 && avg <= 7, `average degree ${avg}`);
  assert.notEqual(healedMs, null, "mesh is connected within 10 min");
  assert.ok(w.stats.maxGreeters <= 3, `greeter cap respected (${w.stats.maxGreeters})`);
  // server contact: one session + about one join per peer; greet calls only from the greeters
  assert.equal(w.stats.session, N);
  const elapsedS = (w.clock.now() - 1_800_000_000_000) / 1000;
  // one join per peer, plus periodic re-anchoring (90 s in this test; 10 min by default)
  assert.ok(w.stats.join <= N * (3 + elapsedS / 90), `joins ${w.stats.join}`);
  const perSecond = (w.stats.greet + w.stats.join + w.stats.answer + w.stats.session) / elapsedS;
  console.log(`      server requests: ${JSON.stringify(w.stats)} => ${perSecond.toFixed(2)} req/s for ${N} peers`);
  assert.ok(steadyGreetPerS < 3, `steady greet rate ${steadyGreetPerS.toFixed(2)} req/s`);
  // (revision 2 would have been N / 5 s = 16 req/s just for list polling)
  assert.ok(perSecond < 8);
});
