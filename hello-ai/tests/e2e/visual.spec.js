import { expect, test } from "@playwright/test";

/**
 * Visual baseline (R0.4). Four viewports run this same file (see playwright.config.js).
 * Generate and update baselines on ONE environment only (CI or the Playwright Docker image),
 * because system fonts differ between operating systems.
 *   npm run test:visual:update   write/refresh baselines
 *   npm run test:visual          compare
 */
test.beforeEach(async ({ page }) => {
  // Third-party assets (Font Awesome) would make renders depend on the network.
  await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, (route) => route.abort());
  await page.addInitScript(() => {
    localStorage.setItem("language", "en");
    localStorage.setItem("soundEnabled", "false");
    localStorage.setItem("ruleset", "british");
    localStorage.setItem("difficulty", "easy");
    let seed = 42; // deterministic persona choice
    Math.random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
  });
});

const shot = (page, name) =>
  expect(page).toHaveScreenshot(`${name}.png`, {
    // bot messages arrive on real timers: keep the box, hide the text
    mask: [page.locator("#chat-log"), page.locator("#chat-persona"), page.locator("#app-version")],
    caret: "hide"
  });

async function openMenu(page) {
  await page.goto("/");
  await page.locator("#menu.menu-main").waitFor();
}

test("menu: main", async ({ page }) => {
  await openMenu(page);
  await shot(page, "menu-main");
});

test("menu: computer setup", async ({ page }) => {
  await openMenu(page);
  await page.locator("#vs-computer").click();
  await page.locator("#new-computer").click();
  await page.locator("#start-computer").waitFor();
  await shot(page, "menu-setup");
});

test("menu: options", async ({ page }) => {
  await openMenu(page);
  await page.locator("#menu .menu-footer #options").click();
  await page.locator("#language-select").waitFor();
  await shot(page, "menu-options");
});

test("menu: rules", async ({ page }) => {
  await openMenu(page);
  await page.locator("#menu .menu-footer #rules").click();
  await page.locator(".menu-rules").waitFor();
  await shot(page, "menu-rules");
});

test("game: start (British, White)", async ({ page }) => {
  await openMenu(page);
  await page.locator("#vs-computer").click();
  await page.locator("#new-computer").click();
  await page.locator("#start-computer").click();
  await expect(page.locator("#messages")).toHaveText("White's turn");
  await expect(page.locator("#game .square")).toHaveCount(64);
  await shot(page, "game-start");
});

test("game: piece selected with its targets", async ({ page }) => {
  await openMenu(page);
  await page.locator("#vs-computer").click();
  await page.locator("#new-computer").click();
  await page.locator("#start-computer").click();
  await expect(page.locator("#messages")).toHaveText("White's turn");
  await page.locator("#game .piece-white").first().click();
  await expect(page.locator("#game .square.possible")).not.toHaveCount(0);
  await shot(page, "game-selected");
});

test("lobby: failed connection state (no API behind the static server)", async ({ page }) => {
  await openMenu(page);
  await page.locator("#vs-online").click();
  await page.locator("#lobby-retry").waitFor({ state: "visible" });
  await shot(page, "lobby-failed");
});

// Not covered yet: game-over dialog and the opponent bar. Both need a handle on the app
// (for example window.__app behind a debug flag); tracked as a follow-up of R0.4.
