#!/usr/bin/env node
// UI roadmap, Phase 0 edits to existing files, as small exact-match changes.
//   node scripts/apply-phase0.mjs <repo-root> [--check]
// Same rules as apply-online-patch.mjs: every anchor is verified first, nothing is written if one
// is missing or ambiguous, and running it twice is safe.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const L = (...lines) => lines.join("\n");

// edit: { find, replace, marker?, absent? }
//   marker: if the file already contains it, the edit is considered applied (needed when replace contains find)
//   absent: for removals, a substring that is gone once the edit is applied
export const FILES = [
  {
    path: "public/assets/css/style.css",
    edits: [
      { // R0.1 the second filter declaration overrode the first
        find: L(".highlight {", "  filter: brightness(1.23);", "  filter: saturate(1.5);", "}"),
        replace: L(".highlight {", "  filter: brightness(1.23) saturate(1.5);", "}")
      },
      { find: L("#chat-toggle,", "#mobile-tools-toggle {", "  position: fixed;"), replace: L("#chat-toggle {", "  position: fixed;") },
      { find: L("#mobile-tools-toggle {", "  display: none;", "  top: 12px;", "}", "", ""), replace: "", absent: "#mobile-tools-toggle {\n  display: none;" },
      { find: L("#chat-toggle:hover,", "#mobile-tools-toggle:hover {"), replace: "#chat-toggle:hover {" },
      { find: L("#chat-toggle:focus-visible,", "#mobile-tools-toggle:focus-visible {"), replace: "#chat-toggle:focus-visible {" }
    ]
  },
  {
    path: "public/assets/css/online.css",
    edits: [{ find: "  #mobile-tools-toggle { display: none; }\n", replace: "", absent: "#mobile-tools-toggle" }]
  },
  {
    path: "public/index.html",
    edits: [{
      find: '\n        <button id="mobile-tools-toggle" type="button" aria-expanded="false" aria-label="Show game controls" aria-controls="sound-toggle fullscreen-toggle chat-toggle">⋯</button>',
      replace: "",
      absent: 'id="mobile-tools-toggle"'
    }]
  },
  {
    path: "public/assets/js/app.js",
    edits: [{ find: '    toolsToggleButton: byId("mobile-tools-toggle"),\n', replace: "", absent: "mobile-tools-toggle" }]
  },
  {
    path: "public/assets/js/locales/en.js",
    edits: [{ find: L('  showGameControls: "Show game controls",', '  hideGameControls: "Hide game controls",', ""), replace: "", absent: "showGameControls" }]
  },
  {
    path: "public/assets/js/locales/fr.js",
    edits: [{ find: L('  showGameControls: "Afficher les commandes",', '  hideGameControls: "Masquer les commandes",', ""), replace: "", absent: "showGameControls" }]
  },
  {
    path: "tests/online-ui.test.js",
    edits: [{
      find: L(
        'test("small-screen toolbar toggle reveals and hides the game controls", () => {',
        '  const soundButton = doc.createElement("button");',
        '  const fullscreenButton = doc.createElement("button");',
        '  const toolsToggleButton = doc.createElement("button");',
        '  doc.body.classList.remove("mobile-toolbar-open");',
        "  new Toolbar({",
        "    soundButton,",
        "    fullscreenButton,",
        "    toolsToggleButton,",
        "    sound: { enabled: true, toggle() {}, onChange() {} },",
        "    i18n,",
        "    doc,",
        '    messagesEl: doc.createElement("div")',
        "  });",
        '  assert.equal(toolsToggleButton.getAttribute("aria-expanded"), "false");',
        '  assert.equal(toolsToggleButton.getAttribute("aria-label"), "showGameControls");',
        "  toolsToggleButton.click();",
        '  assert.equal(doc.body.classList.contains("mobile-toolbar-open"), true);',
        '  assert.equal(toolsToggleButton.getAttribute("aria-expanded"), "true");',
        "  toolsToggleButton.click();",
        '  assert.equal(doc.body.classList.contains("mobile-toolbar-open"), false);',
        '  assert.equal(toolsToggleButton.getAttribute("aria-expanded"), "false");',
        "});",
        ""
      ),
      replace: "// Toolbar behaviour is covered in tests/phase0.test.js (the mobile tools toggle was removed in R0.1).\n",
      absent: "small-screen toolbar toggle"
    }]
  },
  {
    path: "package.json",
    edits: [
      { find: '"test:e2e": "playwright test",', replace: '"test:e2e": "playwright test --project=functional",' },
      {
        find: '"test:e2eui": "playwright test --ui"',
        replace: L(
          '"test:e2eui": "playwright test --ui --project=functional",',
          '    "test:visual": "playwright test --project=\\"visual-*\\"",',
          '    "test:visual:update": "playwright test --project=\\"visual-*\\" --update-snapshots"'
        )
      }
    ]
  },
  { // R0.2 production uses metered: align every document with wrangler.jsonc
    path: "wrangler.online.snippet.jsonc",
    edits: [{ find: '"ICE_PROVIDER": "stun",', replace: '"ICE_PROVIDER": "metered",' }]
  },
  {
    path: "ONLINE_README.md",
    edits: [
      {
        find: "Optional TURN setup: leave `ICE_PROVIDER=stun` for the default. To stage Metered, create a TURN credential in its dashboard, set `METERED_APP`, and store",
        replace: "TURN setup (production uses `ICE_PROVIDER=metered`; `ICE_PROVIDER=stun` is the kill switch): create a Metered TURN credential in its dashboard, set `METERED_APP`, and store"
      },
      {
        find: "is not used by request-time code. See `docs/turn-provider.md`.",
        replace: "is not used by request-time code. Without `METERED_API_KEY` the Worker silently serves public STUN only; check with `node scripts/check-turn.mjs <worker-url>`. See `docs/turn-provider.md`."
      },
      {
        find: "The checked-in Worker setting remains `ICE_PROVIDER=stun`; the client requests `/api/turn` for games and falls back to public STUN.",
        replace: "The checked-in Worker setting is `ICE_PROVIDER=metered`; the client requests `/api/turn` for games and falls back to public STUN if the provider or its secret is unavailable."
      },
      { find: "If Metered is enabled, TURN credentials are used for games", replace: "TURN credentials are used for games" }
    ]
  },
  {
    path: "README.md",
    edits: [{
      find: "Bearer session token; the current client uses public STUN, not TURN",
      replace: "Bearer session token; the client requests it for game connections (Metered TURN when configured, public STUN otherwise)"
    }]
  },
  {
    path: "docs/turn-provider.md",
    edits: [{
      find: "The checked-in configuration leaves the kill switch at `ICE_PROVIDER=stun`. To stage Metered:",
      replace: "The checked-in configuration sets `ICE_PROVIDER=metered`; `ICE_PROVIDER=stun` is the kill switch. Setup:"
    }],
    append: {
      marker: "## Verify the live configuration",
      text: L(
        "## Verify the live configuration",
        "",
        "A missing or wrong `METERED_API_KEY` is silent: `/api/turn` still answers 200 with public STUN only. Run:",
        "",
        "```bash",
        "npx wrangler secret list                      # METERED_API_KEY must be listed",
        "node scripts/check-turn.mjs https://<worker>  # exit 0 = TURN returned, 2 = STUN only",
        "```",
        "",
        "The script prints server hosts and the ttl, never credentials. A ttl of 60 s or less means the provider call failed and the fallback is being served. It cannot pass Turnstile, so use a browser if `TURNSTILE_SECRET` is set.",
        ""
      )
    }
  },
  {
    path: "CHANGELOG_ONLINE.md",
    edits: [
      { find: "(code staged; provider remains off)", replace: "(code staged; provider now on, see R0.2)" },
      {
        find: "- Production config remains `ICE_PROVIDER=stun`. Roll back provider use with the same setting;",
        replace: "- Production config is `ICE_PROVIDER=metered` (aligned in R0.2). Roll back with `ICE_PROVIDER=stun` and a redeploy;"
      }
    ],
    append: {
      marker: "## R0 ",
      text: L(
        "## R0 – UI roadmap, Phase 0 (stabilise and measure)",
        "- R0.1: `.highlight` now combines `brightness` and `saturate` in one `filter` (the second declaration used to override the first). Removed the never-visible mobile tools toggle: button, `Toolbar` option, CSS, locale keys, old test. The `body:not(.mobile-toolbar-open)` selectors in `online.css` are left on purpose (removing them changes specificity); they go away with the layout rebuild (R5.1).",
        "- R0.2: documentation and `wrangler.online.snippet.jsonc` now say production uses `ICE_PROVIDER=metered`. Added `scripts/check-turn.mjs` and a guard test so config and docs cannot drift again.",
        "- R0.3: statuses in `MULTIPLAYER_IMPROVEMENT_PLAN.md` updated.",
        "- R0.4: Playwright visual baseline (4 viewports) in `tests/e2e/visual.spec.js`; `test:e2e` now runs only the functional project. Verify: `npm run test:visual:update` in CI, commit images, then `npm run test:visual`.",
        "- R0.5: finding and recommendation recorded in `docs/ui-decisions.md` (board is not flipped for Black); no code change until the owner decides.",
        "- Verify: `npm test`. Roll back: revert the commit.",
        ""
      )
    }
  },
  {
    path: "MULTIPLAYER_IMPROVEMENT_PLAN.md",
    edits: [
      {
        find: "**Status review (2026-12-05):**",
        marker: "**UI follow-up:**",
        replace: "**UI follow-up:** remaining UI work (U10 to U15 plus newly found issues) is tracked in the UI roadmap as steps R0 to R7. Decisions are recorded in `docs/ui-decisions.md`.\n\n**Status review (2026-12-05):**"
      },
      {
        find: "production remains on `ICE_PROVIDER=stun` pending provider account setup and manual rollout.",
        replace: "`wrangler.jsonc` sets `ICE_PROVIDER=metered`; the `METERED_API_KEY` secret (check with `scripts/check-turn.mjs`) and real-network verification (manual case c) still need confirming."
      }
    ]
  }
];

export function applyPhase0(root, { check = false } = {}) {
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
    for (const edit of file.edits || []) {
      if (edit.marker && text.includes(edit.marker)) { skipped++; continue; }
      const count = text.split(edit.find).length - 1;
      if (count === 1) {
        text = text.replace(edit.find, () => edit.replace);
        applied++;
      } else if (count === 0) {
        const done = edit.absent !== undefined ? !text.includes(edit.absent) : edit.replace !== "" && text.includes(edit.replace);
        if (done) skipped++;
        else problems.push(`${file.path}: anchor not found: ${JSON.stringify(edit.find.slice(0, 90))}`);
      } else {
        problems.push(`${file.path}: expected exactly one match, found ${count} for: ${JSON.stringify(edit.find.slice(0, 90))}`);
      }
    }
    if (file.append) {
      if (text.includes(file.append.marker)) skipped++;
      else {
        text = `${text.replace(/\n*$/, "\n")}\n${file.append.text}`;
        applied++;
      }
    }
    summary.push(`${file.path}: ${applied} applied, ${skipped} already present`);
    outputs.push({ full, text: crlf ? text.replace(/\n/g, "\r\n") : text, changed: applied > 0 });
  }
  if (problems.length === 0 && !check) for (const out of outputs) if (out.changed) writeFileSync(out.full, out.text);
  return { problems, summary };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = process.argv[2];
  if (!root) {
    console.error("usage: node scripts/apply-phase0.mjs <repo-root> [--check]");
    process.exit(2);
  }
  const check = process.argv.includes("--check");
  const { problems, summary } = applyPhase0(root, { check });
  summary.forEach((line) => console.log(line));
  if (problems.length) {
    console.error("\nNothing was written. Fix these first:");
    problems.forEach((p) => console.error(" - " + p));
    process.exit(1);
  }
  console.log(check ? "\nAll anchors found (dry run)." : "\nDone. Now run: npm test");
}
