# Online multiplayer: what was built, how to apply it, what is still unverified

This implements `MULTIPLAYER_PLAN.md` (revision 3: bootstrap once, gossip mesh, direct ICE WebRTC; WebSockets for lobby signaling (W1 to W4) and the game room (W5, `net/room-socket.js`), see `WEBSOCKET_SIGNALING_PROPOSAL.md`, decision W0; `APP_WS=false` turns the sockets off. REST remains the fallback everywhere).
The code was written and tested against a rebuilt copy of the engine/session files from the repository contents
shared in the conversation; the real repository was not available, so **apply it and run `npm test` in your checkout.**

## 1. Status of the integration

The online code is already integrated in this repository; each step is listed in `CHANGELOG_ONLINE.md`.
Do not copy the files in again. New client modules go in `public/index.html` and in `NEW_MODULES`
(`scripts/apply-online-patch.mjs`). Run `npm test` after every change.

## 2. Configure Cloudflare

1. `node scripts/gen-keys.mjs` prints the certificate signing key, a session secret and the public key.
2. Merge `wrangler.online.snippet.jsonc` into `wrangler.jsonc`: the `BOOTSTRAP` Durable Object binding plus its migration, and the vars.
3. TURN setup (production uses `ICE_PROVIDER=metered`; `ICE_PROVIDER=stun` is the kill switch): create a Metered TURN credential in its dashboard, set `METERED_APP`, and store its credential API key as the Worker secret `METERED_API_KEY`. The account-wide Metered Secret Key is not used by request-time code. Without `METERED_API_KEY` the Worker silently serves public STUN only; check with `node scripts/check-turn.mjs <worker-url>`. See `docs/turn-provider.md`.
4. `TURNSTILE_SECRET`: when set, `/api/session` requires a Turnstile token. **The client widget is not included** (see section 5);
   until you add it, leave the secret unset (development only) or the session call will be refused.
5. `npx wrangler deploy`. Online play is on by default; set `window.APP_ONLINE = false` in `index.html` to hide it.

## 3. What exists

| Area | Files | Notes |
|---|---|---|
| Game | `app/opponent.js`, `app/remote-opponent.js`, `app/game-session.js` | `ComputerOpponent` extracted; `RemoteOpponent` speaks hello/move/resign/draw/rematch/ping; every move is validated by the engine; position check at the end of each turn; `finish()` adds resign/draw/abandon/desync endings |
| Chat | `chat/peer-chat-controller.js` | human chat on its own data channel: sanitising, 280 chars, rate limit, link/number screening, mute, block, report payload |
| Mesh | `net/mesh.js`, `net/gossip.js`, `net/greeter.js`, `net/node.js` | partial mesh (4 links), Plumtree-style eager/lazy gossip, anti-entropy digests, per-link byte budget, routed end-to-end encrypted signaling, rotating greeters, island healing |
| Crypto | `net/crypto-suite.js`, `net/canon.js` | WebCrypto: ECDSA P-256 identities and certificates, ECDH+HKDF+AES-GCM for routed signaling |
| WebRTC | `net/peer-link.js`, `net/sdp.js` | ICE uses public STUN plus optional provider TURN for games, one full offer/answer, candidate validation, selected-pair check and relay diagnostics |
| Rooms | `src/game-room.js`, `src/games.js`, `net/games-client.js`, `net/game-rendezvous.js` | `GameRoom` Durable Object per live game (`/api/games/*`): create, join, push, sync, signal, event, confirm; client polling, heartbeat and resume; with `APP_WS` a room socket (`net/room-socket.js`) receives change notices and REST stays the fallback |
| Server | `src/online.js`, `src/ice.js`, `src/bootstrap-store.js` | `/api/session`, `/api/keys`, `/api/turn`, `/api/bootstrap/*`; `/api/turn` uses a configurable provider with STUN fallback and a dedicated limiter; `Bootstrap` Durable Object (ephemeral, no listings, no chat) |
| UI | `online.js`, `ui/lobby-view.js`, `ui/online-controls.js`, `assets/css/online.css` | lobby (public listings only), private invite links, quick match, resign, draw, rematch (colours swap), disconnect notices; en + fr strings |

## 4. Test results (first build: 68 tests in the rebuilt tree; current count is in `CHANGELOG_ONLINE.md`)

| File | Tests | What it proves |
|---|---|---|
| `online-game` | 12 | two real `GameSession`s over a channel play full British and International games in sync; cheating, desync, garbage, resign, draw, rematch, timeouts |
| `net-primitives` | 7 | SDP guard, message validation, sanitising, real certificates/signatures/encryption, expiry |
| `mesh-sim` | 10 | deterministic simulation with the real mesh, greeter, node and store code (fake crypto, virtual clock) |
| `worker-online` | 7 | Worker routes with real keys: certificates, tokens, Turnstile, TURN, SDP rejection, origins, rate limits |
| `bootstrap-store` | 6 | greeter cap and expiry, claims, id collisions between greeters, population |
| `online-e2e` | 1 | real WebCrypto + real Worker routes + real timers: four peers, listing, quick match, moves |
| `online-ui` | 3 | jsdom: lobby view, peer chat, two "browsers" from lobby to rematch through `createOnline` |
| `peer-link` | 6 | connectors with a fake `RTCPeerConnection`: direct ICE config, candidate validation and selected-pair checks |
| `apply-patch` | 5 | patch script on excerpts of your files: atomic, idempotent, CRLF |
| `online-structure` | 5 | layering, WebSocket only in the allowlisted signaling modules, import map lists exactly the new modules |
| `room-socket` | 9 | room socket: notices, lifecycle (`bye` once verified, one reopen on loss, then polling only), fake WebSocket only |
| `session` | 6 | your existing session tests still pass after the opponent refactor |

Simulation figures (80 peers, fake crypto, 30 to 100 ms link latency; not a prediction for real networks):

- Listing propagation: 95% of peers in about 0.3 s, everyone in about 0.4 s.
- Outbound gossip per peer: about 100 B/s average, 220 to 320 B/s maximum (budget: 1,000 B/s per link). This excludes the
  transport's own keepalives, which are **not** modelled.
- Server requests: about 4 req/s for 80 peers in the test, dominated by re-anchoring every 90 s (the default is every 10 min)
  and greeter heartbeats; the load per peer does not grow with the number of peers.
- Rotation: 49 of 50 peers took a turn as greeter over 30 simulated minutes; never more than 3 active greeters.
- A 25% sudden loss of peers is repaired to at least 2 links per peer and one connected component.

## 5. Not verified or not done: read before launch

- **Real browsers and provider relay networks were not available.** WebRTC is tested only with a fake `RTCPeerConnection`.
  The checked-in Worker setting is `ICE_PROVIDER=metered`; the client requests `/api/turn` for games and falls back to public STUN if the provider or its secret is unavailable.
  TURN credentials are used for games while lobby mesh remains STUN-only by default. Direct ICE can expose
  your IP address to the other player; relay diagnostics do not collect candidate IPs.
  When TURN credentials are available, game connections default to relay-only to hide your IP; the compact lobby checkbox opts out. Mesh links stay direct. This mode has not yet been checked in a real browser.
- **Turnstile widget missing.** `BootstrapClient` accepts `getTurnstileToken`, and `createOnline` passes it through, but no widget code is included.
- **Styling was not checked against your `style.css`**; `online.css` only adds what the existing menu look lacks.
  Run the app in a browser, including iOS Safari (background timers, WebRTC permissions).
- Your existing `ui.smoke.test.js`, `bot.test.js` and e2e specs were not available. Run the whole `npm test` after applying.
- **Resume and room rendezvous** are implemented for every live game. A local checkpoint is rendered first; authenticated Worker sync reconciles it, then end-to-end encrypted room signals reconnect the WebRTC game/chat channels without starting the lobby mesh. Verification uses real Worker routes and fake RTC (and a fake WebSocket for the room socket); real-browser/provider network behavior and ICE restart remain unverified. Two-browser checks on one machine pass; a real phone on mobile data has not been tried.
- No report button (the controller's `reportPayload()` exists; the destination and retention are a product decision). Mute and block exist.
- No certificate revocation list; certificates last at most 24 h. The greeter lottery could be ground by an attacker, but the server caps greeters at 3
  and joiners take offers from two different greeters.
- The Durable Object keeps state in memory only: after an eviction, greeters re-register on their next heartbeat.
- Single shard (`SHARD`, default `main-0`); sharding by region or capacity is not implemented.
- **WebSocket signaling (`APP_WS`) is not verified on real devices.** Two real phones (background and resume), a network that blocks WebSockets, and the room socket in two real browsers are still open (`docs/online-manual-test.md` rows o to q).
- **REST fallback is still active beside the sockets.** Greeters still pre-generate offers and send REST heartbeats, and the REST anchor rejoin runs when the socket is off. Removing them (proposal §9 item 7) waits for evidence that fallback use is negligible; there is no usage telemetry yet.

## 6. Deviations from the plan

| Plan | Implementation | Why |
|---|---|---|
| Listing and refresh records | one signed **presence** record per owner (all of their open games), higher `seq` wins, empty list is a tombstone | simpler, one record type, same traffic order |
| Certificate inside each record | certificate sent once per link before the first record from that owner | keeps records small |
| Signed routed envelopes | AES-GCM with an ECDH-derived key (authenticated encryption), AAD binds sender and recipient | authenticity and secrecy in one step |
| `state` message and `sync-request` | position notation travels inside `move` at the end of a turn; a mismatch aborts the game | the engine is deterministic, a mismatch means a bug or cheating |
| Server contacted once | plus a **periodic re-anchor** (default every 10 min, `anchorMs`) and re-join when a peer has fewer than 2 links for 20 s | needed to heal islands of peers that the simulation produced |
| Greeters drop joiner links | the **joiner** drops its entry link once it has 2 other links | greeters cut joiners off too early otherwise |
| Private games by code | invite link containing the host's certificate, game id and a 128-bit secret; the host publishes an empty presence so routes exist | a short code would be guessable from gossip |
| Peer ping on mesh links | none; link loss is detected by channel close | the transport already runs consent checks |

## 7. Current game flow (rooms, S0–S8)

- The lobby is discovery only. Public games appear as listings; game moves never go through the lobby mesh.
- Each live game has a server room (`GameRoom`). Private hosting and quick match both create one. A public listing carries the room id and a claim secret; claiming goes over HTTP.
- Moves go peer-to-peer first and are pushed to the room before the handshake (decision Q1). The room is a fallback relay and recovery log, not the authority.
- If the two copies of a game disagree, the game freezes as a conflict: nothing is overwritten and nothing is pushed (`RESUMABLE_GAMES_PLAN.md` §7).
- Resign is reported to the room by the browser that resigned, with its own seat and secret.
- Ending (Q3): each browser deletes its local record after the result is shown and the other seat confirms, or after 60 s. The room is deleted when both seats confirm; otherwise it expires 24 h after the first confirmation, for finished games only.
- Retention: active rooms 14 days, finished rooms 7 days. A waiting invite with no joiner and no move expires 1 hour after the creator's last poll (Q4). Any move or joiner returns it to normal retention.
- A closed or expired room answers 404; the client shows "That invite is closed or has expired."
- A public host that is still waiting after 10 minutes in the lobby withdraws its listing.
- Checks: `docs/online-manual-test.md`. Changes and rollback: `CHANGELOG_ONLINE.md`. Plan status: `GAME_ROOM_PLAN.md`.
