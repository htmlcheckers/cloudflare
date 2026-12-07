# Resumable and asynchronous online games: plan

Audience: an AI coding agent (or a human) working in the `hello-ai` repo.
Scope: online play (`public/assets/js/net/*`, `online.js`, `app/game-session.js`, `app/remote-opponent.js`, `ui/lobby-view.js`, `ui/opponent-bar.js`, `src/online.js`) plus one new Durable Object.
Follows the working rules of `MULTIPLAYER_IMPROVEMENT_PLAN.md` (section 0): one step per change set, add every new client module to `public/index.html` **and** `NEW_MODULES` in `scripts/apply-online-patch.mjs`, strings in both `locales/en.js` and `locales/fr.js`, layering tests stay green, changelog entry per step, and **retrieve current Cloudflare docs before any Durable Object / alarm / wrangler work** (`AGENTS.md`).

---

> **Revision (peer-first protocol correction; see `CHANGELOG_ONLINE.md`, "G0 revision").** Persistence is peer-to-peer by default: only the two browsers hold and sync the game. Cloudflare is written only for a pending move that P2P could not deliver (§5.2, §6.2). Drift is rejected or flagged, except the opponent's most recent turn (§7). §3, §5.2, §5.3, §6.2, §6.3, §7, §8.2 and §12 were changed. The code still implements the previous policy until the follow-up steps (G7, G8 and G14 alignment).

---

## 1. Goals (your six requirements)

| # | Requirement | Where it is covered |
|---|---|---|
| 1 | A URL points to the game and where to continue; also persisted in local storage | §4.4, §6.1, step G4 |
| 2 | Opponent disconnected: the mover keeps the move on this device; only the pending turn (plus the opponent's latest turn if the server lacks it) is pushed to Cloudflare | §5.2, §6.2, steps G5 to G7 |
| 3 | Player disconnected: show it, keep moves in a "to be applied" local queue, deliver and approve on reconnection | §6.3, steps G7, G11 |
| 4 | Lobby continue: list open games (from local storage), resume, fetch state and last move from Cloudflare and compare | §6.4, §7, steps G8, G12 |
| 5 | Checkpoint: every move updates local storage first | §5.1, step G3 |
| 6 | Link opens the game where it was; fix the invite-link race and loading time | §8, steps G9, G10 |

Design stance: **the game is held and synchronised by the two browsers.** P2P WebRTC is the only routine path. Cloudflare is a small mailbox for a pending move that could not reach the opponent, and a witness used to check state on reconnection. A player can move while the opponent is away; the move is pushed only if P2P cannot deliver it, and the opponent sees it when they come back (or on their next poll).

---

## 2. What is wrong today (verified in the code)

1. **No game persistence at all.** `GameSession` lives in memory; `RemoteOpponent` ends in "Claim the win" after 60 s (`graceMs`). Reload or "Restart" calls `location.reload()` and the game is gone.
2. **Identity is ephemeral.** `OnlineNode.start()` creates new ECDSA/ECDH keys and a 24 h certificate on every page load, so the peer id changes after a reload. Nothing can say "this is seat White of game X" after a refresh.
3. **Rendezvous only through the mesh.** Joining a game needs the mesh gossip (`Mesh.sendSignal` routes to random neighbours with a TTL). A freshly loaded tab has no links yet.
4. **Invite-link race (requirement 6).** Sequence today:
   - `app.js` sees `#join=` and calls `online.open()`; `ensureNode()` returns after `node.start()`, but `#bootstrap()` does **not** wait for the greeter links (`answer(...).then(...)` is fire and forget).
   - `joinInvite()` then runs with `mesh.degree === 0`; `Mesh.#route()` finds no targets, `sendSignal` throws `no-route`, and the UI reports "That game is no longer available" even though the game is fine.
   - `open()` has already set `locationRef.hash = ""`, so a reload cannot retry.
   - Other causes: `ensureNode()` returns a node that is still starting when called twice (`state.node` is set before `await node.start()`); the invite carries the host certificate, which expires after 24 h (`verifyCert` returns null, mapped to "game no longer available"); a hidden host tab is stopped after 120 s (`hiddenLeaveMs`) and a waiting host is withdrawn after 10 min; a routed signal reaches the owner only probabilistically (2 random neighbours per hop, resent every 3.5 s, 12 s timeout).
5. **Disconnect detection cannot tell who is offline.** `RemoteOpponent.#lose()` fires `disconnected` whether the opponent or the local player lost the network, and the claim-win countdown runs in both cases.
6. **No delivery guarantee.** `channel.send()` does not throw on a half-dead channel; there is no acknowledgement of a move, so a "sent" move may never have arrived.
7. **`GameSession` cannot start from a position.** `start()` always uses `GameState.initial()`; `#applyMove` is private and mixes rule logic (keep-turn detection) with events and timers.

---

## 3. Architecture

```mermaid
flowchart LR
  subgraph Browser A
    SA[GameSession] --> CA[(Local game store<br/>localStorage)]
    SA --> TA[Move transport<br/>ack + outbox]
  end
  subgraph Browser B
    SB[GameSession] --> CB[(Local game store)]
    SB --> TB[Move transport]
  end
  TA <-->|WebRTC game channel: live path| TB
  TA -->|HTTPS push / sync: fallback and resume| R
  TB -->|HTTPS push / sync| R
  R[GameRoom Durable Object<br/>one per game: moves, seats,<br/>presence, signal mailbox] 
  W[Worker /api/games/*] --> R
```

Source of truth rules:

- **Moves are an append-only log** `[[from, to], ...]`; the position is always `replay(log)` (`rev` = log length = `GameState.revision`).
- **Local store** is the first write (checkpoint). **The peers are the source of truth**: each browser holds the full log.
- **Server** is a mailbox for a pending turn and a witness on reconnection. It does not overrule a conflict; conflicts are shown to the players (§7).
- **P2P** is the only routine path. The server carries a move only when P2P cannot deliver it (§6.2).

### Decisions this plan makes (change them in G0 if you disagree)

| Topic | Decision | Why |
|---|---|---|
| Server storage | **SQLite-backed Durable Object `GameRoom`, one per game id**, with an alarm for expiry | Single-threaded compare-and-set on `rev`; KV is eventually consistent and unsuitable |
| Server sees moves? | **Only pending moves** that P2P could not deliver (and the opponent's latest turn when the server lacks it); room metadata (names, timestamps) at creation; **never chat**. Retention 14 days after the last activity | Peer-first: the server is not a copy of the game. Async and cross-device resume still work for the pending move. README and privacy notice must change |
| Server validates moves? | **Yes**, using the same pure rules code as the client | Stops forged state; no new rules code |
| Persistence mode | `serverSync = "peer-first"` (default): no routine server writes; the server is written only for a pending move P2P cannot deliver, and read on open, reconnect, and while P2P is down. Opt-in `"always"` (write-behind) for measurement only. Retention TTL (default 14 days / 7 days post-finish) is configurable | Keeps the two browsers as the only holders of the game |
| Seat identity | Random per-seat **seat secret** created at game start, stored in localStorage; the server keeps it | Survives reloads, independent of the 24 h ephemeral identity |
| Step authenticity | Each move carries `mac = HMAC(seatSecret, gameId\|rev\|from\|to)`; either player may relay the other's steps and the server verifies the MAC | Needed so "persist current state" can include the opponent's moves without letting the uploader forge them |
| Rendezvous after resume | **Through the GameRoom (HTTP polling)**, not the mesh. White always offers, Black answers | Removes mesh warm-up and the invite race; no WebSocket (repo test forbids it) |
| Game modes | `live` (today: ~60 s grace) and `async` (per-move limit, default 3 days) | Abandon-after-60-s contradicts resumability |

---

## 4. Data model

### 4.1 Local storage (client, namespaced, schema-versioned)

Use `services/storage.js` (`createStorage`). Its `set()` returns `false` instead of throwing, so **check the return value** and fall back to a smaller record or a warning.

`checkers_game_v1_<gameId>`:

```json
{
  "v": 1,
  "id": "gameId",
  "mode": "live | async",
  "ruleset": "british",
  "myColor": "white",
  "myName": "Ann",
  "opponentName": "Bob",
  "seatSecret": "…",                // mine only; never sent over P2P
  "log": [[40, 33], [21, 28]],      // every applied step
  "macs": ["…", "…"],               // one per step; empty string if unknown
  "rev": 2,
  "notation": "w bbbbbbbbbbbb/…",   // compared with the server/peer
  "outbox": [{ "rev": 3, "from": 17, "to": 24, "mac": "…", "at": 1760000000000 }],
  "serverRev": 2,                   // last revision the server confirmed
  "status": "playing | over",
  "result": { "winnerColor": "white", "reason": "resign" },
  "createdAt": 0,
  "updatedAt": 0
}
```

`checkers_game_index_v1`: `[{ id, opponentName, ruleset, myColor, status, myTurn, updatedAt }]`, newest first, capped at 20; entries older than 30 days or finished older than 7 days are pruned. `checkers_last_game_v1`: the last game id (requirement 1).

`outbox` = moves already applied to the local board but not yet delivered (not acked by the peer and not accepted by the server). This is the "to be applied" queue of requirement 3.

### 4.2 Server record (inside the `GameRoom` DO)

```json
{
  "v": 1, "id": "gameId", "mode": "async", "ruleset": "british",
  "status": "waiting | playing | over",
  "seats": {
    "white": { "name": "Ann", "secret": "…", "lastSeenAt": 0, "cert": "…" },
    "black": { "name": "Bob", "secret": "…", "lastSeenAt": 0, "cert": "…" }
  },
  "invite": { "secretHash": "…" },          // only while a seat is still open
  "rev": 2, "notation": "…", "turn": "black",
  "log": [[40, 33], [21, 28]], "macs": ["…", "…"],
  "result": null,
  "moveTimeoutMs": 259200000, "lastMoveAt": 0,
  "mailbox": [{ "n": 1, "to": "black", "enc": "…", "at": 0 }],
  "updatedAt": 0
}
```

Limits: log ≤ 1000 steps, record < 64 KB, mailbox ≤ 20 entries with a 2 min TTL, alarm deletes the record 14 days after `updatedAt` (7 days after the game ended).

### 4.3 Identifiers

- `gameId`: 16 random bytes, base64url (≥ 96 bits, unguessable; also the DO name).
- `seatSecret`: 24 random bytes (`suite.randomId(24)`).
- Invite secret (for games created before an opponent is known): 16 random bytes; the server stores only its hash.

### 4.4 URLs (requirement 1)

| URL | Meaning |
|---|---|
| `#game=<gameId>` | Set with `history.replaceState` as soon as a game starts. Works in the same browser (secret comes from local storage). Safe to see on screen. |
| `#game=<gameId>.<seatSecret>` | **Portable resume link**, produced by a "Copy my resume link" action with a warning ("anyone with this link can play your side"). Used to continue on another device. |
| `#join=<gameId>.<inviteSecret>` | New invite format (room based, §8). The old `#join=<cert>~<id>~<secret>` stays accepted for 24 h. |

Hash routing is deliberate: it needs no SPA fallback in the Worker and the id is not sent in HTTP navigation. When the game ends, the hash is removed so "Restart" (`location.reload()`) does not reopen a finished game.

---

## 5. Protocol and server API

### 5.1 Local move pipeline (requirement 5: checkpoint first)

For every applied step, in this exact order, synchronously:

1. Engine validates the move (unchanged).
2. **Checkpoint**: write the local record (`log`, `macs`, `rev`, `notation`, `outbox` for own steps) and the index entry. This happens **before** `opponent.onLocalMove`, before `bus.emit`, before any network call. Implemented as a `checkpoint` port on `GameSession`, called inside `#applyMove` right after `state.applyMove`.
3. Emit events / render.
4. Send (P2P, else server).

Opponent steps received over P2P are checkpointed **before** the `ack` is sent. `pagehide` / `visibilitychange=hidden` flush any dirty record. If the local player has a pending move that P2P has not delivered, it is pushed with `keepalive` (§6.2); nothing else is pushed on leave.

### 5.2 Delivery with acknowledgement and fallback (requirement 2)

```mermaid
sequenceDiagram
  participant A as Player A (mover)
  participant L as Local store
  participant B as Player B (P2P)
  participant R as GameRoom
  A->>L: checkpoint(step, rev, mac)
  A->>B: move{rev, from, to, mac, n?}
  alt ack{rev} within 3 s
    B-->>A: ack
    Note over A: outbox entry cleared (no server write)
  else channel closed, send error, or no ack after one P2P resend
    Note over A: move stays in outbox, UI: "Bob is not connected, your move is saved"
    A->>R: POST /push {baseRev, steps: [Bob's latest turn if missing, own pending turn]}
    R-->>A: 200 {rev, notation} or 409 {rev, tail}
    Note over A: 200 approves: outbox cleared. 409: verify with §7
  end
```

- New P2P message `ack {rev}`; `move` gains optional `m` (mac). Because `parseGameMessage` returns `null` for unknown types and `RemoteOpponent` then aborts with `bad-message`, **bump `PROTOCOL_VERSION` to 2**, advertise `caps: ["ack","resume"]` in `hello`, send `ack` only when the peer advertised it, and make unknown message types ignorable instead of fatal. Document the rolling-deploy behaviour in the changelog.
- `push` carries **only** the opponent's most recent turn (if the server lacks it, with its MAC) followed by the sender's own pending turn. It never carries older history: the server already has, or can fetch, the rest of the log.
- The pushed state is the replayed log; the server returns `rev` and `notation` so the client can verify.
- Retries: exponential backoff 2 s, 5 s, 15 s, 30 s, then every 60 s while the page is visible; retries are idempotent (§5.3). If the push also fails, the step stays in `outbox` (requirement 3).

### 5.3 Server API (`src/games.js`, routes under `/api/games`)

All routes need the existing **session Bearer token** (rate limiting, Turnstile) **and** proof of seat in the body (`seat`: `"white"|"black"`, `secret`). The session token may be new (expired after 1 h); the seat secret is what identifies the player.

| Route | Purpose | Result |
|---|---|---|
| `POST /api/games` | Create a game. Match creation: `{ id, ruleset, mode, seats: {white:{name,secret}, black:{name,secret}} }`. Invite creation: one seat plus `inviteSecretHash`, status `waiting`. Idempotent by `id`. | `{ id }` |
| `POST /api/games/:id/join` | Take the open seat with the invite secret; first caller wins, second gets 409 `taken` (replaces today's lobby "taken" race). | `{ seat, game }` |
| `POST /api/games/:id/push` | Append steps `{baseRev, steps:[{from,to,mac}]}`, shaped as in §5.2 (opponent's latest turn if missing, then the sender's own pending turn). Accepted only when `baseRev` equals the server's `rev`; the server validates each step with the engine, checks the MAC with the mover seat's secret, updates `rev`, `notation`, `turn`, `lastMoveAt`. Steps already present (same rev, from, to, mac) are accepted silently (idempotent). Any other shape is a conflict. | `200 {rev, notation, status}`; `409 {rev, tail}` if `baseRev` is behind or ahead; `422 {rejectedAt, error}` |
| `POST /api/games/:id/sync` | Poll and heartbeat: `{ haveRev, presence?:{cert}, signalSince }`. Updates `lastSeenAt`. | `{ rev, tail (steps after haveRev), status, result, peer:{lastSeenAt, cert?}, signals[] }` |
| `POST /api/games/:id/signal` | Store an encrypted SDP signal for the other seat (same ECDH/AES-GCM suite as the mesh; the server cannot read it). | `{ n }` |
| `POST /api/games/:id/event` | `resign`, `draw-offer/accept/decline`, `claim-abandon`. The server decides `claim-abandon` from `lastSeenAt`/`lastMoveAt`, never from the client's clock. | `{status, result}` |
| `POST /api/games/summary` | Up to 10 `{id, seat, secret}`; returns `{id, rev, turn, status, result, peerLastSeenAt}` each, for the lobby list. | array |

Rate limits (suggested, via the existing `limited()` helper): `games` 60/min/IP, `sync` 30/min/IP, `summary` 10/min/IP. Body limit 48 KB (existing `MAX_BODY`). Errors never include secrets.

### 5.4 Shared pure rules code

`core/replay.js` (new, no DOM, usable from the Worker like `src/online.js` already imports from `public/`):

- `applyStep(engine, state, {from, to})` returns `{ valid, captures, keepTurn, promoted }` and applies it. This is the logic now buried in `GameSession.#applyMove` (provisional apply plus `getCaptureOptions`).
- `evaluateOutcome(engine, state)` returns the winner/reason for "no pieces / no legal moves".
- `replay(ruleset, log)` returns `{ state, captured, history }`.

`GameSession` and `GameRoom` both call these, so client and server cannot disagree. A test replays thousands of random games through `GameSession` and through `replay()` and asserts identical notation and outcome.

---

## 6. Flows

### 6.1 Starting a game and the URL (requirement 1)

1. P2P game channels open (existing `onGame`). The `hello` exchange now also carries each side's `seatSecret` **hash** (not the secret) so each side can authenticate the other's later server calls.
2. Host (the side with the listing) generates `gameId` and calls `POST /api/games` with both seats. The guest's secret is sent to the server **by the guest** in its first `sync` (`secret` proves ownership; the server stores it on first sight and compares the hash from `hello`). This keeps each raw secret on its owner's device.
3. Both sides create the local record, add it to the index, set `checkers_last_game_v1`, and `history.replaceState(null, "", "#game=" + gameId)`.
4. If the server call fails, the game still starts (P2P only); creation is retried in the background (safe default).

### 6.2 Opponent disconnected (requirement 2)

1. Mover applies the move: checkpoint, then send over P2P with `ack` tracking. Nothing is written to the server.
2. `ack` within 3 s: the move is delivered; it leaves `outbox`. No server write.
0. Before the room's first handshake (no channel has ever opened), each move is pushed at once instead (decision Q1; `GAME_ROOM_PLAN.md` S5). After the first handshake, steps 1 to 5 apply.
3. No `ack` after 3 s, the channel is not `open`, or `send` throws: resend once over P2P. If there is still no `ack`, the move stays in `outbox` and the mover **pushes only that pending turn** (with the opponent's latest turn if the server lacks it, §5.2). UI notice in the opponent bar: "Bob is not connected. Your move is saved; Bob will see it when they come back." (`onlineOpponentAwayMoveSaved`).
4. Once the push is accepted (200), the move counts as approved and the game may continue. The opponent may now play even though the mover is gone: when Bob's device reads the server state (poll or resume), it applies the mover's turn as accepted drift (§7) and plays its own turn. Bob's own turn is then delivered the same way (P2P first, else push).
5. The game runs in **async mode** while a side is away: the board stays interactive on the player's turn, and the room is polled with backoff while the tab is visible (5 s growing to 30 s; 60 s when hidden). Polling reads the server; it does not write to it.
6. When Bob returns (by URL or lobby), he reconciles (§7) and sees the move highlighted via `LastMoveView`.
7. Leaving the page during a live game: `pagehide` pushes only the local player's undelivered own move, with `fetch(..., { keepalive: true })`, and only when P2P has not delivered it. Nothing else is pushed on leave.
8. Game over is not pushed: both browsers derive the result from the same log (§7).

### 6.3 Player disconnected (requirement 3)

Detection (new `app/connectivity.js`, pure with injected clock/events):

- `self-offline` when `navigator.onLine === false`, or two consecutive Worker requests failed while the browser still reports online.
- `opponent-away` when the Worker is reachable but the P2P channel is down or silent (today's `disconnected`).
- The two states are mutually exclusive; self-offline wins.

Behaviour:

- Opponent bar and a banner show **"You are offline. Moves you make are saved on this device and sent when you reconnect."** (`onlineYouAreOffline`). The existing claim-win countdown is **paused** while self-offline (today it would run).
- If it is the player's turn, they can still move. The move is validated locally, applied, checkpointed, and appended to `outbox`. The last move is marked "pending" in the UI (`onlineMovePending`).
- Reconnection (`online` event, successful request, or visibility change): `resumeSync()` (replaces `flushOutbox()`, which must no longer push before it reads):
  1. `sync` the server state, and reconnect the P2P link through the room rendezvous (§8.2). Both browsers do this.
  2. Verify the server state against local storage with the rules of §7. A pending own move that the server already holds is approved and leaves `outbox`. An opponent turn that is missing locally is accepted drift and is applied. Any other difference is a conflict: show the error on screen and freeze the game (§7); nothing is overwritten.
  3. Deliver the remaining own pending turn over P2P (the peer's `hello` repeats the §7 check). The `ack` approves it.
  4. Only if the P2P rendezvous fails and the pending turn is still in `outbox`: `push` it (§5.2, with the opponent's latest turn if missing). A 200 approves it; the outbox entry is cleared only then.
- Page closed while offline: the pending move is in the local record, so the next resume repeats steps 1 to 4.
- Self-offline while it is the *opponent's* turn: nothing to queue; on reconnection step 1 brings the missed turn.

### 6.4 Lobby continue (requirement 4)

- New lobby section **My games** (and a **Continue** button on the main menu for the last game). Rows come from the local index: opponent name, ruleset badge, my colour, "Your turn" / "Waiting for Bob" / result, last activity, **Resume** and **Remove**.
- On open, refresh up to 10 active games in the background with `POST /api/games/summary`; update the turn badge and "opponent last seen". Offline: show the local data and a "last updated" hint.
- **Resume** runs the reconciliation of §7. The board appears **immediately from the local checkpoint**, with moves locked and a status line, while the server and the peer are contacted; it unlocks when reconciliation ends (or after a 5 s timeout, in which case the player may move and the move goes to the outbox).
- A finished game shows the result and can be removed.

---

## 7. Reconciliation on resume (requirements 4 and 5)

Inputs: local record `L` (`rev`, `log`, `outbox`), server state `S` (`rev`, `log`, `status`) obtained with `sync`/`summary`, and later the peer's `hello{rev, notation}`.

Definitions: the *common prefix* of two logs is the longest run of steps present at the start of both (same from, to and MAC). The *tail* is what follows the common prefix. A player's own turn is the turn of their seat; the opponent's turn is the other seat's.

| Case | Detection | Action |
|---|---|---|
| Same | Both tails empty (same `rev` and notation) | Continue. |
| Accepted drift (opponent's latest turn) | The only difference is one turn of the opponent's seat that the local side lacks | Fast-forward: replay the turn through the engine; highlight the last move; "Bob moved while you were away". This is the only drift that is accepted. |
| Own pending turn | The local tail is the player's own pending turn, and the server or peer lacks it | Deliver it: P2P first, else `push`. Approved on `ack` or 200; the outbox entry is then removed. |
| Opponent turn not on server | The server lacks the opponent's latest turn that the local side holds, and a MAC is present | Include it in the next push (relay, §5.2). A step without a MAC (from before this feature) cannot be pushed: keep the local state, mark the game "server behind". |
| Conflict | Any other difference: two turns of one seat that do not match (for example, offline play on two devices), more than one turn missing, or the same `rev` with different notation or MACs | **Show an error on screen and freeze the game on this device.** Neither side overwrites the other, and nothing is pushed. Rejecting the last move(s) so both sides agree is a later fix (§12). |
| Game over on server | `S.status === "over"` and the logs agree (prefix rule) | Show the result, mark local `over`, remove the hash. If the logs disagree, it is a conflict. |
| Server has no record, local exists | 404 (expired or never created) | Play on in P2P-only mode; offer to re-create the room when both seats are known (only possible while connected to the peer). |
| No local record, server has one | resume URL on a new device | Build the local record from `S` (requires the portable link secret). |
| Neither | | "Game not found or expired." |

Then the P2P `hello` exchange repeats the same comparison between the two peers (`rev` + `notation`); the lower side asks `sync-request {fromRev}`, the other replies with `steps`; engine validation plus the rules above apply. A mismatch that is not accepted drift is a conflict: the error is shown on both devices, and the board stays frozen. There is no "use the server version" overwrite.

Opponent-away deadlines (async mode) are decided only by the server (§5.3 `claim-abandon`).

---

## 8. Invite links and the loading race (requirement 6)

### 8.1 Root causes and fixes

| # | Race / problem | Fix |
|---|---|---|
| R1 | `ensureNode()` returns a node that is still starting (concurrent calls) | Memoise the start promise (`state.starting`); `ensureNode()` resolves only when the node is started; add `node.whenReady({ minLinks, timeoutMs })`. |
| R2 | Join before the mesh has any link (`no-route`) shown as "game no longer available" | **Invites no longer use the mesh** (R4 fix). Public-listing joins wait for `whenReady({minLinks:1, timeoutMs:15000})`, then retry `requestGame` with backoff (1 s, 2 s, 4 s) for up to ~30 s. |
| R3 | Hash cleared before the join succeeds | Keep the hash until a **terminal** result (success, `closed`, `forbidden`, `expired`). Keep a copy in `sessionStorage` (`pendingInvite`). Transient errors (`no-route`, `timeout`, network) never clear it and trigger an automatic retry plus a visible "Try again" button. |
| R4 | Invite embeds a 24 h host certificate; routed signalling is probabilistic | **Room-based invites**: the host creates a `waiting` room (`POST /api/games` with `inviteSecretHash`) and the link is `#join=<gameId>.<inviteSecret>`. The guest calls `POST /join`, receives a seat, and both meet through the room (§8.2). Works when the host tab is in the background, offline, or even closed. |
| R5 | Host tab hidden for 120 s is stopped; waiting host withdrawn after 10 min | For room invites the room persists (TTL 14 days) and the host resumes through My games. The 10 min limit applies only to public mesh listings. |
| R6 | Two guests race for one invite | `join` is a compare-and-set in the DO: one 200, the other 409 `taken`. |
| R7 | `session.configure({opponent})` throws if a game is already playing | `online.resume()/join` refuse with a clear message when `session.status === "playing"` (or ask to leave the current game first). |
| R8 | Glare when both sides offer at once | Deterministic roles: **White offers, Black answers**; signals are deduplicated by `n` and `cid`. |

### 8.2 Rendezvous through the room (used by resume and by invites)

1. Each side calls `client.session()` and `client.keys()`; it does **not** start the mesh (`OnlineNode`), which removes most of the warm-up time.
2. `sync` with `presence: { cert }` (the same server-signed certificate; the other side verifies it with the existing `suite.verifyCert`).
3. When the peer's `cert` is present and `peer.lastSeenAt` is fresh, **White** creates `gameConnector.offer(peerId)`, encrypts the SDP with `suite.sharedKey` (existing end-to-end scheme) and `POST /signal`.
4. Black's next `sync` returns the signal; it calls `gameConnector.answer(...)`, posts its answer back, and both call `finish` as in the mesh flow. Result: the same `{ game, chat }` channels, so `startGame(...)` is reused.
5. If the peer is absent, stay in `waiting-opponent` with the async rules (poll with backoff). A move is pushed to the server only under §6.2 (the pending turn that P2P could not deliver); the opponent reads it from the server when they poll or resume.

### 8.3 Loading experience

A single state machine drives the lobby/join/resume screen and `aria-live` text:

`reading-link → loading-local → signing-in → syncing-server → connecting-peer → playing`
with side exits `waiting-opponent` (async), `offline`, `not-found`, `finished`, `taken`, `failed` (Retry).

- Board and last move render as soon as `loading-local` ends (no spinner-only screen).
- Each phase has its own string (EN/FR) and a timeout; `Cancel` always available; the invite hash is only cleared on a terminal state.
- The Turnstile token (when enabled) is requested lazily at `signing-in`.

---

## 9. Abandon, timers and game modes

- `live` games keep today's feel: 60 s after a P2P loss show "Bob seems disconnected", but the primary button becomes **"Leave and continue later"** (keeps the game); **Claim the win** appears only after the server-side `abandonAfterMs` (default 24 h, configurable) via `POST /event {claim-abandon}`.
- `async` games have a per-move limit chosen by the host (off, 1, 3, 7 days; default 3). On expiry the waiting side may claim; the server checks `lastMoveAt`.
- A resigned/over game is terminal; rematch creates a **new** `gameId` (colours swap as today) linked by `previousGameId`.
- Draw handling beyond offer/accept is blocked on plan item E1 (draw rules); without E1 the 1000-step log cap ends such a game as a draw with reason `limit`.

---

## 10. Steps (one change set each)

Format as in the existing plan. Every step: run `npm test` before and after, add a `CHANGELOG_ONLINE.md` entry, keep the safe default (if the feature fails, behave as today).

### G0. Decisions and docs (no code)
**Status: [DONE]** (2026-12-06; recorded in `docs/persistence-decisions.md`)
- **Files:** `docs/persistence-decisions.md`, `RESUMABLE_GAMES_PLAN.md`, `README.md`, `ONLINE_README.md`.
- **Do:** record the decisions of §3 and the open questions of §12 (including flexible persistency and local-storage merge-conflict handling); update the README architecture note and the privacy strings plan (applied in G14).
- **Done when:** owner confirmed the defaults. **Rollback:** revert.

### G1. Pure replay core
- **Files:** `core/replay.js` (new), `app/game-session.js`, `public/index.html`, `scripts/apply-online-patch.mjs`, `tests/replay.test.js`.
- **Do:** extract `applyStep`, `evaluateOutcome`, `replay` (§5.4); `GameSession.#applyMove` and `#checkGameOver` call them without behaviour change.
- **Done when:** all existing session/online tests pass unchanged; the random-game equivalence test passes for both rulesets.
- **Rollback:** revert.

### G2. `GameSession.restore()` and the checkpoint port
- **Files:** `app/game-session.js`, `tests/session.test.js` additions.
- **Do:** `restore({ ruleset, humanColor, log, macs })` rebuilds `state`, `captured`, `history`, `turnsPlayed` silently via `replay()`, then emits `game:started { resumed: true }` and one `game:turn`; `ChatController` and `GamePresenter` must not treat `resumed` as a new game. Add `checkpoint` constructor option called after `state.applyMove` and before `opponent.onLocalMove`/`bus.emit`. `snapshot()` includes `log`, `macs`, `rev`.
- **Done when:** restoring any prefix of a random game yields the same notation as playing it; checkpoint runs first (test with call-order spy).
- **Rollback:** revert.

### G3. Local game store (requirement 5)
- **Files:** `services/game-store.js` (new), `app.js` / `online.js` wiring, `public/index.html`, `NEW_MODULES`, `tests/game-store.test.js`.
- **Do:** records, index, `lastGame`, pruning, quota handling (check `storage.set` result), schema version, `pagehide` flush hook. Wire `GameSession.checkpoint` to it for online games.
- **Done when:** after each move a reload shows the same position from storage; a full storage degrades to a warning without throwing.
- **Rollback:** revert.

### G4. Game URL and startup routing (requirement 1)
- **Files:** `services/game-url.js` (new), `app.js`, `online.js`, tests.
- **Do:** `parseHash` / `formatHash`; set `#game=<id>` on start; remove it on game over and before `reload` on Restart; startup handles `#game=` and (later) `#join=<id>.<secret>`; "Copy my resume link" action with warning text.
- **Done when:** reloading a page with `#game=` calls `online.resume(id)` (spy); a finished game never reopens.
- **Rollback:** revert.

### G5. Server: `GameRoom` Durable Object and routes (read Cloudflare docs first)
- **Files:** `src/game-room.js`, `src/games.js` (new), `src/online.js` (routing, limiter buckets), `src/index.js` (export `GameRoom`), `wrangler.jsonc` (binding `GAMES`, migration tag `v2` with `new_sqlite_classes: ["GameRoom"]`), `wrangler.online.snippet.jsonc`, `tests/helpers/worker-env.js` (in-memory `GAMES` namespace like `BOOTSTRAP`), `tests/games.test.js`.
- **Do:** implement §5.3 with the engine from `core/replay.js`, MAC verification, CAS on `rev`, idempotent push, expiry alarm, size limits. Run `npx wrangler types` after binding changes.
- **Done when:** tests cover create, join (race: exactly one wins), push (valid, illegal, stale 409, duplicate, bad MAC, relayed steps, game over), sync/signal mailbox TTL, auth failures (wrong secret, missing session), alarm cleanup, rate limit.
- **Rollback:** do not call the routes from the client (G6 not applied); remove the binding in a later migration only if needed (do not delete a DO class with data without a migration plan).

### G6. Client API for games
- **Files:** `net/games-client.js` (new), `net/bootstrap-client.js` (expose a public `request()` that reuses the token and error mapping), `crypto-suite.js` (`mac()`), modules lists, tests with `worker-env`.
- **Do:** `create`, `join`, `push`, `sync`, `signal`, `event`, `summary`; `pushOnLeave()` using `fetch(..., { keepalive: true })`; transient-vs-terminal error classification.
- **Done when:** unit tests with fake fetch cover each call and the error taxonomy.
- **Rollback:** revert.

### G7. Move transport: acks, outbox, server fallback (requirements 2, 3)
- **Files:** `net/protocol.js` (v2: `ack`, `m`, `caps`, `sync-request`/`steps`, tolerant unknown types), `app/move-outbox.js` (new, pure, injected scheduler), `app/remote-opponent.js`, tests (`online-game.test.js` additions with `channelPair({ drop })`).
- **Do:** implement §5.2 and §6.3 `resumeSync()` (sync and rendezvous before any push); `hello` with `gameId`, `rev`, `notation`, `seatHash`, `caps`.
- **Done when:** dropping `ack`s causes one P2P resend and then at most one server push of the pending turn only; killing the channel mid-move keeps the move in `outbox` and pushes it; a push of older history is refused; a drift that is not the opponent's latest turn shows the conflict error and freezes the board; duplicates are harmless; old-protocol peers get a clear `config-mismatch`.
- **Rollback:** revert (protocol version negotiation keeps old behaviour if `caps` is missing).

### G8. Resume engine (requirement 4.3)
- **Files:** `app/resume.js` (new, pure reconcile function and state machine), `online.js` (`resume(id)`), locales, tests.
- **Do:** table of §7 as a pure `reconcile(local, server)` returning an action list (accepted drift, own pending turn, conflict); `online.resume` renders from local immediately, signs in, syncs, applies actions, then starts `GameSession.restore`. A conflict is shown on screen and the board stays frozen; it never overwrites local or server state.
- **Done when:** every row of §7 has a unit test; resume with the server unreachable still opens the local game; a conflict test shows the error and leaves both logs unchanged.
- **Rollback:** revert.

### G9. Room rendezvous (resume reconnects P2P)
- **Files:** `net/game-rendezvous.js` (new, injected clock), `online.js`, tests (extend `online-e2e.test.js` style with real Worker routes and fake RTC).
- **Do:** §8.2 including backoff polling, presence heartbeat, deterministic offerer, signal dedupe, cleanup on stop.
- **Done:** staggered local resumes use authenticated room presence and encrypted SDP signaling without starting the lobby mesh; White offers, Black answers, both install the game/chat channels, reconcile server-delivered moves, and keep presence alive. Polling is capped below the `/sync` rate limit and stop cancels pending work.
- **Verified:** `tests/game-rendezvous.test.js` covers staggered resume through real Worker routes/fake RTC, move delivery over the re-established channel, deduplication by the server signal cursor, and the per-minute polling bound.
- **Remaining limitation:** games created only through the legacy lobby mesh still need the G10 room-creation/join path before room rendezvous can be used.
- **Rollback:** revert; resumed games still work through the server only.

### G10. Invite v2 and race fixes (requirement 6)
- **Files:** `online.js`, `net/node.js` (`whenReady`, memoised start), `ui/lobby-view.js`, `app.js`, `net/games-client.js`, locales, tests.
- **Do:** R1 to R8 of §8.1; keep the hash and `sessionStorage` copy until terminal; legacy invite parsing; error taxonomy to distinct messages (`onlineInviteConnecting`, `onlineInviteRetrying`, `onlineGameTaken`, `onlineInviteExpired`).
- **Done when (regression tests):**
  - opening an invite with `mesh.degree === 0` succeeds (SimNet, zero links at join time);
  - host tab hidden or host never online: guest joins, takes the seat, and the host later resumes the game;
  - two guests: exactly one seated;
  - reloading during joining retries the same invite;
  - `phase1-u4.test.js` still passes (adapt the expectation that the hash is consumed on terminal failure only).
- **Rollback:** revert; legacy invite path remains.

### G11. Player-offline UX (requirement 3)
- **Files:** `app/connectivity.js` (new), `ui/opponent-bar.js` (`data-connection="offline"`), `ui/online-controls.js`, `ui/game-presenter.js`, `assets/css/online.css`, locales, tests.
- **Do:** §6.3 detection, banner, pending-move marker, paused claim countdown, "Leave and continue later".
- **Done when:** simulated `offline` event shows the banner, a move is queued and sent after `online`; the claim countdown does not run while self-offline.
- **Rollback:** revert.

### G12. Lobby "My games" and Continue (requirement 4)
- **Files:** `ui/lobby-view.js`, `ui/menu.js` (Continue entry), `online.js`, css, locales, tests.
- **Do:** §6.4; keyboard/ARIA friendly list (unique accessible names, as in U7); background `summary` refresh with failure tolerance.
- **Done when:** with two stored games the list shows both with correct turn badges; Resume opens the right one; offline shows local data.
- **Rollback:** revert.

### G13. Abandon and timeout policy
- **Files:** `src/game-room.js`, `app/remote-opponent.js`, `ui/online-controls.js`, host settings in `ui/lobby-view.js`, locales, tests.
- **Do:** §9 (`mode`, `moveTimeoutMs`, server-side `claim-abandon`).
- **Done when:** a claim before the deadline is refused (403 `too-early`), after it succeeds; resumed games are never auto-lost by a local timer.
- **Rollback:** revert; fall back to the 60 s client behaviour.

### G14. Hardening, docs, release checks
- **Do:** multi-tab lease (`checkers_game_lock_<id>` heartbeat or `BroadcastChannel`; the second tab opens read-only with a notice); per-IP and per-game rate limits; update `README.md` privacy paragraph and `onlinePrivacyNotice` (EN and FR) to say that only pending moves that could not reach the opponent are stored, for up to 14 days, and chat is not (wording in `docs/persistence-decisions.md` §3); extend `docs/online-manual-test.md`; update `ONLINE_README.md` (verified vs not); changelog.
- **Done when:** manual cases of §11 pass on real devices.

### G15 (optional). Resume vs-computer games
The same store and `GameSession.restore()` make reload-safe computer games nearly free (`opponentKind: "computer"`, no server). Separate change set, no server calls.

---

## 11. Tests

Automated (all must keep the repo's layering rules):

- **Replay equivalence**: `GameSession` vs `core/replay.js` on random games (both rulesets); restore at every prefix.
- **Server**: all cases of G5, run against the real routes with an in-memory DO namespace.
- **Transport**: failure injection with `channelPair({ drop })` (drop acks, drop moves, close mid-move); outbox flush ordering; idempotent retries; MAC relay accepted, forged MAC rejected.
- **Reconcile**: one test per row of §7.
- **Race regressions** listed in G10; plus a fake-clock test that a hidden host tab no longer kills a room invite.
- **UI (jsdom)**: offline banner, pending marker, My games list, loading phases, resume link copy and warning.
- **E2E (real WebCrypto, real Worker routes, fake RTC)**: A moves while B is closed; B opens the URL later and sees the move; both closed then both reopen and reconnect P2P.

Manual additions to `docs/online-manual-test.md`:

| Case | How | Expected |
|---|---|---|
| j | A moves while B's tab is closed; B opens `#game=<id>` an hour later | B sees A's move highlighted and can answer |
| k | A turns off Wi-Fi mid-game and moves, then reconnects | Offline banner; move marked pending; sent after reconnection; B sees it |
| l | Reload at every stage (mid-capture included) | Same position, same turn, no duplicate move |
| m | Open the invite link before the host's tab is loaded / host tab in background | Guest is seated and sees "waiting for host"; host resumes later |
| n | Open the resume link on a second device | Game continues; the old device shows "continued elsewhere" on its next sync |
| o | Slow 3G throttling on the invite link | Visible progress phases, no "game no longer available" for a transient failure |
| p | Clear local storage, then open the plain `#game=<id>` | "Cannot resume on this device: use your resume link" |

---

## 12. Risks and open decisions (confirmed 2026-12-06)

| # | Decision | Confirmed policy |
|---|---|---|
| 1 | Server stores moves (privacy change) | Accepted (flexible retention, default 14 days after last activity / 7 days after game over), no chat stored; recorded in `docs/persistence-decisions.md`, UI notice strings updated in G14. |
| 2 | `serverSync` default | `"peer-first"`: the two browsers hold and sync the game; the server is written only for a pending move P2P could not deliver (§6.2) and read on open, reconnect and while P2P is down. Opt-in `"always"` write-behind for measurement only. |
| 3 | Drift and conflict | Rules of §7: the opponent's latest turn may be accepted drift; a pending own move is delivered and approved; any other difference is a **conflict**: error shown on screen, board frozen, nothing overwritten. Rejecting the last move(s) to resolve conflicts is a later fix. Plus multi-tab read-only lock (G14). |
| 4 | Per-move limit and abandon deadline | Configurable: default 3 days per move in `async` (off/1/3/7d), 24 h before `claim-abandon` in `live`. |
| 5 | Resume link in the address bar | Address bar shows only `#game=<id>`; the secret link (`#game=<id>.<seatSecret>`) is an explicit copy action. |
| 6 | Notifications when the opponent moves | Out of scope; the lobby shows "Your turn". Web Push is a later, separate step. |
| 7 | Chat when the opponent is away | Live only (not stored). A stored async chat would be a new privacy decision. |
| 8 | Protocol v2 rollout | Deploy server routes first, then clients; peers on v1 can still play live but cannot persist. |
| 9 | Cost | A game is ~100 steps; with `peer-first` the DO is touched only for pending moves, polls and resumes. Measure DO requests after G9 before enabling `always`. |
| 10 | Conflict resolution (future) | Planned: reject the last move(s) so that both sides agree on one log, instead of only freezing the board. Not part of G8; needs its own step and tests. |

Known limits to state in `ONLINE_README.md`: a player who clears local storage without keeping the resume link loses the seat; relayed opponent steps without a MAC (games started before this feature) cannot be persisted by the other player; the 1000-step cap and missing draw rules (E1) end very long games as draws; no certificate/identity continuity beyond the seat secret.

---

## 13. Definition of done

- Closing any tab at any moment (including mid-capture) and reopening the URL or using **My games** returns to the same position and turn.
- A move made while the opponent is away, or while the player is offline, is never lost and is delivered exactly once.
- Opening an invite link at any time (before the mesh is up, host hidden or offline, slow network) either joins, or explains clearly why not; transient errors never discard the invite.
- Local storage is written before anything else on every move; the server and local state reconcile by the rules of §7.
- `npm test` and `npm run test:e2e` are green, `ONLINE_README.md`, `README.md`, the privacy notices (EN and FR) and the manual checklist match the deployed behaviour.
