import test from "node:test";
import assert from "node:assert/strict";
import { OnlineNode } from "../public/assets/js/net/node.js";
import { createSuite } from "../public/assets/js/net/crypto-suite.js";
import { BootstrapClient } from "../public/assets/js/net/bootstrap-client.js";
import { GameSession } from "../public/assets/js/app/game-session.js";
import { RemoteOpponent } from "../public/assets/js/app/remote-opponent.js";
import { EventBus } from "../public/assets/js/services/event-bus.js";
import { SimNet, realClock, seededRng } from "./helpers/sim.js";
import { makeEnv, workerFetch } from "./helpers/worker-env.js";
import { manualScheduler } from "./helpers.js";

const until = async (cond, ms = 15000, label = "condition") => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
};

const FAST = {
  greeter: { epochMs: 400, tickMs: 80, hotMs: 30, minUptimeMs: 0 },
  config: { maintainMs: 150, isolatedMs: 1500, retryMinMs: 250, retrySpreadMs: 250, anchorMs: 0, greeterHoldMs: 1000 },
  mesh: { digestMs: 400, shuffleMs: 250, repairMs: 120, sweepMs: 400, linkTimeoutMs: 3000, gameTimeoutMs: 5000, resendMs: 1000, refreshMs: 2000, graftMs: 150 }
};

test("real crypto + real Worker routes: four peers join, see a listing, match and play", { timeout: 60000 }, async () => {
  const { env, keys } = await makeEnv();
  const suite = createSuite({ serverPublicJwk: keys.publicJwk });
  const net = new SimNet({ clock: realClock, rng: seededRng(5), minLatency: 2, maxLatency: 8 });
  const nodes = [];
  const add = (name) => {
    const client = new BootstrapClient({ fetchImpl: workerFetch(env) });
    const node = new OnlineNode({
      suite, clock: realClock, name, api: client, connectors: net.connectors(name),
      ...FAST, onGame: (g) => { node.lastGame = g; }
    });
    nodes.push(node);
    return node;
  };
  try {
    const [a, b, c, d] = ["Ann", "Bob", "Cy", "Di"].map(add);
    await a.start();
    await until(() => a.state === "seed", 3000, "A to become the seed greeter");
    await new Promise((r) => setTimeout(r, 300));
    await b.start();
    await until(() => a.mesh.degree >= 1 && b.mesh.degree >= 1, 8000, "A and B linked");
    await c.start();
    await d.start();
    await until(() => nodes.every((n) => n.mesh.degree >= 1), 15000, "everyone linked");

    await a.hostGame({ ruleset: "british", color: "white" });
    await until(() => d.mesh.listings().some((l) => l.owner === a.id && l.name === "Ann"), 8000, "D to see A's listing");

    const game = await d.quickMatch({ ruleset: "british" });
    await until(() => a.lastGame, 8000, "A to receive the game");
    assert.equal(game.color, "black");
    assert.equal(a.lastGame.color, "white");
    assert.equal(a.lastGame.peerName, "Di");
    assert.equal(game.peerName, "Ann");

    // play a few real moves over the matched channels
    const mk = (g, name) => {
      const bus = new EventBus();
      const session = new GameSession({ bus, scheduler: manualScheduler() });
      const events = [];
      session.configure({ ruleset: g.ruleset, humanColor: g.color, opponent: new RemoteOpponent({ channel: g.channels.game, name, onEvent: (e) => events.push(e) }) });
      session.start();
      return { session, events };
    };
    const sa = mk(a.lastGame, "Ann");
    const sd = mk(game, "Di");
    for (let ply = 0; ply < 8; ply++) {
      const mover = sa.session.isHumanTurn() ? sa : sd;
      const all = [...mover.session.getLegalMoves()].flatMap(([from, list]) => list.map((m) => ({ from, to: m.to })));
      const pick = all[(ply * 5) % all.length];
      assert.equal(mover.session.tryMove(pick.from, pick.to).valid, true);
      await until(() => sa.session.state.toNotation() === sd.session.state.toNotation(), 3000, `position sync after ply ${ply}`);
    }
    assert.equal(sa.events.concat(sd.events).filter((e) => e.type === "problem").length, 0);
  } finally {
    nodes.forEach((n) => n.stop());
  }
});
