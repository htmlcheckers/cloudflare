# BUGFIX_PLAN.md

Static review of the `hello-ai` repository (client, Worker, Durable Objects, tests, docs).
Nothing here was executed: every item names the code path that causes it, so please reproduce or add the suggested test before applying a fix.

Severity: **High** = wrong results, broken feature, or integrity/security hole. **Medium** = visible malfunction in a realistic scenario. **Low** = edge case, hygiene, stale docs.

| # | Sev | Area | Summary |
|---|-----|------|---------|
| 1 | High | Worker | Game-room WebSocket can never authenticate (always 401) |
| 2 | High | GameRoom | `push` trusts client `status`/`result`, never verifies MACs, and can roll history back |
| 3 | High | Game core | Draw by step limit is reported as a **computer win** |
| 4 | High | Auth | Session token lives 1 h but is never refreshed (LLM chat and lobby die silently) |
| 5 | High | Privacy | "Forget me" can be undone by an in-flight summary |
| 6 | High | Scores | Resuming a finished computer game awards the win again |
| 7 | High | Storage | 20-entry index evicts a live online game (and its seat secret) |
| 8 | Med | Chat | `ConversationStore` quota fallback is dead code |
| 9 | Med | Worker | Prompt-leak filter does not match the current English prompt |
| 10 | Med | Worker | `/chat` fails open when `SESSION_SECRET` is unset |
| 11 | Med | TURN | Metered success returns `ttl: 60`; check script reports a false failure |
| 12 | Med | Bot | `gamesPlayed` not counted when the greeting is skipped |
| 13 | Med | Bot NLU | French lexicon entries with accents never match; negation offset bug |
| 14 | Med | Bot NLU | Name capture turns "I'm tired" into the name "Tired" |
| 15 | Med | Online | Async move MAC can reorder consecutive capture steps, causing a false desync |
| 16 | Med | Online | Concurrent `ensureGameContext` creates several sessions; listeners leak on `stop()` |
| 17 | Med | Net | `BootstrapClient.request` has no default timeout (greeter can stall forever) |
| 18 | Med | i18n | French pack mixes *tu* and *vous*; its test cannot catch it |
| 19 | Low | Misc | See the list at the end |

---

## 1. Game-room WebSocket can never authenticate (High)

**Where:** `src/online.js` (`handleOnline`), `src/games.js`, `public/assets/js/net/room-socket.js`

**Problem.** `/api/ws/lobby` is handled *before* the session check, because browsers cannot set an `Authorization` header on a WebSocket (the token travels in the `hello` message). `/api/games/:id/ws` is routed by `handleGamesRoutes`, which runs *after* `readToken(...)` returns 401 for the missing header. `RoomSocket` sends only a seat secret in `hello`, so in a real browser the socket is always refused and the app silently falls back to polling. Tests use `FakeSocket`, so nothing catches it (manual-test row *p* is still "Not run yet").

**Fix.** Dispatch the room socket upgrade before the session gate, like the lobby one. The room authenticates the seat itself in `hello`.

```js
// src/online.js, right after the /api/ws/lobby block
const roomWs = /^\/api\/games\/[A-Za-z0-9_-]{8,64}\/ws$/.test(path);
if (roomWs && request.method === "GET" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
  const handled = await handleGamesRoutes(request, env, {
    path, cors, jsonResponse, limited, readJson, now, session: null
  });
  if (handled) return handled;
}
```

`handleGamesRoutes` already uses `session && session.id`, so a `null` session rate-limits by IP only.

Also add to `GameRoom.fetch` for `ws`: an idle alarm for unauthenticated sockets (as `Bootstrap.acceptSocket` does with `SOCKET_TTL_MS`), otherwise anonymous sockets can pile up.

**Test.** A Worker-level test that sends an upgrade request to `/api/games/<id>/ws` *without* `Authorization` and expects 101 (or a Durable Object stub call), not 401.

---

## 2. `GameRoom.#push` trusts the client (High)

**Where:** `src/game-room.js` (`#push`), `src/game-room.js` (`verifyStepMac`), `public/assets/js/net/games-client.js` (`errorKind`), `public/assets/js/app/move-outbox.js` (`onConflict`)

Three related problems:

1. **Unverified MACs.** `verifyStepMac` is exported and tested but never called. Each side is supposed to relay the opponent's moves with the opponent's MAC; the server stores whatever string it receives. A player can push a *different but legal* history, including fabricated opponent moves.
2. **Client-declared result.** `room.status = ... body.status === "over"` and `room.result = body.result` (any object) are accepted from a push. Either player can end the game and name themselves the winner. The result object is also stored and relayed unvalidated.
3. **Rollback.** "The room replaces its snapshot regardless of revision." A stale tab can overwrite a longer log with a shorter one. The client already knows how to handle `409 conflict` / `409 ahead` (`errorKind`, `MoveOutbox.onConflict`) but the server never returns them.

**Fix.**

```js
// inside #push, per step, after applyStep succeeds:
const mover = room.seats[applied.color];
if (mover?.secret) {
  const ok = await verifyStepMac(mover.secret, room.id, state.revision, step.from, step.to, step.mac);
  if (!ok) return Response.json({ rejectedAt: i, error: "bad-mac" }, { status: 422 });
}

// before replacing the stored log: it must be an extension of what we have, or vice versa
const stored = room.log;
const isPrefix = (a, b) => a.length <= b.length && a.every((s, k) => s[0] === b[k][0] && s[1] === b[k][1]);
const incoming = addedLog;
if (stored.length && !isPrefix(stored, incoming)) {
  const code = isPrefix(incoming, stored) ? "ahead" : "conflict";
  return Response.json({ error: code, rev: room.rev, tail: [] }, { status: 409 });
}

// status/result: derive from the replay only
room.status = outcome ? "over" : room.status === "waiting" ? "waiting" : "playing";
room.result = outcome || null;   // ignore body.status / body.result
```

Notes:
- Resign and draw already go through `event`, so dropping `body.status`/`body.result` loses nothing. Update `flushOnLeave` and `pushOnlineMoves` to stop sending them (or keep sending, server ignores).
- `#authenticate` sets `seat.secret` in memory for hash-only seats but the value is only persisted if a later `#save` happens. Call `#save` once when a secret is first learned, so MAC checks are possible from then on.
- Decide policy for legacy steps without a MAC (reject once the mover's secret is known, or allow and mark unverified).

**Tests.** Push with `status:"over"` + forged `result` is ignored; push with a wrong MAC returns 422; push of a shorter log returns 409 `ahead`; push of a divergent log returns 409 `conflict`.

---

## 3. A draw by step limit is reported as a computer win (High)

**Where:** `public/assets/js/app/game-session.js` (`roleOf`, `#checkGameOver`, `restore`)

**Problem.** `stepLimitOutcome` returns `winnerColor: null`. `roleOf(null)` evaluates `null === this.humanColor ? "player" : "computer"` and returns `"computer"`. The `game:over` event then has `winner: "computer"` with `winnerColor: null`. Effects: the computer's score is incremented (`scores.increment`), the companion says `botWin`, and `lossStreak` increases, while the dialog correctly shows "Draw".

**Fix.**

```js
roleOf(color) {
  if (color == null) return null;
  return color === this.humanColor ? "player" : "computer";
}
```

`restore()` has the same call for `replayed.outcome.winnerColor`. In `ChatController` use `over.winner === null` to skip the win/lose commentary (or send a neutral line).

**Test.** Replay a log of length `MAX_GAME_STEPS` and assert `winner === null`.

---

## 4. Session token expires after 1 h and is never refreshed (High)

**Where:** `src/session-auth.js` (`TOKEN_TTL_MS`), `public/assets/js/net/bootstrap-client.js`, `public/assets/js/app.js` (`getAuthHeaders`), `public/assets/js/online/session.js`

**Problem.** `ensureChatSession()` returns the cached `client.token`; `ensureGameContext` only re-checks the 24 h *certificate*, not the 1 h *token*. After an hour of page lifetime `/chat` answers 401 and the bot silently falls back to scripted replies. The lobby node (`greet`, `join`, `answer`) uses the same client and has no 401 handling either, so greeter duty and re-anchoring break. Only `GamesClient` refreshes on 401.

**Fix.** Make `BootstrapClient` own refresh: remember the keys and `expiresAt`, refresh when close to expiry, and retry once on 401.

```js
// bootstrap-client.js
async session({ sp, ap }) {
  ...
  this.keysUsed = { sp, ap };
  this.expiresAt = data.expiresAt;
  this.token = data.token;
  ...
}

#refreshing = null;
async #refresh() {
  if (!this.keysUsed) return;
  this.#refreshing ||= this.session(this.keysUsed).finally(() => { this.#refreshing = null; });
  await this.#refreshing;
}

// in request(), before sending an authenticated call:
if (auth && this.token && this.expiresAt && this.expiresAt - this.now() < 60_000) await this.#refresh();
// and on a 401 response (once): await this.#refresh(); retry.
```

`LlmClient` then needs nothing extra, because `getAuthHeaders` reads `client.token` after `request` refreshed it (expose `await client.freshToken()` from `ensureChatSession`).

**Test.** Fake clock past `expiresAt`; the next `request` must call `/api/session` once and succeed.

---

## 5. "Forget me" can be undone by an in-flight summary (High)

**Where:** `public/assets/js/chat/bot/conversation-store.js`, `companion-bot.js` (`#compactIfNeeded`, `forgetPlayer`)

**Problem.** `destroy()` deliberately does not cancel an in-flight summary. `clear()` resets `inFlight = null` and the state, but a pending `commitCompaction(ticket, summary)` afterwards sets `state.summary` and saves it. The player pressed "Forget me" and the summary of what they said comes back.

**Fix.** Give every ticket an epoch; `clear()` bumps it; `commitCompaction` refuses a ticket from an older epoch.

```js
constructor() { ...; this.epoch = 0; }
clear() { this.epoch++; ... }
beginCompaction() { ...; return { ids, messages, previousSummary, epoch: this.epoch }; }
commitCompaction(ticket, summary) {
  if (ticket.epoch !== this.epoch) return false;   // cleared meanwhile
  ...
}
```

`abortCompaction` should also be ticket-aware so it does not clear a newer ticket's `inFlight`.

**Test.** `beginCompaction()`, `clear()`, `commitCompaction(ticket, "x")` → `false` and `summary === ""`.

---

## 6. Resuming a finished computer game awards the win again (High)

**Where:** `public/assets/js/app.js` (`game:over` handler, `restoreComputerGame`), `ui/menu.js` (`#computerGamesSection`), `game-session.js` (`restore`)

**Problem.** `restore()` of a finished log emits `game:over`. The app's handler increments `scores` (and per-persona scores) for every computer game over event. The saved-games list shows finished computer games too (no status filter), so each "Resume" click adds a point.

**Fix.**
1. Emit `resumed: true` on the `game:over` that `restore()` sends, and skip scoring/`markOver` for it:

```js
// game-session.js restore()
this.bus.emit("game:over", { winner: ..., winnerColor: ..., reason: ..., resumed: true });
// app.js
bus.on("game:over", ({ winner, resumed }) => {
  if (resumed || session.opponentKind !== "computer") return;
  ...
});
```
2. In `Menu.#computerGamesSection`, list only `status === "playing"` records (finished ones are history, not resumable).

**Test.** Resume a finished record twice; scores stay unchanged.

---

## 7. The 20-entry game index can evict a live online game (High)

**Where:** `public/assets/js/services/game-store.js` (`pruneEntries`, `INDEX_LIMIT`)

**Problem.** Every computer game now creates its own record, and computer and online games share one index capped at 20, sorted by `updatedAt`. After 20 newer games, an unfinished online game's record (including `seatSecret`) is deleted locally. The server room still exists but the player can no longer prove their seat.

**Fix.** Evict in priority order: expired, then finished, then computer games, and only last unfinished online games. Alternatively use separate quotas.

```js
const rank = (e) => (e.status === "over" ? 0 : e.opponentKind === "computer" ? 1 : 2);
// when over the limit, remove the lowest rank first (oldest within a rank)
```

**Test.** Create one online playing game, then 25 computer games; the online record must survive.

---

## 8. `ConversationStore` quota fallback is dead code (Medium)

**Where:** `conversation-store.js` (`#save`), `services/storage.js`

`createStorage().set()` never throws, it returns `false`. `#save` expects an exception (the test `FakeStorage` throws, which hides this), so on a full storage nothing is trimmed and the conversation is silently not persisted.

```js
#save() {
  const write = () => this.storage.set(this.key, JSON.stringify(this.state)) !== false;
  if (write()) return;
  const { messages } = this.state;
  this.state.messages = messages.slice(Math.floor(messages.length / 2));
  write();
}
```

Make `FakeStorage` in the tests return `false` as the real one does (keep one throwing variant for third-party storages).

---

## 9. Prompt-leak filter does not match the current prompt (Medium)

**Where:** `src/chat/sanitize.js` (`LEAK`), `src/chat/prompt.js`

The system prompt is now English (`Rules:` / `Context:`), but `LEAK` looks for the old French headings (`règles`, `contexte`). A model echoing the prompt slips through. Conversely, a normal French reply containing "contexte :" is dropped.

```js
const LEAK = /(?:^|\s)(?:rules|context|r[èe]gles|contexte)\s*:\s*(?:[-•]|\w+ are\b)|<\/?memoire>|system prompt|instructions? syst[èe]me/i;
```

(or, more robustly, check for a few distinctive prompt sentences such as "You are an AI, a computer program"). Add a test with `"Rules: - You are an AI..."`.

---

## 10. `/chat` fails open without `SESSION_SECRET` (Medium)

**Where:** `src/chat/handler.js`

Authentication and the per-token rate limit are inside `if (env.SESSION_SECRET) { ... }`. If the secret is missing (misconfigured deploy, or a copied environment), the endpoint accepts any same-origin request with **no rate limit at all**, and each call runs a 70B model.

```js
if (!env.SESSION_SECRET) {
  if (env.ALLOW_ANON_CHAT !== "true") return respond({ error: "unavailable" }, 503);
  if (await limited(request, env, "chat", 20, Date.now())) return respond({ error: "slow-down" }, 429);
} else { ...existing token logic... }
```

---

## 11. Metered success returns `ttl: 60` (Medium)

**Where:** `src/ice.js`, `scripts/check-turn.mjs`, `docs/turn-provider.md`

`let ttl = provider === "stun" ? 3600 : 60;` and only the Cloudflare branch raises it. On a successful Metered call `ttl` stays 60, so: the Worker re-calls Metered every ~30 s (quota), clients re-request every 30 s against a 10/min limit, and `check-turn.mjs` prints "ttl 60 means the provider failed" for a healthy setup. The comment says Metered credentials are re-fetched hourly.

```js
if (provider === "metered") { remote = await fromMetered(env, fetchImpl); ttl = 3600; }
```

Add a test asserting `ttl === 3600` after a successful Metered response.

---

## 12. `gamesPlayed` not counted when the greeting is skipped (Medium)

**Where:** `companion-bot.js` (`start`, `triggerEvent("start")`)

`start()` only calls `triggerEvent("start")` when the last chat is older than 4 h. `recordGameStarted()`, the turn/mood reset and the follow-up question timer all live inside that branch. Games started within 4 h are not counted, so "You have played together before" and `startAgain` logic drift.

Move `this.memory.recordGameStarted()` into `start()` before the `shouldGreet` check (and keep the idle-question timer independent of the greeting).

---

## 13. French lexicon words with accents never match; negation index mismatch (Medium)

**Where:** `chat/bot/nlu.js`, `packs/fr.js`

- Input is normalised (accents stripped, apostrophes → space), but lexicon words are used raw: `"qui êtes-vous"`, `"vous êtes qui"`, `"qui vous êtes"` can never match, so `who_are_you` is dead in French. `"comment allez vous"` is also listed twice.
- `negation.test(clean.slice(0, hit.index))` uses an index found in `scan` (after idiom replacement) against `clean`; if an idiom changed the length the slice is wrong.

```js
const prep = (w) => normalizeText(w).replace(/-/g, " ");
matchers[intent] = data.words.map((word) => ({ word, re: new RegExp("(?:^|[^a-z0-9])" + escapeRegExp(prep(word)) + "s?(?![a-z0-9])") }));
// normalise hyphens in the input too: .replace(/-/g, " ") in normalizeText
...
if (data.negatable && pack.negation.test(scan.slice(0, hit.index))) continue;
```

Also consider false positives in the lexicon: `un seul pion` triggers *lonely* (weight 5), `bad move` triggers low morale. Add a game-talk idiom (`un seul pion` → `un pion`) or lower these weights when `topIntent` is outweighed by game words.

---

## 14. Name capture turns "I'm tired" into the name "Tired" (Medium)

**Where:** `nlu.js` (`extractName` with `expecting`), `companion-bot.js` (`_buildReply`)

When a name question is pending, any 1–3 word reply without `?` yields its last non-stop word. `"I'm tired"` → `Tired`, `"I'm fine"` → `Fine`, which the bot then greets and stores. The unit test only covers `expecting = false`.

```js
// _buildReply
const expectingName = pending === "name" && nlu.topIntent === "fallback";
const name = this.nlu.extractName(raw, expectingName);
```

Also reject candidates that appear in any lexicon list (`nlu.matchedWords`). Add tests for `"I'm tired"` and `"Je suis triste"` while a name is pending.

---

## 15. Async MAC can reorder consecutive capture steps (Medium)

**Where:** `app/remote-opponent.js` (`onLocalMove`)

Each step computes its MAC with `Promise.resolve(this.moveMac(...)).then(send, ...)`. A multi-capture is several consecutive local steps by the same player; two `crypto.subtle.sign` promises are not guaranteed to resolve in call order. If step *n+1* is sent first, the peer sees `msg.rev !== session.state.revision` → `desync` and the game is aborted. `createOfflineRemote.onLocalMove` has the same pattern.

Serialise with a promise chain:

```js
#sendChain = Promise.resolve();
onLocalMove({ from, to }) {
  const rev = this.session.state.revision;
  const notation = ...; // capture state now, not later
  this.#sendChain = this.#sendChain
    .then(() => (typeof this.moveMac === "function" ? this.moveMac(rev, from, to) : ""))
    .catch(() => "")
    .then((m) => this.moveOutbox.sendMove({ rev, from, to, mac: m || "" }, { t: "move", from, to, rev: rev - 1, n: notation, ...(m ? { m } : {}) }));
}
```

Note the current code reads `state.toNotation()` inside `send`, after the MAC await, so it can read a *later* position. Capturing `n` synchronously fixes that too.

**Test.** A `moveMac` stub that resolves the first call later than the second; the peer must still receive moves in order.

---

## 16. Duplicate sessions and listener leaks in `online.js` (Medium)

- `ensureGameContext()` has no single-flight. `open()` calls `refreshMyGames()` (which may call it) while `ensureNode()` runs; both create an identity + `/api/session`. The `session` bucket allows 10/min per IP, so reconnect loops can hit 429. Memoise: `state.contextPromise ||= build().finally(() => state.contextPromise = null)`.
- `stop()` removes the `visibilitychange` handlers it stored, but not the anonymous `online` window listener or the `recheckConnection` visibility listener added at creation. Keep references and remove them. Also cancel the `setTimeout` chain in `confirmFinishedGame` on `stop()`.

---

## 17. `BootstrapClient.request` has no default timeout (Medium)

`timeoutMs` defaults to `0`, so `greet`, `join` and `answer` can hang forever on a stalled connection. `Greeter.tick()` schedules the next tick in `finally`, so one stalled `greet` freezes greeter duty. Default to ~10 s for bootstrap calls (`greet`, `join`, `answer`, `turn`).

---

## 18. French register is inconsistent (Medium)

The server prompt and most French lines use *vous*, but `fr.js` contains *tu* forms: `Installe-toi bien au chaud`, `Lance une nouvelle partie`, `Et chez toi`, `Respire un grand coup`, `j'aime bien t'écouter`, `avec toi`, `Continue si vous voulez`, `Racontez-moi ... Prenez ...` (mixed). The guard test `French pack lines do not mix tu and vous forms` uses `/(tu|ton|ta|tes|te|toi|t')/` without word boundaries, so it matches substrings of ordinary words and only flags lines that also contain *vous*; it does not detect pure *tu* lines at all.

Fix the lines (`Installez-vous`, `Lancez`, `Et chez vous`, `Respirez`, `vous écouter`, `avec vous`) and rewrite the test:

```js
const tu = /\b(tu|toi|ton|ta|tes|t'|te)\b|-(toi|tu)\b/i;
assert.deepEqual(lines.filter((l) => tu.test(l)), []);
```

---

## 19. Smaller items

**Behaviour**
- `OnlineNode.quickMatch` sorts by `exp` and calls it "oldest first", but `exp` moves with each 60 s refresh. Publish a `createdAt` in the listing or sort by id order of first sight.
- `GameRoom.#sync` after both seats confirm resets `room.turn` to `"white"`. `claim-abandon` for async games then checks the wrong side. Keep the real `turn` (or compute it from `rev`).
- There is no UI for `claim-abandon` and no "claim the win" button, but `docs/online-manual-test.md` (row *g*) and `persistence-decisions.md` still describe one. Either add the button (server support exists) or update the docs. Without it, a game with an absent opponent can only be resigned.
- `GameSession.freeze()` cancels all session timers, including the ping loop and the move-outbox timers. A frozen player stops pinging, so the peer shows "disconnected". Exempt the transport timers or keep pinging.
- `CompanionBot._buildReply` marks replies with `llm: true`, but `receivePlayerMessage` calls the LLM for **every** non-crisis message and the flag is unused. Scripted answers to `bot_check`, `goodbye`, `who_are_you` etc. are therefore overridden, and the `ask`/`followUp` bookkeeping is skipped. Decide: honour the flag, or delete it and the dead branches.
- `LlmClient`/server: `sanitizeMessages` always strips a leading assistant message, so the summary request can drop the greeting; if the batch has no user message the server answers 400 and compaction backs off repeatedly. Send the batch from the first user message, or accept a leading assistant message for the `historic` action.
- `prompt.js` tells the model it has no home or lived experience, while the persona lines say "you live in {city}". Reword to "your fictional profile says ...; never present it as real" and drop the city from the default context if not needed.
- `rate-limit.js` fallback: `hits.clear()` at 5000 keys resets every limiter. Use LRU eviction instead. Missing `CF-Connecting-IP` collapses everyone into the `unknown` bucket in local dev.
- `readJson` reads the whole body before checking `MAX_BODY`; check `Content-Length` first as `chat/handler.js` does.
- Client `normalizeText` is lossy for `LlmClient` replies containing `_`/`>`: `cleanReply` strips `[*_#`>]` from ordinary text (e.g. `snake_case`). Strip only markdown at word boundaries.
- The `crisis` follow-up logic keeps the LLM off for 15 minutes after any crisis phrase, including negated ones (`"I don't want to die"` matches `want to die`). Acceptable as a safe default, but worth a conscious decision and a comment.
- Cosmetic: online.css and style.css define several rules more than once (`.menu-lobby .lobby-status`, `@media (max-width: 600px)` blocks); fixed-position buttons overlap on landscape phones shorter than ~420 px.

**Tests**
- `tests/worker-online.test.js`: `[g1, g2, g3].find(async ...)` is always truthy (a Promise), so `owner !== undefined` asserts nothing. Resolve the ids first, then `find`.
- `tests/move-outbox.test.js`: the test "reconnect flush resends unacknowledged moves and never pushes" is duplicated.
- `tests/conversation-store.test.js`: `FakeStorage` throws on `set`, the real `createStorage` returns `false` (see item 8).
- Add the missing tests listed in each item above (WebSocket without header, push validation, step-limit draw, token refresh, forget-me race, rescore on resume, eviction).

**Docs and leftovers**
- `docs/ui-decisions.md` D2 says the board is not flipped; `BoardView` now flips it with CSS `order`. Mark it done.
- `README.md` has two "run locally" headings (the second is the deploy command), and still says today's server stores no moves while `GameRoom` does.
- `docs/online-manual-test.md` rows *g* and *k* describe removed behaviour; rows *o*, *p*, *q* have never been run (and *p* would have exposed item 1).
- `scripts/apply-online-patch.mjs` (and `tests/apply-patch.test.js`) patch edits that are long since applied and its locale keys (e.g. `onlineClaimWin`) no longer exist. Remove it or move it to `scripts/archive/`.

---

## Suggested order

1. **Security/integrity:** items 1, 2, 10 (Worker only, no client change needed apart from 1's test).
2. **Wrong results:** 3, 6, 7, 5 (small, self-contained, each has a one-line test).
3. **Reliability:** 4, 15, 17, 16, 11.
4. **Chat quality:** 12, 13, 14, 18, 9, 8.
5. Items in section 19, docs and test hygiene last.
