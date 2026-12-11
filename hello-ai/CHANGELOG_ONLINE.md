# Online play changelog

One entry per change set (see MULTIPLAYER_IMPROVEMENT_PLAN.md, rule 9).
Format: **what changed / how to verify / how to roll back**.

## G10 – Invite v2 and race fixes
- Private invites now use a persistent room and `#join=<gameId>.<inviteSecret>` instead of mesh-routed certificates. Node startup is memoised, public joins wait for mesh readiness, pending invite hashes survive transient failures in `sessionStorage`, and terminal failures use distinct invite messages.
- Files: net/node.js, online.js, services/game-url.js, ui/lobby-view.js, locales, tests.
- Verify: open an invite with zero links, reload while joining, host while hidden/offline, and test the second guest's `taken` result.
- Roll back: revert G10; legacy lobby invites remain available.

## G11 – Player-offline UX
- Added a pure local-connectivity detector, an offline banner, pending-move notices, a "Leave and continue later" action, and paused opponent claim countdowns while the local player is offline.
- Files: app/connectivity.js, ui/opponent-bar.js, ui/online-controls.js, online.js, online.css, locales, tests.
- Verify: dispatch `offline`, make a move and observe it queued, dispatch `online` and observe outbox flush; disconnect while the claim countdown is running and confirm it remains paused.
- Roll back: revert G11; the existing outbox and opponent reconnect behavior remain unchanged.

## G11 fix – legacy room creation
- Public/listed P2P games now create their matching `GameRoom` after the peers exchange `seatHash`, preventing `/sync` and `/push` 404 responses and enabling server fallback for legacy lobby games.
- Verify: host and join a public listed game, move, and confirm no `/sync` or `/push` 404 is returned.
- Roll back: revert the room-creation callback; room invites remain functional.

## G12 – Lobby My games and Continue
- Added saved-game rows in the lobby with opponent, ruleset, turn status, Resume, and Remove actions. Added a main-menu Continue button for the last active local game. The lobby refreshes up to 10 active games through `/api/games/summary` while preserving local rows offline.
- Verify: store two games and confirm both badges; Resume opens the selected game; Remove deletes it; offline open shows local rows and Continue resumes the last active game.
- Roll back: revert G12; direct resume URLs remain available.

## G15 – Resume computer games
- Computer games now save move checkpoints, difficulty, and rules locally; Continue and `#game=<id>` restore the saved position without online requests or outbox entries.
- Verify: start a computer game, make moves, reload and Continue; also open its `#game=<id>` URL locally.
- Roll back: revert G15; online game persistence and resume are unchanged.

## X0 – baseline
- Added this changelog and `docs/online-manual-test.md`.
- Verify: both files exist; the checklist has an expected result per line.
- Roll back: delete both files.

## U1
- Copy feedback now uses a neutral `.lobby-notice` (role=status) instead of the red error line. Clipboard missing or refused: the invite field is selected and a "press Ctrl+C" hint shows. A Share button appears only where `navigator.share` exists.
- Files: ui/lobby-view.js, online.js, online.css, locales. Tests: tests/phase1-u1.test.js.
- Verify: manual checklist case (i). Roll back: revert the commit.

## U2
- The game-over dialog now shows rematch feedback ("Waiting for your opponent…", "Your opponent proposes a rematch." with an Accept button, "Rematch declined.") and disables the button while waiting. The overlay used to hide the notice in `#online-controls`.
- Files: ui/game-presenter.js, online.js, app.js, online.css. Tests: tests/phase1-u2.test.js (presenter level; the two-browser flow is covered by manual case f4).
- Verify: manual checklist case (f4). Roll back: revert the commit.

## U3
- Resign now needs a confirmation: first click shows "Resign the game? [Yes] [No]" (reverts after 5 s); only Yes calls `remote.resign()`.
- Files: ui/online-controls.js (full replacement), locales, tests/online-ui.test.js (two-browser test clicks the confirmation). Tests: tests/phase1-u3.test.js.
- Verify: manual checklist case (f1/f2). Roll back: revert the commit.

## U4
- Opening an invite URL (`#join=...`) in a fresh tab opens the online lobby by itself, shows "Joining your friend's game…" and joins. A failed join shows "That game is no longer available." and stays in the lobby.
- Files: app.js, online.js, locales. Tests: tests/phase1-u4.test.js (createOnline level; the app.js startup hook is covered by manual case d).
- Verify: manual checklist case (d). Roll back: revert; the manual path still works.

## U5
- The lobby is now a compact, viewport-fitted layout: Quick match is the primary action, Host and invite-link controls are collapsed sections, and open games are a short scrollable list.
- Files: ui/lobby-view.js, online.js, online.css, locales. Tests: tests/phase1-u1.test.js.
- Verify: open Online on a 360x640 viewport; no manual scrolling should be needed to reach Quick match. Roll back: revert the lobby view and CSS changes.

## U6
- Lobby connection state is now shown as a colored status pill, with a Retry action after failure; connecting animation respects reduced-motion preferences. Online peer counts now say "About … players online" in English and French.
- Verify: test each status, force the first session request to fail, then Retry; see tests/phase1-u6.test.js. Roll back: revert the U6 source, style, locale, and test changes.

## T1–T7 (code staged; provider now on, see R0.2)
- Added Metered/Cloudflare ICE provider handling, authenticated `/api/turn` with STUN fallback and a dedicated limiter, shared client caching, selected-pair relay diagnostics, game-only TURN, and an optional relay-only game privacy setting. Lobby mesh remains STUN-only by default.
- Updated `docs/turn-provider.md`, `ONLINE_README.md`, Wrangler setup, key generation output, and this plan. Focused tests passed (32 tests); the full suite reports 162/163 passing, with one unrelated existing `worker.test.js` language-string assertion failure. Real-browser checks are pending.
- Production config is `ICE_PROVIDER=metered` (aligned in R0.2). Roll back with `ICE_PROVIDER=stun` and a redeploy; Metered dashboard facts, secret setup, usage alerts, and real network checks are still required before rollout.

## T6 follow-up
- Relay-only game connections now default on whenever TURN is available. The lobby control is a compact “Hide my IP” checkbox; it is hidden when TURN is unavailable, with no unavailable warning. Mesh connections remain direct-capable.
- Verify: `node --test tests/online-ui.test.js`; its two-browser fixture checks the default relay policy for game links and `all` for mesh links. Roll back by restoring `state.hideIp` to false as the default.

## R0 – UI roadmap, Phase 0 (stabilise and measure)
- R0.1: `.highlight` now combines `brightness` and `saturate` in one `filter` (the second declaration used to override the first). Removed the never-visible mobile tools toggle: button, `Toolbar` option, CSS, locale keys, old test. The `body:not(.mobile-toolbar-open)` selectors in `online.css` are left on purpose (removing them changes specificity); they go away with the layout rebuild (R5.1).
- R0.2: documentation and `wrangler.online.snippet.jsonc` now say production uses `ICE_PROVIDER=metered`. Added `scripts/check-turn.mjs` and a guard test so config and docs cannot drift again.
- R0.3: statuses in `MULTIPLAYER_IMPROVEMENT_PLAN.md` updated.
- R0.4: Playwright visual baseline (4 viewports) in `tests/e2e/visual.spec.js`; `test:e2e` now runs only the functional project. Verify: `npm run test:visual:update` in CI, commit images, then `npm run test:visual`.
- R0.5: finding and recommendation recorded in `docs/ui-decisions.md` (board is not flipped for Black); no code change until the owner decides.
- Verify: `npm test`. Roll back: revert the commit.

## G0 – Resumable games decisions, docs, and test baseline cleanup
- Applied the pending Phase 0 cleanup (`scripts/apply-phase0.mjs`) and updated the stale French regexes in `tests/worker.test.js` to match the English system prompt in `src/chat/prompt.js`.
- Recorded confirmed G0 persistence decisions in `docs/persistence-decisions.md` and updated `RESUMABLE_GAMES_PLAN.md`, `README.md`, and `ONLINE_README.md` (flexible `serverSync`/retention and local-storage merge-conflict reconciliation).
- Verify: `node --test tests/*.test.js` (all 166 tests passing). Roll back: revert the commit.

## G1 – Pure replay core
- Extracted `applyStep`, `evaluateOutcome`, and `replay` into `public/assets/js/core/replay.js` (DOM-free, shared by client and upcoming `GameRoom` DO) and wired `GameSession.#applyMove` and `#checkGameOver` to call them without behavioral change.
- Registered `core/replay.js` in `public/index.html` and `NEW_MODULES` in `scripts/apply-online-patch.mjs`.
- Verify: `node --test tests/replay.test.js` (including 500-game random equivalence across British and International rulesets) and full `node --test tests/*.test.js`. Roll back: revert the G1 commit.

## G2 – GameSession.restore() and checkpoint port
- Added `GameSession.restore({ ruleset, humanColor, log, macs, opponent, difficulty })` using `core/replay.js` to silently rebuild state and emit `game:started { snapshot, resumed: true }` plus `game:turn`, and added `log`, `macs`, and `rev` to `snapshot()`.
- Added the synchronous `checkpoint` constructor port invoked inside `#applyMove` after `state.applyMove` and before `opponent.onLocalMove` and `bus.emit`; updated `ChatController` and `GamePresenter` so `resumed: true` does not restart chat or reset new-game presenter state (while rebuilding the grid if ruleset size changed).
- Verify: `node --test tests/session.test.js` and full `node --test tests/*.test.js`. Roll back: revert the G2 commit.

## G3 – Local game store
- Added `public/assets/js/services/game-store.js` (`checkers_game_v1_<id>`, `checkers_game_index_v1`, `checkers_last_game_v1`), enforcing 20-entry index cap, 30-day active / 7-day finished pruning, quota-failure fallback without throwing (`storage.set` return check), and `flush()` on `pagehide` / `visibilitychange=hidden`.
- Wired `GameSession.checkpoint`, initial/rematch/game-over record updates, and leave flushes in `public/assets/js/app.js` and `public/assets/js/online.js`; registered `services/game-store.js` in `public/index.html` and `NEW_MODULES` in `scripts/apply-online-patch.mjs`.
- Verify: `node --test tests/game-store.test.js` and full `node --test tests/*.test.js`. Roll back: revert the G3 commit.

## G4 – Game URL and startup routing
- Added `public/assets/js/services/game-url.js` (`parseHash`, `formatHash`, `buildResumeUrl`, `setGameHash`, `clearGameHash`) supporting `#game=<id>`, `#game=<id>.<seatSecret>`, `#join=<id>.<inviteSecret>`, and legacy `#join=`.
- Wired `online.js` and `app.js` to set `#game=<id>` on game start/rematch/resume, clear it on `game:over` and before `reload` on Restart, route `#game=` on startup to `online.resume(id)`, refuse reopening finished games, and expose **"Copy my resume link"** with its privacy warning in `OnlineControls` (`locales/en.js`, `locales/fr.js`).
- Registered `services/game-url.js` in `public/index.html` and `NEW_MODULES` in `scripts/apply-online-patch.mjs`.
- Verify: `node --test tests/game-url.test.js` and full `node --test tests/*.test.js`. Roll back: revert the G4 commit.

## G5 – GameRoom server
- Added the `GameRoom` Durable Object and `/api/games` routes with create/join, CAS-style revisions, replay/MAC validation, sync signal mailboxes, terminal events, retention alarms, and seat-secret authentication.
- Registered the `GAMES` binding and `v2` SQLite migration, plus in-memory Durable Object test support.
- Verify: `node --test tests/games.test.js` and full `node --test tests/*.test.js`. Roll back: do not call the routes from the client until G6 is applied; remove the binding only through a migration plan.

## G6 – Games client API
- Added `GamesClient` for create/join/push/sync/signal/event/summary, batched summaries, keepalive move pushes, auth refresh, and typed transient/auth/conflict/terminal errors.
- Exposed authenticated `BootstrapClient.request()`, added the seat-step HMAC helper, and registered `net/games-client.js` in the import map and module list.
- Verify: `node --test tests/games-client.test.js` and full `npm test`.


## G7 - Acknowledged move transport
- Bumped the game channel to protocol v2. Hello advertises game/revision/notation/seat hash and `ack`/`resume` capabilities; moves can carry a seat MAC, peers acknowledge checkpointed moves, duplicate moves are harmless, sync requests exchange missing steps, and unknown future message types are ignored. A v1 peer is reported as `config-mismatch`.
- Added `MoveOutbox` with a 3 s ack deadline, server fallback, idempotent retry backoff (2/5/15/30/60 s), and an explicit flush method. Online moves are MAC-signed and the MAC is saved into the local checkpoint; successful peer or server delivery clears queued entries. `pagehide` makes a keepalive push attempt for signed pending steps.
- Server fallback is wired through `GamesClient` when a room exists. Mesh-created games still need a room-creation path; room-backed resumes now rendezvous through G9.
- Files: `app/move-outbox.js`, `app/remote-opponent.js`, `net/protocol.js`, `services/game-store.js`, `online.js`, module lists, and transport tests.
- Verify: focused transport/storage tests and full `node --test tests/*.test.js`. Roll back: revert the G7 change set.

## G8 - Resume reconciliation
- Added pure `app/resume.js` reconciliation actions for matching revisions and notation, server fast-forward, MAC-signed local tail push, unpushable server-behind tails, server wins on divergence, finished games, missing server records, portable-link restore, and not-found.
- `online.resume()` now renders a local checkpoint before signing in, syncs the full server log, applies the reconciliation policy, restores server-only games from a portable secret, and leaves the local game playable when the server is unreachable. Added distinct EN/FR notices for missing and unavailable server copies.
- Registered the module in the import map and online patch module list. Added a unit test for each reconciliation row and integration tests for offline, server-missing, server-ahead, and portable-link resumes.
- Limitation: portable links and room rendezvous need an existing server room; mesh-created games still need a room-creation path.
- Verify: `node --test tests/resume.test.js tests/game-url.test.js` and full `node --test tests/*.test.js`. Roll back: revert the G8 change set.

## G9 - Room rendezvous for resumed games
- Added `GameRendezvous`, which registers a short-lived signed presence certificate through authenticated room syncs, polls with capped backoff under the `/sync` limit, and establishes the game/chat channels without starting the lobby mesh.
- White is the only offerer; Black answers. SDP is encrypted with the existing ECDH/AES-GCM suite and bound to the game, peer identities, role, and connection id. Signal sequence numbers and connection ids are deduplicated; stale peer certificates are ignored, and pending RTC operations/timers are cancelled on stop.
- Resumes now install the live `RemoteOpponent` after the P2P link opens, continue heartbeats/reconnect attempts, apply later server moves, and push locally queued signed moves while waiting. EN/FR status messages distinguish waiting, connecting, and pending moves.
- Added real Worker-route/fake-RTC tests for staggered resume and P2P move delivery, signal-path tests, poll-rate coverage, and opponent replacement without resetting the board.
- Limitation: new mesh-created games still need a room creation/join path before they can use room persistence or rendezvous.
- Verify: `node --test tests/game-rendezvous.test.js tests/resume.test.js tests/session.test.js tests/peer-link.test.js` and full `node --test tests/*.test.js`. Roll back: revert the G9 change set.

## G0 revision – peer-first protocol correction (docs only)
- Corrected the persistence protocol in `docs/persistence-decisions.md` and `RESUMABLE_GAMES_PLAN.md` (§1, §3, §5.2, §5.3, §6.2, §6.3, §7, §8.2, §10 G7/G8/G14, §12). The two browsers are now the only routine holders and synchronisers of a game (`serverSync: "peer-first"`). The server is written only for a pending move that P2P cannot deliver, plus the opponent's latest turn when the server lacks it; game over is not pushed.
- Drift policy: the opponent's latest turn may be accepted drift; a pending own move is delivered and approved; any other difference is a conflict shown on screen, with the board frozen and nothing overwritten. "Server wins" and the "use the server version" action are withdrawn.
- Reconnection is `resumeSync()`: sync and rendezvous first, verify against local storage, deliver the pending turn over P2P, push only if P2P fails. `flushOutbox()` must no longer push before reading the server.
- Superseded by this revision: the G0 entry's "flexible serverSync" wording, and the G7 and G8 statements that `pagehide` pushes all signed pending steps and that the server wins on divergence. Those describe the code as it stands; code alignment is a separate follow-up step.
- Privacy: the pending-move wording for `onlinePrivacyNotice` (EN/FR) is in `docs/persistence-decisions.md` §3; the locale change is part of the G14 step.
- Verify: read `RESUMABLE_GAMES_PLAN.md` §7 and §12 and confirm no remaining "server wins" or "on-failure" references outside historical entries (`grep -n "server wins\|on-failure" RESUMABLE_GAMES_PLAN.md docs/persistence-decisions.md`). No code changed; `npm test` unaffected. Roll back: revert this commit.

## G0 alignment 1 - Peer-first move transport
- `MoveOutbox` no longer pushes to the server when an ack is late. A missing ack resends the move once over the peer channel; only a second missing ack, a closed channel, or a refused send writes the pending tail to the server.
- `flush()` (reconnect) resends unacknowledged moves over the channel and never reads or writes the server.
- A peer hello with revision `n` acknowledges every move up to `n`, and marks those moves delivered.
- Files: `app/move-outbox.js`, `app/remote-opponent.js`, `tests/move-outbox.test.js`, `tests/online-game.test.js`.
- Not yet changed (later steps): `online.js` leave/reconnect ordering (`flushOnLeave`, `resumeSync`), the resume reconciliation policy, and the server-side push validation.
- Verify: `npm test` (231 pass); the dropped-ack tests show one resend before any push. Roll back: revert this change set.

## G0 alignment 2 - Leave push carries only pending moves
- `pendingPushSteps(record)` in `app/resume.js` selects what a push may carry: the local player's undelivered own moves. When the server lacks the opponent's latest turn, that turn is prepended so the push starts at the server's revision; a gap of more than one turn is not composed and the server refuses it with 409.
- `pagehide` / `visibilitychange=hidden` (`flushOnLeave`) and the server push adapter (`readPendingMoves`) use this helper. A leave push no longer sends a tail whose `baseRev` the server cannot accept.
- Files: `app/resume.js`, `online.js`, `tests/resume.test.js`.
- Not yet changed (later steps): the reconnect ordering in `resumeSync`, the resume reconciliation policy (`use-server` / `dropOutbox`), and the server-side push validation. `ensureLegacyGameRoom` still creates a room at revision 0 for a game that already has moves; see the open question in the plan.
- Verify: `node --test tests/resume.test.js` (three new `pendingPushSteps` tests) and `npm test` (234 pass). Roll back: revert this change set.

## Room S0 - Decisions for the game-room plan (docs only)
- Recorded the owner's answers to Q1 to Q5 of `GAME_ROOM_PLAN.md` in `docs/persistence-decisions.md` §4: pre-handshake moves are pushed (Q1), public listings stay in the lobby until claimed (Q2), cleanup after both players confirm (Q3), 1 h expiry for unclaimed rooms (Q4), no new lobby-only live games (Q5).
- `docs/persistence-decisions.md` §2 and `RESUMABLE_GAMES_PLAN.md` §6.2 now allow a push before the room's first handshake.
- Files: `GAME_ROOM_PLAN.md`, `docs/persistence-decisions.md`, `RESUMABLE_GAMES_PLAN.md`. No code changed.
- Verify: `grep -n "Room lifecycle" docs/persistence-decisions.md`. Roll back: revert this change set.

## Room S1 - Polling policy for a lone room (code)
- `net/game-rendezvous.js`: the exponential `DEFAULT_DELAYS` ladder (1 s to 10 s) is replaced by a fixed `pollMs` (30 s). No poll is scheduled while connected, including when the channel opens or `connectionRestored()` runs. `connectionLost()` polls once at once, then every 30 s.
- `online.js`: `createOnline` accepts `rendezvousOptions` (passed to `GameRendezvous`) so tests can use a short interval.
- Tests: `tests/game-rendezvous.test.js` (new test for the 30 s / no-poll-when-connected / poll-once-on-loss rules; the two-seat resume test uses `pollMs: 50`). `npm test`: 235 pass, 0 fail.
- Trade-off: a player who resumes alone sees the opponent's join within 30 s, not about 1 s.
- Verify: `node --test tests/game-rendezvous.test.js`. Roll back: restore `DEFAULT_DELAYS` and the `pollDelays` option in `game-rendezvous.js`, revert the `rendezvousOptions` line in `online.js`.

## Room S2+S3 - Public hosting and claim through the room (code, one change set)
- Shipped together on purpose: S2 (lobby listing names its room) and S3 (claim through the room) depend on each other, so they are one step. This breaks the one-step rule in the plan; it is recorded here.
- Two paths now exist, and each room uses only one:
  - **Room path** (new): a host created with `room: {id, claim}` in `hostGame`. The listing carries `room` and `claim` (`net/gossip.js` `ROOM_ID`, `CLAIM`, `roomFieldsOk`: both or neither). A joiner claims through `claimRoomListing` → `joinRoomInvite` against the server room. `net/node.js` `#decide` refuses any room game over the mesh (`closed`), and `quickMatch({joinRoom})` routes room listings only through that callback.
  - **Legacy path** (unchanged until S4): mesh listings without `room` still join over the mesh with `joinListing`, and `requestGame` still works for them.
- `online.js`: private hosting moved into `createHostedRoom({ruleset, color})`. Public hosting creates the room, then publishes the listing with `room`. `withdrawHosted()` runs on cancel, on waiting timeout, and when a hosted room reaches `playing`; the lobby closes on that start.
- `ui/lobby-view.js`: unchanged. The waiting state is driven by `setWaiting`.
- Tests: `tests/net-primitives.test.js` (listing room/claim pairing; quick match takes room listings only through the room join); `tests/mesh-sim.test.js` (a room listing is never joined over the mesh; its seat stays open); `tests/online-ui.test.js` (two-browser flow uses `rendezvousOptions: {pollMs: 100}`; peer names awaited until connected).
- Known limit: after a claim, the host's listing stays in the lobby until the host's next poll (up to 30 s). A second claimer then gets `taken` from the server (`onlineGameTaken`). Acceptable until S4.
- Pre-existing flake: `tests/mesh-sim.test.js` "80 peers form a connected, bounded-degree mesh…" can fail under the full parallel `npm test` run; passes alone. Not caused by this step.
- `npm test`: 238 pass, 0 fail.
- Verify: `npm test`; manually host a public game in two windows and join from the lobby.
- Roll back: revert `online.js` onHost/onCancelHost/onWaitingTimeout/onQuickMatch/onJoin and `applyRendezvousSnapshot`, `net/node.js`, `net/gossip.js`, `net/mesh.js` publish cleaning, and the tests listed above.

## Room C/G8 - Reconnect ordering (code)
- `online.js` `push-local-tail`: when a rendezvous will start (a context exists and the server is not over), the local tail stays in the outbox and is not pushed first. The peer's hello re-sends it over P2P; the server is written only if that delivery fails. The old push branch remains as the fallback (no rendezvous context, or server over).
- `app/remote-opponent.js`: a receiver that applies `steps` now sends `ack` with its revision. The sender handles `ack` with `acknowledgeThrough`, so a pending tail re-sent after a reload is cleared from storage at once, not on the next hello.
- Tests: `tests/game-rendezvous.test.js` new test "a reconnecting player's unsent move reaches the peer over P2P before any server push" (server pushes fail first; on reload no push is sent; the peer restores the move and the outbox empties). The two-seat resume test now uses the shared `makeRoomSide` helper.
- Known gap (unchanged): `reconcile` still has `use-server`, and the divergence rules are not yet changed (step 5).
- `npm test`: 239 pass, 0 fail.
- Verify: `node --test tests/game-rendezvous.test.js`; `npm test`.
- Roll back: restore the `push-local-tail` branch in `online.js` to a single branch; revert the `ack` lines in `remote-opponent.js`; revert the test file.

## Room S6 - Cleanup at game end (code)
- Owner confirmed the S6 step (Q3 option B) after the local two-window check below. Not yet verified: the 24 h fallback in real time, and timing across devices.
- Server (`src/game-room.js`): new `confirm` op (`POST /api/games/:id/confirm`, seat proof required, route in `src/games.js`). The first confirm of a finished game sets `confirmedAt`; the room then expires 24 h later (`CONFIRMED_RETENTION_MS`). When both seats have confirmed, the room is deleted at once (`storage.deleteAll()` then `deleteAlarm()`, because `deleteAll()` keeps the alarm unless the compat flag `delete_all_deletes_alarm` is set). `#save` and `alarm()` both use `#expiresAt(room)`. A confirm on a waiting room returns 409 `waiting`. A confirm on a room in play does not shorten its retention.
- Client: `net/games-client.js` `confirm(id, { seat, secret })`. `online.js` `game:over` handler calls `confirmFinishedGame(record)`: the local record is removed when the response says `peerConfirmed`, or after `FINISHED_CONFIRM_GRACE_MS` (60 s). Records without `seatSecret` or `myColor` are not confirmed and keep the existing behaviour.
- Fix (client): the `game:over` handler passed `markOver`'s save wrapper `{ ok, quotaExceeded, record }` to `confirmFinishedGame`, so the confirm never ran. It now passes `saved.record`. `tests/game-store.test.js` pins the return shape.
- Manual check (two windows, local `wrangler dev`, assistant-driven): public game played in window 1 (White) and window 2 (Black); window 2 resigned. Both confirms returned 200; both windows removed the local record and its index entry; the room's data was gone from Durable Object storage afterwards. Only one machine, so no multi-device or mobile timing.
- Fix (client): when my own seat resigns, `online.js` posts `resign` to the room (`games.event`, my seat and secret) before confirming, so the room shows `over` with the result. Each browser reports only its own resignation; the peer's resignation is reported by the peer's browser. Test: `tests/online-ui.test.js` two-browser resign records the `/event` post from A's seat and waits for status 200.
- Known gap: if the resign post fails (offline), the room stays `playing` until its retention ends. The local confirm still goes ahead.
- Rematch is unaffected: it travels over the peer channel (`state.remote`), and a rematch creates a new game id.
- Decision: Q3 option B, recorded in `docs/persistence-decisions.md` (§1 retention and Q3 implementation).
- Tests: `tests/games.test.js` new tests "S6 both seats confirming a finished game deletes the room and its alarm" and "S6 confirm needs a seat secret, is refused while waiting, and a playing room keeps its retention".
- `npm test`: 240 pass, 0 fail.
- Verify: `node --test tests/games.test.js`; `npm test`. Manually: finish a game against a human in two windows; the local record leaves the list once the other window confirms (or 60 s later).
- Roll back: revert `src/game-room.js` (drop `confirm`, `#expiresAt`, `#destroy`; restore the TTL in `#save`/`alarm()`), `src/games.js` (drop `confirm` from `ROOM_ID_RE`), `net/games-client.js` (`confirm`), the `game:over` handler in `online.js`, and the two tests. Existing rooms keep working: they fall back to the 7/14-day TTL.

## Room S5 - Moves before the first handshake (code)
- `src/game-room.js` `#push`: the `waiting` rejection (409) is removed. A host in an invite room can now push its own move before anyone joins. The seat is still authenticated (`#authenticate`), and each step still needs the mover's seat secret, a valid MAC, and a legal move. A lone host can only push the move whose turn it is, because the opponent's seat does not exist yet (`missing-mover-secret`). `#event` (resign, draw) still refuses `waiting`.
- Client: no change needed. A waiting host's `sendMove` already pushes at once (`createOfflineRemote` throws on `send`, so `pushPending` runs). The joiner receives the move through `sync` (`tail`).
- Tests: `tests/games.test.js` new test "S5 a host can push its own move while the invite is waiting, and a joiner receives it" (the test failed with `409 waiting` before the change). `tests/online-ui.test.js` new test "a move made before anyone joins is pushed to the server, and a later joiner sees it" (two browsers; the server accepts A's move with 200 before B joins; B reaches revision 1).
- `npm test`: 241 pass, 0 fail. One earlier run hit the known `mesh-sim` flake ("80 peers form a connected…"); it passed on three reruns.
- Verify: `node --test tests/games.test.js tests/online-ui.test.js`.
- Roll back: restore the `waiting` check at the top of `#push` in `src/game-room.js`; the two new tests then fail, as expected.

## Room S4 - Lobby stops carrying live games (code)
- Owner confirmed the S4 step (Q5 and the leaf-mode removal).
- Removed the lobby mesh game path. `net/mesh.js`: no `game` routing, `requestGame`, `#onGameSignal`, `pendingGames`, `seenJoins`, `gameTimeoutMs`/`resendMs`. `net/node.js`: `encodeInvite`/`parseInvite`, the mesh-private hosting branch, legacy `#join`/`#ownerGame`, `gameConnector`, `onGame`. `online.js`: v1 `joinInvite`, `joinListing`, `startGame`, `ensureLegacyGameRoom`, the `onSeatHash` hook. `app/remote-opponent.js` no longer sends `seatHash` in hello, and `net/protocol.js` no longer parses it.
- Only room listings are joinable: the lobby filters out listings without `room`, and `quickMatch({ruleset, joinRoom})` claims room listings only. A v1 `#join=` link now shows the expired-invite message (`bad-invite` → `onlineInviteExpired`).
- Leaf mode removed (owner chose to simplify): `setLeaf`, `leaf`, `leafDegree` in `net/mesh.js`; `setPlaying`, `playing` in `net/node.js`. A lobby node keeps its normal link count and keeps greeting and forwarding during a game. Room play never used the lobby links, so it is unaffected. Kept on purpose: `connectors.game` (room games' RTC); `saveInitialRecord`, `randomGameId`, `randomSecret` (rematch).
- Tests: `tests/mesh-sim.test.js` rewritten around room listings (legacy game tests removed; 2 new quick-match tests, 8 pass). `tests/online-e2e.test.js` narrowed to discovery (room play is covered by `online-ui.test.js`). Removed the `gameTimeoutMs`/`resendMs` keys from test configs; fixed stale comments in `tests/game-store.test.js`.
- `npm test`: 238 pass, 0 fail (was 241; the 3 fewer are the removed legacy mesh-game tests).
- Verify: `node --test tests/mesh-sim.test.js tests/online-e2e.test.js tests/online-ui.test.js`; `npm test`. Manually: host a public game in one window and join from the lobby in a second; open an old `#join=<gameId>.<secret>` link and expect the expired message.
- Roll back: revert the S4 files (`net/mesh.js`, `net/node.js`, `online.js`, `app/remote-opponent.js`) and the tests listed above; the mesh game path returns with them. Leaf mode alone: restore `setLeaf`/`leafDegree` in `net/mesh.js` and `setPlaying` in `net/node.js`.

## Room conflict reconcile (code, RESUMABLE_GAMES_PLAN §7)
- `app/resume.js` `reconcile`: a divergent history, a revision or notation mismatch on the same log, and a MAC mismatch on a shared step now return `conflict` (`diverged`, `revision-mismatch`, `notation-mismatch`, `mac-mismatch`). `use-server` is removed. A conflict never overwrites either copy and never pushes. An empty notation means "not recorded yet" (a new live game stores none at rev 0), so it is not a mismatch.
- `app/game-session.js`: `freeze(reason)` stops move intake (`isHumanTurn`, `applyOpponentMove`), cancels timers, and emits `game:frozen`. `configure()` and `restore()` clear the freeze (`restore()` is the reload path).
- `app/remote-opponent.js`: incoming `move` and `steps` are ignored while frozen; `resign` and `draw` still work.
- `ui/game-presenter.js`: shows `gameFrozen` on `game:frozen`.
- `online.js`: `freezeOnConflict()` stops the rendezvous and freezes the game with notice `onlineResumeConflict`. `applyRendezvousSnapshot` freezes on a tail gap, an invalid move, a different move at a step already held, or a notation mismatch at the same revision. Resume: `use-server` and `dropOutbox` are gone. `fast-forward` keeps outbox entries above the server revision. A `conflict` skips the rendezvous.
- Locales (EN, FR): `onlineResumeDiverged` is replaced by `onlineResumeConflict` (§7 wording); `gameFrozen` is added.
- Not in this step: resolving a conflict in play (rejecting the last moves) is a later change. A frozen game stays frozen until a resume with the server's state (`fast-forward` or `continue`) or a new game.
- Tests: `tests/resume.test.js` (divergence, notation, revision, and MAC cases now expect `conflict`; new "a new game with no recorded notation yet continues"); `tests/session.test.js` new "a frozen game accepts no moves from either side until reconfigured".
- `npm test`: 243 pass, 0 fail (the `mesh-sim` flake appeared once in a parallel run and passed alone and on rerun).
- Verify: `node --test tests/resume.test.js tests/session.test.js tests/game-rendezvous.test.js`; `npm test`. Manually (not yet run): two windows on one live game; take a snapshot where the server has a different move at the same revision and expect the frozen notice, no move accepted, and no push.
- Roll back: restore `use-server` and `dropOutbox` in `app/resume.js` and the `online.js` resume switch; remove `freeze` from `app/game-session.js`, the `onlineResumeConflict` branch and `freezeOnConflict` in `online.js`, the `game:frozen` handler in `ui/game-presenter.js`, and the frozen check in `app/remote-opponent.js`; restore the two locale keys; revert the tests.

## Mesh-sim flake fix (test only)

- What changed: `tests/mesh-sim.test.js` no longer checks convergence at a fixed 240 s. `settle()` steps virtual time until the lobby mesh is one component (up to 10 min). The greet-rate check measures a steady 240 s window after convergence. `net/greeter.js`, `net/node.js`, and `tests/helpers/sim.js` accept a seeded `rng` (production default is still `Math.random`). No product policy changed.
- Accepted limit: in the 80-peer simulation, some joins leave the lobby split into two groups for 10 to 90 s past the 240 s mark (30 seeds, slowest about 5.5 min in total). Cause: greeters at full degree (12) stop accepting joiner links, so a small group can only rejoin through a greeter with room. Listings from the other group are not visible until it heals. Game play is not affected (it runs on the server room). The simulation uses a 90 s re-anchor interval; the production default is longer, so production heal times are not measured.
- Future, not planned: a relay mesh so that peers in different groups can reach each other.
- Verify: `node --test tests/mesh-sim.test.js` passes on each of 30 seeds (8/8 each); `npm test`: 243 pass.
- Roll back: restore the fixed 240 s check and the `Math.random` default in the test. The injected `rng` can stay.

## Room S7 - Waiting-room expiry (code)
- What changed: `src/game-room.js` `#expiresAt`. A waiting invite with no joiner and no move (empty log) now expires `WAITING_IDLE_MS` (1 h) after the creator was last seen. Each creator poll (`sync`) moves the deadline forward. The creator's client polls every 30 s while alone, so a live creator never expires. Any move or a joiner returns the room to the normal retention (14 days active, 7 days over, 24 h after both confirm).
- Client follow-up (done): a `sync` that returns 404 now stops the rendezvous with status `expired` (`net/game-rendezvous.js`, no further polls). `online.js` shows the existing "That invite is closed or has expired." notice and withdraws any public listing still naming the room.
- Tests: `tests/games.test.js` new "S7 a waiting invite with no joiner and no move expires 1 h after the creator's last poll" and "S7 a waiting room with a move, and a joined game, keep the 14-day active retention".
- `npm test`: 246 pass, 0 fail.
- Verify: `node --test tests/games.test.js tests/game-rendezvous.test.js`; `npm test`. Manually (not yet run): create a public invite, close the creator tab, and check that the room is gone about 1 h later (a `sync` POST with the creator's seat and secret should return 404).
- Roll back: remove the waiting branch in `#expiresAt` and the `WAITING_IDLE_MS` constant; remove the two S7 tests. Waiting rooms then use the 14-day retention again.

## Room S8 - Docs and manual test (docs only)
- What changed: `ONLINE_README.md` no longer describes the first-install steps as current. §1 says the code is integrated and names the module list to update. §3 adds the Rooms row and the public-listings-only lobby. §4 is marked as first-build figures. §5 says a two-window check passed on one machine. §7 (new) describes the current game flow (Q1 to Q5). `docs/online-manual-test.md` gains rows j (public claim), k (waiting view), l (move before the joiner arrives), m (game-end cleanup) and n (expired invite, optional, waived). `GAME_ROOM_PLAN.md` and `CHECKPOINT.md` status updated. No code change.
- Verify: `node --test tests/phase0.test.js` (4 pass; the stale STUN phrases must stay out of the docs); `npm test`. Manually: run rows j to m from `docs/online-manual-test.md`. Row k's 10-minute expectation is from code reading and is still to be confirmed.
- Not run in this step: cases b and c (real phone on mobile data), case d, row n (1 h), and the conflict freeze in a browser.
- Roll back: revert the doc edits in `ONLINE_README.md`, `docs/online-manual-test.md`, `GAME_ROOM_PLAN.md`, `CHECKPOINT.md`, and this entry. No code depends on them.

## WS W0 - Decision record (docs and guard)
- What changed: recorded the reversal of "no WebSocket" for lobby signaling (`WEBSOCKET_SIGNALING_PROPOSAL.md` revision 2, §11). `ONLINE_README.md`, `README.md`, and `RESUMABLE_GAMES_PLAN.md` now say WebSocket is used only for lobby signaling (and later the game room), behind `APP_WS` (on unless `false`), with REST as fallback. The structure guard in `tests/online-structure.test.js` allows WebSocket only in `net/lobby-socket.js`, `src/online.js`, and `src/game-room.js` (this part of the guard change was already staged before this entry).
- Cloudflare docs checked for this entry: hibernation limits, `serializeAttachment` size, and message size are in `WEBSOCKET_SIGNALING_PROPOSAL.md` §12. Re-check before the W4 load test.
- Verify: `node --test tests/online-structure.test.js` (5 pass).
- Known failures at HEAD, not caused by this entry: `tests/g12.test.js` (1), `tests/ui.smoke.test.js` (2), `tests/online-ui.test.js` (times out at 120 s). Failing with the staged WS work in the tree: `tests/mesh-sim.test.js` 80-peer case (`joins 652` exceeds the bound; passes at HEAD). Left for W4, which touches the same routing code in `net/mesh.js`.
- Roll back: restore the previous guard test and the three doc lines. No code depends on the docs.

## WS W1.1 - Gap fixes and LobbySocket tests
- What changed: `status` from the lobby socket is sent on change or at least every 30 s (`STATUS_HEARTBEAT_MS`), down from every 5 s. The election epoch comes from `greeter.cfg.epochMs` instead of a literal in `node.js`. New `tests/lobby-socket.test.js` (6 tests, fake WebSocket) covers hello/welcome, error and close paths, message routing, status throttling and bye/close.
- Not changed, on purpose: `anchor-wanted` still goes to every socket (joiners volunteer on it, so it waits for W3b). `welcome.ttl` is still not enforced (W3a, needs an alarm).
- Verify: `node --test tests/lobby-socket.test.js tests/online-structure.test.js tests/net-primitives.test.js tests/online-game.test.js tests/worker-online.test.js` (all pass). `tests/mesh-sim.test.js` still 7/8 (known regression from W1).
- Roll back: revert the three edits (`node.js` epoch line, `report()` in `lobby-socket.js`, the new test file).

## WS W3a - Server slots, leases and idle sweep
- What changed: in the `Bootstrap` Durable Object, an anchor slot counts only while its lease is live (45 s, renewed by each `status` from the anchor). `volunteer` is refused with `stand-down` once `GREETERS` live anchors exist. New `resign` op frees a slot. `welcome.ttl` is enforced: each hibernatable socket has a `seenAt` timestamp (refreshed on every message), and `alarm()` closes sockets idle for `SOCKET_TTL_MS` (45 s), then re-arms for the next deadline. The per-second message counter is now persisted, so it survives between messages.
- Not changed, on purpose: `anchor-wanted` still goes to every socket (W3b). Election ranking is still client-side (W3b). Joiners still close the lobby socket after their first link.
- Verify: `node --test tests/bootstrap-leases.test.js` (5 pass; fails at import on the previous `src/online.js`). Regression, one file at a time: `worker-online` 11, `worker` 19, `lobby-socket` 6, `online-structure` 5, `phase1-u6` 2, `online-e2e` 1, `game-rendezvous` 11 all pass. Full per-file sweep: only the known failures remain (`g12` 1, `ui.smoke` 2, `mesh-sim` 1 80-peer case, `online-ui` hits the file time limit).
- Roll back: revert the `src/online.js` edits and delete `tests/bootstrap-leases.test.js`. Clients keep working because `welcome.ttl` was informational before.

## WS W3b1 - Election ranking (pure, not wired)
- What changed: new `public/assets/js/net/election.js` ranks candidate records with an exponential key per peer (weight from device class, uptime floor, capacity cap 4, anchor stickiness 1.5). The top G of each epoch win. Pure functions; no DOM or network. Registered in `public/index.html` and `scripts/apply-online-patch.mjs`.
- Confirmed values (owner, section 13): desktop 1.0, unknown 0.6, mobile 0.3; full uptime weight after 10 min, floor 0.1; capacity cap 4; stickiness 1.5. Succession delay (2 s per rank) and the resign rule come with W3b2/W3b3.
- Not changed, on purpose: no candidate gossip yet, `node.js` still uses the old lottery in `greeter.js`, and `anchor-wanted` still goes to every socket.
- Verify: `node --test tests/election.test.js` (7 pass). Regression, one file at a time: `online-structure` 5, `lobby-socket` 6, `bootstrap-leases` 5, `worker-online` 11, `phase1-u6` 2, `online-e2e` 1 pass. `mesh-sim` keeps the known 80-peer failure (7/8).
- Roll back: delete `net/election.js` and `tests/election.test.js`, and remove the registration lines from `public/index.html` and `scripts/apply-online-patch.mjs`.

## WS W3b2a - Candidate records (table only, not gossiped)
- What changed: `net/gossip.js` gains `makeCandidate` (signed record: device class, uptime, capacity 0-4, anchor flag, TTL 150 s) and `CandidateTable` (higher seq wins, stale ignored, capacity 0 is a withdrawal, expire, `candidates()` shaped for `election.js`, digest). Same trust rules as presence.
- Not changed, on purpose: candidates do not travel over the mesh yet, and `node.js`/`greeter.js` still use the old lottery. Those are W3b2b.
- Verify: `node --test tests/candidates.test.js` (7 pass). Regression: `election` 7, `net-primitives` 10, `online-structure` 5, `lobby-socket` 6, `bootstrap-leases` 5, `worker-online` 11, `phase1-u6` 2, `online-e2e` 1 pass.
- Roll back: remove the appended block at the end of `net/gossip.js` and delete `tests/candidates.test.js`.

## WS W3b2b - Candidate gossip and ranking wiring
- What changed: candidate records travel over the mesh in `net/mesh.js` (`publishCandidate`, tombstone on `leave()`, `cand`/`cdig`/`cwant` messages). Eager links get changes; refreshes go through the lazy digest, as presence does. `net/greeter.js` announces its own candidate record (capacity 0 unless ready; `candRefreshMs` 120 s) and volunteers only when `rankCandidates` puts it in the top G (`wantsToServe`). `net/node.js` gates lobby volunteering on the same check. The old lottery (`shouldVolunteer`) is removed; `lotteryValue` moved to `election.js`, which removes the `election.js` to `greeter.js` import cycle.
- Candidate TTL is 240 s (`candTtlMs`), not the 150 s in W3b2a: records must be refreshed well inside TTL, and `candidateShapeOk` rejects any `exp` beyond 300 s.
- `tests/mesh-sim.test.js`: new test "candidate records reach every peer; the ranked top G serve and a stopped peer is withdrawn". Its serving bound is relaxed to never starved, mean at most G + 1, max at most 2G. The strict 2 to 4 per sample failed because nodes with different candidate subsets may disagree at the margin (spec 5.4); the server lease cap (W3a) settles the real count.
- Not changed, on purpose: `anchor-wanted` still goes to every socket, and succession delay and resign rule wait for W3b3.
- Verify: `node --test tests/mesh-sim.test.js` 9 of 9 (the 80-peer case passes in this tree; it failed at HEAD). Listings average 381 B/s, max 877 B/s. Unit suites pass: `candidates` 7, `election` 7, `net-primitives` 10, `online-structure` 5, `lobby-socket` 6, `bootstrap-leases` 5, `worker-online` 11, `phase1-u6` 2, `online-e2e` 1, `apply-patch` 5, `bootstrap-store` 6, `game-rendezvous` 11, `peer-link` 10, `phase1-u1` 4, `phase1-u4` 2, `structure` 3, `core` 10, `session` 14, `connectivity` 4.
- Roll back: revert the `net/` edits and the test change in this commit (`git revert`). W3b2a's table stays unused.

## WS W3b3 - Anchor succession (implementation; verification pending)
- What changed: `Bootstrap` sends `anchor-wanted` only to live anchors and repeats it when a slot opens or an anchor renews while slots are missing. `Mesh` gossips short-lived anchor calls signed by the caller's peer identity and certificate. Eligible members rank candidates they know, wait 2 seconds per rank, then request a slot; the server's lease cap remains authoritative. WebSocket anchors update their signed candidate record, and an out-ranked anchor resigns after 30 seconds only when a non-anchor candidate is ranked in the top G. WebSocket clients no longer use periodic REST re-anchoring.
- Proposal state: `WEBSOCKET_SIGNALING_PROPOSAL.md` revision 3 records W3b3 as implemented and W4 as next; section 12's stale W0/W3 status has been corrected. Current Cloudflare WebSocket hibernation and Durable Object limits docs were checked on 2026-12-11.
- Not run: tests and manual verification were not run for this entry.
- Verify: add/run focused coverage for anchor-only `anchor-wanted`, signed call validation and deduplication, rank-ordered succession, slot-cap enforcement, candidate anchor updates, the 30-second replacement rule, plus `npm test`. Manually verify a real multi-peer succession and a blocked-WebSocket REST fallback.
- Roll back: revert the W3b3 edits in `src/online.js`, `public/assets/js/net/{gossip.js,greeter.js,lobby-socket.js,mesh.js,node.js}`, and the W3b3 status text in `WEBSOCKET_SIGNALING_PROPOSAL.md` and this changelog entry. Earlier W3a/W3b2 behavior remains in place.

## WS W4 - Mesh signaling broker (implementation; verification pending)
- What changed: `Mesh.connectTo()` now sends a no-SDP `req`; the target makes the SDP offer and retains the completion handle for the answer. Requests without SDP carry a peer signature over immutable envelope fields. Routing tries a direct link, then a recorded reverse path or directory hint, then up to two neighbors. Replies use the recorded path; the mesh no longer randomizes reply routing. A broker can bridge an envelope through its own anchor socket or ask a directly connected anchor to do so. The Bootstrap DO verifies sender certificates and request/decline proofs before routing to an attached socket; SDP stays end-to-end encrypted.
- Proposal state: `WEBSOCKET_SIGNALING_PROPOSAL.md` revision 4 records W4 as implemented and W5 as next.
- Fix: `Mesh.#onSig` no longer prepends the local id to a wire path that already starts with it. Replies that arrived over a direct link failed with `no-route` (self-looped `path`), which made the mesh send 385 offers in the 40 s sim (173 after the fix).
- Verified: `npm test` runs 311 tests, 311 pass. New regression test in `tests/mesh-sim.test.js` fails without the fix and passes with it. Budget: the `mesh-sim` listings average limit is raised from 400 to 500 B/s. The measured average is 418 B/s (the average is under the 1000 B/s per-link cap, but the busiest peer reaches 1064 B/s; the max limit stays at 1500). The increase comes from W3b2b candidate gossip (about 64% of outbound bytes; one `cand` is 157 B). Shortening refresh/TTL to cut it (240 s refresh with 290 s TTL gives 304 B/s) breaks survivor repair ("everyone repaired to at least 2 links") and the greeter serving bound, so it was not adopted. Manual checks not run.
- Verify: focused checks for request proofs, offer/answer over a multi-hop mesh, reverse-path order, duplicate envelopes, anchor bridge authorization, and blocked-WebSocket fallback; then the relevant regression suites and `npm test`. Manually verify two phones on separate networks and an anchor-assisted route.
- Roll back: revert this W4 entry's edits in `src/online.js`, `public/assets/js/net/{canon.js,lobby-socket.js,mesh.js,node.js}`, `WEBSOCKET_SIGNALING_PROPOSAL.md`, and this changelog entry. Keep the prior W3b3 commit intact.

## WS W5 - Room socket (implementation; verification pending)
- A game room opens `/api/games/:id/ws` while its seat is waiting or handshaking (`net/room-socket.js`, wired in `net/game-rendezvous.js` behind `APP_WS`). The room DO pushes `changed` notices and seat state. The client syncs over REST and consumes the result through the existing path. The socket says `bye` once P2P is verified. A dropped socket reopens once; after that the seat polls only. REST polling remains the fallback.
- Server (`src/game-room.js`): `CHANGED` notice to live seats on REST `join`, `push`, `signal`, `event` and `cancel`. The alarm keeps a waiting invite alive while a seat socket is open. WS `push` sends `tail` as `{rev, status}` only (a full tail broadcast carried empty steps). WS `event` sends `changed` to the peer.
- Not in W5: client `push` and `event` over the socket (still REST).
- Files: net/room-socket.js (new), net/game-rendezvous.js, online/session.js, online/rendezvous.js, src/game-room.js, public/index.html, scripts/apply-online-patch.mjs, tests/room-socket.test.js (new), tests/online-structure.test.js, tests/helpers/worker-env.js.
- Test fixture: `memoryDoState()` in `tests/helpers/worker-env.js` gained `getWebSockets()` (empty). The REST notify path calls it; without it the rendezvous tests timed out with a 500.
- Verify: `npm test` runs 320 tests, 320 pass. With `APP_WS` on in two browsers: an invite waits on the socket, the opponent's join arrives without the poll delay, and a move arrives as `changed`. With WebSocket blocked, polling still connects. Manual checks not run.
- Roll back: revert the W5 files above. W4 and REST polling are unchanged.

## WS W6 - Cleanup (docs; REST removal deferred)
- Docs: `ONLINE_README.md`, the README protocol section and `docs/online-manual-test.md` now describe the W5 room socket, the REST fallback, and the open checks (rows o to q: blocked WebSocket, two-browser room socket, phone background and resume).
- Dead code: removed the duplicate `pendingLinks.clear()` in `net/mesh.js` `stop()`.
- Deferred (not done): removing REST offer pre-generation, greeter REST heartbeats and the REST anchor rejoin. Proposal §9 item 7 gates this on negligible fallback usage. There is no telemetry yet, and the blocked-WebSocket and phone checks are still pending. Those REST paths are the only route for clients that cannot open a socket.
- Not touched: `hasContinue`/`onContinue` in `ui/menu.js` (unused by the menu, wired from `app.js`; legacy, outside signaling).
- Blocked-WebSocket check (automated): `tests/online-e2e.test.js` runs four peers with `APP_WS` on and every socket failing; they still join over REST. Real-browser and phone checks are still open (`docs/online-manual-test.md` rows o to q).
- Verify: `npm test` runs 321 tests, 321 pass.
- Roll back: revert the W6 doc and `mesh.js` changes; no behavior changed.
