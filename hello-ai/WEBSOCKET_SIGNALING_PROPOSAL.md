# WebSocket signaling proposal (lobby broker + game rooms)

Status: proposal, no code. Audience: the owner and an AI coding agent working in `hello-ai`.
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
  path?: peerId[]            // brokers crossed, for reverse-path replies on the mesh
}
```

- `req` carries no SDP. It means "please create an offer for me" (on-demand, replaces pre-generated offers).
- `offer` / `answer` carry a full (non-trickle) SDP in `box`, exactly as `net/peer-link.js` already produces it. ICE gathering still completes before sending.
- A broker may read only `k`, `from`, `to`, `cid`, `ttl`, `path`. Everything else is opaque.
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
| C to S | `volunteer` | Peer offers to be an anchor |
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
| Elected anchor (visible tab, degree 2 or more, uptime reached) | Open as anchor, keep open. |
| Anchor with no capacity | Stay connected (it brokers) but report `capacity: 0`; the server stops sending it requests. |
| Tab hidden for `hiddenLeaveMs` | Anchors stand down and close; members already have no socket. |
| Lobby closed or game started | Close. A running game never needs the lobby socket. |

The periodic 10 min re-anchor of `anchorMs` disappears: anchors report directory hashes, and the server sends `bridge` when two anchors disagree.

### 5.4 Anchor election without everyone holding a socket

1. Server sends `anchor-wanted { need }` to the existing anchors only.
2. An anchor gossips a small signed `anchor-call { shard, epoch, need }` record over the mesh (same eager/lazy path as presence records, short TTL).
3. Each member runs the existing lottery (`shouldVolunteer`). Winners open a socket and send `volunteer`.
4. The server accepts the first `need` volunteers and answers the rest with `stand-down`; those close at once.

So the server learns about volunteers only from nodes that just chose to connect.

### 5.5 Mesh brokering (signaling in the lobby over WebRTC)

When a member wants a link and the target is not directly connected:

1. It sends a `k: "link", step: "req"` envelope to a neighbor (the "broker").
2. The broker forwards by this order: direct link to `to`, then reverse-path hint (`directory.via`), then up to 2 other neighbors with `ttl` decremented and `path` extended (same as `Mesh.#route`).
3. The target creates the offer and replies with `offer`; replies follow the recorded `path` back (deterministic, not random).
4. If the target is an anchor, any hop may also hand the envelope to the server socket of an anchor it is connected to.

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

- Broker blindness: SDP only in `box`, AAD binds `from|to|k|step|cid`, so a broker cannot swap or replay across connections.
- A malicious anchor can drop or delay signals but cannot read or forge them; the joiner retries through another anchor or the mesh.
- Certificates and seat secrets are unchanged; the session token is sent in the first WS message, not in the URL.
- Privacy statements (README, `onlinePrivacyNotice`) need no new content: the server still stores no SDP beyond the room mailbox TTL and no chat.

## 9. Migration (one step each, behind `APP_WS`)

1. **W0 Decision and docs.** Record the reversal of "no WebSocket"; relax the guard in `tests/online-structure.test.js` for the new modules only; read the Cloudflare WebSocket/hibernation docs and record the limits and billing that matter.
2. **W1 Lobby socket, in parallel with REST.** New `net/lobby-socket.js` and a Bootstrap DO socket handler; joiners use it when available; greeters keep the REST path for anyone without it.
3. **W2 On-demand offers.** Anchors answer `req` instead of pre-generating offers; remove claim tokens from the WS path.
4. **W3 Anchor election through gossip** (5.4) and socket close rules (5.3); remove periodic re-anchor for WS clients.
5. **W4 Mesh brokering** (5.5): `req` step, path recording, deterministic replies.
6. **W5 Room socket** (section 6), REST polling kept as fallback.
7. **W6 Cleanup.** Remove REST offer pre-generation and heartbeats once the fallback usage is negligible; update `ONLINE_README.md`, the README protocol section, and the manual-test checklist.

Each step: `npm test` before and after, new modules registered in `public/index.html` and `NEW_MODULES`, a `CHANGELOG_ONLINE.md` entry with verify and roll-back lines.

## 10. Tests

- Extend `tests/helpers/sim.js` with a fake WS broker so the 80-peer simulation can compare server request counts and join latency against the REST baseline (currently about 4 req/s for 80 peers).
- Unit: envelope validation, broker routing order, anchor election (volunteer and stand-down), socket close rules per node state.
- Integration: two rooms with fake RTC over a fake room socket (creator waiting, joiner claim, offer/answer, `bye`).
- Failure injection: socket drops mid-handshake, upgrade refused, duplicate and out-of-order envelopes.
- Manual: real phones (background and resume), a blocked-WebSocket network (fallback), TURN relay (still unverified, see `ONLINE_README.md` §5).

## 11. Open questions

1. Is the lobby worth doing alone first (W1 to W4) and leaving game rooms on polling, since the 30 s wait was accepted?
=> yes
2. How many anchors per shard, and how many joiners per anchor, are acceptable under the current Durable Object limits (to verify in docs)?
=> make a proposal I guess 3 is a good start?
3. Should anchors be allowed on mobile (battery, background kills), or desktop-only plus a server-provided seed anchor?
=> anyone, prioritization should take into account desktop over mobile though
=> I think some more complex leader election would be beneficial
4. Do you want a server-side "seed anchor" (a Durable Object that acts as a WebSocket-only peer) so the lobby never depends on volunteer browsers? It would need a WebRTC-capable runtime, which Workers do not provide, so probably not.
=> no, server should only help brokering via websocket
