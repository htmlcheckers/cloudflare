# Game rooms: handshake separated from the lobby

Status: planning record, updated per step. Code steps done: S1 (polling), S2+S3 (public hosting and claim through the room), C (reconnect ordering), S5 (pre-handshake push). Written against the repo after the peer-first change sets (G0 alignment 1 and 2, see `CHANGELOG_ONLINE.md`).

Scope: the ten points of the product spec (room creation, waiting state, claim, signalling, real-time versus backend turns, sync, polling, lobby separation, cleanup). Persistence and reconciliation details stay in `RESUMABLE_GAMES_PLAN.md` and `docs/persistence-decisions.md`. Where this plan changes one of those, the change is listed in section 4.

## 1. The ten points against the code today

| # | Spec point | Today | Gap | Evidence |
|---|---|---|---|---|
| 1 | Creator enters the game at once; white may move first | Private games: yes (`onHost` → `state.games.create` → `saveInitialRecord`-style record, `myTurn: white`). Public games: no, the host goes through the lobby (`node.hostGame`) and waits for a peer | Public path still uses the lobby | `online.js` ~L420-475; `net/node.js` L260 |
| 2 | Room shows "waiting for opponent" | Private: `view.setWaiting(true, link)`. Public: lobby waiting card | Two different screens | `online.js` ~L473-476, `onHost` public branch |
| 3 | Opponent never joins, creator's first move is pushed so a later joiner sees it | Outbox and leave push exist (G0 alignment 2). Pre-handshake moves are held in the outbox and not pushed until a failure or leave | Depends on decision Q1 | `app/move-outbox.js`, `app/resume.js` `pendingPushSteps` |
| 4 | Public room is claimed by one player; claimed rooms disappear; private rooms are link-only | Private: `#join` in `src/game-room.js` is atomic (first wins, 409 `taken`). Public: `mesh.requestGame` asks the owner's browser, and the owner's `#decide` locks the listing. Not atomic, and the owner must be online | Public claim should go through the room | `net/node.js` `#decide` L276, `src/game-room.js` `#join` L265 |
| 5 | Offer/answer keyed only by room id | Room signalling is keyed by room id and seat, with AAD `game-signal-v1|gameId|from|to|type|cid` | Public games do not use it | `net/game-rendezvous.js`, `src/game-room.js` `#signal` |
| 6 | Real time over WebRTC after handshake; turn-by-turn via backend before it | After handshake: P2P, yes. Before handshake: moves wait in the outbox (peer-first), not sent to the backend | Conflicts with the peer-first design. Depends on Q1 | `app/remote-opponent.js`, `app/move-outbox.js` |
| 7 | Local storage and WebRTC first; the remaining player pushes when the other disconnects | Yes: `#lose("closed")` → `pushPending`; leave push carries only pending moves | Done, pending Q1 | `app/remote-opponent.js`, `online.js` `flushOnLeave` |
| 8 | Alone in the room: poll for opponent signals every 30 s | Backoff `[1s, 2s, 4s, 8s, 10s]` and it never stops growing past 10 s | Gap: fixed 30 s needed | `net/game-rendezvous.js` L1, `#poll`/`#scheduleNext` |
| 9 | Lobby WebRTC separate from game WebRTC; no polling in a game | Private games: game WebRTC only, from the room. Public games: the game channel is the lobby handshake's channel (`onGame` with `channels`). Polling continues every 10 s while connected | Gap: public channels must come from the room; polling must stop while connected | `net/node.js` `#ownerGame` L285, `#join` L300; `game-rendezvous.js` `#poll` `finally` |
| 10 | Game ends: remove local storage and remaining online data | `markOver` keeps the local record until the player removes it. Server keeps the room 7 days after game over (`OVER_RETENTION_MS`) | S6 done: removed on both-seat confirm (or 60 s grace); room deleted on both-seat confirm, 24 h fallback | `online.js` `game:over` handler; `src/game-room.js` L14-17 |

Paths under `net/` and `online.js` are relative to `public/assets/js/`.

Summary: private games already follow most of the spec. Public games still use the lobby handshake for the claim and for the channel. Polling, cleanup and the pre-handshake rule are the other gaps.

## 2. Target design

**Two separate channels, two separate jobs.**

- **Lobby mesh** (`net/mesh.js`, `net/node.js`): discovery only. Publishes listings (room id, ruleset, colour, a claim secret for public rooms). It never carries game moves or game signals. Lobby links are not changed by playing; a game runs on its own connection.
- **Game room** (`src/game-room.js`, one Durable Object per room): the only place where a game is created, claimed, signalled and cleaned up. Game WebRTC is set up here, per room, by `GameRendezvous`.

**Lifecycle of a room:**

1. **Create** (points 1, 2). The creator calls `POST /api/games` with their seat secret and the invite hash, then enters the game at once. White may move first. The screen shows "waiting for opponent" with the link. For a public room, the creator also publishes a lobby listing carrying the room id and claim secret.
2. **Wait** (points 3, 8). The creator polls the room every 30 s while alone. A pre-handshake move follows Q1.
3. **Claim** (point 4). A joiner (from the link, or from a public listing) calls `POST /api/games/:id/join` with the claim secret. The Durable Object accepts the first claim and returns 409 `taken` to everyone else. The creator's next poll sees `status: playing` and withdraws the listing. Private rooms need the link secret; public rooms need the claim secret that the listing carries.
4. **Handshake** (points 5, 6). Both sides use room signalling (offer/answer keyed by room id) to set up game WebRTC. Once it is up, polling stops (point 9) and moves go over the channel (point 7).
5. **Disconnect** (point 7). When the channel closes, the remaining player pushes its pending moves (`pendingPushSteps`). The other player can rejoin and sync from the room, then reconnect over the room signalling.
6. **End** (point 10). Cleanup follows Q3.

**Polling rule (point 8, 9):**

| State | Polling |
|---|---|
| Connected (game channel open) | None. Presence comes from the channel. |
| Alone (no channel) | Fixed 30 s `sync`. |
| Channel just lost | One immediate `sync`, then 30 s. |
| Game over or cleanup | None. |

## 3. Decisions (answered by the owner)

All five were answered as recommended, with these notes. Recorded in `docs/persistence-decisions.md` §4.

- **Q1: push each move to the server** while the room has no handshake yet (interpreted as the pre-handshake period, per point 6). Can be deferred later if too complex.
- **Q2: listing in the lobby mesh** until the game is claimed. A room pushed to the server while unclaimed is an edge case for later.
- **Q3: delete after both players confirm the result.** The 24 h alarm fallback is a default I chose; tell me if you want it different.
- **Q4: 1 hour** after the creator's last poll, for a waiting invite with no joiner and no move only. Any other room keeps the existing retention (14 days active, 7 days over, 24 h after both confirm).
- **Q5: yes**, no new lobby-only live games once the room path is in place.

The original options are kept below for reference.

- **Q1. Moves before the first handshake (points 3, 6).** Option A (recommended): in a room that has never completed a handshake, each move is pushed to the backend at once, because there is no channel yet. After the first handshake, the peer-first rule applies again. Option B: keep peer-first always, and accept that a late joiner can see the first move only after the creator leaves or the push fails. A matches your spec; B matches the current doc. This changes `docs/persistence-decisions.md` and §5.2 of `RESUMABLE_GAMES_PLAN.md`.
- **Q2. Public listing (point 4).** Option A (recommended): keep listings in the lobby mesh, as the privacy stance requires. The listing carries the room id and claim secret; the claim goes to the room. Option B: list public rooms on the server. This is simpler to reason about, but ends the "no listings on the server" stance in `ONLINE_README.md`.
- **Q3. Cleanup at game end (point 10).** Option A: delete the local record and the server room as soon as the result is shown. Risk: an offline opponent never gets the final move or result. Option B (recommended): each browser deletes its local record after the result is shown and the other seat has confirmed the result (or after a short grace period). The server room is deleted when both seats confirm, with the existing alarm as a fallback (for example 24 h). Option C: keep today's 7 days.
- **Q4. Unclaimed rooms (point 4, 3).** How long should a waiting room with no creator presence live? Recommended: 1 hour after the creator's last poll, then delete. Today it is 14 days.
- **Q5. Legacy lobby games.** The current `ensureLegacyGameRoom` (`online.js` ~L700) creates a room at revision 0 for a lobby game that already has moves, so the server has no history for it. Recommended: once S2-S4 land, stop creating new lobby-only live games and leave existing ones to expire.

## 4. Change sets (one step each, each with a changelog entry)

Status: S0 done (docs). S1 done (code, polling policy). S2+S3 done together (code, one change set; see CHANGELOG_ONLINE.md "Room S2+S3"). S4, S5 and S6 done (code; see CHANGELOG_ONLINE.md). S7 done (code). Conflict reconcile done (code; RESUMABLE_GAMES_PLAN §7; see CHANGELOG_ONLINE.md). S8 done (docs and manual-test rows j to n; see CHANGELOG_ONLINE.md). Manual cases still to run: b, c, d, k, n and the conflict freeze.

Rule for every step: `npm test` before and after; new client modules go in `public/index.html` and `NEW_MODULES`; strings in EN and FR (`locales/en.js`, `locales/fr.js`, and `public/assets/js/locales/`); layering tests green. Any Durable Object, alarm or wrangler change first reads the current Cloudflare docs (`AGENTS.md`).

**S0. Decisions and docs (no code).** Record Q1-Q5 answers in `docs/persistence-decisions.md`. Amend `RESUMABLE_GAMES_PLAN.md` §5.2 and §6.2 if Q1 is A. Add a changelog entry.
- Verify: `git diff --stat` shows docs only.
- Roll back: revert the docs commit.

**S1. Polling policy (points 8, 9 part).** In `net/game-rendezvous.js`: fixed 30 s interval while alone; no scheduled polls while connected; one immediate poll on `connectionLost`, then 30 s. Replaces `DEFAULT_DELAYS`.
- Tests: `tests/game-rendezvous.test.js` — alone polls every 30 s; connected stops polling; loss polls once at once; stop cancels timers.
- Verify: `npm test`; the online e2e still connects two peers.
- Roll back: restore `DEFAULT_DELAYS`.
- Trade-off: a joiner may wait up to 30 s before the creator sees the claim. Accepted by the spec. The joiner's side connects as soon as it has the creator's answer.

**S2. Public room created through the room (points 1, 2).** `online.js` public host branch uses `state.games.create` with an invite hash, the same as private, and enters the game at once. The waiting view is the same as for private. The lobby publishes a listing only (room id plus claim secret). Depends on Q2 and Q5.
- Tests: `tests/online-game.test.js` (host public enters game, white moves first); `tests/games.test.js` (create public room).
- Verify: `online-e2e` public host, then waiting view, then join.
- Roll back: restore the lobby `hostGame` branch.

**S3. Claim through the room (points 4, 5).** Public join from a listing calls the room `join` with the claim secret (not `mesh.requestGame`). A 409 `taken` reads as "already taken". The owner withdraws the listing when its poll sees `playing`.
- Tests: two joiners race for one room (one wins, one gets `taken`); owner gone and then claimed (joiner plays via server); listing withdrawn after claim.
- Verify: `online-e2e` public quick match and race.
- Roll back: restore `joinListing` for public listings.

**S4. Lobby is discovery only (point 9).** Remove the lobby channel path for live games: `#ownerGame` and `#join` no longer hand `channels` to `onGame`; game channels come only from `GameRendezvous`. Leaf mode (`setPlaying`/`setLeaf`) is removed.
- Tests: `tests/online-game.test.js` (no lobby channel is used for a live game); `tests/mesh-sim.test.js` (listing still works without game channels).
- Verify: `online-e2e` four peers, listing, quick match, moves.
- Roll back: restore `#ownerGame` / `#join` channel handoff.

**S5. Moves before the first handshake (points 3, 6; needs Q1 = A).** In a room with no completed handshake, `sendMove` pushes at once via `push`. After the first handshake, the normal peer-first path applies.
- Tests: `tests/move-outbox.test.js` (no handshake → push; after handshake → P2P only); `tests/resume.test.js`.
- Verify: `npm test`; manual row: creator plays first, joiner arrives later and sees the move.
- Roll back: remove the pre-handshake branch.

**S6. Cleanup at game end (point 10; needs Q3).** Client: after the result is shown and confirmed, remove the local record and its index entry (`store.remove`), and clear `#game=` (already done in `clearGameHash`). Server: add a confirmation op and delete the room when both seats confirm; keep the alarm fallback. Read the Cloudflare docs on Durable Object storage deletion and alarms first.
- Tests: `tests/games.test.js` (confirm op, delete after both confirm, alarm fallback); `tests/game-store.test.js` (remove after confirm).
- Verify: manual row: game ends, both browsers have no `checkers_game_v1_*` key; server returns 404 for the room afterwards.
- Roll back: restore `markOver` and the 7-day alarm.

**S7. Waiting-room expiry (Q4).** Server: a waiting invite with no joiner and no move expires 1 h after the creator's last poll (`WAITING_IDLE_MS` in `src/game-room.js`). Any move or a joiner returns the room to the normal retention. Read the Cloudflare docs on alarms first.
- Tests: `tests/games.test.js` (expiry moves with each creator poll; a moved or joined room keeps 14 days).
- Roll back: remove the waiting branch in `#expiresAt`, so waiting rooms use the 14-day retention again.

**S8. Docs and manual test.** `ONLINE_README.md`, `docs/online-manual-test.md` (rows for public claim, waiting view, pre-handshake move, game-end cleanup), `CHANGELOG_ONLINE.md`.

## 5. Tests

- Unit: `game-rendezvous`, `move-outbox`, `remote-opponent`, `resume`, `games`, `game-store`.
- Integration: `online-game` (two sides in one process, fake RTC), `online-e2e` (real Worker routes and real timers, four peers), `mesh-sim`.
- Manual (real browsers, two profiles): rows for public host and claim, waiting view, creator-first move then late joiner, disconnect and reconnect, game-end cleanup.
- Not verified by any test today: real TURN relay behaviour, and whether 30 s polling feels acceptable to users. Both need a manual check.

## 6. Risks

- **Claim race on a listing that is still visible after the claim.** The joiner gets `taken`; the UI already has `onlineGameTaken`. Expected, not a bug.
- **Creator leaves before anyone joins.** The room stays until Q4 expiry. A later joiner can claim it and play from the server state (point 3). The listing disappears when the creator's lobby link goes.
- **Latency of the 30 s poll.** A joiner who arrives while the creator is waiting may take up to 30 s to connect. This is the spec. If it proves too slow, the next option is a server-side wake-up, which needs a new design.
- **Two sources of truth during the switch (S2-S4).** Keep the legacy lobby game path working until Q5 is settled and S4 is done; the changelog must say which path a given room uses.

## 7. Done when

- Each of the ten points has a passing test or a recorded manual row.
- No game move or game signal uses the lobby mesh.
- Polling is 30 s while alone and zero while connected.
- A finished game leaves no local record or server room, as decided by Q3.
- `npm test` is green and every step has a changelog entry.
