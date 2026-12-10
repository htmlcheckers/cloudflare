import { lotteryValue } from "./greeter.js";

/**
 * Anchor election, layer 1 (ranking). Pure functions: no DOM, no network.
 * Every node that has seen the same candidate records computes the same order.
 * See WEBSOCKET_SIGNALING_PROPOSAL.md section 5.4.
 */
export const ELECTION_DEFAULTS = Object.freeze({
  uptimeFullMs: 10 * 60 * 1000,
  uptimeFloor: 0.1,
  capacityFull: 4,
  stickiness: 1.5,
  classWeight: Object.freeze({ desktop: 1, unknown: 0.6, mobile: 0.3 })
});

/** Weight of one candidate record; 0 means ineligible. Values are starting points to tune by simulation. */
export function candidateWeight(c, cfg = ELECTION_DEFAULTS) {
  if (!(c.capacity > 0)) return 0;
  const cls = cfg.classWeight[c.cls] ?? cfg.classWeight.unknown;
  const uptime = Math.max(cfg.uptimeFloor, Math.min(1, c.uptimeMs / cfg.uptimeFullMs));
  const capacity = Math.min(1, c.capacity / cfg.capacityFull);
  const sticky = c.anchor ? cfg.stickiness : 1;
  return cls * uptime * capacity * sticky;
}

/** Exponential key with rate w: a peer wins with probability proportional to w. Smaller is better. */
export function candidateKey(c, { shard, epoch }, cfg = ELECTION_DEFAULTS) {
  const w = candidateWeight(c, cfg);
  if (w <= 0) return Infinity;
  const u = Math.max(1e-9, lotteryValue(c.id, shard, epoch));
  return -Math.log(u) / w;
}

/** Eligible candidates sorted by key (ties broken by id so every node agrees); ranks start at 1. */
export function rankCandidates(candidates, { shard, epoch }, cfg = ELECTION_DEFAULTS) {
  const keyed = candidates
    .map((c) => ({ ...c, key: candidateKey(c, { shard, epoch }, cfg) }))
    .filter((c) => Number.isFinite(c.key));
  keyed.sort((a, b) => a.key - b.key || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return keyed.map((c, i) => ({ ...c, rank: i + 1 }));
}
