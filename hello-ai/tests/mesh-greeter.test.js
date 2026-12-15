import test from "node:test";
import assert from "node:assert/strict";
import { settle, world } from "./helpers/mesh-world.js";

test("greeter duty rotates fairly and the server never exceeds its cap", async () => {
  const w = world({ seed: 9, greeterEpochMs: 20000 });
  const N = 50;
  for (let i = 0; i < N; i++) { await w.addNode(); await w.clock.runFor(1000); }
  await w.clock.runFor(30 * 60 * 1000);
  const served = w.nodes.map((n) => n.greeter.stats.epochsServed.size);
  const distinct = served.filter((s) => s > 0).length;
  console.log(`      greeters: ${distinct}/${N} peers served at least once, max epochs by one peer ${Math.max(...served)}`);
  assert.ok(distinct >= N * 0.6, `rotation reaches most peers (${distinct})`);
  assert.ok(Math.max(...served) <= 20, "no peer hogs the duty");
  assert.ok(w.stats.maxGreeters <= 3);
});
