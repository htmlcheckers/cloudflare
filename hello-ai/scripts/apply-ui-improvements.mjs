#!/usr/bin/env node
// Applies the UI improvement proposals (quick wins + a few low-risk extras) with exact-match edits.
//   node scripts/apply-ui-improvements.mjs <repo-root> [--check]
// All anchors are verified first; if any is missing or ambiguous nothing is written.
// Running it twice is safe (already-applied edits are skipped).
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const FILES = [
  {
    path: "public/assets/css/style.css",
    edits: [
      { // 1. turn message: ~2.3:1 -> high contrast on #333
        find: "  font-size: 3vmin;\n  color: rgb(156, 92, 45);",
        replace: "  font-size: 3vmin;\n  color: #f0d7b6;"
      },
      { // allow pinch-zoom and panning; pieces keep their own touch-action: none
        find: "body {\n  touch-action: none;\n  background-color: #333;",
        replace: "body {\n  touch-action: pan-x pan-y pinch-zoom;\n  background-color: #333;"
      },
      { // 7. the overlay is not clickable, so it must not look clickable
        find: "  backdrop-filter: blur(4px);\n  cursor: pointer;\n}",
        replace: "  backdrop-filter: blur(4px);\n}"
      },
      { // forced captures: do not rely on colour alone
        find: ".highlight {\n  filter: brightness(1.23) saturate(1.5);\n}",
        replace: ".highlight {\n  filter: brightness(1.23) saturate(1.5);\n  outline: 3px solid #ffe078;\n  outline-offset: 2px;\n}"
      },
      { // unread dot on the chat toggle
        find: "#chat-toggle[hidden],\n#computer-chat[hidden] {\n  display: none;\n}",
        replace: "#chat-toggle[hidden],\n#computer-chat[hidden] {\n  display: none;\n}\n\n#chat-toggle[data-unread=\"true\"]::after {\n  content: \"\";\n  position: absolute;\n  top: 3px;\n  right: 3px;\n  width: 11px;\n  height: 11px;\n  box-sizing: border-box;\n  border: 2px solid #fff;\n  border-radius: 50%;\n  background: #ff6b5e;\n}"
      },
      { // headings that no longer reuse the ids of the menu buttons
        find: "#results {\n  /* margin-top: 5vmin; */\n  margin-top: max(12px, 6vmin);\n}",
        replace: "#results {\n  /* margin-top: 5vmin; */\n  margin-top: max(12px, 6vmin);\n}\n\n#rules-title {\n  margin-top: max(10px, 5vmin);\n}\n\n#results-title {\n  margin-top: max(12px, 6vmin);\n}"
      }
    ]
  },
  {
    path: "public/assets/css/online.css",
    edits: [
      { // 6. text floor of 13px
        find: "background: rgba(55, 29, 14, 0.2); color: #fff; font-size: 11px; line-height: 1.25; overflow-wrap: anywhere;",
        replace: "background: rgba(55, 29, 14, 0.2); color: #fff; font-size: 13px; line-height: 1.25; overflow-wrap: anywhere;"
      },
      {
        find: ".menu-lobby .lobby-privacy { margin: 10px 0 0; font-size: 11px; line-height: 1.35; opacity: 0.75; text-align: center; }",
        replace: ".menu-lobby .lobby-privacy { margin: 10px 0 0; font-size: 13px; line-height: 1.4; opacity: 0.9; text-align: center; }"
      },
      {
        find: "color: #fff; font-size: 12px; opacity: 0.85; }",
        replace: "color: #fff; font-size: 13px; opacity: 0.9; }"
      },
      { // 5. the second copy of the keyframes and the reduced-motion block
        find: "@keyframes lobby-status-pulse {\n  50% { opacity: 0.35; }\n}\n@media (prefers-reduced-motion: no-preference) {\n  .menu-lobby .lobby-status[data-state=\"connecting\"]::before {\n    animation: lobby-status-pulse 1.2s ease-in-out infinite;\n  }\n}",
        replace: "/* lobby-status-pulse is defined once, near the lobby status styles above. */"
      }
    ]
  },
  {
    path: "public/assets/js/locales/en.js",
    edits: [
      { // 2. no more blank status while the computer plays
        find: "  yourTurn: \"Your turn\",",
        replace: "  yourTurn: \"Your turn\",\n  computerThinking: \"Computer is thinking…\","
      }
    ]
  },
  {
    path: "public/assets/js/locales/fr.js",
    edits: [
      {
        find: "  yourTurn: \"À vous de jouer\",",
        replace: "  yourTurn: \"À vous de jouer\",\n  computerThinking: \"L'ordinateur réfléchit…\","
      },
      { // 4. vous register
        find: "chatForget: \"Oublie-moi\",",
        replace: "chatForget: \"Oubliez-moi\","
      }
    ]
  },
  {
    path: "public/assets/js/ui/game-presenter.js",
    edits: [
      { // 2. show that the computer is playing
        find: "          name: session.opponent.peerName || this.i18n.t(\"onlineOpponent\")\n        });\n      }\n    }",
        replace: "          name: session.opponent.peerName || this.i18n.t(\"onlineOpponent\")\n        });\n      } else {\n        message = this.i18n.t(\"computerThinking\");\n      }\n    }"
      },
      { // 7. keep Tab inside the game-over dialog (it is aria-modal)
        find: "    this.#applyGameOverState();\n    rematchButton.focus();",
        replace: `    overlay.addEventListener("keydown", (event) => {
      if (event.key !== "Tab") return;
      const buttons = [rematchButton, restartButton].filter((button) => !button.disabled);
      if (!buttons.length) {
        event.preventDefault();
        return;
      }
      const first = buttons[0];
      const last = buttons[buttons.length - 1];
      const active = overlay.ownerDocument.activeElement;
      if (event.shiftKey && (active === first || !buttons.includes(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !buttons.includes(active))) {
        event.preventDefault();
        first.focus();
      }
    });
    this.#applyGameOverState();
    rematchButton.focus();`
      }
    ]
  },
  {
    path: "public/assets/js/ui/menu.js",
    edits: [
      { // 3. keyboard-focusable Back button on the rules screen
        find: "\"div\",\n        { class: \"submenu\", id: \"rules-back\", type: \"button\"",
        replace: "\"button\",\n        { class: \"submenu\", id: \"rules-back\", type: \"button\""
      },
      { // 3. headings no longer duplicate the ids of the menu buttons
        find: "el(\"div\", { class: \"menu-item new-page\", id: \"options\" }, this.#t(\"rules\")),",
        replace: "el(\"div\", { class: \"menu-item new-page\", id: \"rules-title\" }, this.#t(\"rules\")),"
      },
      {
        find: "el(\"div\", { class: \"menu-item new-page\", id: \"results\" }, activePersona",
        replace: "el(\"div\", { class: \"menu-item new-page\", id: \"results-title\" }, activePersona"
      }
    ]
  },
  {
    path: "public/assets/js/ui/chat-panel.js",
    edits: [
      { // unread indicator while the chat is closed
        find: "    element.textContent = text;\n    this.log.appendChild(element);",
        replace: "    element.textContent = text;\n    if (author === \"computer\" && this.active && this.panel.hidden) this.toggleButton.dataset.unread = \"true\";\n    this.log.appendChild(element);"
      },
      {
        find: "    this.panel.hidden = !open;\n    this.center.classList.toggle(\"chat-open\", open);",
        replace: "    this.panel.hidden = !open;\n    if (open) delete this.toggleButton.dataset.unread;\n    this.center.classList.toggle(\"chat-open\", open);"
      }
    ]
  },
  {
    // the computer's turn now has a message, so these two expectations change
    path: "tests/ui.smoke.test.js",
    edits: [
      {
        find: "assert.equal(doc.getElementById(\"messages\").textContent, \"\", \"computer is thinking\");",
        replace: "assert.equal(doc.getElementById(\"messages\").textContent, \"Computer is thinking…\", \"computer is thinking\");"
      },
      {
        find: "assert.ok(doc.getElementById(\"game\").classList.contains(\"player-black\"));\n  assert.equal(doc.getElementById(\"messages\").textContent, \"\");",
        replace: "assert.ok(doc.getElementById(\"game\").classList.contains(\"player-black\"));\n  assert.equal(doc.getElementById(\"messages\").textContent, \"Computer is thinking…\");"
      }
    ]
  }
];

export function applyUiImprovements(root, { check = false } = {}) {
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
    console.error("usage: node scripts/apply-ui-improvements.mjs <repo-root> [--check]");
    process.exit(2);
  }
  const { problems, summary } = applyUiImprovements(root, { check: process.argv.includes("--check") });
  summary.forEach((line) => console.log(line));
  if (problems.length) {
    console.error("\nNothing was written. Fix these first:");
    problems.forEach((p) => console.error(" - " + p));
    process.exit(1);
  }
  console.log(process.argv.includes("--check") ? "\nAll anchors found (dry run)." : "\nDone. Now run: npm test");
}
