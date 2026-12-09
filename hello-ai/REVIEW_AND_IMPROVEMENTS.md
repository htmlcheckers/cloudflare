# hello-ai: full source review and improvement proposal

Scope: every file shared in this conversation (client, Worker, Durable Objects, tests, scripts, docs).
Method: read-only. Nothing was run, so findings marked **(verify)** are suspicions to confirm with a quick test.
This supersedes `CODE_REVIEW.md` where they overlap; I note which old items are still open.

Severity: 🔴 fix first (bug, security, data loss) · 🟠 important · 🟡 polish
Effort: S (under 2 h) · M (half a day) · L (days)

---

## 0. Summary

The core is in good shape: pure `core/`, a deterministic replay shared by client and server, a checkpoint-first store, MAC-signed steps, thorough tests. The mess is concentrated in three places:

1. **Reconnect / rendezvous.** It "works ish" for concrete reasons, listed in section 2. Several are one-line fixes. The biggest are clock skew, rematch games with no room at all, and nothing re-polling on `online` / tab wake.
2. **`online.js` has become the new `script.js`** (about 800 lines, 25 mutable fields, the same "mount controls + opponent bar" block copied four times).
3. **The lobby mesh is now mostly unjustified complexity.** Rooms live on the server and know names and logs, so the "no listings on the server" privacy stance that motivated gossip, greeters and anti-entropy no longer holds (section 5).

Top 12 actions, in order:

| # | Sev | Action | Effort |
|---|---|---|---|
| 1 | 🔴 | ~~Clock skew breaks rendezvous and certificate checks (2.1)~~ **done** | S |
| 2 | 🔴 | ~~Rematch games have no room, no secret, no rendezvous: they cannot reconnect or resume (2.2)~~ **done** | M |
| 3 | 🔴 | ~~British crowning mid-capture lets the new king keep capturing (4.1)~~ **done** | S |
| 4 | 🔴 | ~~`/chat` has no rate limit; `/api` has no distributed one; Turnstile not configured (6.1)~~ **done** | M |
| 5 | 🔴 | ~~Resume/Continue can leave a blank screen on a corrupt record (3.1)~~ **done** | S |
| 6 | 🟠 | ~~Cancel of a hosted game does not cancel it (3.2)~~ **done** | M |
| 7 | 🟠 | ~~Add a `kick()` to rendezvous for `online`, tab-visible, ping failure (2.3)~~ **done** | S |
| 8 | 🟠 | ~~`RemoteOpponent.#lose` ignores `closed` after `timeout` (2.4)~~ **done** | S |
| 9 | 🟠 | ~~Peer chat is wiped on every reconnect (2.5)~~ **done** | S |
| 10 | 🟠 | ~~Layering tests are vacuous on Windows (7.1)~~ **done** | S |
| 11 | 🟠 | ~~Privacy notice and AI badge still missing (6.4)~~ **done** | S |
| 12 | 🟠 | ~~Lobby: keep the mesh (decided, §5); split `online.js` (3.3)~~ **done** | L |

---

## 1. What is good (keep it)

- `core/` has no DOM, a replay used by both `GameSession` and `GameRoom`, and random-game equivalence tests.
- Checkpoint-before-everything in `GameSession.#applyMove`, with a call-order test.
- MAC per step, so either player can relay the other's move without forging it.
- `MoveOutbox` is small, pure, and has an injected scheduler.
- `reconcile()` is a pure table that matches the plan; the conflict action never overwrites.
- Worker input hygiene in `src/chat/sanitize.js` (real roles, capped lengths, delimiter stripping).
- All user text is rendered with `textContent`.

---

## 2. Reconnect: why it is only "ish"

Everything here is in `net/game-rendezvous.js`, `app/remote-opponent.js`, `online.js` and `src/game-room.js`.

### 2.1 🔴 Clock skew: client time compared with server timestamps (S)

- `GameRendezvous.#freshPeer` computes `age = clock.now() - peer.lastSeenAt`. `lastSeenAt` is written by the server (`#sync` uses the Worker's `Date.now()`), `clock.now()` is the device clock. Skew over `peerFreshMs` (45 s) means the peer is never "fresh", so **no offer is ever sent**. Same for `#likelyPeerAround` (uses `createdAt`, `lastMoveAt`, `lastSeenAt`).
- `suite.verifyCert` checks `payload.exp > now()` and `payload.iat <= now() + 60000` with the device clock. A device clock more than 60 s behind makes every fresh certificate invalid, so `OnlineNode.start()` throws "Invalid certificate from the server" and online play is dead. Old iPads with a wrong date are exactly your audience.

**Status: done.** `/api/keys`, `/api/session`, and game sync now return server time. The client estimates the server offset from each response's request midpoint; certificate verification and rendezvous freshness checks use the adjusted clock. The rendezvous integration test now exercises devices skewed by +10 and -10 minutes.

Fix: the server returns its time, the client keeps an offset.

```js
// src/online.js, /api/keys and /api/session responses
return jsonResponse(cors, { kid, pub, now });            // /api/keys
return jsonResponse(cors, { token, expiresAt: exp, cert, shard, now });

// src/game-room.js #sync response
return Response.json({ /* ... */ now });

// client: one shared "server clock"
export function createServerClock() {
  let offset = 0;
  return {
    sync(serverNow) { if (Number.isFinite(serverNow)) offset = serverNow - Date.now(); },
    now: () => Date.now() + offset
  };
}
// createSuite({ now: serverClock.now }) and GameRendezvous clock.now = serverClock.now
```

Add a test: run the rendezvous test with the client clock shifted by ±10 minutes.

### 2.2 🔴 Rematch games cannot reconnect or resume (M)

**Status: done.** Rematches now exchange fresh seat hashes over the existing game channel. The new White creates a two-seat room, shares its id, and both players save records with their own seat secret and start rendezvous. Remote move signing and delivery read the current game record, including after the colour swap. Added protocol checks and an integration case for room creation, authenticated sync, and reconnect after a channel drop.

`startRematch()` (online.js) after `rematch-agreed`:

- Creates a new game id with `saveInitialRecord`, but **no server room is created** and `seatSecret` is `""`.
- Does not start a rendezvous (the old one was stopped by `game:over`). If the channel drops, `state.rendezvous` is stopped so `connectionLost()` does nothing: **nothing will ever reconnect this game**.
- `state.remote` still closes over the **old** `gameId`, `myColor` and `seatSecret`. After the colour swap, `moveMac`, `getPendingMoves`, `markDelivered` and `pushMoves` all use the old game and the old colour. `makeMoveMac("")` throws (secret shorter than 16), caught and sent with an empty MAC, so rematch moves are unsigned and unpushable.
- Resuming such a record fails with `missing-seat-secret`.

Proposed design: after `rematch-agreed`, the new White creates the room and tells the peer over the game channel.

```
newWhite: createRoom({ seats: { white: {secret}, black: {secretHash: peerHash} } })
  peerHash arrives in the rematch message: { t:"rematch", action:"accept", seatHash }
both: save record with real id + own secret, startRendezvous(record, ...), rebuild the remote bound to the new record
```

The server already accepts `seats` with a `secretHash` for one seat as long as the other has a `secret`. Also stop capturing `gameId/seatSecret/myColor` in `createRemoteOpponent`; pass a `getRecord()` accessor so the opponent always reads the current record.

### 2.3 🟠 Nothing re-polls immediately on `online`, tab visible, or wake (S)

**Status: done.** `GameRendezvous.kick()` schedules an immediate poll when the room is unconnected and started. `RemoteOpponent.probe()` pings and declares a `timeout` if nothing arrives within `probeMs` (3 s), instead of waiting for `deadMs`. `online.js` calls both on the `online` event and when the tab becomes visible.

`Connectivity` only flips a banner and calls `flushOutbox()`. The rendezvous waits for its timer (up to 30 s; background timers are throttled further). On a phone waking from sleep the WebRTC channel is dead, the 10 s ping loop has not noticed, and the opponent bar still says "connected".

Add to `GameRendezvous`:

```js
kick() { if (!this.stopped && !this.connected) this.#schedule(0); }
```

and in `online.js`:

```js
const recheck = () => {
  state.rendezvous?.kick();
  state.remote?.probe?.();           // see below
};
win.addEventListener("online", recheck);
doc.addEventListener("visibilitychange", () => { if (doc.visibilityState === "visible") recheck(); });
```

`RemoteOpponent.probe()`: send a ping, and if no pong within 3 s call `#lose("timeout")`. That replaces waiting for `deadMs` (15 s, lowered from 25 s) after a wake.

### 2.4 🟠 `#lose("closed")` is ignored after a `timeout` (S)

**Status: done.** `#lose` lets a `closed` after a `timeout` through, so the queued tail is pushed. The upgrade emits no second `disconnected` event, because the timeout already announced the loss. Regression test: "a ping timeout followed by a closed channel still pushes the pending tail".

```js
#lose(kind) {
  if (this.lost) return;          // timeout first, then closed: second call is dropped
  this.lost = kind;
  if (kind === "closed") this.moveOutbox.pushPending();
```

Sequence: ping timeout (`lost = "timeout"`), then the channel actually closes. `pushPending()` never runs for the close. Only the ack timer eventually saves the move. Fix:

```js
#lose(kind) {
  const upgrade = this.lost === "timeout" && kind === "closed";
  if (this.lost && !upgrade) return;
  this.lost = kind;
  if (kind === "closed") this.moveOutbox.pushPending();
  if (!upgrade) this.onEvent({ type: "disconnected", kind });
}
```

### 2.5 🟠 Peer chat is cleared on every reconnect (S)

**Status: done.** One `PeerChatController` lives per game (`state.chat`). Each connect calls `start({ channel })`, which swaps in the new channel and keeps the log. A reconnect adds an `onlineReconnected` line instead of clearing. A rematch gets a fresh controller. `detach()` drops the channel and stops sending. A stale channel's `onclose` is ignored. Regression test: "peer chat survives a reconnect".

`PeerChatController.start()` calls `panel.clear()`, and `startPeerChat` builds a new controller on every `onConnected`. A reconnect wipes the visible conversation (chat is not stored, so it is gone for good). Keep one controller per game, with `attach(channel)` / `detach()`, and add a system line "reconnected" instead of clearing.

### 2.6 🟠 Offer/answer timing versus poll cadence (M, verify)

- White offers on its poll, and cancels the previous offer after `offerRetryMs` (15 s). Black answers on its own poll. White applies the answer on **its next** poll. Black's answerer `RTCPeerConnection` waits `openMs` (15 s) for the channel. With 30 s idle polling, black's answer can time out before white applies it. The 5 s "peer around" mode hides this once both have seen each other, but the first handshake after a long idle is fragile.
- Black answers every stale offer in the mailbox (each distinct `cid`), creating several `RTCPeerConnection`s that each wait 15 s and die. Answer only the newest offer (highest `n`) and ignore older ones.
- Option: after posting an answer, the answerer calls `kick()` at 1 s, 2 s, 4 s so the offerer's side polls fast during negotiation, and the server shortens the offerer's next poll by returning `hint: "answer-pending"`.

**Status: done (answer-side fix); timing option not needed.** Black now answers only the newest offer in a batch and cancels the pending answers it supersedes. A superseded answer's rejection is no longer reported as an error. Test: "black answers only the newest offer and cancels the answer it supersedes (REVIEW §2.6)" in `tests/game-rendezvous.test.js`; both mutations fail it. The timing concern was checked against the code. Black polls every 30 s while alone, which keeps white's `peerFreshMs` (45 s) window open, so white stays on 5 s polling and picks up an answer in about 5 s, well inside black's 15 s `openMs`. The `kick()`-on-answer option was not built: `kick()` only moves the caller's own poll, so it cannot speed up the offerer, and the server hint would need a Worker change for no measured gain.

### 2.7 🟠 Relay-only is the default whenever TURN exists (M)

`state.hideIp = state.turnAvailable`. ICE policy `"relay"` is strict: no fallback to direct. Every game then flows through Metered (quota, latency), and users whose network blocks the TURN ports cannot play at all. Prefer: default `"all"` with an opt-in "Hide my IP", or relay-first with a timed fallback (try relay for 8 s, else retry with `all` and say so). At minimum show a clear error when relay-only fails.

**Status: done.** Relay-only is now opt-in. `state.hideIp` starts `false` for each lobby session, so games use `iceTransportPolicy: "all"` until the player ticks "Hide my IP". If a game rendezvous fails while that option is on, the player sees `onlineRelayFailed` in the controls: turn off Hide my IP to connect directly. The lobby's privacy notice already described both states. Tests: "starts with direct ICE" and "game connections default to direct ICE" in `tests/online-ui.test.js`; reverting the default fails the first. Not built: the relay-first timed fallback. The notice is not covered by a test yet.

### 2.8 🟡 Other reconnect details

- Two identities per player: `ensureNode()` (lobby) and `ensureGameContext()` each create their own `BootstrapClient`, session token, certificate and ICE cache. `state.client` and `state.gameContext` can be overwritten while `state.games` still points at the old client. Use one session per page.
- `hello` carries `rev` + `notation` and the receiver calls `acknowledgeThrough(msg.rev)` before verifying that the peer's prefix matches ours. Divergent prefixes are only caught when revisions are equal. Put a hash of the log (or the last MAC) in `hello` and compare it before acknowledging.
  **Status: done.** `hello` carries an optional `digest` (FNV-1a of the first `rev` log entries). The receiver acknowledges the peer's revision only once its own log has reached that revision and the digest matches; otherwise it reports `desync`. An ahead peer is checked after the sync steps arrive. Older peers without `digest` still work. Tests: "a hello whose log digest differs from ours is a desync" and "a peer ahead of us is checked against its digest once the sync steps arrive" in `tests/online-game.test.js`.
- Server-side `#sync` returns the whole `tail` from `haveRev`; with `haveRev` always `session.snapshot().rev` that is fine, but `joinRoomInvite` and `resume` call it with `haveRev: 0` for up to 1000 steps. OK for now.
- `Connectivity` treats two 5xx/429 responses as "you are offline" (the banner says so). A Worker outage is not the player being offline. Use a separate `server-unreachable` state, and do not let it hide the opponent's presence in `OpponentBar`.
  **Status: done.** 408/429/5xx set a separate `server-unreachable` state (`app/connectivity.js`); the banner and opponent presence follow only browser or socket loss. Tests in `tests/connectivity.test.js`.
- A dropped link detected by the ping needs 10 s ping + 25 s dead time in the worst case. **Done:** `deadMs` is 15 s now that `probe()` exists (`app/remote-opponent.js`).

### 2.9 Proposed shape: one connection manager

Replace the scattered `if (state.rendezvous) ...` calls with a small state machine owned by one object:

```
states:   idle → waiting-peer → negotiating → connected
                       ↑            ↓ (close, timeout, wake probe)
                       └──── lost ←─┘          frozen (conflict) · expired (404)
inputs:   channel close/timeout · online · visible · snapshot.peer · server 404 · conflict
outputs:  kick() rendezvous · replaceOpponent · bar presence · chat attach/detach
```

One `GameConnection` per game id (created by create, join, resume, rematch), with `start()`, `stop()` and `kick()`. All four entry paths then reconnect the same way, which is what 2.2 needs.

---

## 3. Client application

### 3.1 🔴 Resume / Continue can leave a blank screen (S)

- `app.js` `onContinue`: `menu.clearMenu()` runs first, then `online.resume(...)` (no `.catch`); for computer games `session.restore(...)` is called with no try/catch. A corrupt or tampered record (bad ruleset, illegal log) makes `replay()` throw after the menu is gone: no menu, no board.
- The startup path swallows errors: `online.resume(...).catch(() => {})`. The user sees nothing.
- `game-store.normalizeRecord` accepts any `ruleset` string and any log shape.

Fix: validate on read (`isRuleset`, log of integer pairs, replay once in a try block). On failure remove the record, show a notice, and restore the menu.

**Status: done.** `isReplayable()` (`app/resume.js`) checks the ruleset, that the log is an array, and that it replays. Computer Continue and the `#game=` startup route use `restoreComputerGame()` in `app.js`: an unreadable record is removed, the menu stays, and a notice is shown. Online resume drops an unreplayable local copy before hiding the view, rejects an unreplayable server copy, and never renders a server log that fails replay. Regression tests cover both paths.

### 3.2 🟠 "Cancel" of a hosted game only hides the card (M)

`onCancelHost` / `onWaitingTimeout` call `withdrawHosted()`, which withdraws the mesh listing and hides the waiting card. The session stays "playing" with an offline remote, the rendezvous keeps polling every 30 s, the local record stays in My games, and **the invite link still works for one hour**.

Add a creator-only server op that destroys a room that is still `waiting` with an empty log, then tear down locally:

```js
// src/game-room.js
if (op === "cancel") return this.#cancel(room, body);
async #cancel(room, body) {
  if (room.status !== "waiting" || room.log.length) return Response.json({ error: "not-cancellable" }, { status: 409 });
  await this.#destroy();
  return Response.json({ deleted: true });
}
```

Client: `games.cancel(id, {seat, secret})`, `state.rendezvous.stop()`, `store.remove(id)`, `session.finish(null, "cancelled")` or a `session.reset()`, restore the menu.

**Status: done.** `#cancel` (`src/game-room.js`) deletes a room only when it is creator-authenticated, still `waiting`, and has an empty log; otherwise it returns 409 `not-cancellable`. `cancelHosted()` in `online.js` calls `games.cancel`, treats a 404 as already expired, then stops the rendezvous, removes the local record, clears the game hash and calls `onGameCancelled` (which restarts the app). The waiting timeout runs the same path, so an expired host also deletes its room. Tests: server S8 in `tests/games.test.js`, and "cancelling a hosted invite deletes the server room and clears the local game" in `tests/online-ui.test.js`; removing the server call fails the UI test.

### 3.3 🟠 `online.js` is too big (L)

About 800 lines, one `state` object with 25 fields, and four copies of:

```js
const remote = createOfflineRemote(record);
state.remote = remote; state.gameId = record.id;
if (state.controls) state.controls.dispose();
state.controls = new OnlineControls({...});
opponentBar.show({...});
setGameHash(...); session.restore(...); onGameStarted();
```

(in `joinRoomInvite`, `createHostedRoom`, `resume.renderRecord`, `installRemoteControls`). Also two copies of the connector/ICE setup (`ensureNode`, `ensureGameContext`).

**Status: done.** The four mount copies are `mountControls` and `mountGame`, and the connector/ICE copies are `newBootstrapClient` and `newGameConnectors`. The module split was done in five steps, each a factory with explicit dependencies: `online/invite.js` and `online/util.js`; `online/session.js`; `online/mount.js`, `online/remote.js`, `online/rematch.js`; `online/rendezvous.js`, `online/hosting.js`, `online/joining.js`; `online/resume.js`. `online.js` went from about 800 lines to 497 and keeps the `createOnline()` entry, the closure state, and the page-level listeners. The entry stays at `online.js` because `app.js` and about ten tests import it. The suggested `game-connection.js`/`game-mount.js` names were not used: `mount.js` and `remote.js` cover them. Unit tests cover the online paths (270 pass); the E2E suite does not reach them.

Suggested split:

```
online/
  session.js        one BootstrapClient + suite + identity + server clock
  game-connection.js   rendezvous + remote opponent + chat attach (section 2.9)
  game-mount.js     mountGame(record, remote): controls, bar, hash, session.restore
  hosting.js        create/cancel/withdraw
  joining.js        claim/join/invite
  resume.js         resume() using reconcile()
  rematch.js
  index.js          createOnline() wiring only
```

Do this after 2.2 and 3.2, because those two change the same code.

### 3.4 🟠 Small client bugs

- `joinRoomInvite`: `store.save(..., { myTurn: seat === "white" })` is wrong when moves already exist (the S5 scenario: White moved before Black joined, so Black's My games row says "Waiting"). Drop the explicit option; `store.save` derives it from the notation.

  **Status: done (first bullet).** The explicit option is dropped in `joinRoomInvite`; `store.save` derives `myTurn` from the notation. Test: "myTurn is derived from the notation when the caller does not pass it" in `tests/game-store.test.js`. The remaining bullets below are still open.
- Public host in a hidden tab: `OnlineNode.setVisible(false)` stops the node after 120 s, `this.games.clear()` wipes the hosted listing, and `start()` later creates a **new identity**. The UI still says "Waiting", but the listing is gone. Do not pause while `games.size > 0`, or republish when the node returns online and `state.hostId` is set.
  **Status: done (no pause while hosting).** `setVisible(false)` re-checks every `hiddenLeaveMs` and does not stop the node while `games` is non-empty. Test: "a hidden tab keeps the node up while it hosts a game" in `tests/net-primitives.test.js`. The other bullets below are still open.
- `flushOnLeave` also runs on every `visibilitychange: hidden`. Harmless when moves are acked, but it contradicts peer-first for a move sent a moment before the tab switch. Run it on `pagehide` only, plus `visibilitychange` when the channel is not open.
  **Status: done.** `pagehide` runs the full flush. `visibilitychange: hidden` only pushes to the server when `RemoteOpponent.isChannelOpen()` is false; otherwise it just flushes the local store. Test: "isChannelOpen() follows the channel state" in `tests/online-game.test.js`. The other §3.4 bullets stay open.
- `app.js`: `computerGameId` is never cleared after a game ends, so the next computer game reuses and overwrites the previous record. After `resume`, the handler re-saves `opponentName: "Computer"` and `result: null`, losing the persona name. Create a new id on a non-resumed `game:started`.
  **Status: done.** A non-resumed `game:started` always creates a new id. A resumed one keeps its record and no longer re-saves `opponentName`/`result`. Test: "each new computer game gets its own record" in `tests/ui.smoke.test.js`.
- `game:over` handler: the local record is deleted 60 s after confirming even if the peer never confirmed. A peer that was offline and returns after that finds no result delivered (unless the final move was pushed). Keep the local record until the server says `peerConfirmed`, up to the server's 24 h, then drop. **Status: done.** The record now stays until the server answers `peerConfirmed` or the room is gone (404/410), re-confirming every 5 min and never past 24 h. Test: "a finished game stays local until the peer confirms" in `tests/resume.test.js`.
- `ConversationStore.#save` relies on `try/catch`, but `createStorage.set` never throws, so the quota fallback is dead code. Check the return value (as `game-store` does).
- `createOnline` returns `null` when WebRTC/WebCrypto are missing and `app.js` simply disables the button. Show "Online play is not available in this browser" (E10).

---

## 4. Game engine and AI

### 4.1 🔴 British: a man crowned mid-capture keeps capturing (S)

**Status: done.** `applyStep()` now ends a capture when it crowns a British man, even if the resulting king has a backward capture. Added a core regression case for that position; `GameRoom` uses the same replay function.

`core/replay.js` `applyStep` computes `keepTurn` on a provisional state where `GameState.applyMove` has **already crowned** the man (British: `menCaptureBackward` is false so `!keepTurn || !menCaptureBackward` is true). `getCaptureOptions(provisional, to)` then treats it as a king and may find backward captures. In English draughts the move ends on crowning. The path enumeration in `RulesEngine` already stops at promotion; the session check does not.

```js
const wasMan = !piece.king;
// ...after the provisional apply
const crowned = wasMan && provisional.squares[to].king;
keepTurn = engine.getCaptureOptions(provisional, to).length > 0 && !crowned;
```

(In the international ruleset the provisional state is not crowned when `keepTurn` is true, so the extra check is harmless there.) Add a test: a British man jumps to the king row with a capturable piece behind its landing square. Because `GameRoom` uses the same function, the server is fixed too.

### 4.2 🟠 Still open from the old review

- No draw rules (repetition, N moves without capture or man move). The client plays on while the server ends a game at 1000 steps with reason `limit`; the client's replay has no such rule, so a very long game desyncs. Add the rule to `core/` once and use it in both.
  **Status: done (step limit).** `MAX_GAME_STEPS` and `stepLimitOutcome()` live in `core/replay.js`. The server (`src/game-room.js`) and the client (`app/game-session.js`, `replay()`) both use them, and the presenter shows `limit` as a draw. Test: "the step limit draws the game" in `tests/replay.test.js`. Repetition and N-move draw rules stay open: they change results, so the thresholds need a decision.
- "Hard" is a one-ply greedy heuristic on the main thread; `scoreMove` does not reward the capture itself. `ComputerOpponent.#step` throws inside a timer on an illegal move, so the game silently stalls: catch, fall back to a random legal move.
  **Status: done (illegal-move fallback).** `ComputerOpponent` retries once with a random legal move and ends the game if none is left. Test: "an illegal computer choice falls back" in `tests/online-game.test.js`. **Status: done (capture reward).** `scoreMove` adds the value of the pieces a move takes (king 150, man 100). Test: "hard AI scores capturing a king above capturing a man" in `tests/core.test.js`. The one-ply search on the main thread stays as it is.
- White moves first in both rulesets (British normally starts with Black). **Status: decided (keep White first).** Both rulesets start with White. Changing the first mover changes every British game and the colour assignment in the lobby, so it is left as is. To change it later, set `turn` in `GameState.initial()` for British only.
- `validateMove` recomputes `getAllLegalMoves`; `GameSession` already caches it. **Status: done (measured, no cache).** `validateMove` takes about 0.03 ms on the opening position in both rulesets. The duplicate work is one call per applied step, so a cache would add state for no measurable gain.

### 4.3 🟡 Server replay cost (M, verify)

`GameRoom.#push` replays the full log from the start on every push (up to 1000 steps, each with legal-move generation; flying-king capture search clones arrays). CPU grows with game length. Store a serialised `GameState` in the room and apply only the new steps; keep the log for sync. Check the current CPU limits for your plan (AGENTS.md: retrieve the limits page first).

---

## 5. Architecture decision: the lobby mesh

What the mesh now does: list public games. Moves, signalling and persistence already go through server rooms. The cost of keeping it:

- `net/mesh.js`, `gossip.js`, `greeter.js`, `node.js`, `src/bootstrap-store.js`, a Bootstrap Durable Object, an 80-peer simulator, three large test files, and a known flaky test.
- "Heal time" problems (the lobby can stay split for minutes), a stale-listing window after a claim, hidden-tab node shutdowns (3.4), certificate clock issues (2.1), and the greeter/TURN/Metered interplay.
- The privacy argument for it is gone: `createHostedRoom` already sends the player's name, certificate and seat secret to the server, and the room stores them for 14 days.

Alternative: a single `Lobby` Durable Object (SQLite) with `publish(room, name, ruleset, color, ttl)`, `list()`, `remove(room)`. A claim removes the listing in the same request that takes the seat (atomic, no stale rows). Clients poll every 10 to 15 s while the lobby is open.

| | Mesh (today) | Lobby DO |
|---|---|---|
| Code | ~2500 lines + tests | ~200 lines |
| Claim race | Window of up to 30 s | None |
| Failure modes | Partitions, greeter rotation, clock skew | One DO |
| Server cost | Greeter + join requests | Polling while the lobby is open |
| Privacy | Names gossiped to peers | Names visible to server and lobby viewers |

I recommend the Lobby DO, but it is your call. **Decision: keep the mesh.** Fix 2.1 (done) and the 3.4 hidden-tab bullet (done).

**Known limit of the kept mesh (accepted, not fixed):** a listing is removed from the server room at claim time, but peers keep showing it until the publisher's next refresh, so a claimed game can stay visible for up to 30 s. Clicking it gets `taken`, which shows `onlineGameTaken` ("this game was just taken"), and no seat is double-booked. The Lobby DO option above removes this window. Revisit if the mesh stays.

A second, optional step: Durable Object WebSocket hibernation for room presence and signalling would remove the polling latency of section 2 entirely. The "no WebSocket anywhere" test is a self-imposed rule; revisit it with the privacy change above.

---

## 6. Security, privacy, operations

### 6.1 🔴 Rate limits and abuse controls

**Status: done.** `/chat` requires a Bearer session token, uses shared IP/token rate-limit bindings, and aligns the Worker timeout with the client. Session and game APIs use token-aware limits, game IDs are validated, token signatures use `crypto.subtle.verify`, dotted shard names are preserved, and CORS defaults to same-origin only. The Turnstile secret, binding declarations, and per-route rate-limit configuration are included in deployment configuration.

- `src/chat/handler.js` has **no rate limit**, only an origin check, which any non-browser client can spoof. It calls a 70B model with an `action: "historic"` path that works as a general summariser. Require the existing session Bearer token (you already mint one in `/api/session`) and rate-limit per token id and per IP.
- `wrangler.jsonc` defines no `RATE_LIMITER` binding. `limited()` then falls back to a per-isolate in-memory map, which does not limit across isolates. Add a Rate Limiting binding (check the current syntax first).
- `TURNSTILE_SECRET` is not in `worker-configuration.d.ts`, so session minting is open to anyone: 10 per minute **per isolate** per IP. The Turnstile widget (E4) is still missing.
- `corsFor` in `src/online.js` fails open when `ALLOWED_ORIGINS` is empty (`any = allowed.length === 0 || ...`); `resolveOrigin` in the chat handler fails closed to same-origin. Make them identical and fail closed.
- `sync` is limited to 30 requests/min/IP. Two players behind one NAT at the 5 s active rate use 24/min; a third client gets 429 and the UI reports "offline". Key the sync limiter by token id and raise the per-IP ceiling.
- `src/games.js` passes `body.id` to `idFromName` before validation. Validate the id first (or you create Durable Object instances for arbitrary names; a non-string id also throws a 500).
- `readToken` compares the signature with `!==`; use `crypto.subtle.verify`. Tokens split on `.`, so a shard name containing a dot would break parsing.
- Align the LLM timeouts: client 9 s, Worker 12 s. The Worker keeps paying after the client gives up. Set the Worker to about 8 s.

### 6.2 🟠 Cost of `sync` (M)

Every `#sync` runs `#save(room)`: `JSON.stringify` of the whole room (log, macs, mailbox, up to 64 KB), a storage `put` of that value, and `setAlarm`. At one poll per 5 s per seat this is a large write for what is a heartbeat. Keep `lastSeenAt` in its own tiny key, write it at most every 15 to 20 s, and recompute the alarm only when expiry inputs changed. Do not trust `_now` from the body outside tests (the Worker overwrites it today; keep that, and add a test).

**Status: done.** A heartbeat poll that changes nothing else (same cert, no confirm, no both-synced, no mailbox change) and falls within 15 s of the last written `lastSeenAt` now returns without `put` or `setAlarm`. Any poll after 15 s still writes and re-arms the alarm, so retention is unchanged. A separate `lastSeenAt` key was not used: the throttle gets most of the saving with less storage churn. The `_now` rule is kept: the Worker overwrites the body's `_now`. Tests: "H1 frequent polls that change nothing skip the full write" (`tests/games.test.js`, fails on HEAD) and "H2 the Worker sets the room clock" (guards the existing trust boundary; passes on HEAD too).

### 6.3 🟠 Browser hardening

- `index.html` still loads Font Awesome 4.7 CSS and Font Awesome 5.0.6 JS from third parties, no SRI, no CSP, and `<meta charset>` after an inline script. You use about four icons; inline them. Add a CSP header in the Worker (`script-src 'self'`, `connect-src 'self'`, the Turnstile origin when added). Seat secrets live in `localStorage`, so XSS equals account takeover; CSP is the backstop.
- The import-map cache-busting requires Safari 16.4 (verify). Older iPads show a blank page. Add a feature test (`HTMLScriptElement.supports?.("importmap")`) and a visible "browser not supported" message, or bundle with an `esbuild` target.
  **Status: partly done.** Font Awesome is removed: the four glyphs the app uses (cog, backward, close) are inline SVG (`icon()` in `ui/dom.js`), so the CDN CSS and JS are no longer loaded and nothing is fetched from third parties. Browsers without import-map support (`HTMLScriptElement.supports("importmap")` false) show a visible "browser too old" notice in EN and FR. Still open: the CSP header. `index.html` has two inline `<script>` blocks (the import map and the entry loader), so `script-src 'self'` needs them moved to external files first; this is left for a separate change.

### 6.4 🟠 Privacy and transparency

- `onlinePrivacyNotice` (EN and FR) does not mention that names, seat data and pending moves are stored on Cloudflare for up to 14 days. The wording is already written in `docs/persistence-decisions.md` §3; apply it now (G14 is not done).
  **Status: done.** Both locales carry the §3 wording (moves that could not be delivered and the chosen name, 14 days, chat not stored).
- The companion shows a human first name and city with no "AI" badge, and `forgetPlayer()` is not reachable from the UI (old items 2.3 and U11). Add the badge and a "Forget me" button.
  **Status: done** (`chat-ai-badge` and `chat-forget` are wired in `app.js`).
- `player-memory.js` still claims `publicProfile()` is the only data that leaves the browser. The summary, hot messages, persona and game context also leave. Fix the comment and the notice.
  **Status: done.** The comment is fixed. When `llmEndpoint` is configured, the chat shows `chatAiNotice` (EN/FR) at the start of each conversation: replies come from an AI model, messages and a short game summary go to an AI provider through the server, and the server does not store them. Test: "chat start shows the AI notice only when an LLM endpoint is configured" in `tests/bot.test.js`.
- `chat-context` sends `game.position` (full notation) and the last four moves; the prompt only uses the last move, material and score. Drop `position` and extra moves.
  **Status: done.** `position` is removed and only the last move is sent. Test: `tests/ui.smoke.test.js` asserts one move and no `position`.
- The scripted French safety text mixes registers and has grammar errors in the most sensitive message: `"Si vous penses à vous faire du mal, appelle le 3114..."`. Also: `botWin.supportive` "quand vous veux", `botLose.nervous` "vous le mérites". The prompt says to use "vous", the pack uses "tu" in many lines. Pick one register and add a pack lint test (no mixed `vous` + `tu` forms within a line).
  **Status: done.** All French pack lines use `vous`; the `fr.js` grammar errors are fixed. Lint test: "French pack lines do not mix tu and vous forms" in `tests/bot.test.js`.
- Crisis guard (old 2.2) is still: after two follow-ups the scripted engine returns to cheerful replies, `recentDistress` is never wired in `app.js` (`createChatContextBuilder` gets no `crisisActive`), and the guard is in memory only.

---

## 7. Tests, build, docs

### 7.1 🟠 Layering tests do nothing on Windows (S)

`structure.test.js` and `online-structure.test.js` filter with `/\/(core|app)\//.test(f)` on paths built with `join()`, which uses `\` on Windows (your repo path is `g:/...`). The filter matches no files, so the "core and app never touch the DOM" checks pass vacuously. Normalise first (`f.replaceAll("\\", "/")`) in one shared `walk()` helper, and make the tests assert that the file list is non-empty.

**Status: done.** Both structure test files normalise paths in `walk()`. The `core/`/`app/` layering checks and the `chat/bot` isolation check assert that they scanned at least one file, so an empty filter now fails. Checked by planting `document` in `app/resume.js`: the layering test fails, and the file was restored.

### 7.2 🟠 Dead weight

- `scripts/apply-online-patch.mjs`, `apply-phase0.mjs`, `game-session.patch` and `tests/apply-patch.test.js` are one-shot migrations that are already applied. The only live use is `NEW_MODULES`. Replace the hand-maintained module list in `index.html` and the test's `EXISTING` set with a tiny script (or Worker `HTMLRewriter`) that builds the import map from the directory. Delete the patch scripts.
- `vitest.config.mjs` imports `@cloudflare/vitest-plugin` and `vitest`, which are not in `package.json`; `npm test` uses `node:test`. Remove it, or add Worker-runtime tests properly (they would be valuable for the Durable Object).
- `tests/packs-index.stub.js` is unused. `persona.speaksFrench` is always `true`. Several locale keys are unused (`onlineResumeMovesPending`, `onlineOpponentAwayMoveSaved`).
  **Status: partly done.** Removed: `scripts/apply-phase0.mjs`, `scripts/game-session.patch`, `vitest.config.mjs` (it imported packages not in `package.json`), and `tests/packs-index.stub.js` (unused). `persona.speaksFrench` is removed from the 24 personas and its assertion, and the unused keys `onlineResumeMovesPending` and `onlineOpponentAwayMoveSaved` are removed from both locales. Still open: `scripts/apply-online-patch.mjs` stays, because `NEW_MODULES` is still asserted by `tests/online-structure.test.js` and `applyPatch` by `tests/apply-patch.test.js`; generating the import map from the directory is a separate change. Doc sprawl and the formatting-config bullet are not yet done.
- Doc sprawl: `README.md`, `ONLINE_README.md`, `ARCHITECTURE.md`, `CODE_REVIEW.md`, `MIGRATION.md`, `CHECKPOINT.md`, `RESUMABLE_GAMES_PLAN.md`, `GAME_ROOM_PLAN.md`, `MULTIPLAYER_IMPROVEMENT_PLAN.md`, `docs/*`. Several describe code that no longer exists (ARCHITECTURE, MIGRATION, the Mermaid diagram in README that still shows lobby-carried games). Keep README (how to run, one architecture page), one `docs/online-protocol.md` (current state only), the changelog, and archive the rest under `docs/history/`.
- `.prettierrc` and `.editorconfig` say tabs; client code uses two spaces and double quotes, `src/chat` uses four spaces. Pick one and run it in a single formatting-only commit.
- `docs/ui-decisions.md` D2 says the board is not flipped for Black, but `BoardView.#applyOrder` already flips it. Update it. Note that `order` changes visual order but not DOM/focus order: relevant when you add keyboard support.

### 7.3 Test gaps to fill

- Rendezvous with a skewed client clock (2.1).
- Rematch: a drop after rematch reconnects; the rematch is resumable (2.2).
- `timeout` then `closed` pushes the pending move (2.4).
- Chat history survives a reconnect (2.5).
- British crowning ends the move (4.1).
- Corrupt local record: resume shows a notice and the menu is back (3.1).
- Cancel of a hosted room deletes it and makes the invite return 404 (3.2).
- A multi-peer flow where the answerer sees two stale offers and answers only the latest (2.6).
- A deterministic simulation of reconnect (fake clock plus fake RTC with scripted drops), not real timers: `game-rendezvous.test.js` mixes both and is the likeliest source of future flakiness. The mesh-sim flake goes away if you adopt the Lobby DO.

**Status: partly done.** Already covered before this step: skewed clock (`game-rendezvous.test.js`, ±10 min peers), British crowning (`core.test.js`), the 404 expiry path (`game-rendezvous.test.js`), the ping-timeout push (`online-game.test.js`), the corrupt record (`ui.smoke.test.js`, `game-url.test.js`), chat history across reconnect (`online-ui.test.js`), and the two-stale-offers case (`game-rendezvous.test.js`). Added: cancel makes the invite answer 404 (S8 in `games.test.js`), and a rematch offer cut off by a drop is not agreed (`online-game.test.js`). Still open: the fake-clock reconnect simulation with scripted drops for rendezvous, and the hosting/resume safety-net test; `game-rendezvous.test.js` still uses real timers in places.

---

## 8. UI and accessibility (old items still open)

- The board is mouse/touch only (no keyboard, no ARIA). The prompt targets people who may have disabilities.
- `menu.js` still uses `div`s with `onclick` for `#close-menu`, `#rules-back`, `#reset-score`. Use `<button>`.  **Status: done.** `#close-menu`, `#rules-back` (both menus) and `#reset-score` are `<button type="button">` with an `aria-label`, reset to their previous look in `style.css`. Test: the results check in `ui.smoke.test.js`.
- The game-over dialog and the lobby have `role="dialog"` but no focus trap, no Escape, no inert background.
- The chat input is locked while the bot "types" and unlocks on any bot message.
- `Menu` does not subscribe to language changes; `LobbyView` and `OnlineControls` do not refresh on `i18n.onChange` (U12). Add the locale parity test (en vs fr key sets).
- Fullscreen error handling overwrites `#messages`; hide the button when `document.fullscreenEnabled` is false.
- `SoundService.play()` does not restart an already playing clip; set `currentTime = 0`.  **Status: done.** `play()` resets `currentTime` before playing. Test: `tests/sound.test.js`.

---

## 9. Companion bot (old items, quick status)

Still present in the code you shared: `reply.llm` flag unused, `_askNext` marks topics before delivery, `updateBoardState` is level-triggered (morale falls every call at `diff >= 5`), the NLU false positives (`seul`, `lost`/`perdu`, `été`), name extraction (`call me back` gives "Back"), gender-neutral French lines, `MessageQueue` can stall if `deliver` throws and cannot cancel an item already typing, and its header says "Nothing is ever lost" while overflow drops items. Fixed since: server-side message roles, GET debug route, body caps, tokens cap, prompt language, server crisis backstop for fi/es/de/it.

---

## 10. Suggested order of work

**Week 1: correctness and safety**
1. Server clock (2.1), `#lose` (2.4), `kick()` and `probe()` (2.3), chat history (2.5).
2. British crowning (4.1) with its test; draw/limit rule parity (4.2).
3. Resume robustness (3.1), `myTurn` bug (3.4).
4. Rate limits, session token on `/chat`, origin policy, id validation (6.1).
5. Windows-proof structure tests (7.1).

**Week 2: the structural fixes**
6. Rematch creates a real room (2.2) and cancel op (3.2), each with tests.
7. One session per page, `GameConnection` (2.9), then split `online.js` (3.3).
8. Decide lobby: Lobby DO (section 5), or keep the mesh with the 3.4 fix.
9. Privacy notice, AI badge, Forget me, French safety copy (6.4).
10. `sync` write cost and server-side state snapshot (6.2, 4.3).

**Week 3: quality**
11. CSP, remove Font Awesome, unsupported-browser fallback (6.3).
12. Keyboard/ARIA board, `<button>` menus, focus traps (8).
13. Docs consolidation, retire patch scripts, formatter commit (7.2).
14. Search-based "hard" AI in a Web Worker (4.2); relay-first ICE policy (2.7).

Definition of done for reconnect: kill Wi-Fi, switch network, lock the phone for 2 minutes, close and reopen the tab, in a first game and in a rematch, with the device clock set 10 minutes wrong; in every case the game is back on the same position within about 10 seconds of the network returning and the chat history is intact.
