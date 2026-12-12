#!/usr/bin/env node
// Applies BUGFIX_PLAN.md items 3, 5, 6 and 7 with small exact-match edits.
//   node scripts/apply-bugfixes.mjs <repo-root> [--check]
// All anchors are verified first; if any is missing or ambiguous nothing is written.
// Running it twice is safe (already-applied edits are skipped).
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const FILES = [
  {
    // #3 a draw (winnerColor null) must not be reported as a computer win
    // #6 restore() of a finished game flags its game:over as resumed
    path: "public/assets/js/app/game-session.js",
    edits: [
      {
        find: `  roleOf(color) {
    return color === this.humanColor ? "player" : "computer";
  }`,
        replace: `  roleOf(color) {
    if (color == null) return null; // draw or aborted game: nobody won
    return color === this.humanColor ? "player" : "computer";
  }`
      },
      {
        find: `        reason: replayed.outcome.reason
      });`,
        replace: `        reason: replayed.outcome.reason,
        resumed: true
      });`
      }
    ]
  },
  {
    // #3 no win/lose commentary for a draw; #6 none either when a finished game is only re-opened
    path: "public/assets/js/chat/chat-controller.js",
    edits: [
      {
        find: `      if (this.bot && this.isActive()) this.bot.onGameEvent(over.winner === "player" ? "botLose" : "botWin", true);`,
        replace: `      if (this.bot && this.isActive() && over.winner && !over.resumed) {
        this.bot.onGameEvent(over.winner === "player" ? "botLose" : "botWin", true);
      }`
      }
    ]
  },
  {
    // #6 no scoring / no record update for a resumed finished game; only playable games are listed
    path: "public/assets/js/app.js",
    edits: [
      {
        find: `  bus.on("game:over", (result) => {
    if (session.opponentKind === "computer" && computerGameId) gameStore.markOver(computerGameId, result);
  });`,
        replace: `  bus.on("game:over", (result) => {
    if (result.resumed) return; // re-opening a finished game changes nothing
    if (session.opponentKind === "computer" && computerGameId) gameStore.markOver(computerGameId, result);
  });`
      },
      {
        find: `  bus.on("game:over", ({ winner }) => {
    if (session.opponentKind !== "computer") return; // online results are not verified`,
        replace: `  bus.on("game:over", ({ winner, resumed }) => {
    if (resumed) return; // a restored finished game must not score again
    if (session.opponentKind !== "computer") return; // online results are not verified`
      },
      {
        find: `      .filter((entry) => entry.opponentKind === "computer")
      .map((entry) => gameStore.get(entry.id))`,
        replace: `      .filter((entry) => entry.opponentKind === "computer" && entry.status === "playing")
      .map((entry) => gameStore.get(entry.id))`
      }
    ]
  },
  {
    // #5 a summary that was started before "Forget me" can no longer resurrect the memory
    path: "public/assets/js/chat/bot/conversation-store.js",
    edits: [
      {
        find: `    this.inFlight = null; // Set of message ids currently being summarised`,
        replace: `    this.inFlight = null; // Set of message ids currently being summarised
    this.epoch = 0; // bumped by clear(): tickets from an older epoch are void`
      },
      {
        find: `      previousSummary: this.state.summary
    };`,
        replace: `      previousSummary: this.state.summary,
      epoch: this.epoch
    };`
      },
      {
        find: `  commitCompaction(ticket, summary) {
    this.inFlight = null;`,
        replace: `  commitCompaction(ticket, summary) {
    if (ticket.epoch !== undefined && ticket.epoch !== this.epoch) return false; // cleared meanwhile
    this.inFlight = null;`
      },
      {
        find: `  abortCompaction() {
    this.inFlight = null;
  }`,
        replace: `  abortCompaction(ticket = null) {
    if (ticket && ticket.epoch !== undefined && ticket.epoch !== this.epoch) return; // a newer ticket may be open
    this.inFlight = null;
  }`
      },
      {
        find: `  clear() {
    this.inFlight = null;`,
        replace: `  clear() {
    this.epoch++;
    this.inFlight = null;`
      }
    ]
  },
  {
    path: "public/assets/js/chat/bot/companion-bot.js",
    edits: [
      {
        find: `    this.chat.abortCompaction();`,
        replace: `    this.chat.abortCompaction(ticket);`
      }
    ]
  },
  {
    // #7 when the index is full, drop finished games first, then computer games, and
    // evict an unfinished online game (which holds its seat secret) only as a last resort
    path: "public/assets/js/services/game-store.js",
    edits: [
      {
        find: `    const kept = [];
    const removed = [];
    const sorted = entries
      .filter((entry) => entry && typeof entry.id === "string")
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    for (const entry of sorted) {
      if (kept.length >= INDEX_LIMIT || isExpired(entry, current)) removed.push(entry.id);
      else kept.push(entry);
    }
    return { kept, removed };`,
        replace: `    const removed = [];
    const live = [];
    for (const entry of entries) {
      if (!entry || typeof entry.id !== "string") continue;
      if (isExpired(entry, current)) removed.push(entry.id);
      else live.push(entry);
    }
    // 2 = unfinished online game, 1 = unfinished computer game, 0 = finished
    const rank = (entry) => (entry.status === "over" ? 0 : entry.opponentKind === "computer" ? 1 : 2);
    const newestFirst = (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0);
    const keepIds = new Set(
      [...live].sort((a, b) => rank(b) - rank(a) || newestFirst(a, b)).slice(0, INDEX_LIMIT).map((entry) => entry.id)
    );
    const kept = live.filter((entry) => keepIds.has(entry.id)).sort(newestFirst);
    for (const entry of live) if (!keepIds.has(entry.id)) removed.push(entry.id);
    return { kept, removed };`
      }
    ]
  }
];

export function applyBugfixes(root, { check = false } = {}) {
  const problems = [];
  const outputs = [];
  const summary = [];
  for (const file of FILES) {
    const full = join(root, file.path);
    if (!existsSync(full)) {
      problems.push(`${file.path}: file not found`);
      continue;
    }
    let text = readFileSync(full, "utf8");
    const crlf = text.includes("\r\n");
    if (crlf) text = text.replace(/\r\n/g, "\n");
    let applied = 0;
    let skipped = 0;
    for (const edit of file.edits) {
      if (text.includes(edit.replace)) {
        skipped++;
        continue;
      }
      const count = text.split(edit.find).length - 1;
      if (count !== 1) {
        problems.push(`${file.path}: expected exactly one match, found ${count} for: ${edit.find.slice(0, 80).replace(/\n/g, "\\n")}`);
        continue;
      }
      text = text.replace(edit.find, () => edit.replace);
      applied++;
    }
    summary.push(`${file.path}: ${applied} applied, ${skipped} already present`);
    outputs.push({ full, text: crlf ? text.replace(/\n/g, "\r\n") : text, changed: applied > 0 });
  }
  if (problems.length === 0 && !check) {
    for (const out of outputs) if (out.changed) writeFileSync(out.full, out.text);
  }
  return { problems, summary };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = process.argv[2];
  if (!root) {
    console.error("usage: node scripts/apply-bugfixes.mjs <repo-root> [--check]");
    process.exit(2);
  }
  const { problems, summary } = applyBugfixes(root, { check: process.argv.includes("--check") });
  summary.forEach((line) => console.log(line));
  if (problems.length) {
    console.error("\nNothing was written. Fix these first:");
    problems.forEach((p) => console.error(" - " + p));
    process.exit(1);
  }
  console.log(process.argv.includes("--check") ? "\nAll anchors found (dry run)." : "\nDone. Now run: npm test");
}
