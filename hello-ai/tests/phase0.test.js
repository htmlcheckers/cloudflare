import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");
const walk = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });

test("no CSS rule declares the same property family twice by accident (the old .highlight filter bug)", () => {
  for (const file of ["style.css", "last-move.css", "online.css"]) {
    const css = read(`public/assets/css/${file}`).replace(/\/\*[\s\S]*?\*\//g, "");
    for (const [, body] of css.matchAll(/\{([^{}]*)\}/g)) {
      const filters = body.match(/(?<![-\w])filter\s*:/g) || [];
      assert.ok(filters.length <= 1, `${file}: a rule declares filter twice, the second overrides the first:\n${body.trim()}`);
    }
  }
});

test("the removed mobile-tools toggle leaves no references behind", () => {
  const files = walk(join(root, "public")).filter((f) => /\.(js|css|html)$/.test(f));
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    assert.ok(!/mobile-tools-toggle|toolsToggleButton/.test(text), `${file} still references the mobile tools toggle`);
  }
});

test("ICE provider setting and docs agree (production uses metered)", () => {
  const value = (path) => /"ICE_PROVIDER"\s*:\s*"(\w+)"/.exec(read(path))?.[1];
  assert.equal(value("wrangler.jsonc"), "metered");
  assert.equal(value("wrangler.online.snippet.jsonc"), value("wrangler.jsonc"), "snippet drifted from wrangler.jsonc");
  const stale = [
    ["ONLINE_README.md", /remains `ICE_PROVIDER=stun`/],
    ["docs/turn-provider.md", /leaves the kill switch at/],
    ["CHANGELOG_ONLINE.md", /provider remains off/],
    ["README.md", /uses public STUN, not TURN/],
    ["MULTIPLAYER_IMPROVEMENT_PLAN.md", /production remains on `ICE_PROVIDER=stun`/]
  ];
  for (const [file, pattern] of stale) {
    if (existsSync(join(root, file))) assert.doesNotMatch(read(file), pattern, `${file} still describes the old STUN-only default`);
  }
});

test("Toolbar reflects the sound state on its button", async () => {
  const { JSDOM } = await import("jsdom");
  const { Toolbar } = await import("../public/assets/js/ui/toolbar.js");
  const dom = new JSDOM("<!doctype html><body></body>");
  const doc = dom.window.document;
  const sound = {
    enabled: true,
    listener: null,
    toggle() { this.enabled = !this.enabled; this.listener?.(); },
    onChange(fn) { this.listener = fn; }
  };
  const i18n = { onChange() {}, t: (key) => key };
  const soundButton = doc.createElement("button");
  new Toolbar({ soundButton, fullscreenButton: doc.createElement("button"), sound, i18n, doc, messagesEl: doc.createElement("div") });
  assert.equal(soundButton.getAttribute("aria-pressed"), "true");
  assert.equal(soundButton.getAttribute("aria-label"), "soundOff");
  soundButton.click();
  assert.equal(soundButton.getAttribute("aria-pressed"), "false");
  assert.equal(soundButton.getAttribute("aria-label"), "soundOn");
});
