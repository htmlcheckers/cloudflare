# UI decisions

Decisions and findings from the UI roadmap (step ids R0 to R7). One entry per decision.

## D1. ICE provider in production (R0.2)

**Decision (owner, 2026-12-05): production uses `ICE_PROVIDER=metered`.**
`STUN` stays the kill switch: set `ICE_PROVIDER=stun` and redeploy.

Things that must be true for TURN to actually be served:
- `METERED_APP` is set (it is, in `wrangler.jsonc`).
- The Worker secret `METERED_API_KEY` exists (`npx wrangler secret list`). Without it `src/ice.js` returns public STUN only and **logs nothing**, so a missing secret looks like a working setup.
- Verify with `node scripts/check-turn.mjs https://<worker-url>`: exit code 0 means TURN servers are returned; 2 means STUN only; a ttl of 60 s or less means the provider call failed.
- Still open from the plan: Metered plan quota and usage alerts (T0/T7), and the real-network checklist case (c) in `docs/online-manual-test.md`.

## D2. Board orientation when the player has Black (R0.5)

**Finding (from the code, no browser needed):**
- `BoardView.buildGrid` creates squares in index order, row 0 first, and `BoardView.setOrientation` only toggles the `player-white` / `player-black` class.
- The only CSS using that class is the `grab` cursor. There is no `transform`, `order` or reversal anywhere in `style.css`, `online.css` or `last-move.css`.
- `GameState.initial` puts Black on rows 0 to 3/2 (top) and White at the bottom.

So a player who chooses Black sees their own pieces at the **top**, moving **down**. The board is not flipped.

**Recommendation: flip it** so the player's pieces are always at the bottom. This is what most draughts and chess UIs do and it removes a constant source of confusion, in particular for online games where both players pick colours.

Smallest implementation, for the step that picks this up (suggest R5.1 or its own step):
- In `BoardView.buildGrid` and `setOrientation`, set `square.style.order = String(black ? count - 1 - index : index)`. CSS grid auto-placement honours `order`, so DOM order, element ids and every id-based lookup stay unchanged; drag and drop works from real geometry.
- Dark squares stay dark: rotating an even-sized board by 180 degrees preserves square parity.
- Review the capture trays (`#removedb` on the left, `#removedw` on the right) and `LastMoveView` counters so they still sit next to the matching side.
- Test: jsdom, `setOrientation("black")` gives square 0 the highest `order` and square 63 `order: 0` on an 8x8 board; the Playwright visual baseline gets a `game-start-black` case.

**Status: waiting for the owner's decision (roadmap decision 2). Nothing changed in code.**

## R0.4 usage: visual baseline

- `npm run test:visual:update` writes baselines to `tests/e2e/__screenshots__/<project>/`; `npm run test:visual` compares.
- Four projects: `visual-phone-small` (360x640), `visual-phone` (390x844), `visual-tablet` (768x1024), `visual-desktop` (1280x800).
- Generate baselines in one environment only (CI, or `mcr.microsoft.com/playwright`), because fonts differ per OS. Commit the images.
- Cases: menu (main, setup, options, rules), game start, piece selected, lobby in its failed state. Chat text is masked because bot messages arrive on real timers.
- Not covered yet: the game-over dialog and the opponent bar. Both need a handle on the app instance (for example `window.__app` behind a debug flag).
- `npm run test:e2e` now runs only the functional project, so missing baselines never fail the normal run.
