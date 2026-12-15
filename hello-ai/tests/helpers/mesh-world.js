import { OnlineNode } from "../../public/assets/js/net/node.js";
import { BootstrapStore } from "../../src/bootstrap-store.js";
import { SimNet, VirtualClock, bfsComponents, fakeSuite, seededRng, simApi } from "./sim.js";

// Virtual time until the picked peers form one component (null if that does not happen within maxMs).
// Anchoring heals a split island in tens of seconds to a few minutes, so tests wait for convergence
// instead of checking at one fixed moment.
export async function settle(w, pick, maxMs = 600000) {
  const t0 = w.clock.now();
  while (w.clock.now() - t0 < maxMs) {
    if (bfsComponents(pick()) === 1) return w.clock.now() - t0;
    await w.clock.runFor(5000);
  }
  return null;
}

export function world({ seed = 3, greeterEpochMs = 20000 } = {}) {
  const clock = new VirtualClock();
  const suite = fakeSuite({ now: () => clock.now(), rng: seededRng(seed + 2) });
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
      onListings: (l) => listingLog.push({ node: label, at: clock.now(), n: l.length })
    });
    node.label = label;
    nodes.push(node);
    await node.start();
    return node;
  }
  return { clock, suite, store, net, stats, nodes, addNode, listingLog };
}
