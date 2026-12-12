# Multiplayer and Game Management: Architecture, Dynamics and Improvement Options

Scope: how the checkers app handles identity, discovery, matchmaking, live play, disconnection, resume and cleanup, written so the same model can host other games (turn-based or real-time). Each section ends with **Today** (what the code does) and **Better** (what could be improved, with library options).

> Library names and capabilities below are from general knowledge. Check current maintenance status, licence and Cloudflare Workers compatibility before adopting any of them.

---

## 1. Summary

The app is a **peer-first** multiplayer system on Cloudflare:

| Concern | Today |
|---|---|
| Identity | Ephemeral ECDSA/ECDH key pair per browser, server-signed 24 h certificate, HMAC session token (1 h) |
| Discovery (lobby) | Custom gossip mesh over WebRTC (Plumtree-style push, anti-entropy digests, peer shuffling), bootstrapped by rotating "greeter" peers and optionally a WebSocket "anchor" tier |
| Matchmaking | Public listing (names a room + claim secret), quick match (oldest compatible listing), private invite link |
| Game room | One Durable Object per game: seats, move log, MACs, signal mailbox, retention alarms, optional WebSocket for change notices |
| Live transport | WebRTC data channels (`game` + `chat`), signalling encrypted end to end through the room mailbox |
| Reliability | Local checkpoint first, per-move ack, one P2P resend, then server push; reconcile on resume; freeze on conflict |
| Rules | Pure, DOM-free core (`core/`), replayed on the server to validate pushes |
| Persistence | `localStorage` game store (index, TTLs, quota handling), server copy only as a mailbox |

The strongest ideas (pure rules core, move log as the single source of truth, local-first checkpoints, explicit reconciliation policy) are reusable as they are. The costliest part to maintain is the **custom lobby mesh** and the **dual path (P2P plus server)** for moves.

---

## 2. Layered model (game-agnostic)

```mermaid
flowchart TB
  subgraph Game plugin
    R[Rules core: state, legal moves, apply, outcome]
    V[View: board / canvas / UI]
  end
  subgraph Platform
    S[Session: lifecycle, turn order, history, events]
    O[Opponent port: computer or remote]
    L[Lobby and matchmaking]
    RM[Room: seats, log, mailbox, retention]
    T[Transport: P2P channel or WebSocket]
    P[Persistence: local store plus server mirror]
    ID[Identity and auth]
    C[Chat and social]
  end
  V --> S
  S --> R
  S --> O
  O --> T
  L --> RM
  RM --> T
  S --> P
  ID --> L
  ID --> RM
  C --> T
```

What already exists and maps one to one:

| Layer | Files today | Reusable as is? |
|---|---|---|
| Rules core | `core/game-state.js`, `rules-engine.js`, `replay.js`, `rulesets.js` | Pattern yes, code no (checkers specific) |
| Session | `app/game-session.js` | Mostly: owns state, log, MACs, events, freeze, restore |
| Opponent port | `app/opponent.js`, `remote-opponent.js` | Yes: `kind`, `onTurnStart`, `onLocalMove`, `dispose` |
| Outbox | `app/move-outbox.js` | Yes, game-agnostic |
| Reconcile | `app/resume.js` | Yes for any append-only log |
| Room | `src/game-room.js` | Needs a pluggable `applyStep` instead of checkers `replay` |
| Lobby | `net/mesh.js`, `gossip.js`, `greeter.js`, `election.js`, `node.js` | Yes but very heavy (see section 5) |
| Transport | `net/peer-link.js`, `room-socket.js`, `game-rendezvous.js` | Yes |
| Persistence | `services/game-store.js` | Mostly (record schema has checkers fields) |

### 2.1 Game plugin contract (proposal)

To host another game, the platform should only depend on this small interface:

```ts
interface GameDefinition<State, Step, Result> {
  id: string;                         // "checkers", "connect4", "pong"
  mode: "turn-based" | "real-time";
  players: { min: number; max: number };
  initial(config): State;
  validate(state: State, step: Step, actor: Seat): { ok: boolean; error?: string };
  apply(state: State, step: Step): State;        // deterministic, no I/O, no Date, no Math.random
  outcome(state: State): Result | null;
  serialize(step: Step): string;      // used for MAC / signature input
  digest(state: State): string;       // desync detection
}
```

Everything else (lobby, rooms, resume, chat, ratings) stays in the platform. Today `GameRoom` and `resume.js` import checkers code directly (`replay`, `RulesEngine`); that is the main coupling to remove.

---

## 3. Game lifecycle dynamics

```mermaid
sequenceDiagram
  participant A as Player A (host)
  participant W as Worker
  participant R as GameRoom DO
  participant B as Player B (guest)

  A->>W: session (public keys) -> certificate + token
  A->>R: create room (seat A, invite hash)
  A->>A: save local record, show waiting card
  Note over A,B: Public: listing in lobby. Private: invite link
  B->>W: session
  B->>R: join (invite secret, seat secret)
  R-->>B: seat + room snapshot
  loop until connected
    A->>R: sync / signal (encrypted SDP offer)
    B->>R: sync / signal (encrypted SDP answer)
  end
  A-->>B: WebRTC data channels open (game, chat)
  loop each move
    A->>A: checkpoint to local store, then send move + MAC
    B->>B: validate with rules, checkpoint, ack
  end
  A->>R: resign / confirm (final state)
  B->>R: confirm
  R->>R: both confirmed, delete room
```

### 3.1 Phases

1. **Identity.** Browser generates keys, asks `/api/session` (Turnstile optional), gets certificate and bearer token. Token refresh is automatic in `BootstrapClient`.
2. **Discovery.** Public games are signed presence records gossiped through the mesh. Each listing only names a room id and a claim secret; the seat is always claimed on the server, never over the mesh.
3. **Matchmaking.** Three entry points converge on the same `joinRoomInvite`: listing click, quick match (tries oldest listings until one is accepted), invite link.
4. **Rendezvous.** `GameRendezvous` polls (or listens on a room WebSocket) and exchanges encrypted offers and answers through the room mailbox. White offers, Black answers, retries use fresh connection ids.
5. **Live play.** Moves travel on the data channel with revision, MAC and (at end of turn) notation. The receiver validates with the same rules engine and replies with an ack.
6. **Degradation.** Missing ack leads to one resend, then a server push of the signed log. A closed channel pushes immediately.
7. **Resume.** Local checkpoint is painted first, the server copy is fetched, `reconcile()` decides: continue, fast-forward, push local tail, server-over, or conflict (freeze, overwrite nothing).
8. **End and cleanup.** Result is derived from the log on both sides. Each seat calls `confirm`; the room is deleted when both confirm, or after 24 h from the first confirmation.

### 3.2 State ownership

| State | Owner | Notes |
|---|---|---|
| Authoritative move log | Both browsers (peer-first) | Server holds a copy only while one side may be unreachable |
| Seat secrets | Browser, plus server room | Server needs the secret to verify MACs |
| Listings | Mesh (soft state, TTL 150 s) | Tombstones on withdraw |
| Signals | Room mailbox (TTL 2 min, max 20) | End-to-end encrypted |
| Chat (human) | Data channel only | Never stored |
| Chat (companion) | Browser store plus LLM proxy | Summaries in browser |

---

## 4. Turn-based versus real-time

The current design is turn-based. Reuse for other game types depends on which parts are kept.

| Aspect | Turn-based (current) | Real-time (what changes) |
|---|---|---|
| Unit of sync | A move appended to a log | Input events or state snapshots at a tick rate |
| Ordering | Strict alternation, revision counter | Tick numbers, sequence numbers per input |
| Reliability | Ordered, reliable channel plus ack | Unreliable/unordered channel for state, reliable for events |
| Authority | Rules replay by either peer or server | Server authoritative simulation (anti-cheat) or deterministic lockstep |
| Latency hiding | None needed | Client prediction, reconciliation, interpolation |
| Resume | Replay log from start | Snapshot plus recent inputs |
| Server role | Mailbox | Simulation host or relay with tick loop |
| Persistence | Full log (small) | Periodic snapshots, usually not kept |

Reusable for real-time without change: identity, lobby, room creation, invite links, chat, rematch, presence, connectivity detector, rate limits.
Needs replacing for real-time: `MoveOutbox` (resend model), `reconcile` (log prefix model), `GameRoom.push` (full-log replacement), data channel config (`ordered: true` for everything).

Suggested structure: define two **sync strategies** behind the Opponent port.

- `LogSync` (today): append-only log, outbox, reconcile. Good for chess, checkers, cards, board games, async play.
- `TickSync` (new): input stream with tick ids, server or host authoritative, snapshot catch-up. Good for action games.

---

## 5. Component review and improvement options

### 5.1 Lobby and discovery (largest complexity)

**Today.** Custom gossip mesh (`mesh.js` ~700 lines, `gossip.js`, `greeter.js`, `election.js`, `node.js`, `lobby-socket.js`) with signed presence records, digests, shuffle, routed encrypted signalling, greeter rotation via weighted lottery, anchor election over a WebSocket, plus simulated tests (80 peers). It is technically solid and well tested, but it solves a problem (a server-free, load-flat lobby at large scale) the app does not have yet. The server already runs Durable Objects, WebSockets (`Bootstrap` DO) and a per-game DO. The lobby listing is also unauthenticated soft state that clients must trust, and the mesh needs TURN-free direct connections to many strangers (IP exposure, `Hide my IP` workaround).

**Better.**
- A **Lobby Durable Object** (one per shard, hibernating WebSockets): clients connect, publish/withdraw listings, receive a diff stream. A few hundred lines. Listings are server-validated, no gossip, no election, no anchors, no direct IP exposure before a game starts. Cost is one WebSocket per online player; hibernation keeps idle cost low.
- Libraries: **PartyServer / PartySocket** (Cloudflare-backed successor of PartyKit; room abstraction over Durable Objects with reconnecting client), or plain DO plus **reconnecting WebSocket** helper.
- If a serverless mesh is still wanted for product reasons, use an existing stack instead of custom gossip: **libp2p** (gossipsub, peer routing) or **Trystero** (serverless WebRTC rooms using public signalling like BitTorrent/Nostr/MQTT). Both reduce code but add dependency and privacy trade-offs.
- Keep the mesh behind a `LobbyProvider` interface (`publish`, `withdraw`, `listings`, `onChange`) so the two implementations can be swapped and A/B tested.

### 5.2 Rooms and authority

**Today.** `GameRoom` stores seats, secrets (plain), log, MACs, mailbox; replays every push against the rules; push replaces the whole log (`replace: true`, up to 1000 steps); heartbeat writes throttled to 15 s; alarm-based retention; optional WebSocket with `changed`/`tail`/`peer` notices.

**Better.**
- **Append with idempotency** instead of replace: `push(baseRev, steps)` with server check `baseRev == room.rev` returns 409 with the tail. Smaller payloads and no quadratic growth. (The code already has `baseRev` and error `ahead/conflict`; the client always sends `baseRev: 0` with `replace`.)
- **Asymmetric step signatures** instead of HMAC with a shared seat secret: sign each step with the player's existing ECDSA identity key (or a per-game key registered at join). The server stores only public keys, so a Durable Object dump or log leak exposes no seat secrets, and either peer can still relay the opponent's last move. Resume links then carry a key, not a bearer secret.
- **Single authority option.** Since the room already replays and validates every move, consider letting the WebSocket room be the *primary* path and WebRTC an optional accelerator. This removes most of the ack/resend/push/reconcile matrix (see 5.4).
- Make the room generic: inject `GameDefinition.validate/apply/outcome`; keep `MAX_LOG_STEPS` and retention per game type.
- Libraries: **Hono** (or itty-router) for the Worker routes and middleware (CORS, auth, rate limit) instead of hand-written regex routing in `online.js` and `games.js`; **Zod / Valibot** for request schemas (today validation is hand-rolled in many places: `checkBootstrapBody`, `parseGameMessage`, `GamesClient`).

### 5.3 Identity, sessions and tokens

**Today.** Custom certificate format (canonical JSON + ECDSA), custom `body.sig` HMAC token with manual parsing in `session-auth.js`, Turnstile at session creation.

**Better.**
- Use **jose** (JWT/JWS, standard, WebCrypto-based, Workers-friendly) for session tokens and certificates. Same security, less bespoke parsing, easier key rotation (`kid` support) and third-party tooling.
- Add an optional **account upgrade path** (passkeys via WebAuthn, or an auth provider such as Clerk/Auth.js/Better Auth) so ratings, friends and cross-device resume do not rely on a portable "resume link" containing a secret.
- Keep anonymous play as the default; treat accounts as an add-on keyed by the same player id.

### 5.4 Reliability: outbox, ack, reconcile

**Today.** `MoveOutbox` (ack timer 3 s, one P2P resend, then push, backoff 2 s to 60 s), `RemoteOpponent` (ping 10 s, dead 15 s, probe 3 s), `resume.js` reconcile table, `freeze("conflict")`. Behaviour is well defined and tested. The cost is the number of interacting states: P2P up/down, server reachable/not, ack received/dropped, local ahead/behind/diverged.

**Better.**
- Model each game connection as an explicit **state machine** (e.g. `idle -> waiting -> negotiating -> connected -> degraded -> reconnecting -> over`) using **XState**. Today the state is spread over `state` object fields (`rendezvous`, `remote`, `controls`, `rematchSetup`, `hostRoom`, `connectivity`) mutated by factories in `online/*.js`. A machine makes illegal combinations unrepresentable and gives a visual diagram for free.
- Replace hand-rolled resend scheduling with a single **sequence-number protocol** (per-sender monotonic seq, cumulative ack, retransmit on reconnect), which is what `ack` + `acknowledgeThrough` already approximate. This is the same shape needed for real-time input streams.
- Conflict handling currently freezes both sides. For async games consider deterministic resolution (server log wins until first divergence, loser's tail is shown as a "rejected moves" notice) as noted in the persistence decisions as a later fix.

### 5.5 Transport and NAT traversal

**Today.** Raw `RTCPeerConnection` with non-trickle ICE (waits for gathering up to 3 s), strict SDP candidate validation, STUN by default, TURN via Metered or Cloudflare, optional relay-only "Hide my IP", selected-pair verification.

**Better.**
- Use **trickle ICE** through the room socket to cut connect time (the non-trickle wait is the main latency before a game starts).
- Cloudflare's own TURN (already supported in `ice.js` as `cloudflare` provider) is usually simpler than adding Metered as a second vendor; consider making it the default and keeping Metered as fallback.
- If many game types are planned, wrap WebRTC with **simple-peer**-style helpers or **PeerJS** only for the data channel part; keep your own signalling since it is already end to end encrypted. For UDP-like real-time channels on a server, **geckos.io** (WebRTC data channels to a Node server) is an option, but it requires a non-Workers host.
- Add a **WebSocket relay fallback** for the game channel (through the room DO) for networks where WebRTC fails, instead of failing the connection. This also removes the need to show IP-related warnings for those users.

### 5.6 Client persistence

**Today.** `localStorage` via `createStorage`, per-game keys, index of 20, TTLs (30 d active, 7 d finished), quota fallback strategies (evict finished, strip MACs, dirty list flushed on `pagehide`).

**Better.**
- Move game records and conversation history to **IndexedDB** with **idb** or **Dexie**: larger quota, async, transactional (no manual quota gymnastics), structured clone (no JSON round trips). Keep `localStorage` only for small settings.
- Add a **schema migration** helper (version field exists: `SCHEMA_VERSION`, `v: 2` for conversations; formalise upgrades).
- Cross-tab safety: the `BroadcastChannel` lock from decision G14 can use the **Web Locks API** (`navigator.locks`) instead of a lease implemented in storage.

### 5.7 Chat and social

**Today.** Peer chat on a dedicated data channel with sanitising, link/number filter, token bucket, mute/block. Companion bot with NLU lexicon, scripted packs, LLM proxy, crisis guard (client and server), summary compaction. Strong safety posture.

**Better.**
- For human chat, add **report and moderation hooks** (the `reportPayload` exists but is not sent anywhere); consider a server-side opt-in report endpoint storing only the last N lines the reporter chose to submit.
- Language packs are large nested objects; load them lazily (`import()`) and consider **i18next** or **Lingui** if more languages are added. The chat pack and UI locale are two separate systems today.
- Keep crisis detection as is (local first, server backstop), but have native speakers review wording (already noted in `src/chat/safety.js`).

### 5.8 Rules core and AI

**Today.** Pure state with revision counter, rules engine per ruleset flags, simple heuristic AI (one-ply scoring with random fallback by difficulty).

**Better.**
- Property-based tests with **fast-check** (random games already exist; shrinking failing cases would help debugging).
- If AI strength matters, run **minimax/alpha-beta** or MCTS in a **Web Worker** so thinking time never blocks the UI (**Comlink** simplifies the worker boundary). For other board games, **boardgame.io** includes AI helpers and a ready game-definition format.
- Consider adopting a maintained checkers/draughts engine only if exact rule coverage (international draughts edge cases) becomes a maintenance burden; otherwise your tested engine is fine.

### 5.9 Client code organisation

**Today.** Vanilla ES modules with import-map cache busting and a hand-maintained module list in `index.html` (checked by a test), apply-patch scripts, large factories sharing a mutable `state` bag (`createOnline` is ~500 lines).

**Better.**
- Introduce a bundler (**Vite**) and **TypeScript** (or JSDoc + `tsc --checkJs`). Benefits: no manual module list, hashed filenames instead of query-string versions, tree shaking, type-checked message protocols shared between client and Worker.
- Share protocol types and schemas (Zod) between `public/` and `src/` via a common package folder.
- Replace the `state` bag with a small store (**Zustand** vanilla, or the XState actor from 5.4) so ownership of each field is explicit.
- Use **Wrangler's** assets and `vitest-pool-workers` (Cloudflare's Vitest integration) to run Durable Object tests against the real runtime instead of the in-memory `memoryDoState` fake; keep the fakes for fast unit tests.

### 5.10 Observability, abuse and operations

**Today.** `console.log` on server errors, per-IP and per-token rate limits via bindings or in-memory fallback, size caps, origin checks, Turnstile, TURN kill switch.

**Better.**
- **Workers Analytics Engine** (or Logpush) for counters: sessions, rooms created, joins, push fallbacks, P2P vs relay ratio (`onConnectionInfo` already measures it), resume conflicts. These tell you whether the P2P complexity pays off.
- **Sentry** (browser and Workers) for client desync and rendezvous failures.
- Per-room limits (messages/s, signal count) are in place; add a per-player concurrent room cap to stop room spam from one identity.

### 5.11 Ratings, matchmaking quality and tournaments (future)

Not present today. If wanted: **openskill** or **glicko2** for ratings (results are already derived deterministically from the log, so server-side verification is possible), and ranked quick match by rating band instead of "oldest listing first".

---

## 6. Candidate library map

| Need | Current | Candidate | Why / trade-off |
|---|---|---|---|
| Lobby and rooms on Workers | Custom mesh + DOs | PartyServer / PartySocket, or plain DO + WebSocket | Far less code; server sees listings |
| Serverless P2P rooms | Custom mesh | Trystero, libp2p | Less custom code; third-party signalling/relays |
| Turn-based game framework | Custom session/room | boardgame.io | Full framework (lobby, secret state, AI) but Node server, would replace much of the design |
| Real-time game server | None | Colyseus, Nakama | Authoritative server, matchmaking, schemas; needs a Node/Go host, not Workers |
| Reconnecting socket | Manual in `RoomSocket` | PartySocket / reconnecting-websocket | Backoff, buffering, no custom reconnect code |
| Schema validation | Hand-written | Zod / Valibot | One schema shared by client and server |
| Routing / middleware | Regex routes | Hono | Typed routes, middleware chain for auth and CORS |
| Tokens / certificates | Custom HMAC + canonical JSON | jose (JWT/JWS) | Standard, `kid` rotation |
| State machines | Ad hoc `state` bag | XState | Explicit lifecycle, testable, visualisable |
| Client storage | localStorage wrapper | idb / Dexie | Quota, transactions, async |
| Cross-tab lock | Planned lease | Web Locks API | Native, no polling |
| Bundling and types | Import map, no types | Vite + TypeScript | Hash-based caching, shared types |
| DO testing | In-memory fakes | vitest-pool-workers | Real runtime semantics |
| Property tests | Seeded random games | fast-check | Shrinking, reproducible seeds |
| AI off main thread | Main thread | Web Worker + Comlink | No UI jank at higher difficulty |
| Ratings | None | openskill / glicko2 | Deterministic, small |
| Analytics / errors | console | Workers Analytics Engine, Sentry | Measure P2P vs relay, desync rates |
| Passkeys / accounts | None | WebAuthn libs (SimpleWebAuthn), Better Auth | Portable identity instead of resume-link secrets |

---

## 7. Recommended direction

Ordered by value over effort:

1. **Extract the game plugin contract** (section 2.1) and make `GameRoom`, `resume.js` and `game-store` depend on it. Pure refactor, unlocks a second game.
2. **Validate with Zod and route with Hono** on the Worker; share schemas with the client. Removes a class of hand-written validation bugs.
3. **Add a WebSocket relay path for the game channel** and treat WebRTC as an optimisation. Removes failure cases (blocked WebRTC) and simplifies reliability, because one ordered authoritative channel can replace most of the ack/resend/push logic when P2P is down.
4. **Introduce XState for the connection lifecycle** and drop the shared mutable `state` object.
5. **Switch step authentication to per-player public-key signatures** so the server stores no seat secrets.
6. **Replace the lobby mesh with a Lobby Durable Object** unless there is a clear requirement for a server-free lobby. Keep the mesh behind an interface if it must stay.
7. **Move storage to IndexedDB, bundle with Vite, add TypeScript.**
8. **Instrument** (Analytics Engine, Sentry) before any further transport work, so decisions use data (P2P success rate, relay share, conflict frequency).
9. For a **real-time** title, add `TickSync` with a server-authoritative Durable Object (single-threaded per room, fits tick loops) or evaluate Colyseus/Nakama if a non-Workers host is acceptable.

---

## 8. Observations on the current implementation

- **Docs drift.** `README.md` still describes mesh-carried private invites with host certificates; the code uses room-based `#join=<id>.<secret>` invites. Update when refactoring.
- **Quadratic push.** Each fallback push sends the full log (`baseRev: 0`, `replace: true`); fine at checkers scale, costly for longer games.
- **Server holds seat secrets in plaintext** inside the room record (needed for HMAC verification). See asymmetric signatures in 5.2.
- **Resume link is a bearer secret** (`#game=id.secret`). It is warned about in the UI, but it still ends up in history and referrers; fragments are not sent to servers, which helps.
- **Companion bot only supports `fr`/`en`** while the server crisis backstop covers six languages; keep the two lists aligned as languages are added.
- **Non-trickle ICE** adds up to the gather timeout (3 s) to each connection attempt.
- **Good practices worth keeping:** strict input validation at every boundary, deterministic rules replay on the server, local-first checkpointing before any network action, bounded mailboxes and records, rate limits per IP and per token, tests that simulate hostile and degraded conditions.

---

## 9. Checklist when adding another game

- [ ] Implement `GameDefinition` (pure, deterministic, serialisable).
- [ ] Decide `LogSync` (turn-based) or `TickSync` (real-time).
- [ ] Define the maximum log size, per-move timeout and retention for the room.
- [ ] Choose authority: peers (rules replay), server (DO), or lockstep.
- [ ] Provide a `digest(state)` for desync detection and a `serialize(step)` for signatures.
- [ ] Add result derivation from the log so both sides and the server agree without extra messages.
- [ ] Define a UI adapter (board view or canvas) that only renders state and emits intents.
- [ ] Extend the property tests: random legal play, replay equivalence, hostile steps.
- [ ] Decide chat and companion behaviour (human chat, bot, or none) and safety review for any text surface.
