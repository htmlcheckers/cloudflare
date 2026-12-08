# Persistence and resumable games decisions

Decisions confirmed by the owner (2026-12-06) for [RESUMABLE_GAMES_PLAN.md](../RESUMABLE_GAMES_PLAN.md) (Step G0). Section 1 and section 2 were revised in the **peer-first protocol correction** (see `CHANGELOG_ONLINE.md`, "G0 revision").

## 1. Peer-first persistency and retention

- **Peer-first by default:** the two browsers are the only holders and synchronisers of a game. Each browser keeps the full log in local storage and syncs with the opponent directly over the P2P data channel. The server is **not** a routine sync target.
- **Server as mailbox, not as a copy:** Cloudflare receives a move only when it could not reach the opponent over P2P (see section 2). A per-game SQLite-backed Durable Object (`GameRoom`) stores that pending move, the room metadata (seat names, invite hash), timestamps, and an encrypted signaling mailbox. **Peer chat is never stored on the server.**
- **Sync policy (`serverSync`):**
  - Default is **`"peer-first"`**: no routine server writes. The server is written only for a pending move (section 2). The server is read when a game is opened or reconnected, and while the P2P link is down (capped polling, to pick up moves the opponent pushed).
  - Opt-in **`"always"`** (write-behind of every move) for measurement only. It is not enabled by default.
- **Game over is not pushed.** Both browsers derive the result from the same log, so no terminal write is needed.
- **Flexible retention & timeouts:**
  - Server retention defaults to **14 days** after `updatedAt` (**7 days** after game over) via DO alarms, kept configurable. Once a seat confirms a finished game (Q3), the room expires **24 h** after the first confirmation instead.
  - `async` mode per-move timeout defaults to **3 days** (host-selectable: off, 1, 3, 7 days).
  - `live` mode disconnect notice appears after **60 s** with **"Leave and continue later"** as the primary action; server-enforced `claim-abandon` unlocks after **24 h** (configurable).

## 2. Local checkpoints, drift policy and reconnection

- **Checkpoint first:** every validated move (local or received over P2P) is written synchronously to local storage (`checkers_game_v1_<gameId>`, index `checkers_game_index_v1`, and `checkers_last_game_v1`) **before** emitting bus events or sending on the network. Quota failures (`storage.set()` returning `false`) degrade with a warning rather than throwing.
- **Pending move (`outbox`):** a local move that the opponent has not acknowledged over P2P. It stays in `outbox` until the peer acknowledges it or the server accepts it.
- **When a push is allowed:** (a) **before the room's first handshake** (no channel has ever opened), every move is pushed at once, because there is no channel yet (decision Q1, `GAME_ROOM_PLAN.md` step S5); (b) after the first handshake, only when the player to move has a pending move and P2P cannot deliver it (channel closed, send error, or no ack after one P2P resend). Each push carries the complete local log with any available MACs. The server replaces its snapshot regardless of revision and replays legal moves; clients compare logs and MACs and detect divergence.
- **When the server copy is removed:** after both seats confirm that they have the same revision, the server clears the saved log but retains room metadata and credentials. Each browser already has its own persisted game record.
- **Drift policy (local record `L` vs server record `S`, or vs the peer's record `P`):**
  - Definitions: the *common prefix* is the longest run of steps present at the start of both logs; the *tail* is what follows it.
  - **Equal:** both tails are empty (same `rev` and notation). Continue seamlessly.
  - **Accepted drift, opponent's last move:** the only tolerated difference is one turn of the opponent's seat that the local side does not have yet (for example, the opponent moved while this player was away or was offline). Fast-forward, highlight the move, and notify the player.
  - **Pending own move:** the local tail is the player's own pending turn and the other side lacks it. Deliver it (P2P first, else push). It is approved and removed from `outbox` only when the peer acknowledges it or the server returns 200.
  - **Conflict:** any other difference, for example two different turns on the same position (offline play on two devices), two turns missing, or the same `rev` with different notation or MACs. **Show an error on screen and freeze the game on that device.** Neither side overwrites the other. Rejecting the last move(s) is a later fix (open decision, see the plan §12).
  - **Server missing (404 / expired):** keep the local checkpoint and continue in P2P-only mode.

## 4. Room lifecycle decisions (`GAME_ROOM_PLAN.md`)

Decided by the owner for the room work in `GAME_ROOM_PLAN.md`. Each item is implemented in its own step.

- **Q1 Moves before the first handshake:** pushed to the server one by one (see section 2). Can be deferred later if it proves too complex.
- **Q2 Public listings:** stay in the lobby mesh until the game is claimed. A room pushed to the server while unclaimed is an edge case, to be handled later.
- **Q3 Cleanup at game end:** each browser deletes its local record, and the server deletes the room, only after both players confirm the result. A server alarm is the fallback if one confirmation never arrives.
  - **Implementation (S6):** when the game ends, each browser calls `POST /api/games/:id/confirm` with its seat proof. The server deletes the room (`deleteAll()` plus `deleteAlarm()`) when both seats have confirmed. A browser deletes its local record when the response says the peer confirmed, or after **60 s** if the peer never does.
  - **Fallback:** if only one seat confirms on a finished room, the room expires **24 h** after that first confirmation (the alarm is set to that time). A confirm on a room still in play does not shorten its retention.
- **Q4 Unclaimed rooms:** a waiting invite with no joiner and no move is deleted after **1 hour** without a creator poll. A room that has a move or a joiner keeps the normal retention (14 days active).
  - **Implementation (S7):** `src/game-room.js` `#expiresAt` (`WAITING_IDLE_MS`). Each creator poll (`sync`) moves the deadline forward.
- **Q5 Legacy lobby games:** once the room path is in place, no new lobby-only live games are created. Existing ones expire.
- **Same-device multi-tab conflict guard:** `checkers_game_lock_<id>` lease / `BroadcastChannel` (Step G14) opens a second tab read-only with a notice so two tabs do not race local storage.

## 3. URLs, identity, and privacy notice plan

- **Seat identity:** per-seat random `seatSecret` stored locally; each move carries `HMAC(seatSecret, gameId|rev|from|to)` so either player can relay the other's most recent turn without forging it.
- **Address bar & resume links:** the URL bar stores `#game=<gameId>` (secret read from local storage) and is cleared on game over / Restart. Portable cross-device resume (`#game=<gameId>.<seatSecret>`) is an explicit **"Copy my resume link"** action with a warning.
- **Room-based invites:** `#join=<gameId>.<inviteSecret>` routes through `GameRoom` rather than mesh gossip, eliminating the `mesh.degree === 0` invite race.
- **Privacy notice updates (to be applied in Step G14):** update `README.md` (when `GameRoom` ships in G5/G14) and `onlinePrivacyNotice` in `locales/en.js` and `locales/fr.js` to state that pending game moves that could not reach the opponent, and your chosen name, may be stored on Cloudflare for up to 14 days (configurable) to support resume and async play, while peer chat remains P2P-only and unstored:
  - **EN (`onlinePrivacyNotice` append):** `"Moves that could not reach your opponent, and your chosen name, may be stored on Cloudflare for up to 14 days so you can resume or play asynchronously. Chat is not stored."`
  - **FR (`onlinePrivacyNotice` append):** `"Les coups qui n'ont pas pu parvenir à votre adversaire, et le prénom choisi, peuvent être conservés sur Cloudflare jusqu'à 14 jours pour permettre la reprise ou le jeu asynchrone. Les conversations ne sont pas conservées."`
