import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { NEW_MODULES } from "../scripts/apply-online-patch.mjs";

const jsRoot = fileURLToPath(new URL("../public/assets/js", import.meta.url));
// Slash-separated paths: on Windows join() uses backslashes, so the `/core/` and `/bot/` filters below matched nothing (REVIEW §7.1).
const walk = (dir) => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n).replaceAll("\\", "/")]));
const rel = (f) => relative(jsRoot, f).replaceAll("\\", "/");
const code = (f) => readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

// Files that already existed in the repository (their import-map entries are already there).
const EXISTING = new Set([
  "core/rulesets.js", "core/game-state.js", "core/rules-engine.js", "core/ai/heuristics.js", "core/ai/index.js",
  "services/event-bus.js", "services/storage.js", "services/install.js", "ui/dom.js", "app/game-session.js",
  "app.js", "app/chat-context.js", "chat/bot/companion-bot.js", "chat/bot/conversation-store.js",
  "chat/bot/llm-client.js", "chat/bot/message-queue.js", "chat/bot/nlu.js", "chat/bot/packs/en.js",
  "chat/bot/packs/fr.js", "chat/bot/packs/index.js", "chat/bot/personas.js", "chat/bot/player-memory.js",
  "chat/bot/safety.js", "chat/chat-controller.js", "config.js", "locales/en.js", "locales/fr.js",
  "services/i18n.js", "services/scores.js", "services/sound.js", "ui/board-view.js", "ui/chat-panel.js",
  "ui/game-presenter.js", "ui/last-move-view.js", "ui/menu.js", "ui/toolbar.js"
]);

test("the patch registers exactly the new modules in the import map", () => {
  const added = walk(jsRoot).map(rel).filter((f) => !EXISTING.has(f) && f !== "main.js").sort();
  assert.deepEqual(added, [...NEW_MODULES].sort());
});

test("layering: core/ and app/ stay free of browser and network globals", () => {
  const banned = /\b(document|window|localStorage|navigator|Audio|RTCPeerConnection|WebSocket|fetch)\b|crypto\.subtle/;
  const scanned = walk(jsRoot).filter((f) => /\/(core|app)\//.test(f));
  assert.ok(scanned.length > 0, "no core/ or app/ files found: the layering check would be vacuous");
  scanned.forEach((f) => {
    assert.ok(!banned.test(code(f)), `${rel(f)} uses a browser or network global`);
  });
});

test("the net layer is DOM-free; only peer-link and bootstrap-client touch the network", () => {
  walk(join(jsRoot, "net")).forEach((f) => {
    assert.ok(!/\b(document|window|localStorage|navigator)\b/.test(code(f)), `${rel(f)} touches the DOM`);
    if (!/peer-link|bootstrap-client|lobby-socket|room-socket/.test(f)) assert.ok(!/\bRTCPeerConnection\b|\bfetch\(/.test(code(f)), `${rel(f)} does network I/O`);
  });
});

test("WebSocket is limited to the explicit signaling modules", () => {
  const files = [...walk(jsRoot), ...walk(fileURLToPath(new URL("../src", import.meta.url)))];
  files.forEach((f) => {
    if (/net\/(lobby|room)-socket\.js$|net\/game-rendezvous\.js$|net\/games-client\.js$|online\.js$|game-room\.js$/.test(f)) return;
    assert.ok(!/\bWebSocket\b|\bEventSource\b/.test(code(f)), `${f} mentions WebSocket/EventSource`);
  });
});

test("chat/bot is untouched by the online feature", () => {
  const scanned = walk(join(jsRoot, "chat")).filter((f) => f.includes("/bot/"));
  assert.ok(scanned.length > 0, "no chat/bot files found: the isolation check would be vacuous");
  scanned.forEach((f) => assert.ok(!/online|net\//.test(code(f)), rel(f)));
});
