# hello-ai: Code Review (Issues & Improvements)

Scope: all files provided (client JS, Cloudflare Worker, tests, `index.html`).
Not provided, so not reviewed: CSS, `package.json`, `wrangler` config, CI.
This is a read-through only; nothing was executed. Items marked **(verify)** are likely issues that deserve a quick test to confirm.

Severity: 🔴 High · 🟠 Medium · 🟡 Low / polish

---

## 0. Top priorities

| # | Sev | Area | Issue |
|---|-----|------|-------|
| 1 | 🔴 | Worker | Conversation is flattened into a single `user` message (role structure lost, forgeable `Assistant:` lines) |
| 2 | 🔴 | Worker | Debug GET branch calls the LLM unauthenticated; weak rate limit; no request-size caps |
| 3 | 🔴 | Safety | Crisis detection is lexicon-only (en/fr); helplines are France/US/UK-centric; LLM prompt hard-codes France's 3114 |
| 4 | 🔴 | Safety | During an active crisis episode, after 2 follow-ups the bot falls back to ordinary canned chatter (incl. "Gladly!" / weather lines) |
| 5 | 🔴 | Privacy | User chat (health, loneliness, distress) goes to the LLM with no in-app notice; `forgetPlayer()` is not reachable from the UI |
| 6 | 🔴 | Rules | British: a man crowned mid-capture can keep capturing as a king **(verify)**; no draw detection, so king endgames can run forever |
| 7 | 🟠 | Prompt | System prompt ignores UI language (starts in French even for English UI); "Ne tutoie la personne" is garbled and conflicts with the "tu" used by scripted French lines |
| 8 | 🟠 | Storage | `createStorage.set` swallows errors, so `ConversationStore`'s quota fallback never runs |
| 9 | 🟠 | NLU | Frequent false positives: `seul` ("only one"), `lost`/`perdu` ("I lost a piece"), `été`→`ete`, `call me back`→name "Back" |
| 10 | 🟠 | UI | Input locks while the bot "types"; clickable `div`s and no keyboard/ARIA support on the board |
| 11 | 🟠 | Compat | Modern-only syntax (`#private`, `||=`, `Object.hasOwn`, `.at`) with no transpile: blank page on older iPads/Safari, which is likely for this audience |
| 12 | 🟠 | AI | "Hard" difficulty is a greedy one-ply heuristic; runs on the main thread |

---

## 1. Worker / LLM proxy (`src/chat/*`)

### 🔴 1.1 Chat history is sent as one flat string
`handler.js`:
```js
{ role: 'user', content: history + " " + messages }
```
`sanitizeMessages()` returns a **string** (`"Utilisateur: …\nAssistant: …"`), so the model sees one user turn.
- A user can type a newline plus `Assistant: …` and forge earlier turns.
- The summary/history is injected into the *user* role rather than system, so it has no instruction hierarchy.
- The summary is LLM-generated from user text and replayed forever, so an injection can persist.

**Fix:** pass a real `messages` array (`system`, then alternating `user`/`assistant`). Put the summary in a clearly delimited system/context block. Strip or escape role-like prefixes.

### 🔴 1.2 Leftover debug GET path
`if (request.method !== 'POST')` runs `env.AI.run(... "What the dog says?")` for any GET to `/chat`. The 405 line is commented out. This is a free, unauthenticated inference endpoint (cost abuse).
**Fix:** restore `405` and delete the debug code.

### 🔴 1.3 Abuse / cost controls
- The rate limiter is an in-memory `Map` per isolate. Workers run many isolates, so it is trivially bypassed; all clients without `CF-Connecting-IP` share the `'unknown'` bucket.
- No body-size limit before `request.json()`.
- `sanitizeMessages(…, 2500)` for `historic`: the second argument is a **message count**, not characters (looks like it was meant as chars). An attacker can send thousands of messages. `previousHistoric`, `historicSummary` and `historicRecent` have **no length cap**.
- No `max_tokens`/`temperature` passed to the model. The "40 words max" rule is only prompt-enforced, then truncated by `cleanReply` after you've paid for the tokens.
- No timeout on `env.AI.run`; the client aborts at 9 s but the Worker keeps running.
- The origin check is not authentication (the `Origin` header is spoofable outside browsers). With `ALLOWED_ORIGINS` unset it defaults to `*` (fails open).

**Fix:**
- Use Cloudflare's Rate Limiting binding, plus Turnstile or a signed short-lived token.
- Check `Content-Length` and cap array lengths and string lengths everywhere.
- Set `max_tokens` (~120).
- Put AI Gateway in front for budgets and logs.
- Fail closed when `ALLOWED_ORIGINS` is empty in production.

### 🟠 1.3b Other handler details
- `body.context` is dereferenced after `request.json()`; a body of `null` throws (500).
- `url.pathname.startsWith('/chat')` also matches `/chatter`, `/chat-anything`. Use an exact match.
- Output is only cleaned of markdown/emoji. There is no check for system-prompt leakage or claims of a human life (the client regex only catches "I am human"-style phrases, and may reject legitimate sentences such as "je suis une personne qui…").
- Consider a moderation or safety classifier pass (e.g. Llama Guard on Workers AI), both on user input (crisis) and on model output.

### 🟠 1.4 System prompt (`prompt.js`)
- `lines.push('- Langue … commence en français')`: ignores `context.language`. English-UI users get a French first LLM reply. Pass the UI language through and use it as the default.
- `Ne tutoie la personne.` is a typo/ambiguity (don't use *tu*? or *do* use *tu*?). Scripted French lines use **tu**, so register is inconsistent between scripted and LLM replies. Decide and make both consistent.
- `Utilise un language (utilise le language demande par l utilisateur)`: garbled; rewrite.
- The prompt says "you can't see the board, don't comment on moves" yet injects a board summary and tells the model it may use it. Clarify.
- The 3114 number is hard-coded for every language and country; the persona list is pan-European. Make the helpline country-aware (or point to a directory such as findahelpline.com) and keep it in sync with `packs/*.safety`.
- `recentDistress` branch in the prompt is effectively dead (see 2.2).
- An 8B model for a potentially vulnerable audience: consider a larger model or at least stricter output validation.

### 🟡 1.5 Misc
- `console.log('Error calling AI:', error)`: add a request id; avoid logging user content.
- Formatting is inconsistent (4-space/2-space/tabs); add Prettier/ESLint.
- Worker tests only cover CORS. Add tests for `sanitize.js`, `buildSystem`, the `historic` path, the rate limit and the 405.

---

## 2. Safety & privacy

### 🔴 2.1 Crisis detection coverage
- Lexicon-only, **en/fr only**. The persona list and the prompt allow other languages ("reply in the language the user asks"), so a Finnish/Spanish/etc. message gets no local safety handling.
- Misses paraphrases and common phrasing ("I can't go on", "je n'en peux plus", typos).
- No negation handling for `crisis` ("I'm not suicidal" triggers it). This is an acceptable trade-off, but note it.
- The guard is in-memory and expires after 15 min of wall-clock, so a page refresh resets it even though the history is persisted.
- Crisis replies are not `immediate`: they go through the normal reading + typing delay (several seconds).

**Fix:** add a lightweight classifier (server-side) as defense in depth; add more languages; make crisis replies immediate; persist the guard window.

### 🔴 2.2 Behaviour *during* an active crisis episode
In `receivePlayerMessage`, `localSafetyReply = crisis || guard.isActive()` turns the LLM **off** for 15 minutes, while `_buildReply` only returns safety text for the first `maxFollowUps = 2` follow-ups. After that the scripted engine answers normally, e.g. `rematch` → "Gladly!", `humor`, weather chat, `fallback` → "All right. Take your time with the game."
Also `chat-context` always reports `recentDistress: false` (see 3.3), and the prompt's distress branch is unreachable.
**Fix:** while the guard is active, only use supportive/safety lines (re-surface resources periodically), suppress event commentary and cheerful openers, and optionally route to the LLM with the distress flag.

### 🔴 2.3 Privacy / transparency
- Conversation text and a summary derived from it (health, loneliness, distress, name) is sent to Cloudflare Workers AI. There is no consent/notice in the UI.
- `forgetPlayer()` exists but is **not wired to any UI control**; users cannot erase their name/history.
- The doc comment in `player-memory.js` claims `publicProfile()` is the *only* data that leaves the browser; in reality `_llmContext()`, hot messages and summaries also leave. Update the docs and the privacy copy.
- Data minimisation: `chat-context` sends `game.position` (board notation) and `lastMoves`, which the server doesn't use meaningfully.
- Chat history lives in plain `localStorage`; on shared devices (care homes, libraries) offer "private mode" / clear on exit.
- UI shows a human first name + city + typing indicator with no visible "AI" badge. Add a clear "AI companion" label (and check EU AI Act transparency obligations, Art. 50, if you serve EU users).

### 🟠 2.4 Third-party loads
`index.html` loads Font Awesome 4.7 CSS (cdnjs) **and** Font Awesome 5.0.6 JS (`use.fontawesome.com`): two icon systems, no SRI, an outdated script, third-party requests (GDPR). You use ~4 icons: inline SVG instead. Add a CSP header.

---

## 3. Companion bot logic (`companion-bot.js`, `nlu.js`, `packs/*`)

### 🟠 3.1 NLU false positives
- **French `seul`/`seule`** → `lonely` (weight 5) fires on "un seul pion / un seul coup" (very common in checkers).
- **`lost` / `perdu`** → `low_morale`; "I lost a piece / j'ai perdu un pion" will trigger sympathy.
- **`bored`**, `no one`, `nobody` → `lonely` (weight 5), which escalates quickly. `down`, `hard`, `kind` ("what kind of…" → thanks), `show` (TV), `read`, `chat` etc. are ambiguous.
- **`été` → `ete`** after accent stripping → `weather_good` fires on "j'ai été fatigué".
- French `mal a` / `mal au` can match unrelated phrases.
- Negation for `low_morale`: "I'm not sure but sad" is wrongly negated (2-word lookback).
- `nlu.js`: `hit.index` comes from `scan` (after idiom replacement) but is applied to `clean.slice(0, hit.index)`. Lengths differ after idioms → offset bug.
- Because every message goes to the LLM (see 3.2), most of these only affect the **fallback** and side-effects (morale, topics), but they still matter offline/on LLM failure.

**Fix:** add context rules (ignore game vocabulary), stop-phrase lists, tests with real transcripts.

### 🟠 3.2 `reply.llm` flag is dead
`_buildReply` sets `llm: true` on many replies but `receivePlayerMessage` never reads it: every non-crisis message triggers an LLM call (cost, latency) including "thanks"/"ok". Either honour the flag or remove it.

### 🟠 3.3 Context builder
`createChatContextBuilder({ crisisActive })` is never given `crisisActive` in `app.js`, so `session.recentDistress` is always `false`. `session.language/hour` are also unused by the bot (it recomputes its own). Remove the dead fields or wire them up.

### 🟠 3.4 Name extraction
- `call me back` / `appelle-moi demain` → name **"Back"** / **"Demain"** (not in stop-lists), stored permanently and sent to the LLM.
- When expecting a name, "I don't know" → "Know" (`don't`→`dont` isn't a stop word).
- Capitalisation breaks `Marie-Claire`, `McDonald`; the character class excludes Greek/Polish/Finnish-specific letters beyond Latin-1 (`Ł`, `Ś`, Greek) even though the personas span those countries.
- Expand stop words, require a capital letter or `my name is`, confirm unusual names.

### 🟠 3.5 Side effects mutate state before delivery is guaranteed
- `_askNext` adds to `discussedTopics` and calls `_pickUnique` for **every** option (even those not chosen, which burns the pool) before `#scheduleOptionalReply`, which can silently return (busy / 20% random skip). The question is lost and the topic is marked as discussed forever.
- In LLM mode, `#deliverReply` is not used on success, so `reply.followUp` timers and scripted `ask` ("how", "name") are never scheduled/marked. Behaviour differs between LLM and fallback paths.
- `updateBoardState` is level-triggered, not edge-triggered: with `diff ≥ 5`, morale drops by 2 on **every** subsequent call (hits -10 quickly). Also `turnCount` increments per capture step, not per turn.

### 🟠 3.6 French grammar vs. persona gender
Scripted FR lines are always masculine ("Enchanté", "content", "ravi") even for female personas (Sofia, Emma, Camille…). `persona.gender` is available but unused. Provide gendered variants or use gender-neutral phrasing.

### 🟡 3.7 Misc
- `persona.speaksFrench` is `true` for every persona (no information); `preferredLanguage` values (Greek, Czech…) can't actually be spoken by the scripted bot.
- Code comments use "her" (assumes female); the prompt says gender is unknown.
- Two sources of truth for results: `ScoreBoard` and `PlayerMemory.lossStreak`/`gamesPlayed`.
- `compactFailures`/backoff are per bot instance, so a new bot per game resets the backoff and may re-hammer a failing proxy.
- In-flight `llm.ask` isn't aborted on `destroy()`.
- `Math.random`/`Date.now` are hard-wired (non-deterministic tests); inject them.

---

## 4. `MessageQueue`

- 🟠 `dropBelow()` can't cancel the item already being "typed" (it was spliced out of `items`). A stale casual line (idle nudge, event commentary) can still appear *before* the real reply and delay it. Allow cancelling an in-flight low-priority item before its typing starts.
- 🟠 `#deliverNow` calls `this.deliver(item)` **before** `#drain()`; if `deliver` throws, the queue stalls until the next `push`. Use `try/finally`.
- 🟡 Header says "Nothing is ever lost", but `maxSize = 4` overflow drops items. Fix the doc.
- 🟡 `immediate` items still wait if `isTyping` is true, so "immediate" isn't guaranteed; reword or enforce.
- 🟡 Eviction removes the *oldest* of the lowest priority, which may not be what you want for conversational ordering.

---

## 5. Storage

- 🟠 **`createStorage.set` never throws** (returns `false`), but `ConversationStore.#save` relies on `try/catch` to halve the hot window on quota errors. With the real storage wrapper this branch is dead; the tests only pass because `FakeStorage` throws. Check the return value.
- 🟠 Keys are unnamespaced (`language`, `ruleset`, `difficulty`, `soundEnabled`, `playerScore`…); prefix them.
- 🟠 Multi-tab: each tab holds in-memory state and writes whole blobs (last write wins). The in-memory `fallback` Map in `createStorage` can also serve stale values if another tab or the user cleared storage. Listen to `storage` events or use BroadcastChannel.
- 🟡 Quota fallback halves messages but never shrinks the summary.
- 🟡 No schema versioning for `PlayerMemory` / scores / `personaScores`.

---

## 6. Game engine & AI

### 🔴 6.1 Rule issues
- **British crowning mid-capture (verify):** in `GameSession.#applyMove`, the continuation check uses a `provisional` state where the man has already been promoted (`menCaptureBackward: false` → promotes even with `keepTurn: true`), then calls `getCaptureOptions(provisional, to)`. A freshly crowned king can then find backward captures and **continue the same turn**. In English draughts the move ends on crowning. The engine's path enumeration stops at promotion, but the session's keepTurn check does not. Add a test: man jumps to king row with a capturable piece behind it.
- **No draw rules / end conditions:** no repetition, no "N moves without capture or man move" (e.g. 25-move for kings in British, 20 in international), and 1-king vs 1-king (flying kings) can loop forever. The self-play tests cap at 300–600 plies, which hides this.
- **No resign, draw offer, undo/hint, or game persistence**; "Restart" does `location.reload()`, losing the game while the chat resumes.
- **First move:** both rulesets start with White. In British/English draughts, Black (dark) normally moves first. Check this is intentional for your audience/variant naming.

### 🟠 6.2 AI strength and behaviour
- `hard` = greedy one-ply heuristic with random tie-breaks (`scoreMove`). No search (minimax/alpha-beta), no quiescence on captures. "Hard" will be beatable by beginners.
- `scoreMove` doesn't reward the capture itself (count of pieces taken); it only penalises being recaptured. It simulates with `keepTurn: false` even on the first step of a multi-jump, and doesn't plan continuations.
- `#computerStep` throws if the AI returns an illegal move. That happens inside a timer, so the game silently stalls. Catch and fall back to a random legal move + report.
- Runs on the main thread; flying-king capture-path enumeration is potentially exponential (`cloneOccupancy` per branch). Move search to a Web Worker with a node/time budget.
- `validateMove` recomputes `getAllLegalMoves` although `GameSession` already caches it; AI uses `GameState.fromJSON(toJSON())` (full validation) for each candidate. Add a fast `clone`.

### 🟡 6.3 Misc
- `GameState.applyMove` trusts the engine for geometry (documented), fine; but `GameSession` doesn't re-validate `humanColor` on rematch (colour never alternates).
- Test coverage gaps: flying kings, Turkish strike (deferred captures), crown-ends-move (British), longest-capture ties, draw/loop scenarios, perft-style move-count tests against known values.

---

## 7. UI & accessibility

- 🟠 **Board is mouse/touch only.** No keyboard navigation, no `role="grid"`/labels, no focus handling, so unusable with a screen reader or keyboard. This matters, as your own prompt targets users who may have disabilities.
- 🟠 Several interactive controls are `div`s with `onclick` (`#close-menu`, `#rules-back`, `#reset-score`, the highlight row): not focusable or keyboard-operable. Use `<button>`; add `aria-label` to the icon-only close/back buttons.
- 🟠 Game-over dialog has `aria-modal` but no focus trap, no inert background, no Escape handling.
- 🟠 Chat input is disabled (`pending`) until the bot's first message of any kind arrives: ~3-5 s at game start and ≥9 s if the LLM times out. Also, `pending` is cleared by *any* bot message (even event commentary), so a user can send again while an LLM answer is still in flight (the earlier answer is then dropped). Decouple: allow typing and queue messages, or add an unlock timeout.
- 🟠 `Menu` doesn't subscribe to `i18n.onChange`; switching language only re-renders the Options screen, leaving other menu text stale.
- 🟡 Fullscreen button should be hidden when `document.fullscreenEnabled` is false (iPhone Safari). The fullscreen error handler overwrites `#messages` (the "your turn" text) and restores it 3 s later, racing with `refreshTurn()`.
- 🟡 `SoundService`: calling `play()` on an already-playing `Audio` won't restart it; set `currentTime = 0` (or clone/preload) so rapid moves are audible.
- 🟡 `BoardView` and others read `globalThis.document` instead of an injected `doc` (inconsistent DI; hurts tests).
- 🟡 Square size via `vmin` ignores the chat panel width; check small screens.
- 🟡 Duplicate element IDs across screens (`options`, `results`, `rules-back`) are fragile.
- 🟡 Global listeners (`Menu` document click, i18n `onChange`) are never removed (fine for SPA lifetime, but add disposal for tests).

---

## 8. Build, compatibility & tooling

- 🟠 **Browser support:** `#private` methods (Safari 15+), `Object.hasOwn`/`Array.prototype.at` (Safari 15.4+), `||=` (Safari 14+). A syntax error in any module = blank page, with no message. Older iPads are plausible for the target audience. Either bundle/transpile (esbuild/Vite `target`) or add a "browser not supported" fallback.
- 🟠 **Cache-busting by hand:** version in two places (`index.html` `APP_VERSION` and `config.js` default `"0.29"`), and a hand-maintained module list guarded only by a test. Replace with a build step producing hashed, minified bundles.
- 🟠 `structure.test.js`: the layering tests filter with `/\/(core|app)\//` on raw paths; on Windows `join()` yields `\`, so these tests match **no files** and silently pass. Normalise paths in all tests. The banned-globals regex also misses `globalThis.document`.
- 🟡 `index.html`: inline `<script>` appears before `<meta charset>` (charset should be within the first 1024 bytes; usually masked by the HTTP header, but fragile). Stray `favicon.ico?` query; obsolete `X-UA-Compatible`.
- 🟡 `tests/packs-index.stub.js` appears unused: confirm or delete.
- 🟡 E2E `game.spec.js` re-wires the app by hand rather than booting `createApp`, so it can pass while real wiring is broken.
- 🟡 No linter/formatter, `// @ts-check`/`tsc --checkJs`, coverage, or CI config in view. Add parity tests: `locales/en` vs `fr` keys, `packs/en` vs `fr` structure (events × tones, text keys).
- 🟡 `EventBus` swallows handler errors (good for resilience) but can hide failures in tests; consider a test-mode rethrow.

---

## 9. What's already good

- Clean layering (core/app/ui/chat), explicit DI, event bus; DOM-free engine.
- All user/LLM text rendered via `textContent` (no XSS surface).
- Crisis detection is local and doesn't depend on the network.
- Robust storage wrapper concept, compaction with tickets/commit/abort, hard limits.
- Good test seeds for engine, session, store, and LLM client.

---

## 10. Suggested roadmap

**Week 1 (safety/cost):**
- Remove the GET debug route.
- Send proper `messages` roles.
- Cap sizes and lengths, add `max_tokens`.
- Add a real rate limiter and a token or Turnstile.
- Pass UI language to the prompt; fix the `tu`/`vous` wording.
- Add an AI badge, a privacy notice and a "forget me" button.
- Fix crisis-episode behaviour (2.2); region-aware helplines.

**Week 2 (correctness):**
- Fix the storage return-value handling.
- Fix NLU false positives and name extraction; honour or remove `reply.llm`.
- Fix `_askNext` state mutation; edge-trigger morale.
- Fix the British crowning rule; add draw detection and tests.
- Catch the AI failure in `#computerStep`.

**Week 3 (UX/quality):**
- Keyboard/ARIA board and button-based menus; non-blocking chat input.
- Bundle/transpile with a browser target; inline SVG icons; CSP.
- Search-based "hard" AI in a Web Worker; game persistence/resign.
- CI with lint, type-check, unit, e2e and parity tests.
