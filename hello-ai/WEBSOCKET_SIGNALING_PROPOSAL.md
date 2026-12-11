# WebSocket signaling proposal (lobby broker + game rooms)

Status: revision 4. Section 11 decisions are recorded. W0 through W6 (docs and dead-code cleanup) are implemented behind `APP_WS`; W3b3/W4/W5 verification is pending. REST offer and heartbeat removal (item 7) is deferred. Audience: the owner and an AI coding agent working in `hello-ai`.
Follows the working rules of `MULTIPLAYER_IMPROVEMENT_PLAN.md` §0 and `AGENTS.md` (read current Cloudflare docs before any Durable Object / WebSocket / wrangler work; every number below is a proposal to be tuned, not a verified limit).

## 1. Verdict

| Area | REST today | Benefit of WebSocket | Verdict |
|---|---|---|---|
| Lobby bootstrap | Greeters pre-generate up to 5 single-use offers, heartbeat every 5 s (1 s when "hot"), claim tokens, 20 s claim/lease expiry | Offers made on demand, no polling, no claim tokens, no expired-offer races, near-zero idle load | **Significant** |
| Game room rendezvous | `sync` poll 5 s (opponent likely around) or 30 s (alone); signal mailbox; creator may see a claim 30 s late | Instant claim, offer, answer; no `/sync` rate-limit pressure | **Moderate** (the 30 s was an accepted trade-off in `GAME_ROOM_PLAN.md`) |
| Atomic and one-shot ops (`create`, `join`, `confirm`, `summary`, `pagehide` push) | REST | None (`pagehide` cannot rely on a socket) | **Keep REST** |
| Mesh gossip (lobby discovery) | Already peer-to-peer over data channels | None | Unchanged |

Costs to accept: reconnect/backoff logic, mobile browsers killing background sockets, a recorded decision reversing "no WebSocket" (including the guard in `tests/online-structure.test.js`), and keeping REST polling as a fallback.

Lighter alternative for game rooms only: Server-Sent Events down plus REST up. It needs less client code but is also banned by the current guard, has no server-side request-response, and does nothing for the lobby broker. Not recommended as the main path.

## 2. Principles

1. **Servers are brokers, not owners.** A broker only routes envelopes. SDP is end-to-end encrypted with the existing suite (ECDH + HKDF + AES-GCM), so the Durable Object and anchors never read it.
2. **Sockets only while needed.** Lobby: a node holds a socket only if it is an *anchor* (accepts joiners) or is *isolated*. Game: a room socket is open only while a peer is absent or the P2P channel is down.
3. **Same envelope everywhere.** One signaling envelope travels over three transports: server WebSocket, mesh data channels, and (fallback) REST.
4. **Discovery is broadcast in the lobby, 1:1 in a game.** Lobby listings keep using gossip over the mesh. A game room is addressed seat to seat.
5. **Fail open to today's behaviour.** If a WebSocket cannot open, use the current REST path. Feature flag `APP_WS`.

## 3. Roles

| Role | Holds server socket? | Purpose |
|---|---|---|
| **Joiner** | Briefly (about 1 to 3 s) | New or isolated node. Gets its first link, then closes the socket. |
| **Anchor** | Yes, long-lived | Has free slots and accepts joiners. Replaces "greeter". At most `G` anchors per shard (default 3). |
| **Member** | No | Normal mesh node (degree 2 to 8). Reached by signaling through mesh brokers. |
| **Room seat** | Only while alone or after a channel loss | One game seat talking to its `GameRoom`. |

Anchors rotate by epoch (lottery as in `net/greeter.js`), but volunteering is announced through the mesh (section 5.4) so members do not need sockets just to hear about it.

## 4. Common signaling envelope

```
Envelope {
  v:    1,
  t:    "sig",
  id:   string,              // unique, deduplicated per receiver
  k:    "link" | "game",     // mesh link vs game room channel
  step: "req" | "offer" | "answer" | "decline",
  from: peerId,              // lobby: peer id; game: seat ("white"|"black")
  to:   peerId | seat,
  cid:  string,              // connection id; ties req/offer/answer together
  ttl:  number,              // mesh relay hops left (0 on server and room paths)
  fc?:  certificate,         // sender certificate, so a recipient can derive the shared key
  box?: string,              // AES-GCM ciphertext of { sdp, gameId?, ... }, AAD = from|to|k|step|cid
  proof?: string,            // sender signature for no-SDP req/decline steps; excludes mutable path/ttl
  path?: peerId[]            // brokers crossed, for reverse-path replies on the mesh
}
```

- `req` carries no SDP. It means "please create an offer for me" (on-demand, replaces pre-generated offers).
- `offer` / `answer` carry a full (non-trickle) SDP in `box`, exactly as `net/peer-link.js` already produces it. ICE gathering still completes before sending.
- A broker may read only `k`, `from`, `to`, `cid`, `ttl`, `path`. SDP stays opaque; `req`/`decline` proofs bind the sender and immutable envelope fields.
- Envelope size capped (as `MAX_SDP_LENGTH` today). Per-socket and per-link token buckets, as in `Mesh`.

## 5. Lobby

### 5.1 Server WebSocket (Bootstrap Durable Object, hibernatable)

`GET /api/ws/lobby` (upgrade). First message authenticates with the existing session token (not in the URL).

| Direction | Message | Meaning |
|---|---|---|
| C to S | `hello { token, caps, role: "joiner"\|"anchor", degree, capacity }` | Authenticate, declare intent |
| S to C | `welcome { shard, population, anchorsWanted, ttl }` | Accepted; `ttl` is the idle timeout |
| C to S | `join { want: 1..2 }` | Joiner asks to be introduced |
| S to C | `sig` (envelope) | Relay of a joiner's `req` to an anchor (server picks up to `want` distinct anchors with capacity), or of an `offer`/`answer` back |
| C to S | `sig` (envelope) | Anchor sends `offer`, joiner sends `answer`; server routes by `to` |
| C to S | `status { degree, capacity, dirHash, n }` | Anchor load report, sent on change and about every 30 s |
| S to C | `anchor-wanted { need }` | Fewer than `G` anchors |
| C to S | `volunteer` | Peer claims an anchor slot (accepted while fewer than G leases are live) |
| C to S | `resign` | Anchor frees its slot (outside the top G at an epoch change, or tab hidden for good) |
| S to C | `stand-down` / `bridge { with }` | Too many anchors / join two anchors whose directory hashes differ (partition healing) |
| either | `bye` | Close; the server forgets the peer |

Server state is only a set of attached sockets (`serializeAttachment` stores peer id, role, capacity), so hibernation can rebuild it. No offers, listings, or chat are stored. Liveness uses the platform's automatic ping/pong response so idle anchors do not wake the object. Verify exact API behaviour in the docs first.

### 5.2 Joining, with on-demand offers

```mermaid
sequenceDiagram
  participant J as Joiner
  participant S as Bootstrap DO (WS)
  participant A as Anchor
  J->>S: WS connect + hello {token, role: joiner}
  S-->>J: welcome
  J->>S: join {want: 2}
  S->>A: sig {step: req, from: J, cid}
  A->>A: create RTCPeerConnection + offer (on demand)
  A->>S: sig {step: offer, to: J, box}
  S->>J: sig offer
  J->>S: sig {step: answer, to: A, box}
  S->>A: sig answer
  Note over J,A: ICE checks, data channel opens, mesh authentication as today
  J->>J: first verified link? close the server WS
```

Compared with today: no pre-made offers, no claim token, no `keep` list, no 5 s heartbeat, no offer expiry.

### 5.3 Socket lifecycle rules

| Node state | Server socket |
|---|---|
| New, no links | Open as joiner. |
| At least 1 verified link | Close the socket (about 1 to 3 s total). Further links come from mesh brokers (5.5). |
| Degree below 2 for `isolatedMs` (20 s today) | Reopen as joiner (island healing). |
| Ranked in the top G for this epoch, or called by succession (visible tab, degree 2 or more, uptime reached) | Open as anchor, keep open while the lease is renewed. |
| Anchor with no capacity | Stay connected (it brokers) but report `capacity: 0`; the server stops sending it requests. |
| Tab hidden for `hiddenLeaveMs` | Anchors stand down and close; members already have no socket. |
| Lobby closed or game started | Close. A running game never needs the lobby socket. |

The periodic 10 min re-anchor of `anchorMs` disappears: anchors report directory hashes, and the server sends `bridge` when two anchors disagree.

### 5.4 Anchor election: ranked, with server leases

Two layers. Ranking is decentralised and decides who should serve. Slots are enforced by the server and decide how many actually do. The old lottery (`shouldVolunteer`) is replaced, because it treats every visible node the same and has no memory of who is already serving.

**Layer 1: rank (per epoch, on every node).** An epoch is 5 min, taken from one config constant (today `node.js` repeats the literal and `greeter.js` has its own `epochMs`).

Each eligible node publishes a signed `candidate { id, shard, epoch, cls, uptimeMs, capacity, anchor }` record over the mesh (same eager/lazy path as presence, one per epoch, short TTL). `cls` is `desktop`, `mobile` or `unknown`, self-reported from `navigator.userAgentData?.mobile` with a `(pointer: coarse)` fallback.

Eligible means visible, degree at least 2, and capacity at least 1. Weight `w` (0 if ineligible):

- `cls`: desktop 1.0, unknown 0.6, mobile 0.3 (mobile can still win when no desktop is around).
- `uptime`: `min(1, uptimeMs / 10 min)`, floored at 0.1, so new nodes cannot win at once.
- `capacity`: `min(1, capacity / 4)`.
- `stickiness`: 1.5 if `anchor` is true (hysteresis, so the set does not churn every epoch).
- `w = cls × uptime × capacity × stickiness`.

Key: `key = -ln(u) / w`, where `u = lotteryValue(id, shard, epoch)` (the existing hash, with `u` clamped to at least 1e-9). Sort ascending; ranks 1 to G are this epoch's anchors. Each key is exponentially distributed with rate `w`, so a peer wins with probability proportional to `w`, and the choice is deterministic for a given candidate set, so every node that has seen the same candidates agrees. Nodes that know different subsets of the mesh may disagree at the margin; layer 2 settles that.

**Layer 2: slots (server, authoritative).** The Bootstrap DO keeps the anchor sockets. Each stores its last `status` time in its attachment. A slot is live while its socket is open and its last `status` is within `leaseMs` (45 s, the same as `welcome.ttl`; anchors renew at least every 30 s). Expired leases are ignored when a `volunteer` arrives, so no alarm is needed. `volunteer` is accepted while fewer than G leases are live, otherwise `stand-down`. The server does not see the ranking; first-come, within the cap.

**Succession (a slot frees up).**

1. The server sends `anchor-wanted { need }` to live anchors only when slots are open.
2. An anchor gossips a signed `anchor-call { shard, epoch, need }` record over the mesh.
3. Members whose rank is at most `G + need` among the candidates they know, and who hold no slot, volunteer after `(rank - 1) × 2 s`. Rank 1 goes first. The first `need` volunteers take the slots, and later ones get `stand-down` and close at once.

So a takeover normally costs one round trip plus at most a few seconds, with no coordinator choosing names.

**Epoch change.** An anchor that falls outside the top G, while a non-anchor candidate ranks inside the top G, finishes its current links, then sends `resign` after a 30 s grace. Stickiness keeps this rare. Requiring a waiting candidate stops departed-anchor records from forcing live anchors out (section 13).

Device class and uptime are self-reported. They only affect ranking, and the server never uses them for auth. A Sybil with many identities can still win slots on a first-come basis; accepted for now, because anchors are blind (section 8) and the cost is a retry, not a leak. Revisit with a per-IP cap if abuse shows up.

### 5.5 Mesh brokering (signaling in the lobby over WebRTC)

When a member wants a link and the target is not directly connected:

1. It sends a `k: "link", step: "req"` envelope to a neighbor (the "broker").
2. The broker forwards by this order: direct link to `to`, the recorded reverse path for replies, then `directory.via`, then up to 2 other neighbors with `ttl` decremented and `path` extended.
3. The target creates the offer and replies with `offer`; replies follow the recorded `path` back (deterministic, not random).
4. Any hop may hand the envelope to its own anchor socket, or ask a directly connected anchor to relay it through the Bootstrap DO. The server verifies the sender certificate and signed no-SDP steps, then forwards only to a currently attached recipient socket.

This replaces random-neighbor flooding for replies, and `req` removes the need to know the target's SDP beforehand. A freshly joined node asks its first link (usually an anchor) to broker `req`s to a few directory members, so the entry link can be dropped soon after (existing `entry` tag behaviour).

## 6. Game rooms (1:1)

### 6.1 Room WebSocket (`GameRoom` Durable Object)

`GET /api/games/:id/ws` (upgrade). REST `create`, `join`, `confirm`, `summary` and the `pagehide` push stay as they are.

| Direction | Message | Meaning |
|---|---|---|
| C to S | `hello { seat, secret, cert, haveRev, signalSince }` | Authenticate by seat proof, as in `sync` |
| S to C | `state { rev, status, notation, tail, peer }` | Snapshot (the same fields as a `sync` response) |
| S to C | `peer { present, cert, lastSeenAt }` | Push when the opponent joins, leaves, or changes cert |
| C to S / S to C | `sig` (envelope, `k: "game"`, `from`/`to` are seats) | Offer/answer relay, stored in the existing small mailbox with TTL if the peer is absent |
| C to S | `push { baseRev, steps }` | Same semantics as REST `/push` |
| S to C | `tail { rev, steps }` | Moves pushed by the other seat |
| C to S / S to C | `event { type, action }` | `resign`, `draw`, `claim-abandon` |
| S to C | `over { result }` | Game finished |
| C to S | `bye` | Peer channel is up; drop the socket |

Presence becomes "socket attached" plus the auto-response timestamp, which replaces the `lastSeenAt` polling heartbeat.

### 6.2 Socket lifecycle rules

| Situation | Socket |
|---|---|
| Creator waiting, nobody joined | Open (cheap when hibernating). Replaces the 30 s poll; expiry rule Q4 (1 h without creator contact) still applies. |
| Opponent joined, handshake in progress | Open. |
| P2P channel open and verified | Send `bye` and close. No polling either. |
| Channel lost | Reopen once; if the socket cannot open, fall back to a `sync` poll then 30 s. |
| Game over / confirmed | Closed. |

```mermaid
sequenceDiagram
  participant W as White (creator)
  participant R as GameRoom DO
  participant B as Black (joiner)
  W->>R: REST create (invite hash)
  W->>R: WS hello
  R-->>W: state {status: waiting}
  B->>R: REST join (invite or claim secret)
  R-->>W: peer {present: true, cert}
  B->>R: WS hello
  W->>R: sig offer (encrypted, to: black)
  R->>B: sig offer
  B->>R: sig answer
  R->>W: sig answer
  Note over W,B: P2P game + chat channels open, moves go peer to peer
  W->>R: bye (close WS)
  B->>R: bye (close WS)
```

Moves pushed before the first handshake (Q1) and the fallback push keep working through REST or the socket, whichever is open. All other persistence rules (`RESUMABLE_GAMES_PLAN.md` §6 and §7) are unchanged.

## 7. Failure handling

- **Socket drops:** reconnect with exponential backoff and jitter. Lobby: if the node still has degree 2 or more and is not an anchor, do not reconnect. Room: reopen only under 6.2.
- **Server unreachable or WS blocked:** fall back to the current REST flows (greeter offers, `sync` polling). `welcome.caps` / a failed upgrade selects the path.
- **Mobile background:** treat a suspended socket as lost; on `visibilitychange` visible, run the 5.3 / 6.2 table again.
- **Version skew:** `v` in every message; unknown message types are ignored, as `parseGameMessage` already does.
- **Abuse:** token auth, per-socket token bucket, envelope size cap, anchors accept `req` only up to their capacity, servers drop `sig` whose `from` is not the authenticated peer or seat.

## 8. Security notes

- Broker blindness: SDP only in `box`, AAD binds `from|to|k|step|cid`, so a broker cannot swap or replay across connections. No-SDP `req` and `decline` steps carry a sender signature over immutable envelope fields.
- A malicious anchor can drop or delay signals but cannot read or forge them; the joiner retries through another anchor or the mesh.
- Device class and uptime are self-reported and only affect ranking (5.4).
- Certificates and seat secrets are unchanged; the session token is sent in the first WS message, not in the URL.
- Privacy statements (README, `onlinePrivacyNotice`) need no new content: the server still stores no SDP beyond the room mailbox TTL and no chat.

## 9. Migration (one step each, behind `APP_WS`)

1. **W0 Decision and docs.** Record the reversal of "no WebSocket"; relax the guard in `tests/online-structure.test.js` for the new modules only; read the Cloudflare WebSocket/hibernation docs and record the limits and billing that matter.
2. **W1 Lobby socket, in parallel with REST.** New `net/lobby-socket.js` and a Bootstrap DO socket handler; joiners use it when available; greeters keep the REST path for anyone without it.
3. **W2 On-demand offers.** Anchors answer `req` instead of pre-generating offers; remove claim tokens from the WS path.
4. **W3 Anchor election** (5.4: candidate records, ranking, leases, succession) and socket close rules (5.3); remove periodic re-anchor for WS clients. Split into W3a (server slot accounting and leases, done) and W3b (ranking and succession over gossip). W3b1 pure ranking (done); W3b2a candidate table (done); W3b2b candidate mesh gossip and ranking (done); W3b3 sends `anchor-wanted` to anchors only, gossips signed succession calls, delays volunteers by rank, and resigns an out-ranked anchor after the grace period (implemented; verification pending).
5. **W4 Mesh brokering** (5.5): `req` step, signed no-SDP requests, path recording, deterministic replies, and anchor socket handoff (implemented; verification pending).
6. **W5 Room socket** (section 6), REST polling kept as fallback (implemented; verification pending).
7. **W6 Cleanup** (docs done; REST removal deferred until fallback usage is known). Remove REST offer pre-generation and heartbeats once the fallback usage is negligible; update `ONLINE_README.md`, the README protocol section, and the manual-test checklist.

Each step: `npm test` before and after, new modules registered in `public/index.html` and `NEW_MODULES`, a `CHANGELOG_ONLINE.md` entry with verify and roll-back lines.

## 10. Tests

- Extend `tests/helpers/sim.js` with a fake WS broker so the 80-peer simulation can compare server request counts and join latency against the REST baseline (currently about 4 req/s for 80 peers).
- Unit: envelope validation and `req` proofs, broker routing order, deterministic reverse paths, anchor relay validation, anchor election (volunteer and stand-down), socket close rules per node state.
- Unit for 5.4: the same candidate set gives the same top G on every node; desktop wins more often than mobile over many epochs; a lease older than 45 s frees its slot; succession delays follow rank.
- Integration: two rooms with fake RTC over a fake room socket (creator waiting, joiner claim, offer/answer, `bye`).
- Failure injection: socket drops mid-handshake, upgrade refused, duplicate and out-of-order envelopes.
- Manual: real phones (background and resume), a blocked-WebSocket network (fallback), TURN relay (still unverified, see `ONLINE_README.md` §5).

## 11. Open questions

1. Is the lobby worth doing alone first (W1 to W4) and leaving game rooms on polling, since the 30 s wait was accepted?
Decision: yes. Lobby first (W1 to W4). Game rooms stay on polling until W5.
2. How many anchors per shard, and how many joiners per anchor, are acceptable under the current Durable Object limits (to verify in docs)?
Decision: G = 3 per shard (the `GREETERS` var, already in `wrangler.jsonc`). One anchor can take about 12 links (`maxDegree` 8 + joiner slack 4 − its own degree), so a shard serves roughly 36 concurrent server-brokered joins. Keep G fixed until the 80-peer sim and a 300-peer sweep over G in {2, 3, 5} show join latency or status load problems. Dynamic scaling is out of scope for this revision.
3. Should anchors be allowed on mobile (battery, background kills), or desktop-only plus a server-provided seed anchor?
Decision: anyone may serve, with desktop preferred. Mobile is eligible at weight 0.3. Election is the two-layer design in 5.4 (weighted ranking, server leases, rank-ordered succession).
4. Do you want a server-side "seed anchor" (a Durable Object that acts as a WebSocket-only peer) so the lobby never depends on volunteer browsers? It would need a WebRTC-capable runtime, which Workers do not provide, so probably not.
Decision: no seed anchor. The server only brokers through the socket (5.1, 5.5).

## 12. Platform facts and current code state

Cloudflare docs checked on 2026-12-11 for this revision (re-check before any load test):

- Hibernation API: up to 32,768 WebSocket connections per Durable Object. A shard runs one Bootstrap DO (`main-0`), so this is not the binding limit; CPU and memory per message are, and are still unmeasured.
- `serializeAttachment`: up to 16,384 bytes. Older notes mention 2 KB, so test the real limit with `wrangler dev` before relying on it. The attachment currently holds the peer's `cert`; if the cert is large, move it into Storage keyed by peer id.
- The Hibernation API automatically responds to WebSocket ping frames without waking the DO. The app still uses `status` to renew anchor leases.
- Durable Object invocation CPU time defaults to 30 seconds. Per-DO throughput under join bursts is still unmeasured; check the current limits and measure before the W4 load test.

Current code (as of this revision):

- Server: `/api/ws/lobby` routes to the `Bootstrap` DO (`src/online.js`): authenticated `hello`/`welcome`, on-demand join requests, `k: link` signal relay, capped volunteer slots, 45-second leases, `resign`, status, idle alarms, and a per-socket rate limit. `anchor-wanted` is sent only to live anchors when slots are open.
- Client: `net/lobby-socket.js` is wired through `net/node.js`, gated by `APP_WS`; it supports on-demand offers and answers, status, volunteer, and resign. REST remains the fallback.
- Election: signed candidate records are gossiped and ranked. W3b3 adds signed, expiring anchor-call gossip; rank-delayed succession; lease-aware slot requests; and the 30-second out-ranked anchor grace. The periodic re-anchor is disabled for WebSocket clients.
- W4: `Mesh.connectTo` now sends a signed no-SDP `req`; the target makes the offer and stores the answer completion. Brokers prefer direct links, reverse paths and directory hints before forwarding to at most two neighbors. Replies follow the recorded path. A broker can relay through its own anchor socket or ask a connected anchor to do so; the Bootstrap DO verifies the sender certificate and no-SDP proof and only routes to attached sockets. SDP remains end-to-end encrypted.
- Verification: `npm test` runs 311 tests, 311 pass. The four stale tests (`bootstrap-leases` G anchor slots, `g12` Continue, `ui.smoke` Continue and corrupt save) now follow the current spec and UI. The `mesh-sim` average outbound budget is raised from 400 to 500 B/s to cover the W3b2b candidate gossip cost (measured 418 B/s avg, 1064 B/s max; the per-link cap is 1000 B/s); see CHANGELOG_ONLINE.md for the trade-off. W4 replies over direct links are covered by `mesh-sim` ("replies that come back over a direct neighbor are routed"). Two-device and anchor-assisted manual checks are pending; W3b3 focused tests are still pending.
- W5: `net/room-socket.js` opens `/api/games/:id/ws` while a seat waits or handshakes; the DO pushes `changed` notices and the client syncs over REST. The socket says `bye` once P2P is verified; a dropped socket reopens once, then polling only. Client push/event over the socket is deferred.
- W6: docs and the README, manual-checklist updates are done, plus removal of a duplicate `pendingLinks.clear()`. REST offer polling and heartbeat removal are deferred until fallback usage is known (no telemetry yet; blocked-WebSocket and phone checks pending).

## 13. Owner decisions

Confirmed (revision 2):

1. Weights in 5.4 as proposed: desktop 1.0, unknown 0.6, mobile 0.3; uptime full weight after 10 min, floor 0.1; capacity cap 4; stickiness 1.5 for current anchors. Succession delay 2 s per rank. These are starting points, tuned by the sim (section 10).
2. W0 comes first (done in `df217a1`, recorded in `CHANGELOG_ONLINE.md`) before any code that depends on the reversal.
3. Per-IP cap on slots: later step, not part of W3. Until then, first-come wins within the Sybil risk accepted in 5.4.

Refinements added while planning W3b:

- Resign rule: an anchor resigns (after the 30 s grace) only when it is outside the top G **and** a non-anchor candidate ranks inside the top G. A stale candidate record from a departed anchor can otherwise push a live anchor out of the top G and cause churn, because nothing replaces the ghost.
- A node that stops publishes a tombstone for its candidate record, so departed anchors stop counting at once. Records that expire without a tombstone age out after the candidate TTL (`candTtlMs`, 240 s; the 300 s shape cap in `gossip.js` forbids longer).
- Anchor `need` in candidate records is advisory. The server's `anchor-wanted`/`stand-down` stays authoritative, so a stale `need` costs at most one extra volunteer round trip.
