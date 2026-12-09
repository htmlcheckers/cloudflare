import { replay } from "../core/replay.js";
import { isRuleset } from "../core/rulesets.js";

const stepsOf = (log) => Array.isArray(log)
  ? log.map((step) => Array.isArray(step) ? [step[0], step[1]] : [step.from, step.to])
  : [];

/**
 * True when a stored or server log can be replayed from the record's ruleset.
 * A false result means the copy is corrupt or tampered and must not be rendered
 * (REVIEW §3.1): replaying it would throw after the UI has already changed.
 */
export function isReplayable(record) {
  if (!record || !isRuleset(record.ruleset) || !Array.isArray(record.log)) return false;
  try {
    replay(record.ruleset, stepsOf(record.log));
    return true;
  } catch {
    return false;
  }
}

const sameStep = (a, b) => a[0] === b[0] && a[1] === b[1];
const isPrefix = (prefix, whole) => prefix.length <= whole.length && prefix.every((step, i) => sameStep(step, whole[i]));
// Two MACs for the same step must agree. A missing MAC (older steps) proves nothing either way.
const macsDiffer = (a, b, count) => {
  for (let i = 0; i < count; i++) if (a[i] && b[i] && a[i] !== b[i]) return true;
  return false;
};

function normalized(local, server) {
  return {
    localLog: stepsOf(local && local.log),
    serverLog: stepsOf(server && server.log),
    localMacs: local && Array.isArray(local.macs) ? local.macs : [],
    serverMacs: server && Array.isArray(server.macs) ? server.macs : []
  };
}

/**
 * Decide how a local checkpoint and a server snapshot should be reconciled.
 * The return value is an ordered action list so callers can apply the policy
 * without duplicating prefix or MAC checks. RESUMABLE_GAMES_PLAN §7 table.
 * A `conflict` action never overwrites either copy: the caller freezes the game.
 */
export function reconcile(local, server) {
  if (!local && !server) return [{ type: "not-found" }];
  if (!server || server.found === false) {
    return local
      ? [{ type: "local-only", reason: "server-missing" }]
      : [{ type: "not-found" }];
  }
  if (server.status === "over") {
    return [{ type: "server-over", log: stepsOf(server.log), macs: [...(server.macs || [])], result: server.result || null }];
  }
  if (!local) {
    return [{ type: "restore-server", log: stepsOf(server.log), macs: [...(server.macs || [])] }];
  }

  const { localLog, serverLog, localMacs, serverMacs } = normalized(local, server);
  if (macsDiffer(localMacs, serverMacs, Math.min(localLog.length, serverLog.length))) {
    return [{ type: "conflict", reason: "mac-mismatch" }];
  }
  if (localLog.length === serverLog.length && isPrefix(localLog, serverLog)) {
    if (local.rev !== server.rev) return [{ type: "conflict", reason: "revision-mismatch" }];
    // An empty notation is "not recorded yet" (a new live game stores none at rev 0), not a mismatch.
    if (local.notation && server.notation && local.notation !== server.notation) {
      return [{ type: "conflict", reason: "notation-mismatch" }];
    }
    return [{ type: "continue" }];
  }
  if (isPrefix(localLog, serverLog)) {
    return [{
      type: "fast-forward", fromRev: localLog.length,
      tail: serverLog.slice(localLog.length), log: serverLog, macs: serverMacs
    }];
  }
  if (isPrefix(serverLog, localLog)) {
    const tail = localLog.slice(serverLog.length);
    const macs = tail.map((_, i) => localMacs[serverLog.length + i] || "");
    if (macs.some((mac) => !mac)) {
      return [{ type: "server-behind", fromRev: serverLog.length, steps: tail, macs }];
    }
    return [{
      type: "push-local-tail", baseRev: serverLog.length,
      steps: tail.map(([from, to], i) => ({ from, to, mac: macs[i] })),
      log: localLog, macs: localMacs
    }];
  }
  return [{ type: "conflict", reason: "diverged" }];
}

/**
 * The moves a push must carry: the local player's undelivered moves (outbox entries with a MAC
 * above the server revision). Every turn the server lacks before them, including the opponent's,
 * is prepended from the local log with its MAC, so the push starts at the server's revision
 * (§5.3, §6.2). If any of those turns has no MAC, the gap cannot be composed: only the outbox
 * moves are returned and the server refuses the push with 409.
 */
export function pendingPushSteps(record) {
  if (!record) return [];
  const own = (Array.isArray(record.outbox) ? record.outbox : [])
    .filter((step) => step.rev > record.serverRev && step.mac)
    .sort((a, b) => a.rev - b.rev)
    .map((step) => ({ ...step }));
  if (!own.length) return own;
  const log = stepsOf(record.log);
  const prefix = [];
  for (let rev = record.serverRev + 1; rev < own[0].rev; rev++) {
    const [from, to] = log[rev - 1] || [];
    const mac = Array.isArray(record.macs) ? record.macs[rev - 1] : "";
    if (from == null || !mac) return own;
    prefix.push({ rev, from, to, mac });
  }
  return [...prefix, ...own];
}
