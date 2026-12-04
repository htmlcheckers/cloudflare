import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { applyPatch } from "../scripts/apply-online-patch.mjs";

// Excerpts copied from the current repository files around each edit point.
const SNIPPETS = {
  "public/assets/js/app.js": `import { PlayerMemory } from "./chat/bot/player-memory.js";

export function createApp({ config }) {
  let chat = null;
  let menu = null;
  const presenter = new GamePresenter({
    onExit: reload,
    onRematch: () => menu?.rematch()
  });
  bus.on("game:over", ({ winner }) => {
    scores.increment(winner);
    scores.incrementForPersona(winner, chat.persona);
  });
  chat = new ChatController({
    bus,
    contextBuilder,
    createBot: (options) =>
      new CompanionBot({}),
  });

  // --- menu ---
  menu = new Menu({ gameEl, session, i18n, sound, scores, presenter, getPersona: () => chat.persona, onRestart: reload, doc });
  menu.createMenu();

  return { bus, session, i18n, chat, menu, presenter, memory, scores, dispose() { chat.dispose(); } };
}
`,
  "public/assets/js/config.js": `export function readConfig(source = globalThis) {
  return Object.freeze({
    version: String(source.APP_VERSION || "0.29"),
    llmEndpoint: source.llm_url || "/chat"
  });
}
`,
  "public/assets/js/ui/menu.js": `export class Menu {
  constructor({ gameEl, session, i18n, sound, scores, presenter, getPersona = () => null, setNextPersona = () => {}, getPersonaChoice = () => "random", setPersonaChoice = () => {}, onRestart, doc = globalThis.document }) {
    this.presenter = presenter;
    this.onRestart = onRestart;
    this.doc = doc;
  }
  createMenu() {
      menu.append(
        el("button", { class: "menu-item menu-action", id: "vs-local", type: "button", disabled: true }, this.#t("vsLocal")),
        el("button", { class: "menu-item menu-action", id: "vs-online", type: "button", disabled: true }, this.#t("vsOnline")),
      );
  }
  #rematch() {
    this.setNextPersona(this.getPersona());
  }
}
`,
  "public/assets/js/ui/game-presenter.js": `export class GamePresenter {
  #onOver({ winnerColor }) {
    this.boardView.setInteractive({ movable: [], forced: [] });
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.#showGameOver(winnerColor);
    }, 1000);
  }

  #showGameOver(winnerColor) {
    const overlay = el(
      "div",
      {},
      el(
        "div",
        { class: "game-over-card" },
        el("h2", { id: "game-over-title" }, t("gameOver")),
        el("p", {}, t(winnerColor === "white" ? "whiteWins" : "blackWins")),
      )
    );
  }
}
`,
  "public/assets/js/chat/chat-controller.js": `export class ChatController {
  constructor({ bus, panel, i18n, createBot, contextBuilder, selectPersona = pickRandomPersona }) {
    this.panel = panel;
    this.selectPersona = selectPersona;
    this.persona = null;

    bus.on("game:started", () => this.start());
    bus.on("game:over", (over) => {
      if (this.bot) this.bot.onGameEvent(over.winner === "player" ? "botLose" : "botWin", true);
    });
  }

  #onMove(move) {
    if (!this.bot) return;
    this.bot.updateBoardState(move.totals.computer, move.totals.player);
  }

  #onTurn(turn) {
    if (this.bot && turn.turn === "player" && !turn.continuing) this.bot.startPlayerTurnTimer();
  }

  #send(text) {
    if (!this.bot || this.pending) return;
  }
}
`,
  "public/assets/js/locales/en.js": `export const en = {
  vsOnline: "Against online player (coming soon)",
  resetScore: "Reset Score",
  capturedCount: "Pieces captured: {count}"
};
`,
  "public/assets/js/locales/fr.js": `export const fr = {
  vsOnline: "Contre un joueur en ligne (bientôt)",
  chatPersonaFallback: "Adversaire",
  capturedCount: "Pièces capturées : {count}"
};
`,
  "public/index.html": `<script>
            const modules = [
            "app.js",
            "app/chat-context.js",
            "config.js",
            "core/ai/heuristics.js",
            ];
</script>
    <link data-versioned="assets/css/style.css" rel="stylesheet">
    <link data-versioned="assets/css/last-move.css" rel="stylesheet">
`,
  "src/index.js": `import { serveChatBot } from './chat/handler.js';

export default {
    async fetch(request, env) {
        const { pathname } = new URL(request.url);

        if (pathname === '/chat' || pathname === '/chat/') {
            return serveChatBot(request, env);
        }

        return env.ASSETS.fetch(request);
    }
};
`
};

function makeRepo(transform = (t) => t) {
  const root = mkdtempSync(join(tmpdir(), "patch-"));
  for (const [path, text] of Object.entries(SNIPPETS)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), transform(text, path));
  }
  return root;
}
const read = (root, path) => readFileSync(join(root, path), "utf8");

test("the patch applies every edit once, and running it again changes nothing", () => {
  const root = makeRepo();
  const first = applyPatch(root);
  assert.deepEqual(first.problems, []);
  const app = read(root, "public/assets/js/app.js");
  assert.match(app, /import \{ createOnline \} from "\.\/online\.js";/);
  assert.match(app, /isActive: \(\) => session\.opponentKind === "computer"/);
  assert.match(app, /online && online\.active \? online\.rematch\(\) : menu\?\.rematch\(\)/);
  assert.match(app, /menu, online, presenter/);
  assert.ok(app.indexOf("// --- online ---") < app.indexOf("// --- menu ---"));
  assert.match(read(root, "public/assets/js/ui/menu.js"), /disabled: !this\.onOnline/);
  assert.match(read(root, "public/assets/js/ui/game-presenter.js"), /reason === "draw" \? "drawGame" : "gameAborted"/);
  assert.match(read(root, "public/assets/js/chat/chat-controller.js"), /this\.bot && this\.isActive\(\)/);
  assert.match(read(root, "public/assets/js/config.js"), /online: source\.APP_ONLINE !== false/);
  const en = read(root, "public/assets/js/locales/en.js");
  assert.match(en, /vsOnline: "Against online player",/);
  assert.match(en, /onlineLobby: "Online lobby"/);
  assert.match(read(root, "public/assets/js/locales/fr.js"), /onlineLobby: "Salon en ligne"/);
  const html = read(root, "public/index.html");
  for (const m of ["online.js", "net/mesh.js", "net/peer-link.js", "ui/lobby-view.js", "app/remote-opponent.js", "chat/peer-chat-controller.js"]) assert.ok(html.includes(`"${m}"`), m);
  assert.ok(html.includes("assets/css/online.css"));
  assert.match(read(root, "src/index.js"), /export \{ Bootstrap \};/);
  assert.match(read(root, "src/index.js"), /pathname\.startsWith\('\/api\/'\)/);
  // the edited locale files are still valid modules
  for (const file of ["public/assets/js/locales/en.js", "public/assets/js/locales/fr.js", "public/assets/js/config.js"]) {
    assert.doesNotThrow(() => new Function(read(root, file).replace(/export /g, "")), file);
  }

  const snapshot = Object.keys(SNIPPETS).map((p) => read(root, p));
  const second = applyPatch(root);
  assert.deepEqual(second.problems, []);
  assert.ok(second.summary.every((line) => /0 applied/.test(line)), second.summary.join("\n"));
  assert.deepEqual(Object.keys(SNIPPETS).map((p) => read(root, p)), snapshot);
});

test("if any anchor is missing nothing at all is written", () => {
  const root = makeRepo((text, path) => (path.endsWith("chat-controller.js") ? text.replace("selectPersona = pickRandomPersona", "selectPersona = other") : text));
  const before = Object.keys(SNIPPETS).map((p) => read(root, p));
  const result = applyPatch(root);
  assert.ok(result.problems.some((p) => p.includes("chat-controller.js")));
  assert.deepEqual(Object.keys(SNIPPETS).map((p) => read(root, p)), before, "untouched");
});

test("an ambiguous anchor is refused", () => {
  const root = makeRepo((text, path) => (path.endsWith("menu.js") ? text + "\n  #rematch() {\n" : text));
  assert.ok(applyPatch(root).problems.some((p) => /found 2/.test(p)));
});

test("files with Windows line endings keep them", () => {
  const root = makeRepo((text) => text.replace(/\n/g, "\r\n"));
  assert.deepEqual(applyPatch(root).problems, []);
  const text = read(root, "public/assets/js/ui/menu.js");
  assert.ok(text.includes("\r\n") && !/[^\r]\n/.test(text));
  assert.ok(text.includes("this.onOnline = onOnline;"));
});

test("--check reports but does not write", () => {
  const root = makeRepo();
  const before = read(root, "public/assets/js/app.js");
  assert.deepEqual(applyPatch(root, { check: true }).problems, []);
  assert.equal(read(root, "public/assets/js/app.js"), before);
});
