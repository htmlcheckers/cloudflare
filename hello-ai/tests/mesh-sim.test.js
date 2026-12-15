import test from "node:test";
import assert from "node:assert/strict";
import { Mesh } from "../public/assets/js/net/mesh.js";
import { settle, world } from "./helpers/mesh-world.js";

// Every listing names a room; the seat itself is claimed through the server, never over the mesh.
const ROOM = { id: "room1234", claim: "c".repeat(16) };

test("replies that come back over a direct neighbor are routed (no self-looped path)", async () => {
  const original = Mesh.prototype.sendSignal;
  const replyFailures = [];
  Mesh.prototype.sendSignal = function (to, payload) {
    return original.call(this, to, payload).catch((error) => {
      if (payload.step === "offer" || payload.step === "answer") replyFailures.push(`${payload.step}:${error.message}`);
      throw error;
    });
  };
  try {
    const w = world();
    await w.addNode("Ann");
    for (let i = 1; i < 30; i++) {
      await w.addNode();
      await w.clock.runFor(2000);
    }
    await w.clock.runFor(60000);
    assert.deepEqual(replyFailures, []);
  } finally {
    Mesh.prototype.sendSignal = original;
  }
});

test("one peer alone becomes a seed greeter; the second joins through it", async () => {
  const w = world();
  const a = await w.addNode("Ann");
  assert.equal(a.state, "seed");
  await w.clock.runFor(10000);
  const b = await w.addNode("Bob");
  await w.clock.runFor(30000);
  assert.equal(a.mesh.degree, 1);
  assert.equal(b.mesh.degree, 1);
  assert.equal(b.state, "online");
  assert.ok(w.stats.greet >= 1);
});


test("listings propagate to nearly everyone within seconds and bandwidth stays under budget", async () => {
  const w = world({ seed: 11 });
  const N = 60;
  for (let i = 0; i < N; i++) { await w.addNode(); await w.clock.runFor(1200); }
  await w.clock.runFor(300000); // anchoring (90 s here) has merged any early islands
  const bytes0 = w.nodes.map((n) => n.mesh.stats.out);
  const t0 = w.clock.now();

  const hosts = [w.nodes[3], w.nodes[17], w.nodes[42]];
  for (const h of hosts) await h.hostGame({ ruleset: "british", color: "white", room: ROOM });
  const published = w.clock.now();
  const seenAt = new Map();
  for (let step = 0; step < 80; step++) {
    await w.clock.runFor(100);
    const have = w.nodes.filter((n) => hosts.every((h) => n.mesh.listings().some((l) => l.owner === h.id))).length;
    if (have >= N * 0.95 && !seenAt.has("p95")) seenAt.set("p95", w.clock.now() - published);
    if (have === N && !seenAt.has("all")) { seenAt.set("all", w.clock.now() - published); break; }
  }
  console.log(`      propagation: 95% after ${seenAt.get("p95")} ms, all after ${seenAt.get("all")} ms`);
  assert.ok(seenAt.get("p95") < 3000, "95% within 3 s");
  assert.ok(seenAt.get("all") < 6000, "everyone within 6 s");

  await w.clock.runFor(240000); // steady state with 3 refreshing listings
  const elapsed = (w.clock.now() - t0) / 1000;
  const rates = w.nodes.map((n, i) => (n.mesh.stats.out - bytes0[i]) / elapsed);
  const avg = rates.reduce((a, b) => a + b, 0) / N;
  const max = Math.max(...rates);
  console.log(`      outbound per peer: avg ${avg.toFixed(0)} B/s, max ${max.toFixed(0)} B/s (budget 1000 B/s per link)`);
  assert.ok(avg < 500, `avg ${avg}`);
  assert.ok(max < 1500, `max ${max}`);
  for (const n of w.nodes) assert.equal(n.mesh.listings().length, 3, "all three listings still alive after refreshes");
});

test("withdrawn and crashed owners disappear everywhere", async () => {
  const w = world({ seed: 21 });
  for (let i = 0; i < 40; i++) { await w.addNode(); await w.clock.runFor(1200); }
  await w.clock.runFor(300000);
  const [a, b] = [w.nodes[5], w.nodes[20]];
  const ida = (await a.hostGame({ ruleset: "international", color: "black", room: ROOM })).id;
  await b.hostGame({ ruleset: "british", color: "white", room: ROOM });
  await w.clock.runFor(8000);
  assert.ok(w.nodes.every((n) => n.mesh.listings().length === 2));
  await a.withdraw(ida);
  await w.clock.runFor(8000);
  assert.ok(w.nodes.every((n) => n.mesh.listings().length === 1), "tombstone spread");
  // b crashes without saying goodbye
  for (const ls of [...b.mesh.links.values()]) ls.link.close();
  b.mesh.stopped = true; b.timers.forEach((c) => c()); b.greeter.stop();
  await w.clock.runFor(200000);
  const alive = w.nodes.filter((n) => n !== b);
  assert.ok(alive.every((n) => n.mesh.listings().length === 0), "expired after the presence TTL");
});

test("mesh survives 25% of the peers vanishing", async () => {
  const w = world({ seed: 5 });
  const N = 60;
  for (let i = 0; i < N; i++) { await w.addNode(); await w.clock.runFor(1200); }
  await w.clock.runFor(100000);
  const victims = w.nodes.filter((_, i) => i % 4 === 1);
  for (const v of victims) {
    for (const ls of [...v.mesh.links.values()]) ls.link.close();
    v.mesh.stopped = true; v.timers.forEach((c) => c()); v.greeter.stop();
  }
  const rest = w.nodes.filter((n) => !victims.includes(n));
  const repairedMs = await settle(w, () => rest.filter((n) => n.mesh.degree > 0));
  assert.notEqual(repairedMs, null, "survivors reconnect within 10 min");
  assert.ok(rest.every((n) => n.mesh.degree >= 2), "everyone repaired to at least 2 links");
});


test("candidate records reach every peer; the ranked top G serve and a stopped peer is withdrawn", async () => {
  const w = world({ seed: 13, greeterEpochMs: 20000 });
  const N = 40;
  for (let i = 0; i < N; i++) { await w.addNode(); await w.clock.runFor(1000); }
  await w.clock.runFor(5 * 60 * 1000);
  // every peer holds (nearly) every peer's candidate record
  const known = w.nodes.map((n) => n.mesh.candidateList().length);
  assert.ok(Math.min(...known) >= N * 0.9, `candidate coverage ${Math.min(...known)}/${N}`);
  // peers that rank themselves inside the top G. Views differ at the margin (spec 5.4: layer 2
  // settles it, and the server caps the real count), so check: never starved, mean near G, bounded max.
  const G = w.nodes[0].greeter.cfg.greeters;
  const counts = [];
  for (let i = 0; i < 12; i++) {
    await w.clock.runFor(20000);
    counts.push(w.nodes.filter((n) => n.greeter.wantsToServe()).length);
  }
  const mean = counts.reduce((a, b) => a + b, 0) / counts.length;
  console.log(`      serving per sample: ${counts.join(" ")} (G ${G}, mean ${mean.toFixed(2)})`);
  assert.ok(counts.every((c) => c >= 2), `top G never starved (${counts.join(" ")})`);
  assert.ok(mean <= G + 1, `mean serving ${mean} above G+1`);
  assert.ok(Math.max(...counts) <= 2 * G, `crowd (${counts.join(" ")})`);
  // a peer that stops withdraws its record (capacity 0) before its links close
  const gone = w.nodes[5];
  gone.stop();
  await w.clock.runFor(10000);
  for (const n of w.nodes) {
    if (n === gone) continue;
    const rec = n.mesh.candidateList().find((c) => c.id === gone.id);
    assert.ok(!rec || rec.capacity === 0, `${n.label} still ranks the stopped peer`);
  }
});

// ---------------------------------------------------------------------------
// Quick match over the lobby
// ---------------------------------------------------------------------------
async function settledWorld(n = 30, seed = 31) {
  const w = world({ seed });
  for (let i = 0; i < n; i++) { await w.addNode(); await w.clock.runFor(1200); }
  await w.clock.runFor(300000);
  return w;
}

test("quick match tries room listings oldest first, skips refused ones, and joins over the room only", async () => {
  const w = await settledWorld(20, 71);
  const [first, second, guest] = [w.nodes[2], w.nodes[12], w.nodes[7]];
  await first.hostGame({ ruleset: "british", color: "white", room: { id: "roomaaaa", claim: "c".repeat(16) } });
  await w.clock.runFor(2000);
  await second.hostGame({ ruleset: "british", color: "black", room: { id: "roombbbb", claim: "d".repeat(16) } });
  await w.clock.runFor(8000);
  const tried = [];
  const joined = await Promise.race([
    guest.quickMatch({
      ruleset: "british",
      joinRoom: async (listing) => {
        tried.push(listing.room);
        if (listing.room === "roomaaaa") throw new Error("taken");
        return { room: listing.room };
      }
    }),
    w.clock.runFor(10000).then(() => { throw new Error("quick match did not finish"); })
  ]);
  assert.deepEqual(tried, ["roomaaaa", "roombbbb"]);
  assert.deepEqual(joined, { room: "roombbbb" });
});

test("quick match with nothing joinable says so, and a vanished owner is skipped", async () => {
  const w = await settledWorld(20, 61);
  const [a, b] = [w.nodes[1], w.nodes[11]];
  await assert.rejects(Promise.all([a.quickMatch({}), w.clock.runFor(2000)]), /none-available/);
  await b.hostGame({ ruleset: "british", color: "white", room: ROOM });
  await w.clock.runFor(3000);
  // b disappears without a trace; its listing is still in a's table until it expires
  w.net.blocked.add(b.label);
  const unreachable = async () => { throw new Error("unreachable"); };
  await assert.rejects(Promise.all([a.quickMatch({ ruleset: "british", joinRoom: unreachable }), w.clock.runFor(20000)]), /none-available/);
});

test("Hide my IP switched on mid-handshake: no link started before the switch is attached after it, and the mesh re-forms", async () => {
  const w = world({ seed: 5 });
  for (let i = 0; i < 12; i++) { await w.addNode(); await w.clock.runFor(1500); }
  await w.clock.runFor(100000);
  const x = w.nodes[3];
  const y = w.nodes.find((n) => n !== x && !x.mesh.links.has(n.mesh.identity.id));
  const conn = x.mesh.connector;
  const offer = conn.offer;
  const answer = conn.answer;
  // connections x has started but not yet settled, by kind
  const open = new Map();
  let switchedAt = null;
  let lateLinks = 0;
  const settleLink = (promise, startedAt, token) => promise.then((link) => {
    open.delete(token);
    link.bornAt = startedAt;
    if (switchedAt !== null && startedAt < switchedAt) lateLinks++;
    return link;
  }, (error) => {
    open.delete(token);
    throw error;
  });
  conn.offer = async (...args) => {
    const startedAt = w.clock.now();
    const res = await offer(...args);
    const token = {};
    open.set(token, "offer");
    return { ...res, finish: (sdp) => settleLink(res.finish(sdp), startedAt, token) };
  };
  conn.answer = async (...args) => {
    const startedAt = w.clock.now();
    const res = await answer(...args);
    const token = {};
    open.set(token, "answer");
    return { ...res, link: settleLink(res.link, startedAt, token) };
  };
  const stale = [];
  const attach = x.mesh.attachLink.bind(x.mesh);
  x.mesh.attachLink = (link, opts) => {
    if (switchedAt !== null && link.bornAt < switchedAt) stale.push(link);
    return attach(link, opts);
  };
  // x asks y for a link, so y offers and x answers; closeAllLinks does not cancel an answer
  assert.ok(await x.mesh.connectTo(y.mesh.identity.id), "x started a link to y");
  const answerOpen = () => [...open.values()].includes("answer");
  for (let guard = 0; !answerOpen() && guard < 4000; guard++) await w.clock.runFor(5);
  assert.ok(answerOpen(), "an answer was mid-setup when Hide my IP was switched on");
  switchedAt = w.clock.now();
  x.closeLinks();
  assert.equal(x.mesh.degree, 0, "switching drops every live link at once");
  await w.clock.runFor(30000);
  assert.ok(lateLinks > 0, "the in-flight answer settled after the switch");
  assert.deepEqual(stale, [], "no pre-switch connection was attached");
  const repairedMs = await settle(w, () => w.nodes);
  assert.notEqual(repairedMs, null, "the mesh re-forms after the switch");
  assert.ok(x.mesh.degree > 0, "the switched peer has links again");
});
