# Checkpoint: peer-first saving and room protocol

Handoff note for a fresh session. Read this first, then `GAME_ROOM_PLAN.md` (plan, steps S0–S8) and the newest entries in `CHANGELOG_ONLINE.md`. Delete this file when the work is finished.

## Repo state

- Repo: `g:/projet/cloudflare/hello-ai` (git root is `g:/projet/cloudflare`). Branch `main`.
- Last user commit: `23baa55 step 1 to 4`. Nothing from this work is committed yet.
- Uncommitted (intended, not yet committed): `CHANGELOG_ONLINE.md`, `GAME_ROOM_PLAN.md`, `src/game-room.js`, `tests/games.test.js`, `tests/online-ui.test.js`. Plus the earlier G0 and room change sets, which the user has also not committed. Run `git status` before editing. Do not commit unless asked.
- `npm test`: 241 pass, 0 fail (last run). Known timing flake: `tests/mesh-sim.test.js` "80 peers form a connected, bounded-degree mesh…" can fail in a full parallel run. It passes on rerun and on its own.

## What is done

Target design: only the two browsers persist and sync by default (peer-first). The server is written only as a fallback. Drift is rejected, except the opponent's latest move. A player who loses connection on their turn pushes their own pending move.

- **Docs (S0 and G0 revision):** `docs/persistence-decisions.md`, `RESUMABLE_GAMES_PLAN.md`, `GAME_ROOM_PLAN.md`. `serverSync` default is `"peer-first"`.
- **A (code):** peer-first transport in `app/move-outbox.js` and `app/remote-opponent.js`. One resend at the 3 s ack deadline, then one server push.
- **B (code):** leave push carries only pending moves (`app/resume.js` `pendingPushSteps`, used by `online.js` `flushOnLeave`).
- **S1 (code):** polling policy in `net/game-rendezvous.js`. Fixed 30 s while alone (`DEFAULT_POLL_MS`), no polling while connected, immediate poll on `connectionLost()`.
- **S2+S3 (code, one change set):** public hosting and claim through the room. Listings carry `room` and `claim`. Mesh joins of room games are refused. Claims go through `claimRoomListing` → `joinRoomInvite`.
- **C (code):** reconnect ordering. A reconnecting player's tail stays in the outbox and goes to the peer over P2P. The server push is only a fallback. Receivers send `ack` (`app/remote-opponent.js`).
- **S5 (code):** moves before the first handshake. `src/game-room.js` `#push` no longer rejects `waiting`. The host can push its own move while the invite is open. `#event` still refuses `waiting`. Tests: `tests/games.test.js` (S5 case) and `tests/online-ui.test.js` (probe, now a real test).

## Owner decisions (Q1–Q5)

- Q1: push each move to the backend before the handshake.
- Q2: public listings stay in the lobby until claimed.
- Q3: delete the room after both seats confirm, with a 24 h alarm fallback. Not yet recorded in `docs/persistence-decisions.md` §4. Do this before S6.
- Q4: waiting rooms expire 1 h after the creator's last poll.
- Q5: stop creating lobby-only live games (S4).

## Open question

The owner's last message was "a". I read it as option (a), S5, which was the first option offered. The other option was (b) conflict reconcile. Confirm with the owner before starting the next step.

## Next steps

1. **S4:** stop creating lobby-only live games. Remove the lobby channel path (`#ownerGame`, `#join` in `net/node.js`), and remove the legacy mesh join path (`joinListing`, `requestGame`, `ensureLegacyGameRoom`). Check `tests/online-game.test.js` and `tests/mesh-sim.test.js` first. Ask before starting if the owner has not confirmed.
2. **Conflict reconcile (§12 row 10, `RESUMABLE_GAMES_PLAN.md` §7):**
   - `app/resume.js` `reconcile`: replace `use-server` and `dropOutbox: true` with a conflict action.
   - `app/game-session.js`: add `freeze(reason)`.
   - `ui/game-presenter.js`: add `game:frozen`.
   - `online.js` `applyRendezvousSnapshot` (~L960–1000): on a tail gap or an invalid move, freeze and show the conflict instead of only setting `onlineResumeDiverged`.
   - Locales: replace `onlineResumeDiverged` in `locales/en.js`, `locales/fr.js`, and `public/assets/js/locales/`.
   - Tests: `tests/resume.test.js` (~L30–88).
3. **S6:** cleanup at game end. Read the Cloudflare docs for DO storage deletion and alarms first. Record the Q3 fallback in `docs/persistence-decisions.md` §4 first.
4. **S8:** docs and manual test (`ONLINE_README.md`, `docs/online-manual-test.md`).

Each step needs: `npm test` before and after, a `CHANGELOG_ONLINE.md` entry (what changed, how to verify, how to roll back), and a status-line update in `GAME_ROOM_PLAN.md`.

## Rules and gotchas

- **Cloudflare docs first.** `AGENTS.md` requires retrieving current Cloudflare docs before any Durable Object, alarm, or wrangler work.
- **One step per change set.** Ask before crossing a step boundary.
- **New client modules** go in `public/index.html` and in `NEW_MODULES` in `scripts/apply-online-patch.mjs`.
- **Strings** go in both `locales/en.js` and `locales/fr.js`, and in `public/assets/js/locales/`.
- **Paths:** use `g:/projet/...` without a leading slash. A leading `/g:/...` caused ENOENT on edit. Net and rendezvous paths are relative to `public/assets/js/`.
- **Edit tool:** `edits` must be an array of `{oldText, newText}` objects.
- **Temp files:** put them under `C:/Users/woody/AppData/Local/Temp` and delete them when finished.
- **Test helpers:** `tests/helpers/worker-env.js` (`makeEnv`, `workerFetch`), `tests/helpers/fake-rtc.js`, `tests/helpers/channels.js`, and `tests/helpers.js` (`memoryBackend`, `manualScheduler`). In `tests/online-ui.test.js`, `until(cond, ms, label)` and `fakePanel(root)`. Rendezvous tests use `rendezvousOptions: { pollMs: 100 }`.
- **Old code history:** historical changelog entries are not rewritten. The G0 revision entry supersedes them.
