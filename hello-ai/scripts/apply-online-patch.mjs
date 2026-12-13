#!/usr/bin/env node
// Wires online play into the existing files with small, exact-match edits.
//   node scripts/apply-online-patch.mjs <repo-root> [--check]
// All edits are verified first; if any anchor is missing or ambiguous nothing is written.
// Running it twice is safe (already-applied edits are skipped).
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export const NEW_MODULES = [
  "online.js",
  "online/util.js",
  "online/invite.js",
  "online/session.js",
  "online/mount.js",
  "online/remote.js",
  "online/rematch.js",
  "online/rendezvous.js",
  "online/hosting.js",
  "online/joining.js",
  "online/resume.js",
  "app/opponent.js",
  "app/remote-opponent.js",
  "app/move-outbox.js",
  "app/connectivity.js",
  "app/resume.js",
  "chat/peer-chat-controller.js",
  "core/replay.js",
  "net/bootstrap-client.js",
  "net/canon.js",
  "net/crypto-suite.js",
  "net/gossip.js",
  "net/election.js",
  "net/greeter.js",
  "net/games-client.js",
  "net/game-rendezvous.js",
  "net/limits.js",
  "net/lobby-socket.js",
  "net/mesh.js",
  "net/node.js",
  "net/peer-link.js",
  "net/protocol.js",
  "net/room-socket.js",
  "net/sdp.js",
  "services/game-store.js",
  "services/game-url.js",
  "ui/game-tools.js",
  "ui/lobby-view.js",
  "ui/opponent-bar.js",
  "ui/online-controls.js"
];

const EN_KEYS = {
  vsOnline: null,
  onlineLobby: "Online lobby", onlineName: "Your name", onlineHost: "Host a game",
  onlineHostPublic: "Public game", onlineHostPrivate: "Private game (invite link)",
  onlineQuickMatch: "Quick match", onlineOpenGames: "Open games",
  onlineNoGames: "No open games yet. Host one or wait a moment.", onlineJoin: "Join", onlineYou: "(you)",
  onlineInviteLabel: "Paste an invite link", onlineInviteJoin: "Join with link", onlineCopyLink: "Copy invite link",
  onlineLinkCopied: "Link copied", onlineWaiting: "Waiting for an opponent…", onlineCancel: "Cancel",
  onlineStatusConnecting: "Connecting…", onlineStatusSeed: "Opening the lobby… you are the first one here",
  onlineStatusOnline: "Connected · {peers} players known", onlineStatusOffline: "Offline",
  onlineFailed: "Could not connect. Check your connection and try again.",
  onlineGameTaken: "That game is no longer available.", onlineNoMatch: "No open game found right now.",
  onlinePrivacyNotice: "Online play hides your IP address from other players by relaying all traffic through Cloudflare. Other players in the lobby can see the name you choose. Chat is not stored.",
  onlineChatWarning: "Do not share personal details or money with people you meet online.",
  onlineOpponentLeft: "Your opponent has left the conversation.",
  onlineOpponentDisconnected: "Your opponent seems to be disconnected…", onlineReconnected: "Your opponent is back.",
  onlineClaimWin: "Claim the win", onlineGameActions: "Game actions", onlineDrawSent: "Draw offered.",
  onlineProblem: "The game was stopped because the two positions no longer match.",
  resign: "Resign", offerDraw: "Offer a draw", drawOffered: "Your opponent offers a draw.",
  drawAccept: "Accept", drawDecline: "Decline", drawDeclined: "Draw declined.",
  drawGame: "Draw", gameAborted: "Game stopped",
  rematchWaiting: "Waiting for your opponent to accept the rematch…", rematchOffered: "Your opponent proposes a rematch.",
  rematchDeclined: "Rematch declined.", mute: "Mute", unmute: "Unmute", block: "Block",
  chatFiltered: "[message hidden: link or number]"
};
const FR_KEYS = {
  onlineLobby: "Salon en ligne", onlineName: "Votre prénom", onlineHost: "Proposer une partie",
  onlineHostPublic: "Partie publique", onlineHostPrivate: "Partie privée (lien d'invitation)",
  onlineQuickMatch: "Partie rapide", onlineOpenGames: "Parties ouvertes",
  onlineNoGames: "Aucune partie ouverte pour l'instant. Proposez-en une ou patientez un instant.", onlineJoin: "Rejoindre", onlineYou: "(vous)",
  onlineInviteLabel: "Collez un lien d'invitation", onlineInviteJoin: "Rejoindre avec le lien", onlineCopyLink: "Copier le lien d'invitation",
  onlineLinkCopied: "Lien copié", onlineWaiting: "En attente d'un adversaire…", onlineCancel: "Annuler",
  onlineStatusConnecting: "Connexion…", onlineStatusSeed: "Ouverture du salon… vous êtes le premier ici",
  onlineStatusOnline: "Connecté · {peers} joueurs connus", onlineStatusOffline: "Hors ligne",
  onlineFailed: "Connexion impossible. Vérifiez votre connexion et réessayez.",
  onlineGameTaken: "Cette partie n'est plus disponible.", onlineNoMatch: "Aucune partie ouverte pour le moment.",
  onlinePrivacyNotice: "Le jeu en ligne masque votre adresse IP aux autres joueurs : tout le trafic passe par un relais Cloudflare. Les autres joueurs du salon voient le prénom que vous choisissez. Les conversations ne sont pas conservées.",
  onlineChatWarning: "Ne communiquez ni données personnelles ni argent à des personnes rencontrées en ligne.",
  onlineOpponentLeft: "Votre adversaire a quitté la conversation.",
  onlineOpponentDisconnected: "Votre adversaire semble déconnecté…", onlineReconnected: "Votre adversaire est de retour.",
  onlineClaimWin: "Réclamer la victoire", onlineGameActions: "Actions de la partie", onlineDrawSent: "Nulle proposée.",
  onlineProblem: "La partie est arrêtée : les deux positions ne correspondent plus.",
  resign: "Abandonner", offerDraw: "Proposer nulle", drawOffered: "Votre adversaire propose nulle.",
  drawAccept: "Accepter", drawDecline: "Refuser", drawDeclined: "Nulle refusée.",
  drawGame: "Match nul", gameAborted: "Partie interrompue",
  rematchWaiting: "En attente de la réponse de votre adversaire pour la revanche…", rematchOffered: "Votre adversaire propose une revanche.",
  rematchDeclined: "Revanche refusée.", mute: "Masquer", unmute: "Réafficher", block: "Bloquer",
  chatFiltered: "[message masqué : lien ou numéro]"
};
delete EN_KEYS.vsOnline;
const keyLines = (keys) => Object.entries(keys).map(([k, v]) => `  ${k}: ${JSON.stringify(v)},\n`).join("");

const FILES = [
  {
    path: "public/assets/js/app.js",
    edits: [
      { find: 'import { PlayerMemory } from "./chat/bot/player-memory.js";', marker: "createOnline", replace: 'import { PlayerMemory } from "./chat/bot/player-memory.js";\nimport { createOnline } from "./online.js";' },
      { find: "  let menu = null;", marker: "let online = null;", replace: "  let menu = null;\n  let online = null;" },
      { find: "    onRematch: () => menu?.rematch()", marker: "online.active", replace: "    onRematch: () => (online && online.active ? online.rematch() : menu?.rematch())" },
      { find: "    scores.increment(winner);", marker: "online results", replace: '    if (session.opponentKind !== "computer") return; // online results are not verified\n    scores.increment(winner);' },
      { find: "    contextBuilder,", marker: "isActive:", replace: '    contextBuilder,\n    isActive: () => session.opponentKind === "computer",' },
      {
        find: "  // --- menu ---", marker: "// --- online ---",
        replace: `  // --- online ---
  online = config && config.online
    ? createOnline({
        doc, config, session, bus, i18n, panel, gameEl, center: byId("center"), storage,
        onGameStarted: () => { menu.isOpen = false; menu.hiddenMenu(); }
      })
    : null;

  // --- menu ---`
      },
      { find: "onRestart: reload, doc });", marker: "onOnline:", replace: "onRestart: reload, onOnline: online ? () => { menu.clearMenu(); online.open({ onBack: () => menu.createMenu() }); } : undefined, doc });" },
      { find: "return { bus, session, i18n, chat, menu, presenter, memory, scores,", marker: "menu, online,", replace: "return { bus, session, i18n, chat, menu, online, presenter, memory, scores," }
    ]
  },
  {
    path: "public/assets/js/config.js",
    edits: [{ find: '    llmEndpoint: source.llm_url || "/chat"', marker: "APP_ONLINE", replace: '    llmEndpoint: source.llm_url || "/chat",\n    online: source.APP_ONLINE !== false,\n    apiBase: source.api_base || ""' }]
  },
  {
    path: "public/assets/js/ui/menu.js",
    edits: [
      { find: "setPersonaChoice = () => {}, onRestart, doc = globalThis.document }) {", marker: "onRestart, onOnline,", replace: "setPersonaChoice = () => {}, onRestart, onOnline, doc = globalThis.document }) {" },
      { find: "    this.onRestart = onRestart;", marker: "this.onOnline", replace: "    this.onRestart = onRestart;\n    this.onOnline = onOnline;" },
      { find: 'el("button", { class: "menu-item menu-action", id: "vs-online", type: "button", disabled: true }, this.#t("vsOnline")),', marker: "disabled: !this.onOnline", replace: 'el("button", { class: "menu-item menu-action", id: "vs-online", type: "button", disabled: !this.onOnline, onclick: this.#click(() => this.onOnline && this.onOnline()) }, this.#t("vsOnline")),' },
      { find: "  #rematch() {", marker: "online rematches", replace: '  #rematch() {\n    if (this.session.opponentKind === "remote") return; // online rematches are agreed with the opponent' }
    ]
  },
  {
    path: "public/assets/js/ui/game-presenter.js",
    edits: [
      { find: "  #onOver({ winnerColor }) {", marker: "{ winnerColor, reason }", replace: "  #onOver({ winnerColor, reason }) {" },
      { find: "      this.#showGameOver(winnerColor);", marker: "showGameOver(winnerColor, reason);", replace: "      this.#showGameOver(winnerColor, reason);" },
      { find: "  #showGameOver(winnerColor) {", marker: "#showGameOver(winnerColor, reason) {", replace: "  #showGameOver(winnerColor, reason) {" },
      { find: '        el("p", {}, t(winnerColor === "white" ? "whiteWins" : "blackWins")),', marker: "drawGame", replace: '        el("p", {}, winnerColor ? t(winnerColor === "white" ? "whiteWins" : "blackWins") : t(reason === "draw" ? "drawGame" : "gameAborted")),' }
    ]
  },
  {
    path: "public/assets/js/chat/chat-controller.js",
    edits: [
      { find: "contextBuilder, selectPersona = pickRandomPersona }) {", marker: "isActive = () => true", replace: "contextBuilder, selectPersona = pickRandomPersona, isActive = () => true }) {" },
      { find: "    this.selectPersona = selectPersona;", marker: "this.isActive = isActive", replace: "    this.selectPersona = selectPersona;\n    this.isActive = isActive;" },
      { find: '    bus.on("game:started", () => this.start());', marker: "if (this.isActive()) this.start()", replace: '    bus.on("game:started", () => { if (this.isActive()) this.start(); });' },
      { find: '      if (this.bot) this.bot.onGameEvent(over.winner === "player" ? "botLose" : "botWin", true);', marker: "this.bot && this.isActive()", replace: '      if (this.bot && this.isActive()) this.bot.onGameEvent(over.winner === "player" ? "botLose" : "botWin", true);' },
      { find: "    if (!this.bot) return;", marker: "!this.bot || !this.isActive()", replace: "    if (!this.bot || !this.isActive()) return;" },
      { find: '    if (this.bot && turn.turn === "player" && !turn.continuing) this.bot.startPlayerTurnTimer();', marker: "!turn.continuing && this.isActive()", replace: '    if (this.bot && turn.turn === "player" && !turn.continuing && this.isActive()) this.bot.startPlayerTurnTimer();' }
    ]
  },
  {
    path: "public/assets/js/locales/en.js",
    edits: [
      { find: '  vsOnline: "Against online player (coming soon)",', marker: '"Against online player",', replace: '  vsOnline: "Against online player",' },
      { find: '  capturedCount: "Pieces captured: {count}"', marker: "onlineLobby:", replace: `${keyLines(EN_KEYS)}  capturedCount: "Pieces captured: {count}"` }
    ]
  },
  {
    path: "public/assets/js/locales/fr.js",
    edits: [
      { find: '  vsOnline: "Contre un joueur en ligne (bientôt)",', marker: '"Contre un joueur en ligne",', replace: '  vsOnline: "Contre un joueur en ligne",' },
      { find: '  capturedCount: "Pièces capturées : {count}"', marker: "onlineLobby:", replace: `${keyLines(FR_KEYS)}  capturedCount: "Pièces capturées : {count}"` }
    ]
  },
  {
    path: "public/index.html",
    edits: [
      { find: '"config.js",', marker: '"net/mesh.js"', replace: `"config.js",\n${NEW_MODULES.map((m) => `            "${m}",`).join("\n")}` },
      { find: '<link data-versioned="assets/css/last-move.css" rel="stylesheet">', marker: "online.css", replace: '<link data-versioned="assets/css/last-move.css" rel="stylesheet">\n    <link data-versioned="assets/css/online.css" rel="stylesheet">' }
    ]
  },
  {
    path: "src/index.js",
    edits: [
      { find: "import { serveChatBot } from './chat/handler.js';", marker: "handleOnline", replace: "import { serveChatBot } from './chat/handler.js';\nimport { handleOnline, Bootstrap } from './online.js';\n\nexport { Bootstrap };" },
      { find: "if (pathname === '/chat' || pathname === '/chat/') {", marker: "pathname.startsWith('/api/')", replace: "if (pathname.startsWith('/api/')) {\n            return handleOnline(request, env);\n        }\n\n        if (pathname === '/chat' || pathname === '/chat/') {" }
    ]
  }
];

export function applyPatch(root, { check = false } = {}) {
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
        problems.push(`${file.path}: expected exactly one match, found ${count} for: ${edit.find.slice(0, 80)}`);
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
    console.error("usage: node scripts/apply-online-patch.mjs <repo-root> [--check]");
    process.exit(2);
  }
  const { problems, summary } = applyPatch(root, { check: process.argv.includes("--check") });
  summary.forEach((line) => console.log(line));
  if (problems.length) {
    console.error("\nNothing was written. Fix these first:");
    problems.forEach((p) => console.error(" - " + p));
    process.exit(1);
  }
  console.log(process.argv.includes("--check") ? "\nAll anchors found (dry run)." : "\nDone.");
}
