# Persistence and resumable games decisions

Decisions confirmed by the owner (2026-12-06) for [RESUMABLE_GAMES_PLAN.md](../RESUMABLE_GAMES_PLAN.md) (Step G0).

## 1. Flexible server persistency and retention

- **Store-and-forward architecture:** P2P WebRTC data channels remain the fast path; a per-game SQLite-backed Durable Object (`GameRoom`) stores move logs, seat metadata, timestamps, and an encrypted signaling mailbox. **Peer chat is never stored on the server.**
- **Flexible sync policy (`serverSync`):**
  - Default is **`"on-failure"`** (push to Cloudflare on P2P send/ack failure, plus mandatory pushes on `pagehide`/leave, game over, and resume).
  - Configurable to **`"always"`** (write-behind of every move) or P2P-only fallback when offline or when the server is unreachable.
- **Flexible retention & timeouts:**
  - Server retention defaults to **14 days** after `updatedAt` (**7 days** after game over) via DO alarms, kept configurable.
  - `async` mode per-move timeout defaults to **3 days** (host-selectable: off, 1, 3, 7 days).
  - `live` mode disconnect notice appears after **60 s** with **"Leave and continue later"** as the primary action; server-enforced `claim-abandon` unlocks after **24 h** (configurable).

## 2. Local-storage checkpointing and merge-conflict resolution

- **Checkpoint first:** every validated move (local or received over P2P) is written synchronously to local storage (`checkers_game_v1_<gameId>`, index `checkers_game_index_v1`, and `checkers_last_game_v1`) **before** emitting bus events or sending on the network. Quota failures (`storage.set()` returning `false`) degrade with a warning rather than throwing.
- **Local `outbox`:** local moves made while offline or while P2P ack fails stay in `outbox` until acknowledged by the peer or accepted by the server.
- **Reconciliation / merge-conflict rules (local record `L` vs server record `S`):**
  - **Equal (`L.rev === S.rev` and matching notation):** continue seamlessly.
  - **Server ahead (`L.log` is a prefix of `S.log`):** fast-forward local state by replaying the missing tail; drop any `outbox` entries that no longer apply and show a notice.
  - **Local ahead (`S.log` is a prefix of `L.log`):** push missing steps (including MAC-authenticated relayed opponent steps); legacy opponent steps without a MAC remain local ("server behind").
  - **Diverged / merge conflict (prefixes differ, e.g., offline play on two devices):** **Server wins** by default—replace local state from `S`, drop conflicting `outbox` steps, and display a clear notice to the player.
  - **Server missing (404 / expired):** keep local checkpoint and continue in P2P-only mode (offering to re-create the room once both seats reconnect).
- **Same-device multi-tab conflict guard:** `checkers_game_lock_<id>` lease / `BroadcastChannel` (Step G14) opens a second tab read-only with a notice so two tabs do not race local storage.

## 3. URLs, identity, and privacy notice plan

- **Seat identity:** per-seat random `seatSecret` stored locally; each move carries `HMAC(seatSecret, gameId|rev|from|to)` so either player can relay the other's steps without forging them.
- **Address bar & resume links:** the URL bar stores `#game=<gameId>` (secret read from local storage) and is cleared on game over / Restart. Portable cross-device resume (`#game=<gameId>.<seatSecret>`) is an explicit **"Copy my resume link"** action with a warning.
- **Room-based invites:** `#join=<gameId>.<inviteSecret>` routes through `GameRoom` rather than mesh gossip, eliminating the `mesh.degree === 0` invite race.
- **Privacy notice updates (to be applied in Step G14):** update `README.md` (when `GameRoom` ships in G5/G14) and `onlinePrivacyNotice` in `locales/en.js` and `locales/fr.js` to state that game moves and seat names are stored on Cloudflare for up to 14 days (configurable) to support resume/async play, while peer chat remains P2P-only and unstored:
  - **EN (`onlinePrivacyNotice` append):** `"Game moves and your chosen name may be stored on Cloudflare for up to 14 days so you can resume or play asynchronously. Chat is not stored."`
  - **FR (`onlinePrivacyNotice` append):** `"Les coups de la partie et le prénom choisi peuvent être conservés sur Cloudflare jusqu'à 14 jours pour permettre la reprise ou le jeu asynchrone. Les conversations ne sont pas conservées."`
