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

**Status: implemented.** `BoardView.setOrientation` reverses CSS grid order for Black while preserving square IDs and DOM order. The player's pieces stay at the bottom from either color's perspective. The capture trays and last-move display use the same square IDs.

## R0.4 usage: visual baseline

- `npm run test:visual:update` writes baselines to `tests/e2e/__screenshots__/<project>/`; `npm run test:visual` compares.
- Four projects: `visual-phone-small` (360x640), `visual-phone` (390x844), `visual-tablet` (768x1024), `visual-desktop` (1280x800).
- Generate baselines in one environment only (CI, or `mcr.microsoft.com/playwright`), because fonts differ per OS. Commit the images.
- Cases: menu (main, setup, options, rules), game start, piece selected, lobby in its failed state. Chat text is masked because bot messages arrive on real timers.
- Not covered yet: the game-over dialog and the opponent bar. Both need a handle on the app instance (for example `window.__app` behind a debug flag).
- `npm run test:e2e` now runs only the functional project, so missing baselines never fail the normal run.
