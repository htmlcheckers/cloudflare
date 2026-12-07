import test from "node:test";
import assert from "node:assert/strict";
import { OnlineNode } from "../public/assets/js/net/node.js";
import { BootstrapStore } from "../src/bootstrap-store.js";
import { SimNet, VirtualClock, bfsComponents, fakeSuite, seededRng, simApi } from "./helpers/sim.js";

function world({ seed = 3, greeterEpochMs = 20000 } = {}) {
  const clock = new VirtualClock();
  const suite = fakeSuite({ now: () => clock.now() });
  const rng = seededRng(seed);
  const store = new BootstrapStore({ now: () => clock.now(), rng, randomToken: () => `t${Math.floor(rng() * 1e9)}` });
  const net = new SimNet({ clock, rng: seededRng(seed + 1) });
  const stats = {};
  const nodes = [];
  const listingLog = [];
  async function addNode(name = `P${nodes.length}`) {
    const label = `n${nodes.length}`;
    const node = new OnlineNode({
      suite, clock, name, rng: seededRng(seed + 100 + nodes.length),
      api: simApi({ store, suite, stats }),
      connectors: net.connectors(label),
      greeter: { epochMs: greeterEpochMs, minUptimeMs: 30000 },
      config: { anchorMs: 90000 },
      onListings: (l) => listingLog.push({ node: label, at: clock.now(), n: l.length }),
      onGame: (g) => { node.lastGame = g; }
    });
    node.label = label;
    nodes.push(node);
    await node.start();
    return node;
  }
  return { clock, suite, store, net, stats, nodes, addNode, listingLog };
}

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

test("80 peers form a connected, bounded-degree mesh and the server load stays flat", async () => {
  const w = world();
  const N = 80;
  for (let i = 0; i < N; i++) {
    await w.addNode();
    await w.clock.runFor(1500); // players arrive one by one
  }
  await w.clock.runFor(240000);
  const degrees = w.nodes.map((n) => n.mesh.degree);
  const avg = degrees.reduce((a, b) => a + b, 0) / N;
  assert.ok(Math.min(...degrees) >= 2, `min degree ${Math.min(...degrees)}`);
  assert.ok(Math.max(...degrees) <= 12, `max degree ${Math.max(...degrees)} (8 plus greeter slack)`);
  assert.ok(degrees.filter((d) => d > 8).length <= N * 0.1, "only a few greeters exceed 8 links");
  assert.ok(avg >= 3 && avg <= 7, `average degree ${avg}`);
  assert.equal(bfsComponents(w.nodes), 1, "mesh is connected");
  assert.ok(w.stats.maxGreeters <= 3, `greeter cap respected (${w.stats.maxGreeters})`);
  // server contact: one session + about one join per peer; greet calls only from the greeters
  assert.equal(w.stats.session, N);
  const elapsedS = (w.clock.now() - 1_800_000_000_000) / 1000;
  // one join per peer, plus periodic re-anchoring (90 s in this test; 10 min by default)
  assert.ok(w.stats.join <= N * (3 + elapsedS / 90), `joins ${w.stats.join}`);
  const perSecond = (w.stats.greet + w.stats.join + w.stats.answer + w.stats.session) / elapsedS;
  console.log(`      server requests: ${JSON.stringify(w.stats)} => ${perSecond.toFixed(2)} req/s for ${N} peers`);
  assert.ok(w.stats.greet / elapsedS < 3 * (1 / 1.0), "greet rate bounded by greeters x ticks");
  // (revision 2 would have been N / 5 s = 16 req/s just for list polling)
  assert.ok(perSecond < 8);
});

test("listings propagate to nearly everyone within seconds and bandwidth stays under budget", async () => {
  const w = world({ seed: 11 });
  const N = 60;
  for (let i = 0; i < N; i++) { await w.addNode(); await w.clock.runFor(1200); }
  await w.clock.runFor(300000); // anchoring (90 s here) has merged any early islands
  const bytes0 = w.nodes.map((n) => n.mesh.stats.out);
  const t0 = w.clock.now();

  const hosts = [w.nodes[3], w.nodes[17], w.nodes[42]];
  for (const h of hosts) await h.hostGame({ ruleset: "british", color: "white" });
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
  assert.ok(avg < 400, `avg ${avg}`);
  assert.ok(max < 1500, `max ${max}`);
  for (const n of w.nodes) assert.equal(n.mesh.listings().length, 3, "all three listings still alive after refreshes");
});

test("withdrawn and crashed owners disappear everywhere", async () => {
  const w = world({ seed: 21 });
  for (let i = 0; i < 40; i++) { await w.addNode(); await w.clock.runFor(1200); }
  await w.clock.runFor(300000);
  const [a, b] = [w.nodes[5], w.nodes[20]];
  const ida = (await a.hostGame({ ruleset: "international", color: "black" })).id;
  await b.hostGame({ ruleset: "british", color: "white" });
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
  await w.clock.runFor(120000);
  assert.equal(bfsComponents(rest.filter((n) => n.mesh.degree > 0)), 1);
  assert.ok(rest.every((n) => n.mesh.degree >= 2), "everyone repaired to at least 2 links");
});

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

// ---------------------------------------------------------------------------
// Games found through the mesh
// ---------------------------------------------------------------------------
import { GameSession } from "../public/assets/js/app/game-session.js";
import { RemoteOpponent } from "../public/assets/js/app/remote-opponent.js";
import { EventBus } from "../public/assets/js/services/event-bus.js";
import { manualScheduler } from "./helpers.js";

async function settledWorld(n = 30, seed = 31) {
  const w = world({ seed });
  for (let i = 0; i < n; i++) { await w.addNode(); await w.clock.runFor(1200); }
  await w.clock.runFor(300000);
  return w;
}

function startGame(info, channel, name = "x") {
  const bus = new EventBus();
  const session = new GameSession({ bus, scheduler: manualScheduler() });
  const events = [];
  const over = [];
  bus.on("game:over", (e) => over.push(e));
  const remote = new RemoteOpponent({ channel, name, onEvent: (e) => events.push(e) });
  session.configure({ ruleset: info.ruleset, humanColor: info.color, opponent: remote });
  session.start();
  return { session, remote, events, over };
}

test("host a public game, quick-match it, then actually play it over the relayed channels", async () => {
  const w = await settledWorld();
  const [host, guest, bystander] = [w.nodes[4], w.nodes[19], w.nodes[25]];
  await host.hostGame({ ruleset: "british", color: "white" });
  await w.clock.runFor(3000);
  assert.ok(bystander.mesh.listings().some((l) => l.owner === host.id), "listing visible in the lobby");
  const game = await Promise.race([
    guest.quickMatch({ ruleset: "british" }),
    w.clock.runFor(10000).then(() => { throw new Error("quick match did not finish"); })
  ]);
  await w.clock.runFor(3000);
  assert.equal(game.color, "black");
  assert.equal(host.lastGame.color, "white");
  assert.equal(host.lastGame.peerId, guest.id);
  assert.equal(guest.lastGame.peerId, host.id);
  assert.ok(host.lastGame.channels.game && host.lastGame.channels.chat);

  // both are now in "playing" leaf mode and the listing is gone from the lobby
  assert.equal(host.mesh.leaf, true);
  assert.equal(guest.mesh.leaf, true);
  await w.clock.runFor(10000);
  assert.ok(!bystander.mesh.listings().some((l) => l.owner === host.id), "listing withdrawn once matched");

  // play with the real engine over those channels
  const a = startGame(host.lastGame, host.lastGame.channels.game, host.name);
  const b = startGame(guest.lastGame, guest.lastGame.channels.game, guest.name);
  await w.clock.runFor(500);
  for (let ply = 0; ply < 40 && a.session.status === "playing"; ply++) {
    const mover = a.session.isHumanTurn() ? a : b;
    const all = [...mover.session.getLegalMoves()].flatMap(([from, list]) => list.map((m) => ({ from, to: m.to })));
    const pick = all[(ply * 7) % all.length];
    assert.equal(mover.session.tryMove(pick.from, pick.to).valid, true);
    await w.clock.runFor(400);
    assert.equal(a.session.state.toNotation(), b.session.state.toNotation());
  }
  assert.equal(a.events.concat(b.events).filter((e) => e.type === "problem").length, 0);
  assert.equal(a.remote.peerName, guest.name);
  assert.equal(b.remote.peerName, host.name);
});

test("two guests race for one listing: the owner lets exactly one in", async () => {
  const w = await settledWorld(24, 41);
  const [host, g1, g2] = [w.nodes[2], w.nodes[10], w.nodes[20]];
  const { id } = await host.hostGame({ ruleset: "international", color: "black" });
  await w.clock.runFor(3000);
  const results = await Promise.allSettled([
    g1.joinListing({ owner: host.id, id }),
    g2.joinListing({ owner: host.id, id }),
    w.clock.runFor(15000)
  ]);
  const outcomes = results.slice(0, 2).map((r) => r.status);
  assert.deepEqual(outcomes.sort(), ["fulfilled", "rejected"]);
  const loser = results.slice(0, 2).find((r) => r.status === "rejected");
  assert.match(loser.reason.message, /taken|closed/);
  assert.equal(host.lastGame.ruleset, "international");
  assert.equal(host.lastGame.color, "black");
});

test("private games never appear in the lobby and need the secret", async () => {
  const w = await settledWorld(24, 51);
  const [host, friend, stranger] = [w.nodes[3], w.nodes[12], w.nodes[18]];
  const { invite, id } = await host.hostGame({ ruleset: "british", color: "white", visibility: "private" });
  await w.clock.runFor(5000);
  assert.ok(w.nodes.every((n) => n.mesh.listings().length === 0), "invisible in the lobby");
  // right id, wrong secret
  const forged = invite.split("~").slice(0, 2).concat("not-the-secret").join("~");
  await assert.rejects(Promise.all([stranger.joinInvite(forged), w.clock.runFor(16000)]), /forbidden/);
  assert.equal(host.lastGame, undefined, "the forged attempt did not lock or start anything");
  const joined = await Promise.all([friend.joinInvite(invite), w.clock.runFor(10000)]);
  assert.equal(joined[0].peerId, host.id);
  await w.clock.runFor(3000);
  assert.equal(host.lastGame.peerId, friend.id);
  assert.equal(friend.lastGame.color, "black");
});

test("a room-hosted listing is never joined over the mesh, only through its room", async () => {
  const w = await settledWorld(20, 61);
  const [host, guest] = [w.nodes[2], w.nodes[12]];
  const { id } = await host.hostGame({ ruleset: "british", color: "white", room: { id: "room1234", claim: "c".repeat(16) } });
  await w.clock.runFor(3000);
  await assert.rejects(Promise.all([guest.joinListing({ owner: host.id, id }), w.clock.runFor(30000)]));
  assert.equal(host.lastGame, undefined, "no game started on the mesh");
  assert.equal(host.games.get(id).locked, false, "the seat stays open for the room");
});

test("quick match with nothing open says so, and a vanished owner is skipped", async () => {
  const w = await settledWorld(20, 61);
  const [a, b] = [w.nodes[1], w.nodes[11]];
  await assert.rejects(Promise.all([a.quickMatch({}), w.clock.runFor(2000)]), /none-available/);
  await b.hostGame({ ruleset: "british", color: "white" });
  await w.clock.runFor(3000);
  // b disappears without a trace; its listing is still in a's table until it expires
  w.net.blocked.add(b.label);
  await assert.rejects(Promise.all([a.quickMatch({ ruleset: "british" }), w.clock.runFor(20000)]), /none-available/);
});
