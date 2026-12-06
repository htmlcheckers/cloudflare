# Multiplayer improvement plan (UI, TURN relay, extras)

Audience: an AI coding agent (or a human) working in the `hello-ai` repo.
Scope: online play only (`public/assets/js/net/*`, `online.js`, `ui/lobby-view.js`, `ui/online-controls.js`,
`chat/peer-chat-controller.js`, `src/online.js`). The companion-bot chat is out of scope except where noted.

**UI follow-up:** remaining UI work (U10 to U15 plus newly found issues) is tracked in the UI roadmap as steps R0 to R7. Decisions are recorded in `docs/ui-decisions.md`.

**Status review (2026-12-05):** `[DONE]` means implemented; `[PARTIAL]` means some behavior exists but the step's
done criteria are not met; `[NOT STARTED]` means no implementation was found. This is based on the current source,
tests, and `CHANGELOG_ONLINE.md`; manual/browser checks are not assumed complete.

---

## 0. How to work with this plan

**Rules for the agent**

1. Do **one step per change set** (one commit / PR). Never combine steps, even "obvious" ones.
2. Each step lists **Files**, **Do**, **Done when**, **Tests**, **Rollback**. Do not touch files not listed unless a test forces it.
3. Run `npm test` before and after every step. All existing tests must stay green. Run `npm run test:e2e` only for steps marked `[e2e]`.
4. **Adding a client JS module** (anything under `public/assets/js/`) requires TWO extra edits or `tests/online-structure.test.js` / `structure.test.js` fail:
   add it to the `modules` list in `public/index.html` **and** to `NEW_MODULES` in `scripts/apply-online-patch.mjs`.
   Server-only modules in `src/` do not need this.
5. Layering tests: `core/` and `app/` must not use `document`, `window`, `fetch`, `RTCPeerConnection`, `crypto.subtle`. `net/` must not touch the DOM; only `peer-link.js` and `bootstrap-client.js` may do network I/O.
6. Any Cloudflare Workers/Durable Object/wrangler work: **retrieve current docs first** (see `AGENTS.md`). Do not rely on memory for limits or config syntax.
7. User-visible strings go in **both** `locales/en.js` and `locales/fr.js` in the same step.
8. Keep every step **behind a safe default**: if the new thing fails, the app must behave as it does today (fallback to STUN-only, fallback to old UI text, etc.).
9. After each step, write 2 to 5 lines in `CHANGELOG_ONLINE.md` (create it in step X0): what changed, how to verify, how to roll back.

**Current state (as read from the repo)**

- ICE: `BootstrapClient.iceServers()` returns a hard-coded public STUN (`stun:stun.cloudflare.com:3478`). `/api/turn` exists in `src/online.js` (Cloudflare TURN key) but the client never calls it and it is unusable without a paid Cloudflare plan.
- `peer-link.js` already: uses `iceTransportPolicy: "all"`, validates SDP candidates, accepts `host|srflx|prflx|relay`, and verifies the selected pair via `getStats()`. So **relay candidates already work end to end** once TURN servers are supplied.
- Consequence today: players behind symmetric NAT / strict firewalls / many mobile networks cannot connect, and peers can see each other's IP (the EN/FR privacy notice already says so).
- Not done (from `ONLINE_README.md` section 5): Turnstile widget, reconnect/ICE restart, report button, real-browser testing.

**Suggested execution order** (interleaves tracks so each phase ships something visible and low-risk)

| Phase | Steps | Outcome |
|---|---|---|
| 1 | X0, U1 to U4 | Cheap bug-level UI fixes, changelog and manual test checklist |
| 2 | T0 to T3 | TURN provider works behind a flag, still off by default |
| 3 | T4 to T7 | TURN enabled for games, measured, privacy mode |
| 4 | U5 to U10 | Lobby and in-game redesign |
| 5 | U11 to U15 | Chat polish, i18n, a11y, mobile, notifications |
| 6 | E1 to E10 | Rules, timers, hardening, tests/CI |

---

## Track X: Preparation

### X0. Baseline, changelog, manual test checklist
**Status: [DONE]**
- **Files (new):** `CHANGELOG_ONLINE.md`, `docs/online-manual-test.md`.
- **Do:** create the changelog (empty template). Write a manual checklist: (a) two browsers same machine, (b) desktop + phone on same Wi-Fi, (c) desktop Wi-Fi + phone on mobile data, (d) host private game via invite link, (e) quick match, (f) resign / draw / rematch, (g) close tab mid-game (opponent sees disconnect, claim win after 60 s), (h) language switch FR/EN in lobby.
- **Done when:** both files exist; checklist has expected results per line.
- **Tests:** none.
- **Rollback:** delete files.

---

## Track U: UI improvements

Problems found in the current code that drive these steps:

- `[FIXED: U1, U5]` Lobby copy feedback used the red error style; the lobby has since gained a neutral notice and compact sections.
- `[FIXED: U2]` The game-over overlay hid rematch feedback; the overlay now displays it.
- `[FIXED: U3]` Resign fired immediately; it now asks for confirmation.
- `[FIXED: U4]` Invite links required manually opening the lobby; they now open it automatically.
- Online turn text: only "White's turn / Black's turn" when it is your turn, empty otherwise. No opponent name, no connection state near the board.
- "Restart"/"OK" after an online game calls `location.reload()` (kills the lobby/mesh).
- `OnlineControls` and `LobbyView` build labels once; they do **not** re-render on language change.
- Lobby "Join" buttons all say "Join" (no accessible name); lobby is `role="dialog"` with no focus management.
- Peer chat: Mute/Block buttons are appended as plain text buttons in `.chat-header`; no distinction between "human player" and "AI companion".

### U1. Copy feedback and clipboard fallback
**Status: [DONE]**
- **Files:** `ui/lobby-view.js`, `online.js`, `assets/css/online.css`, `locales/en.js`, `locales/fr.js` (reuse `onlineLinkCopied`).
- **Do:** add `LobbyView.setNotice(key)` rendering into a new `.lobby-notice` (role="status", neutral/green style). `actions.onCopy` uses `setNotice` instead of `setError`. If `navigator.clipboard` is missing or rejects: select the invite input text (`input.select()`) and show a notice "Press Ctrl+C / long-press to copy" (new key `onlineCopyManual`). If `navigator.share` exists, show a "Share" button next to Copy (new key `onlineShare`).
- **Done when:** copying shows a non-red message; with clipboard disabled the field is selected and the manual hint shows.
- **Tests:** extend `tests/online-ui.test.js` (lobby view): `setNotice` renders in `.lobby-notice`, not `.lobby-error`.
- **Rollback:** revert commit.

### U2. Rematch feedback inside the game-over dialog
**Status: [DONE]**
- **Files:** `ui/game-presenter.js`, `online.js`, `assets/css/online.css`, locales.
- **Do:** the overlay gets a `<p class="game-over-notice" role="status">`. `GamePresenter` exposes `setGameOverNotice(text)` and `disableRematch(bool)`. In `online.js`: on `rematch()` call, set notice `rematchWaiting` and disable the button; on `rematch-offer` show `rematchOffered` and change the button label to "Accept" (new key reuse `drawAccept`); on `rematch-declined` re-enable and show `rematchDeclined`. Keep the notice in `OnlineControls` too (harmless).
- **Done when:** with the overlay open, the player sees "Waiting for your opponent..." and the button is disabled until a response.
- **Tests:** jsdom test: open overlay, call `online.rematch()`, assert notice text and disabled button. Extend the two-browser test in `online-ui.test.js` for the opponent seeing "Accept".
- **Rollback:** revert commit.

### U3. Inline confirmation for Resign (no `confirm()`)
**Status: [DONE]**
- **Files:** `ui/online-controls.js`, css, locales (`resignConfirm`, `resignYes`, `resignNo`).
- **Do:** first click on Resign replaces the action row with "Resign the game?  [Yes] [No]" (auto-reverts after 5 s). Only "Yes" calls `remote.resign()`.
- **Done when:** a single click can no longer resign.
- **Tests:** `OnlineControls` unit test in jsdom: click resign, assert `remote.resign` not called; click yes, assert called once.
- **Rollback:** revert.

### U4. Open the lobby automatically for invite links
**Status: [DONE]**
- **Files:** `app.js` (composition root), `online.js`, `ui/menu.js` (only if needed).
- **Do:** at startup, if `location.hash` starts with `#join=` and `online` exists: call `menu.clearMenu(); online.open({ onBack: () => menu.createMenu() })` (which already consumes the hash). Show lobby status "Joining your friend's game..." (new key `onlineJoiningInvite`). On failure show `onlineGameTaken` and stay in lobby.
- **Done when:** pasting an invite URL in a fresh tab starts joining without any menu click.
- **Tests:** jsdom smoke test using `locationRef` injection (already supported by `createOnline`); assert `joinInvite` is attempted.
- **Rollback:** revert; manual path still works.

### U5. Lobby layout: primary action first, sections
**Status: [DONE]**
- **Files:** `ui/lobby-view.js`, `assets/css/online.css`, locales.
- **Do:** keep **all existing element ids** (tests depend on them). Restructure the DOM into three sections: (1) "Play now": ruleset select + big **Quick match** button (styled like `.start-button`); (2) "Host a game": colour, visibility, Host button, collapsed by default (`<details>`); (3) "Join with an invite link": input + button, collapsed. Name input moves to a small header row ("Playing as [Ann] edit"). Remember last ruleset/colour/visibility in `storage` (`onlineRuleset`, `onlineColor`, `onlineVisibility`). Replace the vmin-based `.submenu` typography inside the lobby with rem/clamp values in `online.css`, scoped to `.menu-lobby`.
- **Done when:** on a 360x640 phone viewport the Quick match button is visible without scrolling; all previous ids still exist.
- **Tests:** existing lobby tests must pass unchanged; add a test that remembered selections are restored.
- **Rollback:** revert (CSS and view are isolated).

### U6. Connection status pill and clearer wording
**Status: [DONE]**
- **Files:** `ui/lobby-view.js`, css, locales.
- **Do:** render status as a pill with a coloured dot (`data-state`): connecting (pulsing), seed, online (green), failed (red, with a **Retry** button wired to `actions.onRetry` which stops and restarts the node). Change "{peers} players known" to "About {peers} players online" (FR equivalent). Respect `prefers-reduced-motion`.
- **Done when:** failed state shows a working Retry.
- **Tests:** view test for each state; `online.js` test that `onRetry` recreates the node (use existing fakes).
- **Rollback:** revert.

### U7. Listing rows
**Status: [DONE]** Rows show the host-colour piece icon, 8x8/10x10 ruleset badge, which colour the joiner would play, and a "Your game" tag for owned listings. Join buttons have unique accessible names. The empty state includes a shortcut that opens the host section.
- **Files:** `ui/lobby-view.js`, css, locales.
- **Do:** each row: small coloured piece icon (CSS circle) for the host colour (the joiner gets the opposite, show "You play: Black"), ruleset badge ("8x8" / "10x10"), host name as text only. Join button gets `aria-label="Join {name}'s game"` (new key `onlineJoinAria` with `{name}`). Own game shown with a "Your game" tag and no button. Empty state keeps the existing message plus a "Host a game" shortcut that expands the Host section.
- **Done when:** rows are distinguishable by ruleset and colour at a glance; the screen reader reads a unique name per join button.
- **Tests:** update `online-ui.test.js` lobby test (XSS check on names must still pass: names remain text).
- **Rollback:** revert.

### U8. Waiting-for-opponent card
**Status: [DONE]** Waiting uses a card with a CSS spinner, elapsed timer, private-game link actions, and cancel. Hosting automatically withdraws after 10 minutes and shows a notice. Host, quick match, invite join, and listing join actions are disabled while waiting.
- **Files:** `ui/lobby-view.js`, `online.js`, css, locales.
- **Do:** replace the dashed box with a card: spinner (CSS), text, elapsed timer, for private games the invite link with Copy/Share (from U1), and Cancel. Auto-withdraw the listing after 10 minutes with a notice. Disable the other lobby actions while hosting (Host/Quick match), but allow Back (which already stops the node).
- **Done when:** hosting shows the card; cancel and timeout withdraw the listing (`node.withdraw`).
- **Tests:** fake clock test for the timeout; view test for disabled controls.
- **Rollback:** revert.

### U9. In-game opponent bar and turn messages
**Status: [DONE]** Online games show the opponent's name/colour and connection status, with a 60-second claim-win countdown after disconnection. Turn messages appear in this header on all screen sizes; local computer-game wording is unchanged.
- **Files (new):** `ui/opponent-bar.js` (+ add to `index.html` modules and `NEW_MODULES`). **Edit:** `online.js`, `ui/game-presenter.js`, css, locales.
- **Do:** a slim bar above the board shown only for `session.opponentKind === "remote"`: opponent name, their colour piece icon, connection dot (green / amber "reconnecting" / red "disconnected") driven by `RemoteOpponent` events (`disconnected`, `reconnected`, `abandon-available`), and later the relay indicator (T4). Turn message for online: "Your turn" or "Waiting for {name}..." (new keys `yourTurn`, `waitingFor`); keep white/black wording for local computer games unchanged. Show a countdown to "Claim the win" (60 s) in the bar once disconnected.
- **Done when:** during an online game the bar always shows who you play and the link state; the messages element is never empty on the opponent's turn.
- **Tests:** jsdom test feeding events to the bar; presenter test for the "Waiting for" text.
- **Rollback:** revert (bar is additive).

### U10. Game-over reasons and "Back to lobby"
**Status: [PARTIAL]** Rematch feedback exists, but there is no online return-to-lobby flow or peer-chat cleanup for a second game.
- **Files:** `ui/game-presenter.js`, `online.js`, `app.js`, locales.
- **Do:** (1) reason-specific text for null/online outcomes: `resign`, `abandon`, `desync`, `illegal-move`, `draw`, `bad-message`, `config-mismatch` (new keys `endResign`, `endAbandon`, `endDesync`, ...). Winner text says "You won / You lost" for online games. (2) Add a third button "Back to lobby" (online only) that: removes the overlay, disposes controls, `session.dispose()`-safe reset, **disposes the PeerChatController and its header buttons** (store the controller in `state.peerChat` and give it a `dispose()`), re-opens the lobby. Do not use `location.reload()` for this path. (3) Exit/Restart keeps old behaviour.
- **Prerequisite check:** `PeerChatController.#mountControls` appends buttons to the header and never removes them; add `dispose()` that removes them and nulls channel handlers, otherwise a second game duplicates the buttons.
- **Done when:** after a game you can return to the lobby and start a second game without reload, with one Mute/Block pair.
- **Tests:** extend the two-browser test: after resign, "Back to lobby", host again; assert a single `.chat-mute`.
- **Rollback:** revert; reload path still works.

### U11. Peer-chat polish and human/AI labelling
**Status: [PARTIAL]** Mute/block controls, system-message styling, and report payload generation exist; badges, unread count, report UI, and control cleanup are missing.
- **Files:** `chat/peer-chat-controller.js`, `ui/chat-panel.js`, css, locales.
- **Do:** style `.chat-control` as small ghost buttons right-aligned in the header with accessible labels (not just text). Header shows a badge: "Human player" for peer chat and "AI companion" for the bot (new keys `chatBadgeHuman`, `chatBadgeAi`; this also closes CODE_REVIEW 2.3 transparency for the bot). Unread counter on `#chat-toggle` when the panel is collapsed (compact layouts). System notices styled (already `.chat-message-system`; actually use `author: "system"`, which currently has no distinct class mapping in `addMessage`: verify it renders). Add a "Report" button that calls `reportPayload()` and, for now, shows a "Thanks, noted locally" notice (destination is a product decision, see E9).
- **Done when:** a player can always tell whether they talk to a person or the AI; unread badge appears and clears.
- **Tests:** panel unit tests for the badge text and unread counting.
- **Rollback:** revert.

### U12. Live language switching for lobby and controls
**Status: [NOT STARTED]** ChatPanel refreshes its own text, but the lobby and online controls do not subscribe to language changes.
- **Files:** `ui/lobby-view.js`, `ui/online-controls.js`, `ui/opponent-bar.js`, tests.
- **Do:** subscribe to `i18n.onChange` and re-render texts (keep input values and selections; re-render listings). Unsubscribe in `hide()`/`dispose()`.
- **Add test:** parity test that every key used by these views exists in both `locales/en.js` and `locales/fr.js` (scan `#t("...")`/`t("...")` calls with a regex, compare key sets of the two locale files).
- **Done when:** switching language while the lobby is open updates it.
- **Rollback:** revert.

### U13. Accessibility pass
**Status: [PARTIAL]** Some status/error roles and focus styles exist; focus management/trapping, Escape handling, and inert background behavior are missing.
- **Files:** `ui/lobby-view.js`, `ui/online-controls.js`, `ui/game-presenter.js`, css.
- **Do:** focus moves into the lobby on open and returns to the menu button on close; trap focus in the lobby and the game-over dialog; `Escape` closes the lobby (same as Back) and dismisses the resign confirmation; set `inert`/`aria-hidden` on the board while a modal dialog is open; all status text in `role="status"`, errors in `role="alert"` (already); visible `:focus-visible` outlines for lobby controls; contrast check for the success/error colours on the brown background (WCAG AA).
- **Done when:** the lobby is fully operable by keyboard; Tab never leaves an open modal.
- **Tests:** jsdom tests for focus placement and Escape handling.
- **Rollback:** revert.

### U14. Mobile pass
**Status: [PARTIAL]** The lobby has compact sizing and some 44px targets, but safe-area padding and the full target/layout checks are missing; real-phone verification is not recorded.
- **Files:** `assets/css/online.css` (and only the minimum in `style.css` if unavoidable).
- **Do:** use `dvh` with `vh` fallback for `.menu-lobby` max-height; `env(safe-area-inset-*)` padding; 44 px minimum targets for Join/Resign/Draw/Mute/Block; ensure the online controls row and opponent bar do not push the board off-screen on 360x640 (check board size rules `vmin`); make the chat panel in compact mode not cover the Resign/Draw row.
- **Done when:** manual checklist (X0) passes on a real phone in portrait and landscape.
- **Tests:** manual; optional Playwright viewport screenshot test `[e2e]`.
- **Rollback:** revert CSS.

### U15. Opponent-move notifications
**Status: [NOT STARTED]**
- **Files:** `online.js`, `services/sound.js` (add a `notify` source only if an audio asset exists; otherwise reuse `menu`), `ui/game-presenter.js`.
- **Do:** when the tab is hidden and the opponent moves: prefix `document.title` with "(your turn) ", restore on visibility; short `navigator.vibrate` on mobile if available; optional sound if enabled. Request no permissions.
- **Done when:** title changes while hidden and restores on focus.
- **Tests:** jsdom with `visibilityState` stub.
- **Rollback:** revert.

---

## Track T: Move to a third-party STUN/TURN provider (example: metered.ca)

Goal: reliable connectivity through NATs/firewalls without paying Cloudflare, **without exposing provider secrets to the browser**, with a kill switch and measurable usage.

Design decisions (apply unless the owner overrides):

- Provider-agnostic: `ICE_PROVIDER` env var = `stun` (default, today's behaviour) | `metered` | `cloudflare`.
- The **Worker** talks to the provider; the browser only calls `/api/turn` (already session-token protected and rate limited) and receives `{ iceServers, ttl }`.
- Provider API key / secret live in **Wrangler secrets**, never in `wrangler.jsonc` `vars` (that file is committed).
- Client caches the result and **falls back to public STUN** on any error, so TURN trouble never blocks the lobby.
- TURN is only used by WebRTC when direct paths fail (`iceTransportPolicy: "all"`), so bandwidth cost is limited to peers that need it. Games first; mesh later and only if measurements justify it (T5).
- Metered.ca API details below are from memory. **Verify them against the current Metered docs before coding** (endpoint names, parameters, free-tier quota, regions). Record what you verified in `CHANGELOG_ONLINE.md`.

### T0. Choose the provider and gather facts (no code)
**Status: [PARTIAL]** Metered REST API behavior is verified and documented; the project account's plan, quota, pricing, and owner confirmation are pending.
- **Do:** create a Metered account/app. Note: app name (`<app>.metered.live`), the secret key, free-tier monthly TURN bandwidth, connection limits, and whether credentials can be created with an expiry. Decide expected usage: a 10x10 game is tiny (a few KB/min), chat is tiny; relayed traffic is dominated by keepalives, so monthly usage should be small, but mesh links multiply it.
- **Alternatives to note in the changelog:** Xirsys, Twilio Network Traversal, self-hosted coturn on a small VPS (full control, you operate it).
- **Done when:** a short "Provider facts" section is added to `docs/turn-provider.md` (new file) with the verified limits, and the owner confirms the provider.
- **Rollback:** none.

### T1. Server: ICE provider module (pure, no wiring yet)
**Status: [DONE]** `src/ice.js` validates Metered and retained Cloudflare responses, caches per isolate, and falls back to public STUN.
- **Files (new):** `src/ice.js`, `tests/ice.test.js`.
- **Do:** export `async function getIceServers(env, { fetch = globalThis.fetch, now = Date.now } = {})` returning `{ iceServers: RTCIceServer[], ttl: seconds }`.
  - `stun`: `[{ urls: "stun:stun.cloudflare.com:3478" }]`, ttl 3600.
  - `metered` (preferred, ephemeral): `POST https://${env.METERED_APP}.metered.live/api/v1/turn/credential?secretKey=${env.METERED_SECRET_KEY}` with `{ expiryInSeconds: 3600, label: "hello-ai" }`, then `GET .../api/v1/turn/credentials?apiKey=<returned apiKey>`; the response is already an `iceServers` array. Fallback mode (if ephemeral creation is not available on the plan): `GET .../credentials?apiKey=${env.METERED_API_KEY}` using a fixed key (acceptable but weaker: credentials are reusable; keep rate limits tight).
  - `cloudflare`: move the existing code from `online.js` here unchanged (kept for the day you pay).
  - Always prepend the public STUN entry. Never log credentials. Validate that the result is an array of objects with string/array `urls`; drop anything else.
  - In-isolate cache (module-level `Map`) keyed by provider, valid for `ttl/2`, to avoid hitting the provider on every request.
- **Done when:** unit tests with a fake `fetch` cover: success, provider 4xx/5xx (returns STUN-only, does not throw), malformed response, cache hit, no secrets in the thrown/returned data.
- **Tests:** `node --test tests/ice.test.js`.
- **Rollback:** delete files (not wired yet).

### T2. Server: wire `/api/turn` to the provider
**Status: [DONE]** `/api/turn` is provider-backed, returns STUN on provider errors, and has a dedicated per-IP limiter.
- **Files:** `src/online.js`, `tests/worker-online.test.js`, `wrangler.jsonc` (vars only: `ICE_PROVIDER`, `METERED_APP`), `wrangler.online.snippet.jsonc`.
- **Do:** replace the Cloudflare-specific body of `/api/turn` with `getIceServers(env, { fetch: fetchImpl, now })`; response `{ iceServers, ttl }` (same shape as today). Add a dedicated limiter bucket for this route (e.g. 10/min/IP, in addition to the existing 240/min "api" bucket). On provider failure return `200` with STUN-only (never `5xx` for this route). Secrets: `npx wrangler secret put METERED_SECRET_KEY` (and optionally `METERED_API_KEY`). Keep `ICE_PROVIDER` unset or `stun` for now.
- **Done when:** with `ICE_PROVIDER=stun` the route returns STUN-only; with a fake provider env it returns the fake list; auth (401 without token) and origin checks unchanged.
- **Tests:** update existing `worker-online` tests that reference `TURN_KEY_ID`/`TURN_KEY_API_TOKEN` (the 503 `turn-unavailable` expectation is replaced by STUN-only fallback); add rate-limit test for `/api/turn`.
- **Rollback:** revert commit; client does not call the route yet.

### T3. Client: fetch ICE servers from `/api/turn` with cache and fallback
**Status: [DONE]** The authenticated client shares in-flight requests, caches success for half its TTL, and caches fallback for 30 seconds.
- **Files:** `public/assets/js/net/bootstrap-client.js`, `tests/worker-online.test.js` (the test "direct ICE uses public STUN without calling the TURN API" must be **replaced** by tests below).
- **Do:** `iceServers()` becomes: if no `this.token` return STUN; otherwise one shared in-flight promise + cache until `ttl*1000*0.5` (greeters and the mesh create many `RTCPeerConnection`s; they must not each call the API); on any error return the STUN list (and do not cache the failure for more than 30 s).
- **Done when:** with the Worker still on `ICE_PROVIDER=stun`, behaviour is identical to today; the number of `/api/turn` calls during the 80-peer simulation is bounded (add `stats.turn` in `tests/helpers/sim.js` `simApi` and assert it is at most 1 per peer per half-ttl).
- **Tests:** unit tests: cache reuse, concurrent calls share one request, fallback on failure, no call when there is no token.
- **Rollback:** revert; client returns static STUN.

### T4. Observe how connections are actually made (before enabling TURN everywhere)
**Status: [DONE]** The selected candidate pair reports relay use and logs only connection kind and candidate types; no IPs are logged.
- **Files:** `net/peer-link.js`, `online.js`, `ui/opponent-bar.js` (if U9 done), `tests/peer-link.test.js`.
- **Do:** make `verifyIceConnection(pc)` **return** `{ local, remote, relayed: boolean }` (still throws on failure). Thread it through `finishLink` as an optional `onConnectionInfo({ kind, relayed, localType, remoteType })` callback given to `createRtcConnectors`. In `online.js` log it with `console.info` and expose `state.lastConnection`. If U9 exists, show a small "relayed" tag in the opponent bar. No network reporting yet.
- **Done when:** the fake RTC tests assert correct `relayed` for pair types `["relay","relay"]` vs `["host","srflx"]`.
- **Rollback:** revert.

### T5. Enable `metered` for **game** connections only (feature flag)
**Status: [PARTIAL]** Client game-only TURN selection and the default-off mesh flag exist; `wrangler.jsonc` sets `ICE_PROVIDER=metered`; the `METERED_API_KEY` secret (check with `scripts/check-turn.mjs`) and real-network verification (manual case c) still need confirming.
- **Files:** `net/peer-link.js` (accept `iceServersFor(kind)`), `net/bootstrap-client.js`, `online.js`, `config.js` (`turnForMesh`, default `false`).
- **Do:** `createRtcConnectors({ getIceServers })` calls `getIceServers(kind)`. `BootstrapClient.iceServers(kind)` returns STUN+TURN for `kind === "game"` and STUN-only for `"mesh"` unless `config.turnForMesh` is true (window flag `APP_TURN_MESH`). Rationale: mesh has up to 8 links per peer, constantly alive; game has 1.
- **Server switch:** set `ICE_PROVIDER=metered` in `wrangler.jsonc` vars, `wrangler deploy`.
- **Done when (manual):** the X0 checklist case (c) (Wi-Fi vs mobile data) connects; `chrome://webrtc-internals` shows a `relay` candidate pair when direct fails; Metered dashboard shows usage.
- **Rollback (kill switch):** set `ICE_PROVIDER=stun` and redeploy; no client release needed.

### T6. Optional "hide my IP" (relay-only) mode
**Status: [PARTIAL]** Lobby option and game-only relay policy are implemented, but real-browser relay-only SDP verification is pending.
- **Files:** `net/peer-link.js` (`iceTransportPolicy` option), `online.js`, `ui/lobby-view.js`, `config.js`, locales (`onlineHideIp`, `onlineHideIpHint`, update `onlinePrivacyNotice` in EN **and** FR).
- **Do:** a compact checkbox in the lobby. When TURN is available, enable relay-only mode by default for **game** connections (`iceTransportPolicy: "relay"`), with an opt-out checkbox. When TURN is unavailable, leave it off and hide the checkbox without an error message. Keep mesh links `"all"`. Update the privacy notice so it states exactly which mode is active. Note: a relay-only side does not publish host/srflx candidates, so its IP is not revealed to the opponent; the opponent in `"all"` mode still reveals theirs unless they also opt in.
- **Done when:** with the box on, `webrtc-internals` shows only relay candidates for that peer; SDP shown to the opponent contains no host/srflx lines.
- **Tests:** `peer-link` tests: config has `iceTransportPolicy: "relay"` when requested; `assertIceCandidates` still passes with relay-only SDP.
- **Rollback:** revert.

### T7. Verification, budget guard, documentation
**Status: [PARTIAL]** Provider setup and docs are updated. Account-specific quota/alerts, the X0 real-network checklist, and production rollout remain pending.
- **Do:**
  1. Run the whole X0 checklist, record results in `CHANGELOG_ONLINE.md`.
  2. Test the failure path: set a wrong `METERED_SECRET_KEY`; lobby and games must still work with STUN (TURN-less peers on easy NATs).
  3. Configure usage alerts in the provider dashboard; note the monthly quota and the kill switch in `docs/turn-provider.md`.
  4. Update `ONLINE_README.md` (sections 2, 3, 5), `wrangler.online.snippet.jsonc`, and `scripts/gen-keys.mjs` output (remove `TURN_KEY_ID/TURN_KEY_API_TOKEN` lines, add `METERED_*`).
  5. Update the strings and README claims about IP visibility so they match T6.
- **Done when:** docs match reality; no secret appears in the repo (`git grep -i secret`).
- **Rollback:** docs only.

---

## Track E: Additional improvements (each independent, do after the above)

### E1. Draw rules (needed for online play)
**Status: [NOT STARTED]**
King-vs-king endings can last forever (see CODE_REVIEW 6.1). Add `core/` draw detection: threefold repetition and a "no capture and no man move in N moves" counter (ruleset-specific N, put in `RULESETS`). `GameSession` calls `finish(null, "draw")` automatically; `RemoteOpponent` needs no change because both sides run the same deterministic engine, but include the counters in the end-of-turn notation or verify they stay in sync via an `online-game` random-game test that plays until a draw. Tests: core unit tests + extend `tests/online-game.test.js`.

### E2. Move timer and "idle opponent" handling
**Status: [PARTIAL]** The existing 60-second disconnect/abandon flow is present; the optional per-turn timer is not.
Optional per-game timer (e.g. 90 s per move, chosen by host: off / 60 / 120 s) carried in the `hello` message (bump nothing: add an optional field, ignore if absent). On expiry the waiting side may "Claim the win" (reuse `claimAbandon` flow). UI: timer in the opponent bar (U9). Tests with the manual scheduler.

### E3. Clean departure and listing hygiene
**Status: [NOT STARTED]**
Add a `pagehide` handler in `online.js` that calls `node.withdraw` for hosted games and `node.stop()` (sends `bye` to peers) so listings and links disappear quickly instead of waiting for the presence TTL. Add a test using the jsdom window event.

### E4. Turnstile widget
**Status: [PARTIAL]** The Worker verification and client token hook exist; the browser widget and lazy script loading do not.
`BootstrapClient` already accepts `getTurnstileToken` and the Worker already verifies it. Implement the client widget (invisible/managed mode) in a small module `net/turnstile.js` (remember import map + `NEW_MODULES`), load the Cloudflare script lazily only when the lobby opens, then set `TURNSTILE_SECRET`. Add the script origin to the future CSP (E8). Test with the Worker test fake `fetch`; manual test in a real browser.

### E5. Reconnect without losing the game (ICE restart)
**Status: [PARTIAL]** Disconnect detection and the claim-win grace flow exist; ICE restart and game resynchronization do not.
Today a dropped game link ends in "claim win" after 60 s. Add: on `disconnected` from the data channel, attempt `pc.restartIce()` once via the mesh's routed signalling (new `k: "game", step: "restart"` payloads), keep the grace window, and resume with the existing `rev`-based move protocol (a `sync` message carrying `revision` and notation; mismatch aborts as `desync`). Large step: split into E5a (protocol + tests with fake channels), E5b (WebRTC wiring + fake RTC), E5c (UI states). Do not start before T7 is stable.

### E6. Per-session abuse limits for TURN
**Status: [PARTIAL]** The optional rate-limit binding is supported for current `session`/`api` buckets; there is no separate TURN bucket or per-session/hour cap.
In-isolate counters are best-effort. Use the Workers Rate Limiting binding (`RATE_LIMITER`, already supported in `limited()`), configured per its current docs, with separate keys for `session`, `api` and `turn`. Add a per-session cap (e.g. 6 `/api/turn` calls/hour) enforced in the Bootstrap Durable Object or via the token's `id`. Tests with the fake limiter.

### E7. Lightweight, privacy-safe connection metrics
**Status: [NOT STARTED]**
Optional counters only (no IPs, no names, no chat): `direct` vs `relayed` per game, connect time, failure reason. Send as a single `POST /api/metrics` (rate limited, bucketed counts, stored in Workers Analytics Engine or just `console.log` with Observability, whichever is already enabled). Use it to decide if mesh links need TURN (`turnForMesh`) and to size the provider plan. Add an opt-out note to the privacy text.

### E8. Security headers and dependency cleanup
**Status: [NOT STARTED]**
Add a CSP via the Worker for static responses (`script-src 'self'` plus the Turnstile origin; `connect-src 'self'` plus provider/STUN hosts as needed; `img-src 'self' data:`). Remove the duplicate Font Awesome (v4 CSS + v5.0.6 JS from third-party hosts) by replacing the three icons with inline SVG (CODE_REVIEW 2.4). Fix `index.html` ordering (`<meta charset>` first). Verify nothing else loads from third parties.

### E9. Reporting and moderation destination
**Status: [PARTIAL]** A local report payload can be generated, but there is no report button or server-side destination/storage.
Decide where `PeerChatController.reportPayload()` goes (product/legal decision: retention, GDPR). Minimum viable: `POST /api/report` storing the last 10 lines, the opponent's anonymous peer id and a timestamp in a Durable Object/KV with a 7 to 30 day TTL, rate limited. Add block-list per session (client side) and a stricter text filter if abuse appears.

### E10. Tests, CI and docs
**Status: [PARTIAL]** Automated unit/e2e tests and a manual checklist exist; no CI workflow or recorded real-browser checklist results were found.
- Add the manual-test results table to `docs/online-manual-test.md` per release.
- GitHub Actions (or equivalent): `npm ci && npm test`; a separate job for `npm run test:e2e`.
- Add Prettier/ESLint using the repo's `.prettierrc` and `.editorconfig` (note: `.editorconfig` says tabs, client code uses 2 spaces: pick one and format in a single dedicated commit, **not** mixed with feature work).
- Browser-support decision for older iPads (CODE_REVIEW 8): either bundle/transpile or show an "unsupported browser" message; WebRTC and WebCrypto are required for online play anyway, so check `createOnline` returning `null` and show a friendly message in the menu ("Online play is not available in this browser") instead of a silently disabled button.
- Keep `ONLINE_README.md` as the single source of truth for what is verified vs not.

---

## Appendix A. Reference snippets

**`src/ice.js` shape (illustrative, adapt after verifying provider docs)**

```js
const STUN = { urls: "stun:stun.cloudflare.com:3478" };
const cache = new Map(); // provider -> { value, exp }

export async function getIceServers(env, { fetch = globalThis.fetch, now = Date.now } = {}) {
  const provider = env.ICE_PROVIDER || "stun";
  const hit = cache.get(provider);
  if (hit && hit.exp > now()) return hit.value;
  let result = { iceServers: [STUN], ttl: 3600 };
  try {
    if (provider === "metered") result = await fromMetered(env, fetch);
    else if (provider === "cloudflare") result = await fromCloudflare(env, fetch);
  } catch {
    result = { iceServers: [STUN], ttl: 60 }; // never throw; never log secrets
  }
  cache.set(provider, { value: result, exp: now() + (result.ttl * 1000) / 2 });
  return result;
}
```

**Client cache shape (`BootstrapClient`)**

```js
async iceServers(kind = "game") {
  if (!this.token) return STUN;
  this.icePromise ||= this.#call("/api/turn").then(
    (d) => ({ list: d.iceServers, until: Date.now() + (d.ttl || 3600) * 500 }),
    () => ({ list: STUN, until: Date.now() + 30000 })
  );
  const entry = await this.icePromise;
  if (Date.now() > entry.until) this.icePromise = null;
  return kind === "mesh" && !this.turnForMesh ? STUN : entry.list;
}
```

## Appendix B. Manual test cases for TURN (T5 to T7)

| Case | How | Expected |
|---|---|---|
| Same machine, two browsers | two profiles | connects, pair type `host`/`prflx` |
| Wi-Fi vs mobile data | laptop + phone hotspot off, phone on LTE | connects; `relay` pair if NATs are strict |
| Force relay | T6 checkbox on, or temporary `iceTransportPolicy: "relay"` | only relay candidates; game plays |
| Provider down | wrong `METERED_SECRET_KEY` | lobby works, games work where direct works, no error toast |
| Kill switch | `ICE_PROVIDER=stun`, redeploy | behaviour identical to today |
| Credential expiry | wait past `ttl` and start a second game | new credentials fetched, game connects |

## Appendix C. Definition of done for the whole plan

- A player behind a strict NAT can join and play; direct connections are still preferred.
- No provider secret is present in the browser, `wrangler.jsonc` vars, or git history.
- The lobby and in-game controls are keyboard/screen-reader usable, translated live, and comfortable on a 360 px wide phone.
- Rematch, resign, draw, disconnect and return-to-lobby all give visible feedback; nothing requires a page reload.
- `npm test` and `npm run test:e2e` are green; `ONLINE_README.md` and `docs/turn-provider.md` match the deployed behaviour.
